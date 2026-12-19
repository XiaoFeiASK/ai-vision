import {
  byModel,
  callWords,
  resolveModel,
  modelWords,
  normalizeP95,
  outOfRange,
  relativeRank,
  superlative,
  unsupportedDimension,
  type AggregateReply,
  type Translate,
} from "./aggregateTypes.ts"
import { requestedPercentiles, windowMeasures } from "./questionParts.ts"
import type { WindowAnalysis } from "./windowAnalysis.ts"

const hourly =
  /小时|时序|趋势|高峰|峰值|ピーク|時間帯|時間別|推移|hour|trend|peak/i
const increase =
  /增长|增加|上升|多了|涨|上が|増|increas|ris[ei]|rose|grew|growth|gain/i
const decrease = /降低|减少|下降|少了|跌|下が|減|decreas|drop|fall|fell|declin/i
const change =
  /变化|改变|对比|比较|相差|相比|变了|环比|差多少|変化|変わ|比べ|比較|chang|compar|differ|versus|\bvs\b/i
const why = /为什么|为何|原因|なぜ|理由|why|cause|reason/i
const pronoun =
  /它|该模型|这个模型|那个模型|そのモデル|それ|\b(?:it|its|that model|this model)\b/i
const previousWindow =
  /上(?:一|个|一个)?(?:时段|时间段|周期|阶段|期)|前(?:一|个)?时段|前期|前の期間|前回|直前|previous|prior|last (?:window|period)/i
const thisWindow =
  /当前|本期|这(?:一|个)?时段|现在|現在|今期|current|this (?:window|period)|now/i
const coverage =
  /覆盖|上报|缺失|完整[吗度]|未報告|記録|カバー|coverage|report|missing|complete/i

// Match only the populations and dimensions in the validated window pair.
// In particular, model and hour buckets do not contain trace-level outcomes.
function intent(q: string, prior: AggregateReply | undefined, named?: string) {
  const { errors, latency, tokens, volume, ambiguous } = windowMeasures(q)
  const target = !!named || (!!prior?.model && pronoun.test(q))
  const group = modelWords.test(q)
  const calls = callWords.test(q)
  const ranked = byModel(q)
  if (ranked && relativeRank.test(q)) return "limited"
  if (ambiguous) return "limited"
  if (errors || latency || tokens) {
    const allCalls = tokens && calls && !ranked
    if (superlative.test(q) || (calls && !tokens)) return "limited"
    if (target || (group && !allCalls) || hourly.test(q)) return "breakdown"
    if (errors)
      return !/率|rate|%/i.test(q) &&
        /数量|几条|多少|几次|何件|件数|エラー数|count|how many|number/i.test(q)
        ? "errorCount"
        : "errors"
    if (latency) return "latency"
    return coverage.test(q) ? "tokens" : "tokenTotal"
  }
  if (hourly.test(q))
    return target || /轨迹|トレース|trace/i.test(q) ? "breakdown" : "trend"
  if (
    ranked &&
    (calls ||
      (superlative.test(q) &&
        /使用|用得|利用|\b(?:used|called|busiest)\b/i.test(q)))
  )
    return "models"
  if (superlative.test(q) || ranked) return "limited"
  if (target) return "model"
  if (calls) return "calls"
  if (group) return "limited"
  if (volume) return "volume"
  if (!prior?.supported) return "limited"
  if (change.test(q) || increase.test(q) || decrease.test(q) || why.test(q))
    return prior.model ? "model" : prior.topic
  if (
    previousWindow.test(q) ||
    thisWindow.test(q) ||
    /多少|图表|画图|グラフ|chart|plot/i.test(q)
  )
    return prior.topic
  return "limited"
}

type Snapshot = WindowAnalysis["current"]

function fullTokens({ coverage }: Snapshot) {
  return coverage.billableCalls &&
    coverage.knownUsageCalls === coverage.billableCalls
    ? coverage.knownTokens
    : null
}

export function answerWindow(
  result: WindowAnalysis,
  question: string,
  previous: AggregateReply | undefined,
  t: Translate,
  locale: string
): AggregateReply {
  const { current, labels, questions } = result
  const tr = (key: string, values?: Record<string, unknown>) =>
    t("traceAssistant.rangeQA." + key, values)
  const suggest = (topic: string) =>
    t("traceAssistant.window.questions." + topic)
  const compare =
    change.test(question) || increase.test(question) || decrease.test(question)
  const requested = requestedPercentiles(question)
  const scope =
    (previousWindow.test(question) ||
      (requested.length && previous?.period === "previous")) &&
    !thisWindow.test(question) &&
    !compare
      ? "previous"
      : "current"
  const {
    model: named,
    masked,
    clarification,
  } = resolveModel(
    question,
    compare ? labels : [...result[scope].models.keys()],
    t
  )
  const q = normalizeP95(masked)
  const period = t("traceAssistant.period." + scope)
  const snapshot = result[scope]
  const fallback = (key: string): AggregateReply => ({
    topic: "unsupported",
    text: tr(key, { period }),
    supported: false,
    followUps: [suggest("errors"), tr("most")],
  })
  if (outOfRange(q) || /每分钟|minute|当前页|本页|this page/i.test(q))
    return fallback("scope")
  if (clarification && !requested.length) return clarification
  const perModel =
    !!named ||
    !!clarification ||
    modelWords.test(masked) ||
    (!!previous?.model &&
      !compare &&
      !/全体|全部|all traces|全トレース/i.test(masked)) ||
    pronoun.test(masked)
  if (
    requested.length &&
    (requested.some((p) => p !== "95") || perModel || !snapshot.latencyMs.count)
  ) {
    const key = perModel
      ? "modelLatency"
      : !snapshot.latencyMs.count
        ? "noSamples"
        : "missing"
    return {
      topic: "unsupported",
      supported: false,
      period: scope,
      model: named ?? previous?.model,
      text: t("traceAssistant.clarify." + key, {
        period,
        percentile: requested.map((p) => "P" + p).join(", "),
      }),
      choices: snapshot.latencyMs.count
        ? [
            {
              label: t("traceAssistant.clarify.useP95", { period }),
              question:
                scope === "previous"
                  ? "previous period P95"
                  : "current period P95",
              reset: true,
            },
          ]
        : [],
    }
  }
  if (
    unsupportedDimension(q) ||
    /工具|技能|费用|成本|价格|按用户|会话|最慢|平均|中位|成功率|输入|输出|ツール|スキル|費用|料金|入力|出力|\b(?:tools?|skills?|costs?|price|sessions?|users?|mean|average|median|slowest|success|input|output)\b/i.test(
      q
    )
  )
    return fallback("limited")
  if (named === null) return fallback("unknown")
  const topic = intent(q, previous, named)
  if (topic === "limited" || topic === "breakdown") return fallback(topic)

  const value = (n: number) =>
    n.toLocaleString(
      locale,
      n !== 0 && Math.abs(n) < 0.01
        ? { maximumSignificantDigits: 2 }
        : { maximumFractionDigits: 2 }
    )
  const signed = (n: number) => (n > 0 ? "+" : "") + value(n)
  const respond = (
    text: string,
    chart: AggregateReply["chart"],
    followUps: string[],
    model?: string
  ): AggregateReply => ({
    text: why.test(q) ? text + " " + tr("noCause") : text,
    topic,
    period: scope,
    supported: true,
    model,
    chart,
    followUps,
  })
  const pair = [result.previous, current]
  const names = [
    t("traceAssistant.period.previous"),
    t("traceAssistant.period.current"),
  ]

  if (topic === "trend") {
    if (!snapshot.trend.length) return fallback("sparse")
    const time = new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
    const date = new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
    })
    const rows = snapshot.trend.map(({ time: start, value: n }) => ({
      label:
        date.format(start) +
        " " +
        time.format(start) +
        " – " +
        time.format(start + 3600000),
      tick: time.format(start),
      value: n,
      display: t("traceAssistant.insights.calls", { n: value(n) }),
    }))
    const peak = rows.reduce(
      (best, r, i) => (r.value > rows[best].value ? i : best),
      0
    )
    return respond(
      tr("peak", {
        period,
        time: rows[peak].label,
        value: value(rows[peak].value),
      }) +
        " " +
        tr("hours"),
      {
        title: t("traceAssistant.plots.hourly"),
        rows,
        kind: "line",
        initial: peak,
      },
      [tr("most"), suggest("volume")]
    )
  }

  const moving = topic === "models" && compare
  let model = topic === "model" ? (named ?? previous?.model) : undefined
  const modelLabel = (id: string | null) =>
    id ?? t("traceAssistant.window.unknownModel")
  const chartTitle = (metric: string) =>
    t("traceAssistant.window.chart." + metric)
  if (topic === "models") {
    const ranked = labels
      .map((id) => {
        const amount = snapshot.models.get(id) ?? 0
        const delta =
          (current.models.get(id) ?? 0) - (result.previous.models.get(id) ?? 0)
        return {
          id,
          amount,
          score: !moving
            ? amount
            : increase.test(q)
              ? delta
              : decrease.test(q)
                ? -delta
                : Math.abs(delta),
        }
      })
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score)
    const first = ranked[0]
    if (!first)
      return fallback(moving && labels.length ? "noChange" : "insufficient")
    model = first.id ?? undefined
    if (!moving) {
      const rows = ranked.slice(0, 5).map(({ id, amount }, i) => ({
        label: modelLabel(id),
        tick: String(i + 1),
        value: amount,
        display: value(amount),
      }))
      return respond(
        tr("rank", {
          period,
          model: modelLabel(first.id),
          value: value(first.amount),
          share:
            value((first.amount * 100) / snapshot.coverage.billableCalls) + "%",
        }),
        rows.length > 1
          ? {
              title:
                chartTitle("models") +
                (ranked.length > rows.length
                  ? " (" + rows.length + " / " + value(ranked.length) + ")"
                  : ""),
              rows,
              kind: "column",
            }
          : undefined,
        [model ? tr("change") : suggest("volume"), suggest("tokens")],
        model
      )
    }
  }

  // Use AVA's verified rates and percentiles. Absolute counts and named
  // models come from the same snapshot, including groups beyond the top five.
  const metric = questions.find((item) => item.topic === topic)
  const forModel = moving || topic === "model"
  const numbers = pair.map((s, i) => {
    if (forModel) return s.models.get(model ?? null) ?? 0
    if (topic === "calls") return s.coverage.billableCalls
    if (topic === "errorCount") return s.errorCount
    if (topic === "tokenTotal") return fullTokens(s)
    if (metric && "previous" in metric)
      return i ? metric.current : metric.previous
    return null
  })
  const idx = scope === "current" ? 1 : 0
  const selected = numbers[idx]
  const percentage = topic === "errors" || topic === "tokens"
  const latency = topic === "latency"
  const suffix = percentage ? "%" : latency ? " ms" : ""
  const display = (n: number) => value(n) + suffix
  const { traceCount, errorCount, coverage: usage, latencyMs } = snapshot
  if (topic === "model" && (!model || !labels.includes(model)))
    return fallback("unknown")
  if (selected === null && topic !== "tokenTotal")
    return fallback("insufficient")

  let text: string
  let title: string
  const [before, now] = numbers
  if (topic === "tokens" || topic === "tokenTotal") {
    const { billableCalls, knownUsageCalls, knownTokens } = usage
    if (!billableCalls) return fallback("insufficient")
    title = topic === "tokens" ? chartTitle("tokens") : tr("tokenTotal")
    text =
      tr("tokens", {
        period,
        known: value(knownUsageCalls),
        total: value(billableCalls),
        value: value((100 * knownUsageCalls) / billableCalls) + "%",
      }) + " "
    if (knownTokens === null) text += tr("overlap")
    else if (!knownUsageCalls) text += tr("unreported")
    else if (knownUsageCalls < billableCalls)
      text += tr("partial", {
        value: value(knownTokens),
        missing: value(billableCalls - knownUsageCalls),
      })
    else text += tr("complete", { value: value(knownTokens) })
  } else if (topic === "errors" || topic === "errorCount") {
    if (!traceCount) return fallback("insufficient")
    title = topic === "errors" ? chartTitle("errors") : tr("errorCount")
    text = tr("errors", {
      period,
      value: value((errorCount * 100) / traceCount) + "%",
      errors: value(errorCount),
      total: value(traceCount),
    })
  } else if (moving && before !== null && now !== null) {
    title = chartTitle("models") + " · " + modelLabel(model ?? null)
    text = tr("driver", {
      model: modelLabel(model ?? null),
      before: value(before),
      now: value(now),
      delta: signed(now - before),
    })
  } else if (selected !== null) {
    title = model
      ? chartTitle("models") + " · " + model
      : chartTitle(topic === "calls" ? "models" : topic)
    text = tr(topic, {
      period,
      model,
      value: display(selected),
      known: value(latencyMs.count),
      total: value(traceCount),
    })
    if (latency && latencyMs.count < 20)
      text += " " + t("traceAssistant.window.small")
  } else return fallback("insufficient")
  let chart: AggregateReply["chart"]
  if (before !== null && now !== null) {
    const delta = now - before
    if (idx && !moving) {
      const change = percentage
        ? t("traceAssistant.period.points", { value: signed(delta) })
        : signed(delta) +
          suffix +
          (before ? " (" + signed((delta * 100) / before) + "%)" : "")
      text += " " + tr("compare", { before: display(before), delta: change })
    }
    chart = {
      title,
      kind: "column",
      initial: idx,
      rows: [before, now].map((n, i) => ({
        label: names[i],
        tick: names[i],
        value: n,
        display: display(n),
      })),
    }
  } else if (idx && before === null && selected !== null)
    text += " " + tr("noComparison")
  return respond(
    text,
    chart,
    [
      latency
        ? suggest("errors")
        : topic === "tokenTotal"
          ? suggest("tokens")
          : suggest("latency"),
      forModel || topic === "calls"
        ? suggest(current.trend.length ? "trend" : "volume")
        : tr("most"),
    ],
    model
  )
}
