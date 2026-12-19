import type { ChartKind, Datum } from "./plot.ts"

export type Translate = (
  key: string,
  options?: Record<string, unknown>
) => string
export type AggregateReply = {
  topic: string
  text: string
  supported: boolean
  model?: string
  period?: "current" | "previous"
  chart?: { title: string; kind: ChartKind; rows: Datum[]; initial?: number }
  followUps?: string[]
  choices?: { label: string; question: string; reset?: boolean }[]
}

export type AggregateQuestion = {
  text: string
  context?: AggregateReply
  confirmedText?: string
}

// Parse the time-stripped question, but show what the user confirmed.
// Only the validated target window can establish that there are no matches.
export function initialAggregateTurn(
  initial: AggregateQuestion,
  currentTraceCount: number | undefined,
  t: Translate,
  answer: () => AggregateReply
) {
  if (initial.confirmedText && currentTraceCount === 0) {
    return {
      question: initial.confirmedText,
      // Keep the range-independent request, never a result or model list.
      // A different month must be evaluated against its own verified groups.
      unanswered: { text: initial.text, context: initial.context },
      reply: {
        topic: "unsupported",
        supported: false,
        text: t("traceAssistant.clarify.noMatches"),
      },
    }
  }
  return { question: initial.confirmedText ?? initial.text, reply: answer() }
}

// The database read covers only the selected and preceding equal windows.
// Never silently reinterpret an explicit calendar period as one of them.
// Check after masking any matched model ID (IDs can contain release dates).
export function outOfRange(q: string) {
  const year =
    /(?:^|[^a-z0-9])\d{4}(?![a-z0-9]|\s*(?:次|件|条|个|calls?|missing|tokens?|ms|%))/i
  const month =
    /(?:\d{1,2}|[一二三四五六七八九十]{1,3})\s*月|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may(?!\s+(?:i|we|you)\b)|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i
  const duration =
    /\d+\s*(?:min(?:ute)?s?|m|h(?:rs?|ours?)?|d(?:ays?)?|w(?:eeks?)?)\b/i
  return (
    year.test(q) ||
    month.test(q) ||
    duration.test(q) ||
    /(?:昨|今|明|前)天|昨日|今日|一昨日|(?:去|明|前|昨|来|后)年|(?:这|本|上|下|近|先|今)(?:周|个?月|季度|年|週)|(?:过去|最近|近|直近|過去)\s*[\d一二三四五六七八九十]+\s*(?:天|日|周|週|个月|小时|時間|分钟)|\d{1,2}:\d\d|\b(?:today|yesterday|tomorrow|(?:past|last|this|next|previous)\s+(?:\d+\s+)?(?:minutes?|hours?|days?|weeks?|months?|quarters?|years?))\b/i.test(
      q
    )
  )
}

// Page and full-range latency questions support P95. Leave other percentiles
// visible so a mixed request such as "P95 and P99" cannot return just P95.
export const percentileTerms = /\bp[ -]?\d|percentile|分位|パーセンタイル/i

export function normalizeP95(question: string) {
  return question.replace(
    /(?:\bp[ -]?|(?<![\d.]))95(?:th)?\s*(?:percentile|百分位|分位|パーセンタイル)|\bp[ -]?95(?!\d|\.\d)/gi,
    " latency "
  )
}

// Both views have model groups, not a distinct-model count or individual
// events. Check the requested population before using a previous turn.
export function unsupportedDimension(q: string) {
  const countModels =
    /(?:多少|几)\s*(?:种|个|款|类)?(?:不同的?)?模型(?!调用)|模型(?:总?数|种类|有多少种|有几个)|モデル(?:数|の数|は何(?:種類|個|件))|何(?:種|個|件).*モデル|\b(?:how many|number of|count of)\s+(?:(?:different|distinct|unique)\s+)?(?:models|llms)\b|\b(?:model|llm) count\b/i
  const individual =
    /哪一?次模型调用|(?:哪(?:一?[次条个笔]|些)?|每[次条个笔]|单[次条个笔]|按)(?:调用|轨迹|请求|会话)|どの(?:呼び出し|トレース|リクエスト|セッション)|(?:呼び出し|トレース|リクエスト|セッション)(?:別|ごと|あたり)|\b(?:which|what|per|each|by)\s+(?:individual |model )?(?:calls?(?! count)|traces?|requests?|sessions?|spans?)\b/i
  const calendar =
    /哪一?[天日周月]|每天|按[天日周月]|日別|何日|どの日|\b(?:days?|weeks?|months?|daily|weekly|monthly)\b/i
  const minimum =
    /最[少低安小]|最も(?:少な|安)|\b(?:least|lowest|minimum|min|fewest|cheapest)\b/i
  return (
    countModels.test(q) ||
    individual.test(q) ||
    calendar.test(q) ||
    percentileTerms.test(q) ||
    minimum.test(q)
  )
}

export const modelWords = /模型|モデル|\b(?:models?|llms?)\b/i
export const callWords = /调用|呼び出|\bcalls?\b/i
export const superlative =
  /最[多贵高大快慢长]|最も|\b(?:most|top|highest|largest|maximum|max|greatest|longest|busiest)\b/i

export function byModel(q: string) {
  return (
    modelWords.test(q) &&
    (superlative.test(q) ||
      /哪(?:个|些)模型|(?:[各每]个?|按|分)模型|排行|排名|分布|モデル別|どのモデル|大きいモデル|各モデル|\b(?:(?:which|each|by|across|per)\s+(?:models?|llms?)|rank\w*|breakdown)\b/i.test(
        q
      ))
  )
}

// Ranking relative growth requires a baseline for each model. A ranking
// by the absolute change in calls or spend cannot answer that question.
export const relativeRank =
  /百分比|百分之|增长率|变化率|变动率|增幅|降幅|增速|涨幅|増加率|変化率|増減率|伸び率|割合|[%％]|\b(?:percent(?:age)?|relative|growth rate|rate of (?:growth|change|increase|decrease))\b/i

// Match IDs literally (never as user-supplied regular expressions). Prefer
// the longest overlapping ID. Null means a target was ambiguous or absent
// from the data, undefined means the question does not name a model.
function modelMention(question: string, labels: string[]) {
  const input = question.toLowerCase()
  const matches = new Set<string>()
  const positions: number[] = []
  const idChar = /[a-z0-9_/@:+-]/
  let rest = input
  for (const id of labels.sort((a, b) => b.length - a.length)) {
    let start = rest.indexOf(id)
    while (start >= 0) {
      const end = start + id.length
      if (
        !idChar.test(rest[start - 1] ?? "") &&
        !idChar.test(rest[end] ?? "") &&
        !(rest[end] === "." && idChar.test(rest[end + 1] ?? ""))
      ) {
        matches.add(id)
        positions.push(start)
        rest = rest.slice(0, start) + " ".repeat(id.length) + rest.slice(end)
      }
      start = rest.indexOf(id, end)
    }
  }
  const residual = rest
    .replace(/["“「\x60]\s+["”」\x60]/g, " ")
    .replace(
      /\b(?:year-over-year|period-over-period|per-model|hour-by-hour|what-if|top-\d+|p-?95|un[- ]?priced|non-billable)\b/g,
      " "
    )
  if (
    matches.size > 1 ||
    // Unknown compact model IDs (letters followed by digits) should never
    // resolve to an earlier target. A known ID was already masked above.
    /\b[a-z]+\d[a-z0-9]*\b/.test(residual) ||
    /[a-z0-9][/_:@-][a-z0-9]|["“「\x60][^"”」\x60]+["”」\x60]/.test(residual)
  )
    return null
  const explicit = residual.match(
    /(?:模型|モデル|\bmodel\b)\s*[:：]?\s*([a-z][\w.]*)/i
  )?.[1]
  if (
    !matches.size &&
    explicit &&
    !/^(?:is|was|has|had|did|are|do|does|with|in|for|by|on|at|the|and|that|last|this|each|from|or|to|costs?|contribut\w*|increas\w*|chang\w*|drove|grew|spent|spend\w*|usage|tokens?|charges?|calls?|account\w*|most|p95|latency|pricing|prices?|rank\w*|breakdown|volume|comparison|trend|growth|total|usd|id|driver\w*|needs?|lacks?|missing|generated|makes?|used|uses?|saw|added|would|can|saved|lead\w*)$/.test(
      explicit
    )
  )
    return null
  const token = matches.values().next().value
  return token
    ? { token, positions: positions.sort((a, b) => b - a) }
    : undefined
}

// Resolve aliases against one authorized population. Only exact suffixes qualify.
// Reuse the literal matcher for boundaries, overlapping IDs and unknown targets.
export function resolveModel(
  question: string,
  labels: (string | null)[],
  t: Translate
) {
  const ids = [...new Set(labels.filter((s): s is string => !!s))]
  const tails = ids
    .map((id) => id.slice(id.lastIndexOf("/") + 1))
    .filter(Boolean)
  const mention = modelMention(question, [
    ...new Set([...ids, ...tails].map((id) => id.toLowerCase())),
  ])
  if (!mention) return { model: mention, masked: question }
  const { token, positions } = mention
  const key = token
  const exact = ids.filter((id) => id.toLowerCase() === key)
  const matches = exact.length
    ? exact
    : ids.filter((id) => id.toLowerCase().endsWith("/" + key))
  const replace = (value: string) =>
    positions.reduce(
      (text, start) =>
        text.slice(0, start) + value + text.slice(start + token.length),
      question
    )
  const masked = replace(" ")
  const literal = question.slice(positions[0], positions[0] + token.length)
  if (exact.includes(literal)) return { model: literal, masked }
  if (matches.length === 1) return { model: matches[0], masked }
  const clarification: AggregateReply = {
    topic: "unsupported",
    supported: false,
    text: t("traceAssistant.clarify.model", { model: token }),
    choices: matches.map((label) => ({ label, question: replace(label) })),
  }
  return { model: null, masked, clarification }
}
