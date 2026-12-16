import { parseTimestampNs } from "./format"
import { isReportedToolCallSpan } from "./spanFilters"
import {
  hasExplicitErrorMarker,
  isRecognizedErrorStatusCode,
  normalizedStatusCode,
} from "./spanStatus"
import type {
  NativeSessionListItem,
  NativeTraceDetailResponse,
  OTelSpan,
} from "./types"

export type RootStatus = "unset" | "ok" | "error" | "unknown"
export type TraceBadgeTone = "default" | "success" | "warning" | "error"

export type RootCompletionState =
  | "ended_unset"
  | "unfinished_unset"
  | "ok"
  | "error"
  | "ended_missing"
  | "unfinished_missing"
  | "ended_unrecognized"
  | "unfinished_unrecognized"

export interface RootCompletionEvidence {
  state: RootCompletionState
  status: RootStatus
  ended: boolean
  errorMarked: boolean
}

export type RootStatusCounts = Record<RootStatus, number>

export interface SessionRootEvidence {
  statusCounts: RootStatusCounts
  endedCounts: { ended: number; unfinished: number }
  errorMarkedCount: number
}

export type ChildToolErrorSummary =
  | { state: "verified"; count: number; spanIds: string[] }
  | { state: "unavailable" }

export interface TraceBadgeSpec {
  key: string
  tone: TraceBadgeTone
  count?: number
}

function validSpanTimestamp(value: unknown): bigint | null {
  if (typeof value !== "string" || !value.trim()) return null
  try {
    const nanos = parseTimestampNs(value.trim())
    return nanos !== null && nanos >= 0n && nanos < 1n << 64n ? nanos : null
  } catch {
    return null
  }
}

function hasValidSpanCompletion(span: OTelSpan): boolean {
  const start = validSpanTimestamp(span.start_time_unix_nano)
  const end = validSpanTimestamp(span.end_time_unix_nano)
  return start !== null && end !== null && end >= start
}

/** Root status preserves the raw OTel value and never treats UNSET as OK. */
export function rootCompletionEvidence(
  span: OTelSpan | null | undefined
): RootCompletionEvidence | null {
  if (!span) return null
  const code = normalizedStatusCode(span)
  const ended = hasValidSpanCompletion(span)
  const errorMarked = hasExplicitErrorMarker(span)

  const status: RootStatus = isRecognizedErrorStatusCode(code)
    ? "error"
    : code === "1" || code === "OK" || code === "STATUS_CODE_OK"
      ? "ok"
      : code === "0" || code === "UNSET" || code === "STATUS_CODE_UNSET"
        ? "unset"
        : "unknown"

  if (status === "error" || errorMarked)
    return { state: "error", status, ended, errorMarked: true }
  if (status === "ok") return { state: "ok", status, ended, errorMarked }
  if (status === "unset") {
    return {
      state: ended ? "ended_unset" : "unfinished_unset",
      status,
      ended,
      errorMarked,
    }
  }
  return {
    state: ended
      ? code === null
        ? "ended_missing"
        : "ended_unrecognized"
      : code === null
        ? "unfinished_missing"
        : "unfinished_unrecognized",
    status,
    ended,
    errorMarked,
  }
}

/** Presentation key and tone for a verified canonical root span. */
export function rootCompletionBadge(
  evidence: RootCompletionEvidence
): TraceBadgeSpec {
  if (evidence.state === "error") {
    return evidence.status === "error"
      ? { key: "traceLabels.rootStatusError", tone: "error" }
      : { key: "traceLabels.rootStatusErrorMarked", tone: "error" }
  }
  if (evidence.state === "ok")
    return { key: "traceLabels.rootStatusOk", tone: "success" }
  if (evidence.state === "ended_unset")
    return { key: "traceLabels.rootStatusEndedUnset", tone: "default" }
  if (evidence.state === "unfinished_unset")
    return { key: "traceLabels.rootStatusUnfinishedUnset", tone: "warning" }
  if (evidence.state === "ended_missing")
    return { key: "traceLabels.rootStatusEndedMissing", tone: "warning" }
  if (evidence.state === "unfinished_missing")
    return { key: "traceLabels.rootStatusUnfinishedMissing", tone: "warning" }
  return evidence.ended
    ? {
        key: "traceLabels.rootStatusEndedUnrecognized",
        tone: "warning",
      }
    : {
        key: "traceLabels.rootStatusUnfinishedUnrecognized",
        tone: "warning",
      }
}

/** Strict proof shared by preview snapshots and child-error aggregation. */
export function isVerifiedCompleteSpanTree(
  trace: NativeTraceDetailResponse | null | undefined,
  requestedTraceId?: string | null
): trace is NativeTraceDetailResponse {
  if (!trace?.meta || trace.meta.complete !== true) return false
  if (
    !Number.isSafeInteger(trace.meta.expectedSpanCount) ||
    trace.meta.expectedSpanCount !== trace.spans.length ||
    trace.spans.length === 0
  )
    return false
  if (requestedTraceId && trace.traceId !== requestedTraceId) return false
  const ids = new Set<string>()
  for (const span of trace.spans) {
    if (
      typeof span.span_id !== "string" ||
      !span.span_id ||
      ids.has(span.span_id) ||
      typeof span.source_row_revision !== "string" ||
      !span.source_row_revision.trim()
    )
      return false
    ids.add(span.span_id)
  }
  if (trace.semantics?.missingParentIds?.length) return false
  for (const span of trace.spans) {
    const parent = span.parent_span_id?.trim()
    if (!parent || /^0+$/.test(parent)) continue
    if (parent === span.span_id || !ids.has(parent)) return false
  }
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const spanById = new Map(trace.spans.map((span) => [span.span_id, span]))
  const hasCycle = (spanId: string): boolean => {
    if (visiting.has(spanId)) return true
    if (visited.has(spanId)) return false
    visiting.add(spanId)
    const parentId = spanById.get(spanId)?.parent_span_id?.trim()
    if (parentId && !/^0+$/.test(parentId) && hasCycle(parentId)) return true
    visiting.delete(spanId)
    visited.add(spanId)
    return false
  }
  if (trace.spans.some((span) => hasCycle(span.span_id))) return false
  return true
}

/**
 * Count explicitly marked child tool errors only from a verified complete tree.
 * Later calls, results and answers never remove an earlier recorded error.
 */
export function summarizeChildToolErrors(
  trace: NativeTraceDetailResponse | null | undefined,
  rootSpanId: string | null | undefined,
  options: {
    outline?: boolean
    loading?: boolean
    requestedTraceId?: string | null
  } = {}
): ChildToolErrorSummary {
  if (options.outline || options.loading || !rootSpanId) {
    return { state: "unavailable" }
  }
  if (!isVerifiedCompleteSpanTree(trace, options.requestedTraceId)) {
    return { state: "unavailable" }
  }
  const root = trace.spans.find((span) => span.span_id === rootSpanId)
  if (
    !root ||
    (root.parent_span_id && !/^0+$/.test(root.parent_span_id.trim()))
  ) {
    return { state: "unavailable" }
  }
  const childrenByParent = new Map<string, OTelSpan[]>()
  for (const span of trace.spans) {
    const parent = span.parent_span_id?.trim()
    if (!parent || /^0+$/.test(parent) || parent === span.span_id) continue
    const children = childrenByParent.get(parent)
    if (children) children.push(span)
    else childrenByParent.set(parent, [span])
  }
  const subtreeIds = new Set<string>([rootSpanId])
  const pending = [rootSpanId]
  while (pending.length) {
    const parent = pending.pop()!
    for (const child of childrenByParent.get(parent) ?? []) {
      if (subtreeIds.has(child.span_id)) continue
      subtreeIds.add(child.span_id)
      pending.push(child.span_id)
    }
  }
  const spanIds = trace.spans
    .filter(
      (span) =>
        span.span_id !== rootSpanId &&
        subtreeIds.has(span.span_id) &&
        isReportedToolCallSpan(span) &&
        hasExplicitErrorMarker(span)
    )
    .map((span) => span.span_id)
  return { state: "verified", count: spanIds.length, spanIds }
}

/**
 * Child errors never imply success; unverified trees never imply a zero count.
 */
export function childToolErrorBadge(
  summary: ChildToolErrorSummary,
  options: { loading?: boolean; outline?: boolean } = {}
): TraceBadgeSpec {
  if (options.loading || options.outline)
    return { key: "traceLabels.childSpansNotLoaded", tone: "default" }
  if (summary.state === "unavailable")
    return { key: "traceLabels.childToolErrorsUnavailable", tone: "default" }
  if (summary.count === 0)
    return { key: "traceLabels.childToolErrorsNone", tone: "default" }
  return {
    key: "traceLabels.childToolErrorsReported",
    tone: "error",
    count: summary.count,
  }
}

const ROOT_STATUSES: readonly RootStatus[] = ["unset", "ok", "error", "unknown"]

function isCount(value: unknown, maximum?: number): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= 0 &&
    (maximum === undefined || (value as number) <= maximum)
  )
}

/** Validate session root evidence against the unchanged raw root counts. */
export function verifiedSessionRootEvidence(
  session: NativeSessionListItem
): SessionRootEvidence | null {
  const total = session.trace_count
  const counts = session.trace_status_counts
  const statusCounts = session.root_status_counts
  const endedCounts = session.root_ended_counts
  const errorMarkedCount = session.root_error_marked_count
  if (
    !isCount(total) ||
    total < 1 ||
    !counts ||
    !statusCounts ||
    !endedCounts
  ) {
    return null
  }
  if (
    !isCount(counts.unset, total) ||
    !isCount(counts.ok, total) ||
    !isCount(counts.error, total) ||
    counts.unset + counts.ok + counts.error !== total
  )
    return null
  if (
    !ROOT_STATUSES.every((status) => isCount(statusCounts[status], total)) ||
    ROOT_STATUSES.reduce((sum, status) => sum + statusCounts[status], 0) !==
      total
  )
    return null
  if (
    !isCount(endedCounts.ended, total) ||
    !isCount(endedCounts.unfinished, total) ||
    endedCounts.ended + endedCounts.unfinished !== total ||
    !isCount(errorMarkedCount, total) ||
    errorMarkedCount < statusCounts.error
  )
    return null
  if (
    statusCounts.unset + statusCounts.unknown !== counts.unset ||
    statusCounts.ok !== counts.ok ||
    statusCounts.error !== counts.error
  )
    return null
  return { statusCounts, endedCounts, errorMarkedCount }
}

/** True only when every raw UNSET root ended without any explicit error mark. */
export function sessionRootsEndedWithoutError(
  session: NativeSessionListItem,
  evidence: SessionRootEvidence | null
): boolean {
  if (!evidence || session.session_status !== "unset") return false
  const counts = session.trace_status_counts
  if (!counts) return false
  return (
    counts.unset === session.trace_count &&
    counts.ok === 0 &&
    counts.error === 0 &&
    evidence.statusCounts.unset === session.trace_count &&
    evidence.statusCounts.ok === 0 &&
    evidence.statusCounts.error === 0 &&
    evidence.statusCounts.unknown === 0 &&
    evidence.endedCounts.ended === session.trace_count &&
    evidence.endedCounts.unfinished === 0 &&
    evidence.errorMarkedCount === 0
  )
}
