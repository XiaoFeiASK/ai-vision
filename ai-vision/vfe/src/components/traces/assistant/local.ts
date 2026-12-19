import { formatDurationMs } from "../../traces-otel/format.ts"
import { normalizeP95, percentileTerms } from "./aggregateTypes.ts"
import {
  asksForLatency,
  errorTerms,
  localTopic,
  matchesCallType,
  mediaOutcome,
  matchingRefs,
  type CallFilters,
  millisecondTerms,
  requestedCallType,
  requestedMedia,
  requestedOrder,
  requestedRefs,
  skillFailureRefs,
  statusRanking,
  type Analysis,
  type CallMetrics,
  type Scope,
  type Topic,
} from "./analysis.ts"
import { insightAnswer } from "./insights.ts"
import type { Answer } from "./answers"
import type { EvidenceRow } from "./evidence"

type Translate = (key: string, values?: Record<string, unknown>) => string

type MetricTopic = "latency" | "tokens" | "errors"

function metricAnswer(
  topic: MetricTopic,
  { summary, total, meanMs }: CallMetrics,
  t: Translate,
  callType?: ReturnType<typeof requestedCallType>
) {
  switch (topic) {
    case "latency":
      return summary.duration_count
        ? t("traceAssistant.duration", {
            measured: summary.duration_count,
            total,
            p95: formatDurationMs(summary.duration_p95_ms),
            mean: formatDurationMs(meanMs),
          })
        : t("traceAssistant.noDuration")
    case "errors":
      if (!callType && !summary.status_count)
        return t("traceAssistant.noStatus")
      return t(
        callType === "tool"
          ? "traceAssistant.toolFailures"
          : callType === "model"
            ? "traceAssistant.modelFailures"
            : "traceAssistant.failures",
        { total, measured: summary.status_count, errors: summary.error_count }
      )
    case "tokens":
      return summary.tokens_count
        ? t("traceAssistant.usage", { measured: summary.tokens_count, total })
        : t("traceAssistant.noUsage")
  }
}

function localAnswer(
  topic: Exclude<Topic, MetricTopic | "media">,
  stats: CallMetrics,
  scope: Scope,
  t: Translate
) {
  const { total, summary } = stats
  switch (topic) {
    case "sequence":
      return stats.timed
        ? t(
            scope === "session"
              ? "traceAssistant.sessionTimeline"
              : "traceAssistant.timeline",
            {
              measured: stats.timed,
              total,
              shown: stats.sequence.length,
            }
          )
        : t("traceAssistant.noTime")
    case "skills":
      return t("traceAssistant.skills", {
        matched: summary.skill_count,
        total,
      })
    case "recovery":
      return stats.recovery.length
        ? t("traceAssistant.recovery", {
            failed: stats.recovery[0],
            later: stats.recovery[1],
          })
        : t("traceAssistant.noRecovery")
    case "compare":
      return stats.okMeasured && stats.errorMeasured
        ? t("traceAssistant.comparison", {
            ok: stats.okMeasured,
            failed: stats.errorMeasured,
            okMean: formatDurationMs(stats.okMean),
            failedMean: formatDurationMs(stats.errorMean),
          })
        : t("traceAssistant.noComparison")
    case "overview":
      return [
        metricAnswer("latency", stats, t),
        metricAnswer("errors", stats, t),
      ].join("\n")
  }
}

// "Its" can refer to a call selected earlier in this question. Look for a
// subject before the pronoun, leaving "What error did it report?" as a follow-up.
function pronounTarget(question: string) {
  const pronoun =
    /它|这次调用|这一轮|这条记录|\bits?\b|\bthat (?:call|tool|model|turn|span)\b|その(?:呼び出し|ターン|ツール|モデル)|それ(?!ぞれ)/i.exec(
      question
    )
  if (!pronoun) return
  const subject = question.slice(0, pronoun.index)
  const record =
    /\b(?:tools?|models?|llms?|calls?|spans?|steps?|records?|traces?|turns?)\b|工具|模型|调用|记录|ツール|モデル|呼び出し|ターン/i.test(
      subject
    )
  const selection =
    /哪|どの|どれ|どちら|いずれ|何番目/.test(subject) ||
    (/\b(?:which|what)\b/i.test(subject) &&
      (record || /\b(?:ones?|failed|fails?)\b/i.test(subject)))
  return selection || (record && errorTerms.test(subject))
    ? "current"
    : "previous"
}

const causeTerms = /\bwhy\b|cause|原因|为什么|为何|なぜ|根因/i
const missingValue = "(?:unknown|unreported|missing)"
// Bind the value to its field, including a relative clause ("that is
// unknown") or a recorded value ("marked as unknown").
const missingFieldValue =
  "(?: (?:that )?(?:is|are|was|were|(?:has|have) been))?" +
  "(?: (?:marked|recorded|reported|shown|listed|labeled|labelled)(?: as)?| set to)? " +
  missingValue +
  "\\b"
const unknownStatus = new RegExp(
  "\\b" +
    missingValue +
    " (?:(?:call|execution) )?(?:status(?:es)?|outcomes?)\\b|" +
    "\\b(?:status(?:es)?|outcomes?)" +
    missingFieldValue +
    "|(?:执行)?状态(?:为|是)?(?:未知|不明|未上报)|(?:未知|不明|未上报)的?(?:执行)?状态" +
    "|(?:状態|ステータス)(?:が|は)?不明|不明な(?:状態|ステータス)",
  "gi"
)
const unknownFollowUp =
  /^(?:(?:(?:what|how) about|and|(?:show|list)(?: only)?|only|just)\s+)?unknown(?: (?:(?:image|audio|video|photo|media|document|pdf) )*(?:ones?|tools?(?: calls?)?|models?(?: calls?)?|calls?|spans?))?\s*[?.!]*$|^(?:(?:只看|仅看)未知|不明だけ)\s*[？?！!。]*$/i
const unrelatedUnknown = /\bunknown\b|未知|不明/i

const scopeQuantifier =
  /\b(?:all|any|every|each)\b|所有|全部|每(?:一)?(?:个|条|次|项)|すべて|全て/i
const scopeHead =
  /\b(?:calls?|tools?|models?|llms?)\b|调用|工具|模型|呼び出し|ツール|モデル/i
const scopeClauseBreak = /[,;:。！？?!，；：.\n]/
const detachedQuantifier = /\b(?:among|between|in|within|for|from)\b|其中|之中/i

const scopeReference =
  /^(?:(?:of|the)\s+)*(?:(?:those|these|them|same)\b|previously (?:shown|listed|displayed|selected)\b|这些|那些|刚才|前述|此前|上一轮|その)/i

// Resolve the quantified object, not the vocabulary of its modifiers.
// An anaphoric object ("all those calls") still refers to a selection;
// an absolute quantifier names its own cohort.
function quantifiedCallScope(question: string) {
  let absolute = false
  for (const clause of question.split(scopeClauseBreak)) {
    const quantifier = scopeQuantifier.exec(clause)
    if (!quantifier) continue
    const object = clause
      .slice(quantifier.index + quantifier[0].length)
      .trimStart()
    if (scopeReference.test(object)) return "relative"
    const head = scopeHead.exec(object)
    if (head && !detachedQuantifier.test(object.slice(0, head.index)))
      absolute = true
  }
  return absolute ? "absolute" : undefined
}

const clearOutcome =
  /\b(?:regardless of (?:the |their )?(?:execution )?(?:status|outcome)|(?:all|any) (?:status(?:es)?|outcomes?))\b|不限(?:制)?(?:执行)?状态|(?:无论|不论|不管|所有|全部)(?:执行)?状态|(?:状態|ステータス)(?:を|は)?問わず|(?:すべて|全て)の(?:状態|ステータス)/gi

const tokenField =
  "(?:(?:number|count|amount) of )?(?:(?:input|output|total) )?tokens?(?: (?:usage|counts?))?"
const unreportedTokens = new RegExp(
  "\\b" +
    missingValue +
    " (?:" +
    tokenField +
    "|usage)\\b|\\b" +
    tokenField +
    "(?: (?:value|status))?" +
    missingFieldValue +
    "|\\b(?:(?:did not|didn['’]t|does not|doesn['’]t|do not|don['’]t) report (?:any )?tokens?|no reported tokens?)\\b" +
    "|(?:未知|缺失|未上报)的?\\s*(?:令牌|Tokens?)|(?:令牌|Tokens?)\\s*(?:用量|使用量|计数|数量|数)?\\s*(?:未知|不明|缺失|未上报)" +
    "|不明なトークン|トークン(?:の?(?:使用量|数))?(?:が|は)?(?:不明|未報告)",
  "i"
)

const statusWords =
  /\b(?:status|outcome|fail\w*|pass(?:ed|es)?|succeed\w*|success\w*|error\w*|unsuccessful)\b|状态|成功|失败|报错|状態|ステータス|失敗/i
const statusClause = /[,;:，；：。！？?!—–.]\s*(?:and\s+)?|\s+and\s+/gi
const statusAfterClause =
  /^(?:did|does|was|is|are|were|has|have|what|whether)\b|^(?:它|是否|その|それ)|是否|吗$|ですか$|ましたか$/i
const statusOf =
  /^(?:what (?:was|is) (?:the )?(?:status|outcome) (?:of|for)|what (?:status|outcome) did) /i
const statusPossessive = /^what (?:was|is) (.+)['’]s (?:status|outcome)$/i
const statusLead =
  /^(?:did|does|was|is|were|are|has|have|do you know (?:if|whether)) /i
// A predicate can be a word ("succeed") or a phrase ("report an error").
// Resolve a coordinated pair before selecting a cohort.
const statusPredicate =
  "(?:(?:not )?(?:fail(?:ed|s)?|pass(?:ed|es)?|succeed(?:ed|s)?|successful|unsuccessful|(?:a )?(?:success|failure))" +
  "|(?:report(?:ed|s)?|return(?:ed|s)?|have|had|has) (?:a |an |any |no )?(?:errors?|failures?|success|(?:unknown|unreported|missing) status)" +
  "|(?:status|outcome) (?:is |was )?(?:unknown|unreported|successful|failed))"
const statusOr = "(?:\\s*,\\s*|\\s+)or\\s+"
const statusTail = new RegExp(
  "\\s+" +
    statusPredicate +
    "(?:" +
    statusOr +
    "(?:(?:did|does|was|is|has) it\\s+)?(?:" +
    statusPredicate +
    "|not))?$",
  "i"
)
const unfinishedStatusChoice = new RegExp(
  "\\b" + statusPredicate + statusOr,
  "i"
)
const multipleRankedCalls =
  /^(?:the )?(?:(?:any|all|either|neither|some) of|both)\b|\b(?:two|three|four|\d+) (?:slowest|longest)\b/i

const multipleChineseRankedCalls =
  /哪些|哪几|(?:最慢的?|(?:耗时|时长|用时)最长的?)\s*(?:[两二三四五六七八九十百几]+|[2-9]|[1-9]\d+)\s*(?:个|条|次|项)|(?:工具|模型|调用|记录)(?:和|与|以及)[^，。！？?]{0,32}(?:工具|模型|调用|记录)|(?:都|均)$/

function singleStatusSelector(selector: string) {
  return /\b(?:that|which|who|or)$/.test(selector) ||
    unfinishedStatusChoice.test(selector) ||
    multipleRankedCalls.test(selector) ||
    multipleChineseRankedCalls.test(selector)
    ? null
    : selector
}
// With a ranked subject already separated, a Chinese outcome clause
// can be a question without "吗". An unrecognized clause ending in an
// outcome is not evidence of an explicit cohort requirement.
const chineseCallSubject =
  /(?:工具|模型|调用|记录|(?:那|这)(?:一)?(?:个|条|次|项))/g
const chineseOutcomeVerb =
  "(?:成功|失败|报错)(?:与否|(?:了|的)?(?:吗|么|没有|没)?)"
const chineseOutcomeEnding = new RegExp(chineseOutcomeVerb + "$")
const chineseOutcomeRequirement =
  /状态(?:为|是)|(?:且|并且|同时)(?:为)?(?:成功|失败)|只(?:看|要)|仅(?:看|限)/
const chineseStatusProbe = new RegExp(
  "^(?:(?:它|(?:那|这)(?:一)?(?:个|条|次|项)(?:调用|工具|模型|记录)?)\\s*)?" +
    "(?:(?:真(?:的)?|到底|究竟|确实|实际(?:上)?|最后|最终|已经?|又)\\s*)?" +
    "(?:是否|有没有|是不是)?(?:执行|运行|是)?" +
    chineseOutcomeVerb +
    "$"
)

function chineseStatusClause(probe: string, hasQuestionMark: boolean) {
  if (
    !chineseOutcomeEnding.test(probe) ||
    chineseOutcomeRequirement.test(probe)
  )
    return
  return (hasQuestionMark || /(?:吗|么|与否|没有|没)$/.test(probe)) &&
    chineseStatusProbe.test(probe)
    ? true
    : null
}

const chineseConjunction =
  /而且|并且|同时|但是|且|并(?!发|行)|而(?!非|不是)|但|又|、/g
const chineseOutcomeInterrogative =
  /是否|有没有|是不是|(?:吗|么|与否|没有|没)$|^(?:它|(?:那|这)(?:一)?(?:个|条|次|项))/
const chineseRankEnding = /(?:最慢|最长|最高|最多|最大)$/

function endsChineseCondition(clause: string) {
  const subject = Array.from(clause.matchAll(chineseCallSubject)).at(-1)
  const start = subject ? subject.index + subject[0].length : 0
  const predicate = clause.slice(start).trim()
  return (
    (chineseRankEnding.test(predicate) && !!requestedOrder(predicate)) ||
    (chineseOutcomeEnding.test(predicate) &&
      !chineseOutcomeInterrogative.test(predicate))
  )
}

function chineseConjuncts(clause: string) {
  let start = 0
  const conditions: string[] = []
  for (const connector of clause.matchAll(chineseConjunction)) {
    const left = clause.slice(start, connector.index).trim()
    // After a nominal subject, 又 and 而 may instead belong to the
    // outcome's adverb (e.g. 又 / 反而), not connect two requirements.
    if (
      (connector[0] === "又" || connector[0] === "而") &&
      !endsChineseCondition(left)
    )
      continue
    conditions.push(left)
    start = connector.index + connector[0].length
  }
  conditions.push(clause.slice(start).trim())
  return conditions
}

// A declarative outcome joined to a rank criterion is a
// constraint regardless of word order. Inspect whole conjuncts; a noun
// such as "调用" inside the outcome conjunct is not a subject boundary.
function hasCoordinatedOutcomeRequirement(question: string) {
  return question.split(/[。！？?!；;\n]/).some((clause) => {
    const conditions = chineseConjuncts(clause)
    return (
      conditions.some(requestedOrder) &&
      conditions.some(
        (part) =>
          !requestedOrder(part) &&
          /成功|失败|报错/.test(part) &&
          !chineseOutcomeInterrogative.test(part)
      )
    )
  })
}

const localizedStatusTail =
  /(?:的?状态(?:如何|是什么|怎么样)|是否(?:有|未)?(?:成功|失败|报错)|(?:成功|失败|报错)(?:了)?(?:没有|吗)|(?:是)?(?:成功还是失败|失败还是成功)|(?:の?(?:状態|ステータス)(?:は|が))?(?:は|が)?(?:成功|失敗|不明)(?:しましたか|ですか|でしたか))$/

// A status predicate is answered after ranking its selector. Keep all
// qualifiers in the selector ("with unknown status", "that succeeded").
// If the two cannot be separated, refuse rather than rank a different set.
function rankedStatusSelector(question: string) {
  const trimmed = question.trim()
  const text = trimmed.replace(/[.?!。？！]+$/, "")
  const hasQuestionMark = /[?？]/.test(trimmed.slice(text.length))
  if (!requestedOrder(text) || !statusWords.test(text)) return
  const coordinatedRequirement = hasCoordinatedOutcomeRequirement(text)
  for (const boundary of text.matchAll(statusClause)) {
    const selector = text.slice(0, boundary.index)
    const probe = text.slice(boundary.index + boundary[0].length)
    if (!requestedOrder(selector) || !statusWords.test(probe)) continue
    if (statusWords.test(selector) && requestedOrder(probe)) return null
    if (statusAfterClause.test(probe))
      return /\b(?:they|these|those) (?:all|both)\b/i.test(probe)
        ? null
        : singleStatusSelector(selector)
    const chinese = chineseStatusClause(probe, hasQuestionMark)
    if (chinese === true) return singleStatusSelector(selector)
    if (chinese === null && !coordinatedRequirement) return null
  }
  // A separate outcome query above may still use a qualified winner.
  // Otherwise the outcome belongs to the cohort, not a status lookup.
  if (coordinatedRequirement) return
  const direct = statusOf.exec(text)
  if (direct)
    return singleStatusSelector(
      text.slice(direct[0].length).replace(/ report(?:ed)?$/i, "")
    )
  const possessive = statusPossessive.exec(text)
  if (possessive) return singleStatusSelector(possessive[1])
  const lead = statusLead.exec(text)
  if (lead) {
    const clause = text.slice(lead[0].length)
    const tail = statusTail.exec(clause)
    if (!tail) return null
    return singleStatusSelector(clause.slice(0, tail.index))
  }
  const tail = localizedStatusTail.exec(text)
  if (tail) return singleStatusSelector(text.slice(0, tail.index))
  const subject = Array.from(text.matchAll(chineseCallSubject)).at(-1)
  const end = subject ? subject.index + subject[0].length : 0
  const selector = text.slice(0, end)
  if (!requestedOrder(selector)) {
    // A bare ranked subject may not be separable from its status probe.
    // Do not infer an outcome filter just because the sentence ends with one.
    return chineseStatusClause(text, hasQuestionMark) === null
      ? null
      : undefined
  }
  const predicate = text.slice(end).trimStart()
  // A punctuated clause was already considered above.
  if (/^[,;:，；：。！？?!—–.]/.test(predicate)) return
  const chinese = chineseStatusClause(predicate, hasQuestionMark)
  return chinese === true ? singleStatusSelector(selector) : chinese
}

// A fresh question starts a fresh search. Only explicit refinements carry
// criteria from the preceding local answer, never from a model or a journal.
const followUp =
  /^(?:(?:what|how) about\b|and\b|(?:(?:show|list) )?(?:only|just)\b|now\b|(?:sort|order)\b|其中|这些|那|只(?:看|显示|要)|仅(?:限|看|显示)|改[为成]|换成|そのうち|では|じゃあ)|\b(?:ones?|(?:among|of) (?:those|these|them|the above)|instead)\b|呢[？?]?$|だけ|は[？?]$/i

const callRequestLead =
  /^(?:(?:(?:please|now)\s+)?(?:show|list|display|find)(?:\s+me)?\s+|(?:请(?:帮我)?|帮我)?(?:显示|列出|查看|找出))/i
const focusCallObject = /^(?:only|just)\s+|^(?:仅|只)(?:看|显示)?/i
const priorCallReference =
  /\b(?:among|of|from) (?:those|these|them|the above)\b|其中|上述|这些(?:调用|结果)|那些(?:调用|结果)|そのうち/i

type CallFilterIntent = {
  outcomeText: string
  outcomeReset: boolean
  unknownOutcome: boolean
  outcome: CallFilters["outcome"] | null
  allCalls: boolean
  requiresPrior: boolean
  unknownRefinement: boolean
  refinement: boolean
}

function callFilterIntent(
  question: string,
  topic: Topic | null
): CallFilterIntent {
  const withoutOutcomeReset = question.replace(clearOutcome, "")
  const outcomeReset = question !== withoutOutcomeReset
  const outcomeText = withoutOutcomeReset.replace(unknownStatus, "")
  const unknownOutcome = outcomeText !== withoutOutcomeReset
  const outcome = mediaOutcome(outcomeText)
  const lead = callRequestLead.exec(question)
  const object = question.slice(lead?.[0].length ?? 0).trimStart()
  const quantified = quantifiedCallScope(withoutOutcomeReset)
  const requiresPrior =
    quantified === "relative" ||
    scopeReference.test(object.replace(focusCallObject, "")) ||
    priorCallReference.test(question)
  const refersBack = requiresPrior || focusCallObject.test(object)
  const allCalls = !refersBack && quantified === "absolute"
  const unknownRefinement = unknownFollowUp.test(question.trim())
  const namedScope = withoutOutcomeReset
    .trim()
    .replace(/[.?!。？！]+$/, "")
    .trimEnd()
  // A bare reset (or a fragment left ending in the Japanese linking
  // particle) refers to the current selection, not an independently
  // specified query. The reset itself isn't a reference to history.
  const scopeOmitted =
    outcomeReset && (!namedScope || namedScope.endsWith("の"))
  // A self-contained result request starts from its own scope. A
  // quantified media request with its own outcome criteria isn't a
  // refinement merely because it starts with "What about".
  const complete =
    !refersBack &&
    ((allCalls &&
      topic === "media" &&
      (outcomeReset || unknownOutcome || outcome !== undefined)) ||
      (!!lead && scopeHead.test(withoutOutcomeReset)))
  return {
    outcomeText,
    outcomeReset,
    unknownOutcome,
    outcome,
    allCalls,
    requiresPrior,
    unknownRefinement,
    refinement:
      !complete &&
      (refersBack ||
        followUp.test(question) ||
        unknownRefinement ||
        scopeOmitted),
  }
}

function criteria(
  question: string,
  topic: Topic | null,
  type: CallFilters["type"],
  previous?: CallFilters,
  intent = callFilterIntent(question, topic)
): CallFilters | null | undefined {
  const {
    outcomeText,
    outcomeReset,
    unknownOutcome,
    outcome: requestedOutcome,
    allCalls,
    requiresPrior,
    unknownRefinement,
    refinement,
  } = intent
  if (requiresPrior && !previous) return null
  const typeReset = !type && allCalls
  const prior = refinement ? previous : undefined
  const contextualUnknown = !!prior && unknownRefinement
  if (topic === "compare" && requestedMedia(question).length) return null
  // Bare "unknown" is an outcome only in a short call-filter refinement;
  // fields such as usage or duration must not silently become statuses.
  const rest = contextualUnknown ? "" : outcomeText
  if (unrelatedUnknown.test(rest)) return null
  const result = contextualUnknown ? undefined : requestedOutcome
  const unknown = contextualUnknown || unknownOutcome
  if (
    (unknown && result !== undefined) ||
    (outcomeReset && (unknown || result))
  )
    return null
  // Do not invert a negation to failure, or confuse a successful root
  // mentioned in a separate clause with a choice of both outcomes.
  if (result === null) {
    const ambiguous =
      topic === "errors" &&
      rest
        .split(/[.,;:!?，。；：！？、]/)
        .some(
          (clause) => errorTerms.test(clause) && mediaOutcome(clause) === null
        )
    return topic === "media" || prior || ambiguous ? null : undefined
  }
  const outcome = unknown ? "unknown" : result
  // "Did the slowest image tool fail?" asks about the winner, not the
  // slowest failure. Do not silently turn a status lookup into a filter.
  const ranking = statusRanking(question)
  if (
    outcome &&
    (ranking === "latency" || ranking === "tokens") &&
    /(?:^|\band |[?.] +)(?:did|was|has|is|were|are)\b|是否|了吗|有没有|未知吗|ですか|しましたか/i.test(
      question
    )
  )
    return topic === "media" || prior ? null : undefined
  const sort =
    /\b(?:sort|order)(?:ed)? (?:those |them )?by (duration|latency|tokens?)\b/i.exec(
      question
    )
  const order = sort
    ? /^token/i.test(sort[1])
      ? "tokens"
      : "durationMs"
    : requestedOrder(question)
  const refine =
    prior &&
    (type || typeReset || outcome || outcomeReset || order) &&
    (!topic || topic === "errors" || topic === "overview" || order)
  const direct =
    (outcome === "unknown" && (!topic || order)) ||
    (outcome && topic === "overview") ||
    (!topic &&
      (typeReset ||
        outcomeReset ||
        (outcome && (type || /\bcalls?\b|调用|呼び出し/i.test(question))) ||
        (type &&
          /^(?:show|list)(?: me)?(?: all)? (?:tool|model)(?:s| calls?)?[.?]?$/i.test(
            question
          ))))
  if (topic !== "media" && !refine && !direct)
    return outcome === "unknown" ? null : undefined
  const clearTool = allCalls || (type && type !== "tool")
  return {
    type: typeReset ? null : (type ?? prior?.type ?? null),
    tool: clearTool ? undefined : prior?.tool,
    outcome: outcomeReset ? undefined : (outcome ?? prior?.outcome),
    media: topic === "media" ? requestedMedia(question) : prior?.media,
    order: order ?? prior?.order,
  }
}

export function filteredAnswer(
  question: string,
  rows: EvidenceRow[],
  filters: CallFilters,
  t: Translate
): Answer {
  const hits = matchingRefs(rows, filters)
  const { outcome, media, order } = filters
  const asksWhy = causeTerms.test(question)
  const kinds = media?.length
    ? media.map((kind) => t("traceAssistant.kinds." + kind)).join(" / ")
    : t("traceAssistant.anyMedia")
  let text = !media
    ? t("traceAssistant.filters.match", { matched: hits.length })
    : !media.length && !filters.type && !outcome && !order
      ? t("traceAssistant.media", { matched: hits.length, total: rows.length })
      : outcome
        ? t("traceAssistant.mediaOutcome", {
            matched: hits.length,
            kinds,
            status: t("traceAssistant.status." + outcome),
          })
        : t("traceAssistant.mediaMatch", { matched: hits.length, kinds })
  if (filters.type) {
    const unknown = rows.filter(
      (row) => !row.callType || row.callType === "unknown"
    ).length
    if (unknown)
      text += "\n" + t("traceAssistant.unknownCallTypes", { unknown })
  }
  if (order) text += "\n" + t("traceAssistant.filters.measured")
  if (asksWhy) text += "\n" + t("traceAssistant.causeLimit")
  return {
    question,
    topic: media ? "media" : outcome === "error" ? "errors" : null,
    text,
    selection: { filters, total: hits.length },
    refs: hits.slice(0, 5),
    supported: hits.length > 0 && !asksWhy,
  }
}

function detailText(
  question: string,
  row: EvidenceRow,
  ref: number,
  t: Translate
) {
  const duration =
    row.durationMs === null
      ? t("traceAssistant.unreported")
      : millisecondTerms.test(question)
        ? row.durationMs + "ms"
        : formatDurationMs(row.durationMs)
  return t("traceAssistant.detail", {
    ref,
    status: t("traceAssistant.status." + row.status),
    tokens: row.tokens?.toLocaleString() ?? t("traceAssistant.unreported"),
    duration,
  })
}

// Only resolve a follow-up to an unambiguous citation in this snapshot.
// Ref numbers are local positions, never a database key or a span id.
export function answerLocally({
  question,
  suggestion,
  scope,
  rows,
  stats: snapshot,
  previous,
  t,
}: {
  question: string
  suggestion?: Topic
  scope: Scope
  rows: EvidenceRow[]
  stats: Analysis
  previous?: Answer
  t: Translate
}): Answer {
  const missing = (key: string): Answer => ({
    question,
    text: t("traceAssistant." + key),
    refs: [],
    topic: null,
    supported: false,
  })
  const normalized = normalizeP95(question)
  if (percentileTerms.test(normalized)) return missing("unsupportedPercentile")
  if (!suggestion) {
    const insight = insightAnswer(normalized, scope, snapshot, t)
    if (insight) return { ...insight, question }
  }
  const topic = suggestion ?? localTopic(normalized, scope)
  const metric = topic === "latency" || topic === "tokens" || topic === "errors"
  const callType = suggestion ? null : requestedCallType(question)
  const asksWhy = causeTerms.test(question)
  if (scope !== "spans" && (topic === "media" || (topic && callType)))
    return missing(topic === "errors" ? "rootStatus" : "callScope")
  const stats = callType ? snapshot.byType[callType] : snapshot
  // The error follow-up asks "Which ones?" about the current selection.
  const prior = previous?.selection?.filters
  if (scope === "spans" && suggestion === "errors" && prior)
    return filteredAnswer(question, rows, { ...prior, outcome: "error" }, t)
  if (!suggestion) {
    const explicit = requestedRefs(question, scope)
    if (!explicit.size && topic === "skills" && errorTerms.test(question)) {
      if (scope !== "spans") return missing("callScope")
      const hits = skillFailureRefs(rows, question)
      return {
        question,
        topic: "skills",
        refs: hits.slice(0, 5),
        text:
          t("traceAssistant.skillFailures", { matched: hits.length }) +
          (asksWhy ? "\n" + t("traceAssistant.causeLimit") : ""),
        supported: hits.length > 0 && !asksWhy,
      }
    }
    const target = pronounTarget(question)
    if (!explicit.size && scope === "spans") {
      const inheritedMedia = prior?.media && followUp.test(normalized)
      const selector =
        topic === "media" || inheritedMedia
          ? rankedStatusSelector(normalized)
          : undefined
      if (
        unreportedTokens.test(normalized) &&
        (target !== "previous" || selector !== undefined)
      )
        return missing("filters.unreportedTokens")
      if (selector === null) return missing("ambiguous")
      if (selector) {
        const order = requestedOrder(selector)
        const filters = criteria(
          selector,
          localTopic(selector, scope),
          requestedCallType(selector),
          prior
        )
        if (!filters || !order) return missing("ambiguous")
        const [ref, next] = matchingRefs(rows, { ...filters, order }, 2)
        if (!ref) return missing(order === "tokens" ? "noUsage" : "noDuration")
        const row = rows[ref - 1]
        if (next && row[order] === rows[next - 1][order])
          return missing("ambiguous")
        return {
          question,
          text:
            detailText(question, row, ref, t) +
            (asksWhy ? "\n" + t("traceAssistant.causeLimit") : ""),
          topic: null,
          refs: [ref],
          supported: row.status !== "unknown" && !asksWhy,
        }
      }
      if (target !== "previous") {
        const intent = callFilterIntent(question, topic)
        if (intent.requiresPrior && !prior) return missing("ambiguous")
        const filters = criteria(question, topic, callType, prior, intent)
        if (filters === null) return missing("unsupportedMediaOutcome")
        if (filters) return filteredAnswer(question, rows, filters, t)
      }
    }
    const ranking =
      !explicit.size && metric ? statusRanking(question) : undefined
    const asksStatus = !!ranking || /状态|status|状態/i.test(question)
    if (ranking) {
      const [first, next] = stats[ranking]
      const tokens =
        ranking === "tokens" ||
        ranking === "failedTokens" ||
        ranking === "okTokens"
      if (!first && ranking !== "tokens" && ranking !== "latency")
        return missing("noRankedOutcome")
      if (!first) return missing(tokens ? "noUsage" : "noDuration")
      const field = tokens ? "tokens" : "durationMs"
      if (next && rows[first - 1][field] === rows[next - 1][field])
        return missing("ambiguous")
    }
    // A status check on the winner must never select an unrelated failure.
    const selected = ranking
      ? stats[ranking][0]
      : target === "current" && topic === "errors" && stats.errors.length === 1
        ? stats.errors[0]
        : undefined
    if (explicit.size > 1) return missing("singleRecord")
    if (
      explicit.size ||
      selected ||
      (target === "previous" &&
        (metric || asksStatus || topic === "skills" || topic === "media"))
    ) {
      if (
        !metric &&
        (topic || (!asksStatus && !/详情|情况|detail|詳細/i.test(question)))
      )
        return missing("singleRecord")
      const ref =
        explicit.values().next().value ??
        selected ??
        (previous?.refs.length === 1 ? previous.refs[0] : undefined)
      if (ref === undefined) return missing("ambiguous")
      const row = rows[ref - 1]
      if (!row) return missing("unknownRef")
      if (!matchesCallType(row, callType)) return missing("callTypeMismatch")
      const text =
        detailText(question, row, ref, t) +
        (asksWhy ? "\n" + t("traceAssistant.causeLimit") : "")
      const supported =
        topic === "latency" || (selected && asksForLatency(question))
          ? row.durationMs !== null
          : topic === "tokens"
            ? row.tokens !== null
            : topic === "errors"
              ? row.status !== "unknown"
              : true
      // Keep a single winner for status questions. A ranked outcome
      // cohort can also be expanded or refined without losing that answer.
      let selection: Answer["selection"]
      if (
        scope === "spans" &&
        ranking &&
        ranking !== "latency" &&
        ranking !== "tokens"
      ) {
        const filters: CallFilters = {
          type: callType,
          order: requestedOrder(question),
          outcome: row.status,
        }
        selection = { filters, total: matchingRefs(rows, filters).length }
      }
      return {
        question,
        text,
        topic: null,
        refs: [ref],
        selection,
        supported:
          supported && !asksWhy && (!asksStatus || row.status !== "unknown"),
      }
    }
  }
  if (!topic) return missing("unsupported")
  if (topic === "media")
    return filteredAnswer(
      question,
      rows,
      { type: null, ...prior, media: [] },
      t
    )
  const canCompare = !!stats.okMeasured && !!stats.errorMeasured
  let refs = topic === "overview" ? [] : stats[topic]
  if (topic === "compare" && !canCompare) refs = []
  let text = metric
    ? metricAnswer(topic, stats, t, callType)
    : localAnswer(topic, stats, scope, t)
  if (callType && snapshot.unknownCallTypes)
    text +=
      "\n" +
      t("traceAssistant.unknownCallTypes", {
        unknown: snapshot.unknownCallTypes,
      })
  if (asksWhy) text += "\n" + t("traceAssistant.causeLimit")
  const supported =
    topic === "overview"
      ? !!(stats.summary.duration_count || stats.summary.status_count)
      : topic === "errors"
        ? !!stats.summary.status_count
        : !!refs.length
  const selection: Answer["selection"] =
    topic === "errors" && scope === "spans" && !asksWhy
      ? {
          filters: { type: callType, outcome: "error" },
          total: stats.summary.error_count,
        }
      : undefined
  return {
    question,
    text,
    topic,
    refs,
    supported: supported && !asksWhy,
    selection,
  }
}

export function topics(rows: EvidenceRow[], scope: Scope): Topic[] {
  const available: Topic[] = []
  const failure = rows.some((r) => r.status === "error")
  if (failure) available.push("errors")
  if (scope === "session" && rows.some((r) => r.startMs !== null))
    available.push("sequence")
  if (rows.some((row) => row.durationMs !== null)) available.push("latency")
  if (rows.some((r) => r.skill)) available.push("skills")
  if (rows.some((r) => r.media?.length)) available.push("media")
  if (scope === "spans" && rows.some((r) => r.startMs !== null))
    available.push("sequence")
  if (rows.some((r) => r.tokens !== null)) available.push("tokens")
  if (
    rows.some((r) => r.status === "error" && r.durationMs !== null) &&
    rows.some((r) => r.status === "ok" && r.durationMs !== null)
  )
    available.push("compare")
  if (!failure && rows.some((r) => r.status === "ok")) available.push("errors")
  if (scope === "session" && failure && rows.some((r) => r.status === "ok"))
    available.push("recovery")
  if (available.length < 3) available.push("overview")
  return available
}
