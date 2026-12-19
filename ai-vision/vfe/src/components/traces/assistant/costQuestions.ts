import {
  formatDecimalAmount,
  multiplyDecimalStrings,
} from "../../../features/model-pricing/currency.ts"
import { pricingFailureReasons } from "../../../features/model-pricing/presentation.ts"
import {
  byModel,
  callWords,
  resolveModel,
  outOfRange,
  relativeRank,
  superlative,
  unsupportedDimension,
  type AggregateReply,
  type Translate,
} from "./aggregateTypes.ts"
import { asksCost } from "./costIntent.ts"
import { costDelta, scaledCosts, type CostAnalysis } from "./costAnalysis.ts"
import type { Datum } from "./plot.ts"

type Period = CostAnalysis["periods"][number]
type Model = Period["models"][number]
type Format = (amount: string) => { amount: string | null; currency: string }

const prior =
  /上(?:一|个|一个)?(?:期|时段|周期|时间段)|前一时段|前期|前の期間|前回|直前|\b(previous|last|prior|before)\b/i
const current =
  /本期|当前|这(?:个|一)?时段|今期|今回|現在|\b(current|now|this)\b/i
const change =
  /增长|增[量加幅]|[环相对]比|变[化动]|涨|降[低幅]|比较|对比|比上|比前|相差|多了|差[额异]|変化|増|前期比|比較|差額|変わ|変動|chang|increas|grew|growth|rise|rose|more than|compar|differe|versus|\bvs\b/i
const down =
  /降|减少|节约了|少了|削減|減少|下が|decreas|drop|declin|fell|less than|\b(?:cut|reduced)\b/i
const refers =
  /它|该模型|这个模型|那个模型|其中|该项|これ|それ|そのモデル|\b(it|its|that model|this model|that one)\b/i
const why =
  /为什么|为何|原因|なぜ|理由|why|drove|driver|contribut|贡献|拉动|推动/i
const coverage = /覆盖|已知|计价率|判明|カバー|coverage|known costs/i
const gaps =
  /[缺漏]|未知|[没未][^。！？?]{0,16}[价費]|定价|配置|不明|未設定|未計上|unpriced|unknown|un[- ]?priced|missing|no pric|not priced/i
const scenario =
  /如果|假[设如]|能省|可[以能]?节省|すると|したら|すれば|場合|もし|節約でき|\b(?:if|could save|would save|(?:could|would|can) we save)\b|^(?:cut|reduce|estimate savings)\b/i

function intent(q: string, ranked: boolean, previous?: AggregateReply) {
  if (scenario.test(q)) return "savings"
  if (/(?:降|减少)(?:至|到)\s*\d+\s*%/.test(q)) return "unsupported"
  if (gaps.test(q)) return "gaps"
  if (coverage.test(q)) return "coverage"
  const spend = asksCost(q) || /how much/i.test(q)
  const allCalls =
    /(?:模型|所有|全部)调用|モデル呼び出し|\b(?:all|model) calls\b/i.test(q)
  if (
    (callWords.test(q) && (!allCalls || ranked || !spend)) ||
    /用量|利用量|使用量|\b(?:usage|tokens?)\b/i.test(q) ||
    (ranked && !spend && !why.test(q) && !change.test(q))
  )
    return "unsupported"
  // A percentage in a historical question is a premise to check against
  // the measured totals, never a requested reduction.
  if (q.includes("%") && !ranked && (change.test(q) || down.test(q)))
    return "change"
  if (why.test(q) && !change.test(q) && previous?.topic === "gaps")
    return "gaps"
  if (why.test(q)) return "drivers"
  if (change.test(q) || down.test(q)) return ranked ? "drivers" : "change"
  if (ranked) return "rank"
  if (spend) return "total"
  if (prior.test(q) || current.test(q) || refers.test(q)) {
    if (
      !refers.test(q) &&
      previous &&
      ["coverage", "gaps", "rank"].includes(previous.topic)
    )
      return previous.topic
    return "total"
  }
}

// A single integer percent must describe a reduction *by* that fraction
// of usage. A target level, a price change or an increase needs other math.
function usageReduction(q: string) {
  const rate = Number(q.match(/^[^\d%]*(\d{1,3})\s*%[^\d%]*$/)?.[1])
  if (!(rate >= 1 && rate <= 100)) return 0
  const phrase = q.replace(/\d+\s*%/, "%")
  if (
    /\b(?:not|never|without|increas\w*|double|more)\b|n['’]t\b|不减少|上涨|增加|提高|増加|しない|せず|さず/i.test(
      phrase
    )
  )
    return 0
  // End at “less usage” so “less usage fees” cannot imply a volume cut.
  if (/\bwith\s+%\s+less\s+usage[?.!？]?\s*$/i.test(phrase)) return rate
  const en =
    /\b(?:cut|reduce|decrease)\s+(?:(?:its|our|current|overall|total|that|this|model|(?:model)?['’]s)\s+){0,3}usage\s+(?:by\s+)?%|\busage\s+(?:drops?|decreases?|falls?|is reduced)\s+(?:by\s+)?%|\buse\s+%\s+less\b/i
  const zh = /用量\s*(?:减少|降低|下降|削减|缩减)了?\s*%|减少它?\s*%\s*的?用量/
  const ja = /(?:利用|使用)量(?:を|が)?\s*%\s*(?:削減|減ら|減少)/
  return en.test(phrase) || zh.test(phrase) || ja.test(phrase) ? rate : 0
}

function compareAmounts(a: string, b: string) {
  const { left, right } = scaledCosts(a, b)
  return left === right ? 0 : left > right ? -1 : 1
}

// The validated group counts exhaust the window. An absent model has
// no calls in that window. A present model with a missing cost is unknown.
function drivers(before: Period, after: Period, decrease: boolean) {
  const models = (p: Period) => new Map(p.models.map((m) => [m.label, m]))
  const a = models(before),
    b = models(after)
  const rows = []
  for (const label of new Set([...a.keys(), ...b.keys()])) {
    const old = a.get(label),
      now = b.get(label)
    const delta = costDelta(
      old ? old.price! : { ...before, total: "0" },
      now ? now.price! : { ...after, total: "0" }
    )
    if (delta?.sign === (decrease ? "−" : "+"))
      rows.push({
        label,
        amount: delta.amount,
        before: old?.calls ?? 0,
        after: now?.calls ?? 0,
      })
  }
  return rows.sort((a, b) => compareAmounts(a.amount, b.amount))[0]
}

function comparable(p: Period) {
  return (
    p.total !== null &&
    p.coverage.currency === "USD" &&
    p.models.every(
      ({ price }) =>
        price && price.total !== null && price.coverage.currency === "USD"
    )
  )
}

function chart(
  title: string,
  rows: Datum[],
  initial = 0
): AggregateReply["chart"] {
  if (rows.length >= 2 && rows.every((r) => Number.isFinite(r.value)))
    return { kind: "column", title, rows, initial }
}

export function answerCost(
  result: CostAnalysis,
  question: string,
  previous: AggregateReply | undefined,
  t: Translate,
  locale: string,
  format: Format = (amount) => ({
    amount: formatDecimalAmount(amount, "USD", locale),
    currency: "USD",
  })
): AggregateReply {
  const tr = (key: string, options?: Record<string, unknown>) =>
    t("traceAssistant.costQA." + key, options)
  const money = (amount: string, currency = "USD") => {
    if (currency !== "USD") return currency + " " + amount
    const shown = format(amount)
    return shown.amount === null
      ? "USD " + amount
      : shown.currency + " " + shown.amount
  }
  const amountRow = (
    label: string,
    amount: string,
    i: number,
    currency = "USD"
  ): Datum => ({
    label,
    value: Number(amount),
    display: money(amount, currency),
    tick: String(i + 1),
  })
  const { periods } = result
  const window = result.kind === "window"
  const comparePeriods =
    change.test(question) || why.test(question) || down.test(question)
  const usePrevious =
    prior.test(question) ||
    (!current.test(question) &&
      refers.test(question) &&
      previous?.period === "previous")
  const targets = comparePeriods
    ? periods
    : [periods[usePrevious ? 0 : periods.length - 1]]
  const {
    model: mentioned,
    masked,
    clarification,
  } = resolveModel(
    question,
    targets.flatMap((p) => p.models.map((m) => m.label)),
    t
  )
  const q = masked.replaceAll("％", "%")
  const refuse = (key: string): AggregateReply => ({
    topic: "unsupported",
    supported: false,
    text: tr(key),
    followUps: [tr("askTotal"), tr("askCoverage")],
  })
  const ranked = byModel(q)
  if (outOfRange(q))
    return window
      ? { ...refuse("unsupported"), text: t("traceAssistant.rangeQA.scope") }
      : refuse("unsupported")
  if (
    unsupportedDimension(q) ||
    (result.kind !== "trace" && /轨迹|トレース|\btraces?\b/i.test(q)) ||
    (result.kind !== "session" && /会话|セッション|\bsessions?\b/i.test(q)) ||
    (superlative.test(q) && !ranked) ||
    /当前页|本页|每[次日小时]|按[小时用户]|本ページ|this page|budget|share of|输入|输出|平均|单价|预测|耗时|失败|错误|趋势|エラー|推移|単価|平均|時間別|trend|average|hours?|per (token|user)|by user|latency|error|failed|forecast|input|output/i.test(
      q
    )
  )
    return refuse("unsupported")
  if (clarification) return clarification
  // Only a bare identifier (possibly a follow-up) implies its cost.
  // An unrecognized unit or explicitly different measure must never become money.
  if (
    /花(?:了|费)\s*(?:多少|几)\s*(?!钱|元|块)[^\s？?。.！!，,]/.test(
      q.trim()
    ) &&
    !asksCost(q.replace(/花(?:了|费)\s*(?:多少|几)/, ""))
  )
    return refuse("unsupported")
  const bare =
    /^(?:那|那么|では|じゃあ|what about|how about)?[\s的は呢？?。]*$/i.test(
      q.trim()
    )
  const topic =
    intent(q, ranked, previous) ?? (mentioned && bare ? "total" : "unsupported")
  if (topic === "unsupported" || (topic !== "coverage" && /占比|割合/.test(q)))
    return refuse("unsupported")
  if (
    mentioned === null ||
    (window && refers.test(q) && !previous?.model && !mentioned)
  )
    return refuse("target")

  // Drivers are directional. Neither the biggest absolute movement nor
  // the biggest percentage change is necessarily the largest increase.
  if (
    ranked &&
    topic !== "savings" &&
    (relativeRank.test(q) ||
      /变[化动]|差[额异]|変化|変動|差額|chang|differ/i.test(q))
  )
    return refuse("unsupported")
  const rate = topic === "savings" ? usageReduction(q) : 0
  if (topic === "savings" && !rate) return refuse("reduction")
  const compare = topic === "drivers" || topic === "change"
  const overall =
    /全[部体]|合计|总费用|总成本|合計|総費用|overall|total|all models/i.test(q)
  const inherit =
    refers.test(q) ||
    (!overall &&
      !ranked &&
      (compare || topic === "savings" || prior.test(q) || current.test(q)))
  let model = mentioned ?? (inherit ? previous?.model : undefined)
  if (!window && (compare || prior.test(q) || ranked || model))
    return refuse("scope")
  const period =
    !compare &&
    (prior.test(q) ||
      (!current.test(q) && inherit && previous?.period === "previous"))
      ? "previous"
      : "current"
  const index = period === "previous" ? 0 : periods.length - 1
  const selected = periods[index]
  if (topic === "savings" && ranked && !model && !overall) {
    if (!comparable(selected)) return refuse("incomplete")
    const first = selected.models[0]
    if (
      !first?.label ||
      !/最贵|最高|花费最多|最も高|most expensive|highest spend/i.test(q)
    )
      return refuse("target")
    model = first.label
  }
  const scope = window
    ? t("traceAssistant.period." + period)
    : t("traceAssistant.cost." + result.kind)
  const name = model ?? tr("amounts")
  const label = (m: Pick<Model, "label">) =>
    m.label ?? t("traceAssistant.window.unknownModel")
  const reply: AggregateReply = {
    topic,
    model,
    period,
    supported: true,
    text: "",
  }
  const periodsNames = [
    t("traceAssistant.period.previous"),
    t("traceAssistant.period.current"),
  ]
  const price = (p: Period) =>
    model ? p.models.find((m) => m.label === model)?.price : p
  const measurement = price(selected)
  if (!measurement)
    return { ...refuse("target"), text: tr("absent", { scope }) }
  const { coverage: c, total } = measurement
  if (!c.billableCalls)
    return { ...refuse("unsupported"), text: t("traceAssistant.cost.empty") }
  if (!selected.coverage.additive || !c.additive)
    return { ...refuse("incomplete"), text: t("traceAssistant.cost.overlap") }

  if (topic === "coverage" || topic === "gaps" || total === null) {
    const percent = (value: number) =>
      value.toLocaleString(locale, { maximumFractionDigits: 2 }) + "%"
    const sentences = [
      tr("coverage", {
        scope,
        name: model ?? tr("all"),
        known: c.knownCostCalls,
        total: c.billableCalls,
        percent: percent((100 * c.knownCostCalls) / c.billableCalls),
      }),
    ]
    if (topic !== "coverage" && topic !== "gaps") {
      reply.supported = false
      sentences.push(tr("incomplete"))
    }
    if (total === null) {
      sentences.push(
        c.knownCostCalls && c.knownSubtotal
          ? tr("subtotal", { amount: money(c.knownSubtotal, c.currency) })
          : tr("unknown")
      )
      const reasons = pricingFailureReasons(c.unknownReasons)
      const details = reasons
        .filter(({ code }) =>
          [
            "price_not_configured",
            "price_not_effective",
            "price_bucket_missing",
            "usage_missing",
            "subscription_billing",
          ].includes(code)
        )
        .slice(0, 2)
        .map(
          ({ code, count }) =>
            t("modelPricing.reasons." + code) +
            " (" +
            t("traceAssistant.insights.calls", { n: count }) +
            ")"
        )
      if (details.length) sentences.push("\n" + details.join(" · ") + "\n")
    }
    const missing = model
      ? []
      : selected.models.slice(0, 5).filter((m) => m.missing)
    if (missing.length) {
      const first = missing[0]
      sentences.push(
        tr("missing", { model: label(first), calls: first.missing })
      )
      // An example of missing coverage is not the subject of a total.
      if (topic === "gaps" && missing.length === 1)
        reply.model = first.label ?? undefined
      reply.chart = chart(
        tr("gaps"),
        missing.map((m, i) => ({
          label: label(m),
          tick: String(i + 1),
          value: m.missing,
          display: t("traceAssistant.insights.calls", { n: m.missing }),
        }))
      )
    }
    if (
      !reply.chart &&
      window &&
      !model &&
      periods.every((p) => p.percent !== null && p.coverage.additive)
    ) {
      reply.chart = chart(
        t("traceAssistant.cost.coverage"),
        periods.map((p, i) => ({
          label: periodsNames[i],
          tick: String(i + 1),
          value: p.percent!,
          display: percent(p.percent!),
        })),
        index
      )
    }
    reply.text = sentences.join(" ")
    reply.followUps =
      !c.unknownCalls && total !== null
        ? [tr("askTotal")]
        : window && !model && topic !== "gaps"
          ? [tr("askGaps")]
          : []
    return reply
  }

  if (topic === "savings") {
    const multiply = (n: number) =>
      multiplyDecimalStrings(total, (n / 100).toFixed(2))!
    const percent = rate + "%",
      saved = multiply(rate),
      after = multiply(100 - rate)
    reply.text = tr("savings", {
      name,
      scope,
      amount: money(total, c.currency),
      saved: money(saved, c.currency),
      percent,
    })
    reply.chart = chart(
      tr("estimate", { percent }),
      [
        amountRow(tr("before"), total, 0, c.currency),
        amountRow(tr("after"), after, 1, c.currency),
      ],
      1
    )
    return reply
  }

  if (topic === "rank" && !model) {
    if (!comparable(selected)) return refuse("incomplete")
    const ranked = selected.models
      .slice(0, 5)
      .map((m) => ({ ...m, amount: m.price!.total! }))
    const first = ranked[0]
    reply.text = tr("rank", {
      scope,
      model: label(first),
      amount: money(first.amount),
    })
    reply.model = first.label ?? undefined
    reply.chart = chart(
      tr("models", { scope }),
      ranked.map((m, i) => amountRow(label(m), m.amount, i))
    )
  } else if (topic === "drivers" && !model) {
    if (!periods.every(comparable)) return refuse("incomplete")
    const decrease =
      down.test(q) || (!change.test(q) && result.delta?.sign === "−")
    const driver = drivers(periods[0], periods[1], decrease)
    if (!driver) return { ...reply, text: tr(decrease ? "noFall" : "noRise") }
    reply.model = driver.label ?? undefined
    reply.text =
      tr(decrease ? "fall" : "rise", {
        model: label(driver),
        amount: money(driver.amount),
      }) +
      " " +
      tr("calls", { before: driver.before, after: driver.after })
    const amounts = periods.map(
      (p) => p.models.find((m) => m.label === driver.label)?.price?.total ?? "0"
    )
    reply.chart = chart(
      tr("chart", { name: label(driver) }),
      amounts.map((value, i) => amountRow(periodsNames[i], value, i)),
      1
    )
  } else {
    reply.text = tr("total", { scope, name, amount: money(total, c.currency) })
    const [before, after] = periods.map(price)
    const delta =
      before && after && periods.every((p) => p.coverage.additive)
        ? costDelta(before, after)
        : null
    if (compare && !delta) return refuse("incomplete")
    if (before?.total && after?.total && delta) {
      reply.chart = chart(
        tr("chart", { name }),
        [
          amountRow(periodsNames[0], before.total, 0),
          amountRow(periodsNames[1], after.total, 1),
        ],
        index
      )
      if (compare) {
        const { left, right } = scaledCosts(before.total, after.total)
        const diff = right > left ? right - left : left - right
        const hundredths = left && (diff * 10000n + left / 2n) / left
        const percent =
          delta.sign +
          (hundredths / 100n).toString() +
          "." +
          (hundredths % 100n).toString().padStart(2, "0") +
          "%"
        reply.text =
          tr("change", {
            name,
            before: money(before.total),
            after: money(after.total),
            delta: delta.sign + money(delta.amount),
          }) +
          " " +
          (left ? tr("changePct", { percent }) : tr("noBase"))
        if (topic === "change" && why.test(q))
          reply.text += " " + t("traceAssistant.rangeQA.noCause")
        if (topic === "drivers")
          reply.text +=
            " " +
            tr("calls", {
              before: before.coverage.billableCalls,
              after: after.coverage.billableCalls,
            })
      }
    }
  }
  if (reply.model)
    reply.followUps = [
      period === "current" ? tr("askPrevious") : tr("askTotal"),
      tr("askSavings"),
    ]
  else
    reply.followUps = window
      ? [tr("askDrivers"), tr("askRank")]
      : [tr("askCoverage"), tr("askOverallSavings")]
  return reply
}
