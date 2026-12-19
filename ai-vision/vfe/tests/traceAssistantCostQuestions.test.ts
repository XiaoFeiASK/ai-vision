import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { createInstance } from "i18next"
import { convertUsdAmount } from "../src/features/model-pricing/currency.ts"
import type { NativeTraceMetricsResponse } from "../src/components/traces-otel/api.ts"
import {
  analyzeCosts,
  type CostAnalysis,
} from "../src/components/traces/assistant/costAnalysis.ts"
import { answerCost } from "../src/components/traces/assistant/costQuestions.ts"
import type { AggregateReply } from "../src/components/traces/assistant/aggregateTypes.ts"

const range = { from: "1792108800000", to: "1792112400000" }
function usage(amount: string, calls: number, unknown = 0) {
  const costCoverage = {
    billableCalls: calls,
    knownCostCalls: calls - unknown,
    reportedCalls: calls - unknown,
    unknownCalls: unknown,
    unknownReasons: unknown ? { "missing_prices:private-rule": unknown } : {},
    manualCalls: 0,
    aliasCalls: 0,
    catalogCalls: 0,
    referenceCalls: 0,
    additive: true,
    currency: "USD",
    knownSubtotal: amount,
    referenceSubtotal: null,
  }
  return { costCoverage, cost: { total: unknown ? null : amount } }
}

function windowCosts(missing = false, model = "review-pro") {
  return analyzeCosts(
    {
      kind: "window",
      range,
      metrics: {
        agent_product: "Codex",
        async load(params) {
          const now = params.from === Number(range.from)
          const unknown = now && missing ? 2 : 0
          const data = {
            traceCount: 3,
            errorCount: 0,
            latencyMs: { count: 0, p95: null },
            meta: {
              ...params,
              filters: [],
              complete: true,
              timeBoundary: "fromInclusiveToExclusive",
            },
            coverage: { billableCalls: 7, knownUsageCalls: 7, knownTokens: 70 },
            usage: usage(
              now ? (unknown ? "50" : "52.88") : "51.44",
              7,
              unknown
            ),
            groups: [
              ...["14", "11", "10", "8", "7"].map((amount, i) => ({
                dimension: "model",
                value: "base-" + i,
                callCount: 1,
                usage: usage(amount, 1),
              })),
              {
                dimension: "model",
                value: model,
                callCount: 2,
                usage: usage(
                  now ? (unknown ? "0" : "2.88") : "1.44",
                  2,
                  unknown
                ),
              },
            ],
          } as NativeTraceMetricsResponse
          return { data }
        },
      },
    },
    new AbortController().signal,
    () => {}
  )
}

async function conversation(result: CostAnalysis, locale = "zh-CN") {
  const i18n = createInstance()
  const translation = JSON.parse(
    readFileSync(
      new URL("../src/i18n/locales/" + locale + ".json", import.meta.url),
      "utf8"
    )
  )
  await i18n.init({
    lng: locale,
    resources: { [locale]: { translation } },
    interpolation: { escapeValue: false },
  })
  const ask = (question: string, previous?: AggregateReply) =>
    answerCost(result, question, previous, i18n.t.bind(i18n), locale)
  return {
    ask,
    t: i18n.t.bind(i18n),
    prompt: translation.traceAssistant.costQA,
  }
}

test("changes compare full totals and a follow-up can address a growth driver outside the displayed top five", async () => {
  const result = await windowCosts()
  const { ask } = await conversation(result)
  assert.equal(result.totalRows, 6)
  assert.ok(!result.ranked.some((m) => m.label === "review-pro"))
  const total = ask("本期总费用是多少？")
  assert.equal(total.topic, "total")
  assert.match(total.text, /52\.88/)
  assert.deepEqual(
    total.chart?.rows.map((r) => r.value),
    [51.44, 52.88]
  )
  const delta = ask("比上个时段增加了多少？", total)
  assert.match(delta.text, /\+USD 1\.44/)
  const driver = ask("哪个模型贡献了最多增量？", delta)
  assert.equal(driver.model, "review-pro")
  assert.deepEqual(
    driver.chart?.rows.map((r) => r.value),
    [1.44, 2.88]
  )
  const prior = ask("它上个时段花了多少？", driver)
  assert.equal(prior.period, "previous")
  assert.match(prior.text, /review-pro.*USD 1\.44/)
  const saved = ask("如果本期减少它 20% 的用量，预计能节省多少？", prior)
  assert.match(saved.text, /review-pro.*USD 2\.88.*USD 0\.576/)
  assert.deepEqual(
    saved.chart?.rows.map((r) => r.value),
    [2.88, 2.304]
  )
})

test("suggestions resolve in all three languages and the model context survives a period change", async () => {
  const result = await windowCosts(),
    partial = await windowCosts(true)
  for (const locale of ["en-US", "ja-JP", "zh-CN"]) {
    const { ask, prompt } = await conversation(result, locale)
    for (const topic of ["total", "change", "drivers", "rank", "coverage"]) {
      const q = prompt["ask" + topic[0].toUpperCase() + topic.slice(1)]
      const reply = ask(q)
      assert.equal(reply.topic, topic, q)
      assert.ok(reply.supported, q)
      assert.ok(reply.chart, q)
    }
    const driver = ask(prompt.askDrivers)
    const prior = ask(prompt.askPrevious, driver)
    assert.equal(prior.model, "review-pro", prompt.askPrevious)
    assert.equal(prior.period, "previous")
    assert.match(ask(prompt.askSavings, prior).text, /0\.288/)
    assert.equal(ask(prompt.askOverallSavings).topic, "savings")
    const gaps = (await conversation(partial, locale)).ask(prompt.askGaps)
    assert.equal(gaps.model, "review-pro", prompt.askGaps)
    assert.doesNotMatch(gaps.text, /private-rule/)
    assert.ok(gaps.supported)
  }
})

test("unpriced calls cannot become zero, a spend ranking, a savings claim or a comparable total", async () => {
  const { ask } = await conversation(await windowCosts(true))
  for (const q of [
    "总费用比上期变化了多少？",
    "哪个模型花费最多？",
    "用量减少 20% 能省多少？",
    "review-pro 费用？",
  ]) {
    const reply = ask(q)
    assert.equal(reply.supported, false, q)
    assert.doesNotMatch(reply.text, /USD 0\.00/)
    assert.ok(reply.chart?.rows.every((r) => r.display.includes("%")) ?? true)
  }
  const gaps = ask("哪些模型还没计价？")
  const overall = ask("本期总费用是多少？", gaps)
  const comparison = ask("比上个时段多花了多少？", overall)
  assert.equal(comparison.model, undefined)
  assert.match(comparison.text, /5\/7.*50\.00/)
  assert.match(ask("上个时段呢？", overall).text, /51\.44/)
  assert.match(ask("review-pro 上个时段的费用？").text, /1\.44/)
  assert.match(ask("base-0 花费多少？").text, /14\.00/)
  assert.equal(ask("最贵模型用量减少 20% 能省多少？").supported, false)
})

test("ambiguous inputs, dates outside the queried windows and invalid scenarios fail closed", async () => {
  const { ask } = await conversation(await windowCosts())
  for (const q of [
    "review-pro 和 base-1 花了多少？",
    "review-pro-plus 总费用？",
    "昨天费用是多少？",
    "当前页费用是多少？",
    "如果用量减少到 10% 能省多少？",
    "按小时看费用趋势",
    "用量减少 110% 能省多少？",
    "如果减少 10% 或 30% 能省多少？",
    "如果减少 -20% 呢？",
  ]) {
    const reply = ask(q)
    assert.equal(reply.supported, false, q)
    assert.equal(reply.chart, undefined)
  }
})

test("a scenario on the highest-cost model uses its measured spend and the selected display currency", async () => {
  const result = await windowCosts()
  const { ask, t } = await conversation(result, "en-US")
  const scenario = ask("最贵模型用量减少 20% 能省多少？")
  assert.equal(scenario.model, "base-0")
  assert.deepEqual(
    scenario.chart?.rows.map((r) => r.value),
    [14, 11.2]
  )
  const converted = answerCost(
    result,
    "How did total spend change?",
    undefined,
    t,
    "en-US",
    (amount) => convertUsdAmount(amount, "CNY", { CNY: "7" })
  )
  assert.match(converted.text, /CNY 10\.08/)
  assert.equal(converted.chart?.rows[0].display, "CNY 360.08")
})

test("trace and session answers cannot borrow a window or a model breakdown", async () => {
  const { costCoverage } = usage("0", 2)
  for (const kind of ["session", "trace"] as const) {
    const { ask } = await conversation(
      await analyzeCosts(
        { kind, evidence: { coverage: costCoverage, total: "0" } },
        new AbortController().signal,
        () => assert.fail()
      )
    )
    assert.match(ask("总费用是多少？").text, /USD 0\.00/)
    assert.equal(ask("上个时段呢？").supported, false)
    assert.equal(ask("哪个模型最贵？").supported, false)
  }
})

test("explicit calendar years and unsupported dimensions never inherit a model or chart", async () => {
  const { ask } = await conversation(await windowCosts(), "en-US")
  const rank = ask("Which model cost the most?")
  for (const q of [
    "2025年费用是多少？",
    "What was the cost in 2025?",
    "去年费用是多少？",
    "一昨年の費用は？",
    "Which call cost the most?",
    "Which trace cost the most?",
    "Which day had the most cost?",
    "哪次调用最贵？",
    "哪天费用最高？",
    "どの呼び出しの費用が最も高い？",
    "How many models were used?",
    "有几个模型？",
    "モデルは何種類？",
    "Which model had the most calls?",
    "Which model had the highest usage?",
    "Which model cost the most per request?",
    "Which cost the most?",
    "Which model?",
    "Which model cost the least?",
    "哪次模型调用最贵？",
  ]) {
    const reply = ask(q, rank)
    assert.equal(reply.supported, false, q)
    assert.equal(reply.chart, undefined, q)
  }
  assert.equal(ask("How much did we spend on all models?", rank).topic, "total")
  for (const q of [
    "Show spending by model",
    "各个模型花费多少？",
    "每个模型的费用？",
  ])
    assert.equal(ask(q).model, "base-0", q)
  for (const q of [
    "模型调用总费用是多少？",
    "How much did our model calls cost?",
    "モデル呼び出しの合計費用は？",
  ])
    assert.match(ask(q).text, /USD 52\.88/, q)
})

test("observed drops use the measured change even when the premise is wrong", async () => {
  const { ask } = await conversation(await windowCosts(), "en-US")
  for (const q of [
    "Why did total cost drop by 10%?",
    "Total spend decreased 10%?",
    "总费用为什么下降了10%？",
    "総費用はなぜ10％減少した？",
    "Why did we cut costs by 10%?",
  ]) {
    const reply = ask(q)
    assert.equal(reply.topic, "change", q)
    assert.match(reply.text, /\+USD 1\.44.*\+2\.80%/, q)
    assert.deepEqual(
      reply.chart?.rows.map((r) => r.value),
      [51.44, 52.88],
      q
    )
  }
  for (const q of [
    "What if usage drops by 10%?",
    "Cut usage by 10%",
    "用量减少 10% 能省多少？",
    "利用量を10％削減すると？",
  ]) {
    assert.equal(ask(q).topic, "savings", q)
  }
})

test("native amounts bypass USD conversion while comparisons require comparable totals", async () => {
  for (const unknown of [0, 1]) {
    const { costCoverage, cost } = usage("123", 2, unknown)
    const result = await analyzeCosts(
      {
        kind: "trace",
        evidence: {
          coverage: { ...costCoverage, currency: "JPY" },
          total: cost.total,
        },
      },
      new AbortController().signal,
      () => assert.fail()
    )
    const { ask, t } = await conversation(result, "en-US")
    const answer = answerCost(
      result,
      "How much did we spend in total?",
      undefined,
      t,
      "en-US",
      () => assert.fail("non-USD conversion")
    )
    assert.equal(answer.supported, !unknown)
    assert.match(answer.text, /JPY 123/)
    assert.doesNotMatch(answer.text, /USD/)
    assert.equal(answer.chart, undefined)
    assert.equal(ask("How much did this trace cost?").supported, !unknown)
    assert.equal(ask("How much did this session cost?").supported, false)
  }
  const mixed = await windowCosts()
  mixed.periods[1].coverage.currency = "JPY"
  const { ask } = await conversation(mixed)
  assert.match(ask("总费用是多少？").text, /JPY 52.88/)
  for (const q of ["费用变化多少？", "哪个模型最贵？"]) {
    assert.equal(ask(q).supported, false, q)
    assert.equal(ask(q).chart, undefined, q)
  }
})

test("explicit months, unrecognized model IDs and unsupported rankings cannot inherit a spend target", async () => {
  const result = await windowCosts()
  const { ask } = await conversation(result, "en-US")
  const prior = ask("Which model cost the most?")
  for (const q of [
    "How much did we spend in November?",
    "十一月的费用是多少？",
    "11月の費用は？",
    "过去24h的费用",
    "What did o3 cost?",
    "o3 上个时段花了多少钱？",
    "How did costs for review-pro and o3 change?",
    "Which model had the largest cost change?",
    "哪个模型费用变动最大？",
    "Which model had the highest percentage increase in cost?",
    "哪个模型的费用增长率最高？",
  ]) {
    for (const context of [undefined, prior]) {
      const reply = ask(q, context)
      assert.equal(reply.supported, false, q)
      assert.equal(reply.chart, undefined, q)
    }
  }
  assert.match(
    ask("How did total spend change by percentage?").text,
    /\+2\.80%/
  )
  assert.equal(
    ask("Which model had the largest cost increase?").model,
    "review-pro"
  )
  const known = await conversation(await windowCosts(false, "o3"), "en-US")
  assert.match(known.ask("What did o3 cost?", prior).text, /o3.*2\.88/)
})

test("only an explicit relative usage reduction can produce a savings chart", async () => {
  const { ask } = await conversation(await windowCosts(), "en-US")
  for (const q of [
    "如果用量上涨20%，费用是多少？",
    "降到20%呢？",
    "如果用量降到20%，能省多少？",
    "如果用量为20%，费用是多少？",
    "用量减少 20 到 30% 能省多少？",
    "What if usage rises by 20%?",
    "What if we cut usage to 20%?",
    "What if we don't reduce usage by 20%?",
    "What if prices drop by 20%?",
    "If we cut usage by 20% and double prices?",
    "How much could we save with 20% more usage?",
    "How much could we save without 20% less usage?",
    "How much could we save with 20% less usage fees?",
    "利用量が20％増加したら？",
    "利用量を20％に削減したら？",
  ]) {
    const reply = ask(q)
    assert.equal(reply.supported, false, q)
    assert.equal(reply.chart, undefined, q)
  }
  for (const q of [
    "如果用量降低20%，能省多少？",
    "If we reduce usage by 20%, how much would we save?",
    "How much could we save with 20% less usage?",
    "利用量を20％削減すると？",
  ]) {
    const reply = ask(q)
    assert.equal(reply.supported, true, q)
    assert.deepEqual(
      reply.chart?.rows.map((row) => row.value),
      [52.88, 42.304],
      q
    )
  }
})

test("resolve short IDs only within the requested period and distinguish unrecognized units", async () => {
  const result = await windowCosts(false, "vendorA/o3")
  const { ask } = await conversation(result)
  const current = ask("o3 花了多少？")
  assert.equal(current.model, "vendorA/o3")
  assert.match(current.text, /2\.88/)
  assert.equal(ask("它上个时段花了多少？", current).period, "previous")
  for (const q of ["vendorA/o3 花了多少时间？", "vendorA/o3 花了多少积分？"]) {
    assert.equal(ask(q).supported, false)
  }
  result.periods[0].models[0].label = "vendorB/o3"
  assert.equal(ask("What did o3 cost?").model, "vendorA/o3")
  const ambiguous = ask("o3 上个时段花了多少？", current)
  assert.equal(ambiguous.supported, false)
  assert.deepEqual(ambiguous.choices?.map((c) => c.label).sort(), [
    "vendorA/o3",
    "vendorB/o3",
  ])
  assert.equal(
    ask("vendorB/o3 上个时段花了多少？", current).model,
    "vendorB/o3"
  )
})

test("short names do not select prefixes and explicit targets override earlier turns", async () => {
  const result = await windowCosts(false, "vendorA/o3-mini")
  const { ask } = await conversation(result)
  const prior = ask("vendorA/o3-mini 花了多少钱？")
  assert.equal(ask("o3 花了多少？", prior).supported, false)
  result.periods[1].models[0].label = "vendorB/o3"
  result.periods[1].models[1].label = "o3"
  for (const q of ["o3 花了多少钱？", "What did o3 cost?", "o3 の費用は？"]) {
    assert.equal(ask(q, prior).model, "o3")
  }
})
