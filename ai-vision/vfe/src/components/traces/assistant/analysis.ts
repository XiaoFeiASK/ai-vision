import { z } from "zod"
import type { EvidenceRow } from "./evidence"
import { groupRows, type GroupKind } from "./grouping.ts"

export type { GroupKind }

export type Scope = "traces" | "spans" | "session"
export const assistantTopics = [
  "latency",
  "errors",
  "tokens",
  "sequence",
  "overview",
  "skills",
  "media",
  "compare",
  "recovery",
] as const
export type Topic = (typeof assistantTopics)[number]

// Only this application-owned query runs in AVA. Neither the model nor the
// question supplies code. References are local, one-based positions. Spans
// already follow nanosecond order, so keep their sequence through filtering.
const QUERY = `
const measured = stat.sortBy(data.filter(r => r.durationMs !== null), 'durationMs', 'desc');
const usage = stat.sortBy(data.filter(r => r.tokens !== null), 'tokens', 'desc');
const percentile = (sorted, p) =>
  sorted.length ? sorted[sorted.length - Math.ceil(sorted.length * p)].durationMs : null;
const references = rows => rows.slice(0, 5).map(r => r.ref);
// Reuse the full sorted lists. Limit citations only after selecting the population.
const metrics = (calls, durations, counts) => {
  const failed = calls.filter(r => r.status === 'error');
  const timed = calls.filter(r => r.startMs !== null);
  const skills = calls.filter(r => r.skill);
  const media = calls.filter(r => r.media);
  const okTimed = durations.filter(r => r.status === 'ok');
  const errorTimed = durations.filter(r => r.status === 'error');
  const firstError = timed.find(r => r.status === 'error');
  const laterOk = firstError && timed.find(r => r.status === 'ok' && r.startMs > firstError.startMs);
  return {
    total: calls.length,
    summary: {
      duration_p95_ms: percentile(durations, 0.95),
      duration_count: durations.length,
      error_count: failed.length,
      status_count: calls.filter(r => r.status !== null).length,
      skill_count: skills.length,
      media_count: media.length,
      tokens_count: counts.length
    },
    meanMs: durations.length ? stat.avg(durations, 'durationMs') : null,
    latency: references(durations),
    tokens: references(counts),
    okLatency: references(okTimed),
    okTokens: references(counts.filter(r => r.status === 'ok')),
    failedLatency: references(errorTimed),
    failedTokens: references(counts.filter(r => r.status === 'error')),
    errors: references(failed),
    sequence: references(timed),
    skills: references(skills),
    media: references(media),
    recovery: laterOk ? [firstError.ref, laterOk.ref] : [],
    compare: errorTimed.slice(0, 2).concat(okTimed.slice(0, 2)).map(r => r.ref),
    okMeasured: okTimed.length,
    errorMeasured: errorTimed.length,
    okMean: okTimed.length ? stat.avg(okTimed, 'durationMs') : null,
    errorMean: errorTimed.length ? stat.avg(errorTimed, 'durationMs') : null,
    timed: timed.length
  };
};
const forType = matches => {
  return metrics(data.filter(matches), measured.filter(matches), usage.filter(matches));
};
// Memberships can overlap (e.g. an MCP tool with both audio and images).
// Partition each sorted list once instead of scanning all rows per group.
const partition = rows => {
  const groups = [];
  for (const row of rows) {
    for (const id of row.memberships) (groups[id] ??= []).push(row);
  }
  return groups;
};
const byDuration = partition(measured);
const byTokens = partition(usage);
const groups = partition(data).map((calls, id) => {
  const durations = byDuration[id] ?? [];
  const counts = byTokens[id] ?? [];
  const failed = calls.filter(r => r.status === 'error');
  return {
    total: calls.length,
    measured: durations.length,
    p50Ms: percentile(durations, 0.50),
    p95Ms: percentile(durations, 0.95),
    knownStatus: calls.filter(r => r.status !== null).length,
    errors: failed.length,
    knownTokens: counts.length,
    tokenSum: counts.length ? stat.sum(counts, 'tokens') : null,
    errorRefs: references(failed),
    latencyRefs: references(durations),
    tokenRefs: references(counts),
    refs: references(calls)
  };
});
const result = [{
  ...metrics(data, measured, usage),
  p50Ms: percentile(measured, 0.50),
  byType: {
    tool: forType(r => r.callType === 'tool'),
    model: forType(r => r.callType === 'model'),
    both: forType(r => r.callType === 'tool' || r.callType === 'model')
  },
  unknownCallTypes: data.filter(r => r.callType === 'unknown').length
}, ...groups];`

const count = z.number().int().nonnegative()
const refs = z.array(z.number().int().positive()).max(5)
const metrics = z.object({
  total: count,
  summary: z.object({
    duration_p95_ms: z.number().nonnegative().nullable(),
    duration_count: count,
    error_count: count,
    status_count: count,
    tokens_count: count,
    skill_count: count,
    media_count: count,
  }),
  meanMs: z.number().nonnegative().nullable(),
  latency: refs,
  tokens: refs,
  okLatency: refs,
  okTokens: refs,
  failedLatency: refs,
  failedTokens: refs,
  errors: refs,
  sequence: refs,
  skills: refs,
  media: refs,
  compare: refs,
  recovery: refs,
  okMeasured: count,
  errorMeasured: count,
  okMean: z.number().nonnegative().nullable(),
  errorMean: z.number().nonnegative().nullable(),
  timed: count,
})
const results = metrics.extend({
  p50Ms: z.number().nonnegative().nullable(),
  byType: z.object({ tool: metrics, model: metrics, both: metrics }),
  unknownCallTypes: count,
})

const groupMetrics = z.object({
  total: count,
  measured: count,
  p50Ms: z.number().nonnegative().nullable(),
  p95Ms: z.number().nonnegative().nullable(),
  knownStatus: count,
  errors: count,
  knownTokens: count,
  tokenSum: z.number().nonnegative().nullable(),
  errorRefs: refs,
  latencyRefs: refs,
  tokenRefs: refs,
  refs,
})

export type GroupStats = z.infer<typeof groupMetrics> & {
  kind: GroupKind
  label: string
}
export type Analysis = Awaited<ReturnType<typeof analyze>>
export type CallMetrics = z.infer<typeof metrics>

export async function analyze(rows: EvidenceRow[], signal: AbortSignal) {
  const { AVA } = await import("@antv/ava/browser")
  signal.throwIfAborted()
  const ava = new AVA({
    // AVA requires an LLM config even for direct queries. This path never
    // performs inference or receives model credentials.
    llm: { model: "local" },
    engine: { type: "javascript" },
  })
  try {
    const { data, labels, overlap } = groupRows(rows)
    await ava.source({ type: "json", options: { data } })
    const profile = await ava
      .profile({ metrics: ["null_count", "max"] }, undefined, signal)
      .catch(() => {
        // Profiling is optional. The fixed query still measures coverage.
        signal.throwIfAborted()
        return undefined
      })
    // Return one bounded row per group. AVA's default 200 rows would silently
    // omit late groups, and one nested field would hit its 1 MiB field limit.
    const response = await ava.query(
      QUERY,
      {
        maxRows: labels.length + 1,
        maxResultBytes: 8192 + labels.length * 1024,
      },
      signal
    )
    signal.throwIfAborted()
    if (response.truncated || response.data.length !== labels.length + 1)
      throw new Error("Incomplete AVA group analysis")
    const { p50Ms, ...stats } = results.parse(response.data[0])
    const groups: GroupStats[] = labels.map((label, index) => {
      const group = groupMetrics.parse(response.data[index + 1])
      if (overlap[index]) group.tokenSum = null
      return { ...label, ...group }
    })
    const field = (name: string, metric: string) => {
      const value = profile?.models[0]?.columns.find((c) => c.name === name)
        ?.metrics[metric]
      return typeof value === "number" ? value : undefined
    }
    const { summary, total } = stats
    return {
      ...stats,
      groups,
      profile: {
        missingDuration:
          field("durationMs", "null_count") ?? total - summary.duration_count,
        missingTokens:
          field("tokens", "null_count") ?? total - summary.tokens_count,
        missingStatus:
          field("status", "null_count") ?? total - summary.status_count,
        p50Ms,
        maxMs:
          field("durationMs", "max") ??
          rows[stats.latency[0] - 1]?.durationMs ??
          null,
      },
    }
  } finally {
    await ava.dispose()
  }
}

const mediaPatterns = {
  image: /image|photo|图片|图像|照片|画像|写真/i,
  audio: /audio|音频|语音|音声/i,
  video: /video|视频|動画/i,
  document: /document|pdf|文档|文書/i,
}

export function requestedMedia(question: string) {
  return (Object.keys(mediaPatterns) as (keyof typeof mediaPatterns)[]).filter(
    (kind) => mediaPatterns[kind].test(question)
  )
}

export function requestedCallType(question: string) {
  const tool = /\btools?\b|工具|ツール/i.test(question)
  const model = /\b(?:llms?|models?)\b|模型|モデル/i.test(question)
  if (tool && model) return "both"
  return tool ? "tool" : model ? "model" : null
}

export function matchesCallType(
  row: EvidenceRow,
  type: ReturnType<typeof requestedCallType>
) {
  if (type === "both")
    return row.callType === "tool" || row.callType === "model"
  return !type || row.callType === type
}

// Numbered turns refer to session order. Bracketed citations work in every scope.
export function requestedRefs(question: string, scope: Scope = "session") {
  const pattern =
    scope === "session"
      ? /\[(\d+)\]|第\s*(\d+)\s*轮|\bturn\s*#?(\d+)|(\d+)\s*ターン目/gi
      : /\[(\d+)\]/g
  return new Set(
    Array.from(question.matchAll(pattern), (match) =>
      Number(match[1] ?? match[2] ?? match[3] ?? match[4])
    )
  )
}

export const errorTerms =
  /error|fail|exception|\bunsuccessful\b|错误|异常|失败|出错|报错|失敗|エラー|例外/i
const successTerms = /\b(?:succeed\w*|success\w*)\b|成功|正常/i
const tokenTerms = /tokens?|令牌|トークン/i
export const millisecondTerms = /\b(?:milliseconds?|msecs?|ms)\b|毫秒|ミリ秒/i

export function asksForLatency(question: string) {
  return (
    millisecondTerms.test(question) ||
    /slow|longest|latency|duration|time taken|how long|p95|慢|耗时|时长|延迟|用时|遅|最長|レイテンシ|所要時間/i.test(
      question
    )
  )
}

// A successful root can be context for a failed child lookup. Require a
// comparison between the two outcomes before computing their mean latency.
export function asksForComparison(question: string) {
  const bothOutcomes = (text: string) =>
    successTerms.test(text) && errorTerms.test(text)
  if (
    /\b(?:compar\w+|vs|versus|differ\w*|slower|faster|longer|shorter)\b|对比|比较|相比|相较|更[快慢长短]|相差|差异|差距|比較|比べ|違い|どちら|方が/i.test(
      question
    )
  )
    return bothOutcomes(question)
  // An implicit comparison like "mean latency of successes and failures"
  // names both cohorts together, not in separate statements.
  return (
    /\b(?:average|mean)\b|平均/i.test(question) &&
    asksForLatency(question) &&
    question.split(/[.,;:!?，。；：！？、]/).some(bothOutcomes)
  )
}

export function requestedOrder(question: string) {
  const latency =
    /\b(?:slowest|longest|(?:highest|max(?:imum)?) (?:latency|duration))\b|最慢|(?:耗时|时长|用时)最长|延迟最高|最も遅|一番遅|最長/i.test(
      question
    )
  const tokens =
    tokenTerms.test(question) &&
    /\b(?:most|highest|max(?:imum)?|largest)\b|最多|最高|最も多|一番多|最大/i.test(
      question
    )
  if (tokens) return "tokens"
  if (latency) return "durationMs"
}

// Asking about the status of the top call is different from ranking
// an outcome cohort. Both use the same measured, type-filtered AVA order.
export function statusRanking(question: string) {
  if (
    !errorTerms.test(question) &&
    !successTerms.test(question) &&
    !/\bstatus\b|状态|状態/i.test(question)
  )
    return
  const order = requestedOrder(question)
  if (!order) return
  const tokens = order === "tokens"
  const failuresOnly =
    /\b(?:failed|failing|unsuccessful)\s+(?:tools?|models?|llms?|calls?|spans?|records?|traces?|turns?)\b|\b(?:that|which) failed\b|(?:失败|出错|报错)的|失敗した(?:ツール|モデル|呼び出し)/i.test(
      question
    )
  const successesOnly =
    /\bsuccessful\s+(?:tools?|models?|llms?|calls?|spans?|records?|traces?|turns?)\b|\b(?:that|which) succeeded\b|(?:成功|正常)(?:执行|完成|返回)?的?(?:工具|模型|调用|记录|轨迹)|(?:成功した|正常な)(?:ツール|モデル|呼び出し)/i.test(
      question
    )
  if (failuresOnly) return tokens ? "failedTokens" : "failedLatency"
  if (successesOnly) return tokens ? "okTokens" : "okLatency"
  return tokens ? "tokens" : "latency"
}

// A negated outcome cannot safely be inverted because status can be unknown.
const negatedFilter =
  /\b(?:not|never|no|without|except|excluding|non)\b|n['’]t\b|(?:error|failure)[- ]free\b|(?<!有)没|未|无|不|非|排除|以外|ない|なし|なく|なかった|ません|せず/i

export function mediaOutcome(question: string) {
  if (negatedFilter.test(question)) return null
  const success = successTerms.test(question)
  if (errorTerms.test(question)) return success ? null : "error"
  if (success) return "ok"
}

export type CallFilters = {
  type: ReturnType<typeof requestedCallType>
  tool?: string
  outcome?: EvidenceRow["status"]
  // Undefined includes calls without attachments; [] requires any attachment.
  media?: ReturnType<typeof requestedMedia>
  order?: "durationMs" | "tokens"
}

// Keep the original, one-based reference through filtering and ranking.
// A call carrying several matching media types is still one citation.
export function matchingRefs(
  rows: EvidenceRow[],
  { type, tool, outcome, media, order }: CallFilters,
  limit = Infinity
) {
  const refs: number[] = []
  if (limit <= 0) return refs
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (!matchesCallType(row, type)) continue
    if (tool && row.tool !== tool) continue
    if (outcome && row.status !== outcome) continue
    if (
      media &&
      !row.media?.some((kind) => !media.length || media.includes(kind))
    )
      continue
    if (order && row[order] === null) continue
    refs.push(i + 1)
    if (!order && refs.length >= limit) break
  }
  if (order) {
    refs.sort((a, b) => rows[b - 1][order]! - rows[a - 1][order]!)
    if (refs.length > limit) return refs.slice(0, limit)
  }
  return refs
}

export function skillFailureRefs(rows: EvidenceRow[], question: string) {
  const reads = /skill\.md|\bread(?:s|ing)?\b|读取|読み取|読み込/i.test(
    question
  )
  const type = requestedCallType(question)
  return rows.flatMap((row, i) =>
    matchesCallType(row, type) &&
    row.status === "error" &&
    (row.failedSkillRead || (!reads && row.skill))
      ? [i + 1]
      : []
  )
}

export function localTopic(question: string, scope: Scope): Topic | null {
  if (
    scope === "session" &&
    /重试|恢复|失败.{0,6}(后|下)|retry|retried|after (the )?(error|fail)|recover|失敗後|再試行/i.test(
      question
    )
  )
    return "recovery"
  if (asksForComparison(question)) return "compare"
  if (/skill|技能|スキル/i.test(question)) return "skills"
  if (
    requestedMedia(question).length ||
    /\bmedia\b|attachment|多媒体|附件|添付|メディア/i.test(question)
  )
    return "media"
  if (errorTerms.test(question)) return "errors"
  if (tokenTerms.test(question)) return "tokens"
  if (asksForLatency(question)) return "latency"
  if (
    scope !== "traces" &&
    /order|sequence|trajectory|steps|timeline|顺序|步骤|过程|先后|时间线|轮次|流れ|順|経路/i.test(
      question
    )
  )
    return "sequence"
  if (
    /summary|summarize|overview|how many (calls|turns|traces|spans)|概览|总结|汇总|概况|多少(条|次|个|轮)|概要|要約/i.test(
      question
    )
  )
    return "overview"
  return null
}

export const MODEL_ROW_LIMIT = 100

/** Prefer extremes, failures and both ends of a long trajectory. Keep the
 * original reference numbers and order, even when some rows are omitted. */
export function modelRows(
  rows: EvidenceRow[],
  analysis: Analysis,
  question = "",
  previousRefs: number[] = [],
  scope?: Scope,
  standalone = true
) {
  const refs = new Map(rows.map((row, i) => [row.id, i + 1]))
  const priority = new Set([
    ...analysis.latency,
    ...analysis.tokens,
    ...analysis.errors,
    ...analysis.sequence,
    ...analysis.skills,
    ...analysis.media,
    ...analysis.compare,
    ...analysis.recovery,
    rows.length,
  ])
  if (rows.length > MODEL_ROW_LIMIT) {
    const type = requestedCallType(question)
    if (/skill|技能|スキル/i.test(question) && errorTerms.test(question)) {
      for (const ref of skillFailureRefs(rows, question).slice(0, 5))
        priority.add(ref)
    }
    const ranking = statusRanking(question)
    if (ranking) {
      const ranked = type ? analysis.byType[type] : analysis
      for (const ref of ranked[ranking]) priority.add(ref)
    }
    // Reserve each requested kind independently: five early images must not
    // exhaust the budget for the only audio clip in a later branch.
    const topic = localTopic(question, scope ?? "spans")
    const kinds = requestedMedia(question)
    const outcome = mediaOutcome(question)
    for (const kind of kinds) {
      for (const ref of matchingRefs(
        rows,
        { type, media: [kind], outcome: outcome ?? undefined },
        5
      ))
        priority.add(ref)
    }
    if (!kinds.length && topic === "media" && outcome) {
      for (const ref of matchingRefs(rows, { type, media: [], outcome }, 5))
        priority.add(ref)
    }
    if (type) {
      // A busy model must not crowd the only failed tool out of a mixed request.
      const groups =
        type === "both"
          ? [analysis.byType.tool, analysis.byType.model]
          : [analysis.byType[type]]
      for (const group of groups) {
        for (const ref of group.errors) priority.add(ref)
        if (topic && topic !== "overview") {
          for (const ref of group[topic]) priority.add(ref)
        }
      }
    }
    const p95 = analysis.summary.duration_p95_ms
    if (p95 !== null) {
      const index = rows.findIndex((row) => row.durationMs === p95)
      if (index >= 0) priority.add(index + 1)
    }
    const anchors = new Set<number>()
    // Reserve references named by the user, even late in a long conversation.
    for (const ref of requestedRefs(question, scope)) {
      if (ref > 0 && ref <= rows.length) {
        priority.add(ref)
        anchors.add(ref)
      }
      if (priority.size >= MODEL_ROW_LIMIT) break
    }
    // A follow-up may refer to a turn outside the initial sample.
    for (const ref of previousRefs) {
      if (priority.size >= MODEL_ROW_LIMIT) break
      if (rows[ref - 1]) {
        priority.add(ref)
        anchors.add(ref)
      }
    }
    // Retain actual neighbors of cited turns before filling the sample. Never
    // infer adjacency from the order of a sparse model response.
    if (scope === "session") {
      for (const ref of anchors) {
        for (const neighbor of [ref + 1, ref - 1]) {
          if (priority.size >= MODEL_ROW_LIMIT) break
          if (rows[neighbor - 1]) priority.add(neighbor)
        }
      }
    }
    // Keep the parent branch of sparse late evidence whenever space permits.
    for (const ref of priority) {
      if (priority.size >= MODEL_ROW_LIMIT) break
      const parent = rows[ref - 1]?.parentId
      if (parent && refs.has(parent)) priority.add(refs.get(parent)!)
    }
    for (let i = 0; i < rows.length && priority.size < MODEL_ROW_LIMIT; i++) {
      if (rows[i].status === "error") priority.add(i + 1)
    }
    for (let i = 1; priority.size < MODEL_ROW_LIMIT; i++) priority.add(i)
  }
  const bounded = (text: string) =>
    Array.from(text.slice(0, 240)).slice(0, 120).join("")
  const checkOverlap =
    standalone &&
    scope === "spans" &&
    rows.length <= MODEL_ROW_LIMIT &&
    tokenTerms.test(question) &&
    analysis.byType.model.summary.tokens_count > 1 &&
    rows.every(({ tokens }) => tokens === null || Number.isSafeInteger(tokens))
  return rows.flatMap((row, i) => {
    if (rows.length > MODEL_ROW_LIMIT && !priority.has(i + 1)) return []
    // Langfuse can retain a display parent even when two fallback links
    // disagree. Only the token snapshot needs to omit that uncertain edge.
    const parentRef = row.parentId ? (refs.get(row.parentId) ?? null) : null
    const parentMissing =
      checkOverlap &&
      (row.parentMissing || (row.parentId && parentRef === null))
    return [
      {
        ref: i + 1,
        name: bounded(row.name),
        parent_ref: parentMissing ? null : parentRef,
        ...(parentMissing ? { parent_missing: true } : {}),
        status: row.status,
        ...(row.callType ? { call_type: row.callType } : {}),
        duration_ms: row.durationMs,
        tokens: row.tokens,
        model: row.model ? bounded(row.model) : null,
        start_ms: row.startMs,
        ...(row.skill?.trim() ? { skill: bounded(row.skill.trim()) } : {}),
        ...(row.media?.length ? { media: row.media } : {}),
      },
    ]
  })
}
