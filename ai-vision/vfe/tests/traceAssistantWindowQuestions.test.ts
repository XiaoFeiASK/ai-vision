import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { analyze as analyzePage } from "../src/components/traces/assistant/analysis.ts"
import { answerLocally } from "../src/components/traces/assistant/local.ts"
import {
  analyzeWindow,
  type WindowAnalysis,
} from "../src/components/traces/assistant/windowAnalysis.ts"
import { answerWindow } from "../src/components/traces/assistant/windowQuestions.ts"
import type { AggregateReply } from "../src/components/traces/assistant/aggregateTypes.ts"
import type { NativeTraceMetricsResponse } from "../src/components/traces-otel/api.ts"

const start = Date.UTC(2026, 11, 5)
const hour = 3_600_000

function analyze(
  customize?: (data: NativeTraceMetricsResponse, current: boolean) => void
) {
  return analyzeWindow(
    { from: String(start), to: String(start + 3 * hour) },
    {
      agent_product: "Codex",
      async load(params) {
        const current = params.from === start
        const makeGroup = (value: string, callCount: number) => ({
          dimension: "model",
          value,
          callCount,
        })
        const data = {
          traceCount: current ? 120 : 80,
          errorCount: current ? 30 : 8,
          latencyMs: { count: current ? 119 : 80, p95: current ? 1600 : 800 },
          coverage: {
            billableCalls: current ? 240 : 160,
            knownUsageCalls: current ? 228 : 160,
            knownTokens: current ? 4560 : 3200,
          },
          groups: [
            makeGroup("review", current ? 80 : 90),
            makeGroup("review-pro", current ? 110 : 20),
            makeGroup("api/test-2026-10-17", 50),
          ],
          timeseries: (current ? [60, 110, 70] : [45, 50, 65]).map(
            (callCount, i) => ({
              timestamp: new Date(params.from + i * hour).toISOString(),
              callCount,
            })
          ),
          meta: {
            ...params,
            complete: true,
            filters: [],
            timeBoundary: "fromInclusiveToExclusive",
          },
        } as NativeTraceMetricsResponse
        customize?.(data, current)
        return { data }
      },
    },
    new AbortController().signal
  )
}

function chat(data: WindowAnalysis, locale = "zh-CN") {
  const strings = JSON.parse(
    readFileSync(
      new URL("../src/i18n/locales/" + locale + ".json", import.meta.url),
      "utf8"
    )
  )
  const t = (key: string, values?: Record<string, unknown>) =>
    key
      .split(".")
      .reduce((obj, name) => obj[name], strings)
      .replace(/{{(\w+)}}/g, (_: string, k: string) => {
        assert.ok(values?.[k] !== undefined, key + " " + k)
        return values[k]
      })
  const ask = (question: string, previous?: AggregateReply) =>
    answerWindow(data, question, previous, t, locale)
  return { ask, strings: strings.traceAssistant, t }
}
const points = (answer: AggregateReply) =>
  answer.chart?.rows.map((r) => r.value)

test("full-window follow-ups keep the metric and switch the focused window or metric on request", async () => {
  const { ask } = chat(await analyze())
  const errors = ask("完整时段的错误率是多少？")
  assert.equal(errors.topic, "errors")
  assert.deepEqual(points(errors), [10, 25])
  assert.match(errors.text, /\+15 个百分点/)
  const previous = ask("上个时段呢？", errors)
  assert.equal(previous.chart?.initial, 0)
  assert.match(previous.text, /上一时段.*10%.*80.*8/)
  const why = ask("为什么上升了？", previous)
  assert.match(why.text, /30.*\+15 个百分点.*排查原因/)
  const latency = ask("那 P95 呢？", why)
  assert.deepEqual(points(latency), [800, 1600])
  assert.match(latency.text, /119.*\+800 ms/)
  assert.deepEqual(points(ask("失败了多少条轨迹？")), [8, 30])
  assert.deepEqual(points(ask("模型调用总数是多少？")), [160, 240])
  for (const topic of [
    "errors",
    "volume",
    "tokens",
    "models",
    "latency",
    "trend",
  ]) {
    const seed = { supported: true, text: "", topic }
    const prior = ask("上个时段呢？", seed)
    assert.equal(prior.period, "previous")
    assert.equal(prior.topic, topic)
  }
})

test("model leadership, signed changes and exact identifiers resolve from all groups", async () => {
  const { ask } = chat(await analyze())
  const rank = ask("哪个模型调用最多？")
  assert.equal(rank.model, "review-pro")
  assert.deepEqual(points(rank), [110, 80, 50])
  assert.deepEqual(points(ask("它增加了多少？", rank)), [20, 110])
  assert.equal(ask("上个时段呢？", rank).model, "review")
  assert.equal(ask("哪个模型调用减少最多？").model, "review")
  assert.equal(ask("哪个模型调用量增长最多？").model, "review-pro")
  assert.deepEqual(points(ask("review-pro 调用多少次？")), [20, 110])
  assert.deepEqual(points(ask("api/test-2026-10-17 调用次数呢？")), [50, 50])
  for (const q of [
    "review-lite 的调用次数",
    "review 和 review-pro 调用次数",
    "它的 P95 呢？",
    "按模型看错误率",
    "上周的错误率",
    "昨天呢？",
    "P99 耗时",
    "每小时的轨迹数量",
    "P95 by model",
    "モデル別の所要時間",
  ]) {
    const answer = ask(q, rank)
    assert.equal(answer.supported, false, q)
    assert.equal(answer.chart, undefined, q)
  }
})

test("verified hourly series use the right peak and never bridge missing buckets", async () => {
  const { ask } = chat(await analyze())
  const trend = ask("按小时看调用趋势")
  assert.equal(trend.chart?.kind, "line")
  assert.equal(trend.chart.initial, 1)
  assert.deepEqual(points(trend), [60, 110, 70])
  const previous = ask("上个时段呢？", trend)
  assert.equal(previous.chart?.initial, 2)
  assert.deepEqual(points(previous), [45, 50, 65])
  const sparse = chat(
    await analyze((data) => {
      data.timeseries.splice(1, 1)
    })
  )
  assert.equal(sparse.ask("hourly trend").supported, false)
})

test("usage gaps, overlap, true zero and unavailable latency stay distinct", async () => {
  const { ask } = chat(await analyze())
  const partial = ask("Token 总量呢？")
  assert.match(partial.text, /4,560.*12.*无法确定总量/)
  assert.equal(partial.chart, undefined)
  assert.deepEqual(points(ask("Token 上报覆盖率？")), [100, 95])
  assert.deepEqual(points(ask("模型调用中有多少次未上报 Token？")), [100, 95])
  assert.equal(ask("按模型查看 Token 上报率").supported, false)
  const complete = chat(
    await analyze((d) => {
      d.coverage.knownUsageCalls = d.coverage.billableCalls
    })
  )
  assert.deepEqual(points(complete.ask("完整时段的 Token 总量")), [3200, 4560])
  const overlap = chat(
    await analyze((d, current) => {
      d.coverage.knownUsageCalls = d.coverage.billableCalls
      d.coverage.knownTokens = 0
      d.latencyMs = { mean: null, count: 0, p95: null }
      if (current)
        d.usage = {
          unknownReason: "ambiguous_nested_generations",
        } as NativeTraceMetricsResponse["usage"]
    })
  )
  assert.match(overlap.ask("Token 总量？").text, /重复/)
  assert.equal(overlap.ask("P95").supported, false)
  assert.match(overlap.ask("上个时段 Token 总量？").text, /总量为 0/)
})

test("localized insight prompts and reply suggestions can all be asked again", async () => {
  const data = await analyze()
  for (const locale of ["zh-CN", "en-US", "ja-JP"]) {
    const { ask, strings } = chat(data, locale)
    const suggestions = [
      ...Object.values<string>(strings.window.questions),
      strings.rangeQA.most,
    ]
    for (const question of suggestions) {
      const answer = ask(question.replace("{{value}}", "12"))
      assert.equal(answer.supported, true, question)
      for (const next of answer.followUps ?? []) {
        const followUp = ask(next, answer)
        assert.equal(followUp.supported, true, question + " → " + next)
        if (next === strings.rangeQA.change) {
          assert.equal(followUp.model, answer.model)
          assert.deepEqual(points(followUp), [20, 110])
        }
      }
    }
  }
})

test("calendar years never reuse a window or a previous metric", async () => {
  const { ask } = chat(await analyze())
  const previous = ask("错误率是多少？")
  for (const q of [
    "2025年错误率是多少？",
    "去年错误率是多少？",
    "前年呢？",
    "明年呢？",
    "昨年のエラー率は？",
    "一昨年は？",
    "来年のエラー率は？",
    "What was the error rate in 2025?",
    "2025?",
    "next year?",
    "api/test-2026-10-17 在 2025 年调用了多少次？",
  ]) {
    const reply = ask(q, previous)
    assert.equal(reply.supported, false, q)
    assert.equal(reply.chart, undefined, q)
  }
  assert.deepEqual(points(ask("api/test-2026-10-17 调用次数？")), [50, 50])
  assert.equal(ask("2025 次调用未上报 Token，覆盖率是多少？").topic, "tokens")
})

test("only group model calls, never substitute a percentile or a ranking for a different population", async () => {
  const { ask } = chat(await analyze())
  const previous = ask("Which model had the most calls?")
  for (const q of [
    "How many models were used?",
    "Number of distinct models?",
    "用了多少种模型？",
    "モデル数はいくつ？",
    "Which trace had the highest latency?",
    "What was the maximum latency?",
    "Which day had the most model calls?",
    "Which traces had errors?",
    "How many calls failed?",
    "哪条轨迹 Token 最多？",
    "どのトレースの所要時間が最も長い？",
    "Which model?",
    "Which had the most calls?",
    "Which model had the fewest calls?",
  ]) {
    const reply = ask(q, previous)
    assert.equal(reply.supported, false, q)
    assert.equal(reply.chart, undefined, q)
  }
  assert.deepEqual(points(ask("有多少模型调用？")), [160, 240])
  assert.deepEqual(points(ask("How many model calls were there?")), [160, 240])
  assert.deepEqual(
    points(ask("How many calls did review-pro make?")),
    [20, 110]
  )
  for (const q of [
    "各个模型分别被调用了多少次？",
    "哪个模型用得最多？",
    "Which model was used the most?",
    "Which model was called most often?",
    "どのモデルの呼び出しが最も多い？",
  ])
    assert.deepEqual(points(ask(q)), [110, 80, 50], q)
  assert.equal(ask("Which hour had the most model calls?").topic, "trend")
  assert.equal(ask("How many traces failed?").topic, "errorCount")
})

test("a month, rolling duration, different percentile or absent model cannot reuse the window's metrics", async () => {
  const { ask } = chat(await analyze())
  const prior = ask("Which model had the most calls?")
  for (const q of [
    "过去24h的错误率是多少？",
    "How did latency change in the last 24h?",
    "直近24時間のエラー率は？",
    "How many calls in Nov?",
    "11月的错误率？",
    "11月のエラー率は？",
    "99th percentile latency",
    "P99 latency",
    "P95 and P99 latency",
    "P95.5 latency",
    "第99百分位耗时",
    "99パーセンタイルの所要時間は？",
    "How many calls did o3 have?",
    "o3 上个时段呢？",
    "Which model had the highest percentage growth in calls?",
    "哪个模型调用增长率最高？",
  ]) {
    const reply = ask(q, prior)
    assert.equal(reply.supported, false, q)
    assert.equal(reply.chart, undefined, q)
  }
  assert.deepEqual(points(ask("95th percentile latency")), [800, 1600])
  assert.deepEqual(
    points(ask("那第95百分位呢？", ask("错误率？"))),
    [800, 1600]
  )
  assert.match(ask("Percentage change in model calls?").text, /\+50%/)
})

test("page and window latency answers never substitute P95 for a requested percentile", async () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    id: String(i),
    name: "trace",
    status: "ok" as const,
    startMs: null,
    durationMs: i + 1,
    tokens: null,
    model: null,
    parentId: null,
  }))
  const stats = await analyzePage(rows, new AbortController().signal)
  const data = await analyze()
  for (const [locale, supported, unsupported] of [
    [
      "en-US",
      "95th percentile latency",
      "What was the 99th percentile latency?",
    ],
    ["zh-CN", "第95百分位呢？", "第99百分位耗时是多少？"],
    ["ja-JP", "95パーセンタイルの所要時間", "99パーセンタイルの所要時間"],
  ]) {
    const { t, strings, ask } = chat(data, locale)
    const page = (question: string) =>
      answerLocally({ question, scope: "traces", rows, stats, t })
    for (const q of [
      unsupported,
      "P99",
      "P95 and P99 latency",
      "P95.5 latency",
    ]) {
      const reply = page(q)
      assert.equal(reply.supported, false, q)
      assert.equal(reply.text, strings.unsupportedPercentile, q)
      assert.deepEqual(reply.refs, [])
      assert.equal(reply.topic, null)
      assert.equal(ask(q).supported, false, q)
    }
    for (const q of [supported, "P95", "P95 分位数"]) {
      const reply = page(q)
      assert.equal(reply.question, q)
      assert.equal(reply.supported, true, q)
      assert.match(reply.text, /19ms/)
      assert.deepEqual(points(ask(q)), [800, 1600])
    }
  }
})

test("preserve the last measured period through a percentile clarification", async () => {
  const { ask } = chat(await analyze())
  const previous = ask("上个时段的错误率？")
  const unavailable = ask("99パーセンタイルの所要時間は？", previous)
  assert.equal(unavailable.supported, false)
  assert.match(unavailable.text, /99/)
  assert.equal(unavailable.period, "previous")
  const selected = ask("What about P95?", unavailable)
  assert.equal(selected.period, "previous")
  assert.match(selected.text, /800 ms/)
  assert.match(selected.text, /80/)
})

test("only offer an alternative with evidence and keep dates inside model IDs", async () => {
  const { ask } = chat(await analyze())
  for (const q of [
    "99th percentile latency",
    "第99百分位耗时",
    "99パーセンタイルの所要時間",
  ]) {
    const reply = ask(q)
    assert.equal(reply.supported, false)
    assert.match(reply.text, /P99/)
    assert.equal(reply.choices?.length, 1)
    assert.match(reply.choices![0].label, /P95/)
  }
  assert.equal(ask("test-2026-10-17 调用多少次？").model, "api/test-2026-10-17")
  const empty = chat(
    await analyze((data) => {
      data.latencyMs = { count: 0, p95: null }
    })
  )
  for (const q of ["P99", "P95"]) {
    const missing = empty.ask(q)
    assert.equal(missing.supported, false)
    assert.equal(missing.choices?.length, 0)
    assert.equal(missing.chart, undefined)
  }
})
