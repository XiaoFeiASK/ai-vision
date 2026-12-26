import type { TFunction } from "i18next"
import { resolveOperationKind } from "../traces/shared/traceUserInput.ts"
import {
  extractReportedSpanUsage,
  formatTokenCount,
  measurementNumber,
  type ReportedSpanUsage,
} from "./spanUsage.ts"
import type {
  NativeSessionListItem,
  NativeTraceListItem,
  NativeTraceUsageEvidence,
  OTelSpan,
} from "./types"

export type TraceUsageSummary = ReportedSpanUsage & {
  hasUsage: boolean
  knownSubtotal: number | null
  reportedCalls?: number
  modelCalls?: number
  unknownReason?: string | null
}

/** Read server evidence without summing spans or deriving a coverage denominator. */
export function getCanonicalTraceUsageSummary(
  evidence?: NativeTraceUsageEvidence
): TraceUsageSummary | null {
  const canonical = evidence?.usage
  if (!canonical) return null
  return canonicalUsageSummary(
    canonical,
    evidence.coverage?.billableCalls,
    evidence.reportedUsage?.total
  )
}

function canonicalUsageSummary(
  canonical: NonNullable<NativeTraceUsageEvidence["usage"]>,
  modelCalls: number | undefined,
  reported?: NonNullable<NativeTraceUsageEvidence["reportedUsage"]>["total"]
): TraceUsageSummary {
  const usage = {
    inputTokens: measurementNumber(canonical.input),
    outputTokens: measurementNumber(canonical.output),
    totalTokens: measurementNumber(canonical.total),
    cacheReadTokens: measurementNumber(canonical.cacheReadInput),
    cacheCreationTokens: measurementNumber(canonical.cacheWriteInput),
  }
  return {
    ...usage,
    hasUsage:
      (modelCalls ?? canonical.observationCount) !== 0 ||
      Object.values(usage).some((value) => value !== null),
    knownSubtotal:
      usage.totalTokens === null && reported && reported.reportedCalls > 0
        ? measurementNumber(reported.value)
        : null,
    reportedCalls: reported?.reportedCalls,
    modelCalls,
    unknownReason: canonical.unknownReason,
  }
}

const MODEL_OBSERVATION_KINDS = new Set(["GENERATION", "EMBEDDING"])
const NATIVE_DECISION_TYPES = new Set(["model_routing", "tool_approval"])
const SDK_MODEL_KEYS = ["langfuse.observation.model.name", "llm.model_name"]
const DECISION_MODEL_KEYS = [
  "gen_ai.request.model",
  "gen_ai.response.model",
  ...SDK_MODEL_KEYS,
  "agentic.decision.model",
]

function attrText(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

/** SDK aliases in observations.py order, after the standard model fields. */
export function resolveNativeSdkModel(attrs: Record<string, unknown>) {
  for (const key of SDK_MODEL_KEYS) {
    const model = attrText(attrs[key])
    if (model && model.toLowerCase() !== "unknown") return model
  }
  return null
}

function attrObject(rawValue: unknown): Record<string, unknown> {
  let value = rawValue
  if (typeof value === "string") {
    try {
      value = JSON.parse(value)
    } catch {
      return {}
    }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function normalizeParentSpanId(value: unknown): string | null {
  const parent = attrText(value)
  return parent && !/^0+$/.test(parent) ? parent : null
}

// Match observations.py: a policy decision or a wrapper with descendant
// totals is not a model call. A directly measured zero is still evidence.
export function resolveNativeDecisionModel(
  attrs: Record<string, unknown>,
  usage: ReportedSpanUsage,
  kind: string
): string | null {
  if (
    (kind !== "SPAN" && kind !== "DECISION") ||
    !NATIVE_DECISION_TYPES.has(attrText(attrs["agentic.decision.type"])) ||
    (usage.inputTokens === null &&
      usage.outputTokens === null &&
      usage.totalTokens === null)
  )
    return null
  for (const key of DECISION_MODEL_KEYS) {
    const model = attrText(attrs[key])
    if (model) return model
  }
  return null
}

function isLegacyModelCallSpan(
  span: OTelSpan,
  usage: ReportedSpanUsage
): boolean {
  const attrs = span.attributes ?? {}
  const sources = attrObject(attrs["aivision.normalization.sources"])
  const hasExplicitOperation = !Object.hasOwn(sources, "gen_ai.operation.name")
  const operationKind = resolveOperationKind(
    attrText(attrs["gen_ai.operation.name"]).toLowerCase()
  )
  const explicitOperationKind = hasExplicitOperation ? operationKind : undefined
  const rawKind =
    attrText(attrs["langfuse.observation.type"]) ||
    attrText(attrs["gen_ai.span.kind"]) ||
    attrText(attrs["openinference.span.kind"])
  let kind =
    explicitOperationKind ??
    (rawKind ? rawKind.toUpperCase() : (operationKind ?? "SPAN"))
  if (kind === "LLM") kind = "GENERATION"
  else if (kind === "CHAT") kind = "AGENT"

  return (
    MODEL_OBSERVATION_KINDS.has(kind) ||
    resolveNativeDecisionModel(attrs, usage, kind) !== null
  )
}

/** Aggregate legacy measurements field by field, preserving missing values and provenance. */
export function getLegacyTraceDetailUsageSummary(
  spans: OTelSpan[]
): TraceUsageSummary {
  const uniqueSpans: OTelSpan[] = []
  const spanIndexByKey = new Map<string, number>()
  const spanKey = (span: OTelSpan) =>
    span.span_id ? `${span.trace_id ?? ""}\0${span.span_id}` : ""

  for (const span of spans) {
    const key = spanKey(span)
    if (key) {
      const existing = spanIndexByKey.get(key)
      if (existing !== undefined) {
        uniqueSpans[existing] = span
        continue
      }
      spanIndexByKey.set(key, uniqueSpans.length)
    }
    uniqueSpans.push(span)
  }

  const parentKeyByKey = new Map<string, string | null>()
  for (const span of uniqueSpans) {
    const key = spanKey(span)
    if (!key) continue
    const parentId = normalizeParentSpanId(span.parent_span_id)
    parentKeyByKey.set(
      key,
      parentId ? `${span.trace_id ?? ""}\0${parentId}` : null
    )
  }

  // Model calls with no measurements still belong in the denominator; ordinary
  // spans, policy decisions, and non-model wrappers stay excluded even when
  // carrying descendant usage rollups.
  const eligible = uniqueSpans
    .map((span) => ({ span, usage: extractReportedSpanUsage(span.attributes) }))
    .filter(({ span, usage }) => isLegacyModelCallSpan(span, usage))

  const eligibleKeys = new Set(
    eligible.map(({ span }) => spanKey(span)).filter(Boolean)
  )
  let hasNestedCalls = false
  for (const { span } of eligible) {
    const key = spanKey(span)
    if (!key) continue
    const visited = new Set<string>([key])
    let parentKey = parentKeyByKey.get(key) ?? null
    while (parentKey && !visited.has(parentKey)) {
      if (eligibleKeys.has(parentKey)) {
        hasNestedCalls = true
        break
      }
      visited.add(parentKey)
      parentKey = parentKeyByKey.get(parentKey) ?? null
    }
    if (hasNestedCalls) break
  }

  const reported = eligible.map(({ usage }) => usage)
  const count = (key: keyof ReportedSpanUsage) =>
    !hasNestedCalls &&
    reported.length > 0 &&
    reported.every((usage) => usage[key] !== null)
      ? reported.reduce((total, usage) => total + usage[key]!, 0)
      : null
  const totalTokens = count("totalTokens")
  const totals = reported.flatMap((usage) =>
    usage.totalTokens === null ? [] : [usage.totalTokens]
  )
  return {
    ...legacyUsageSummary({
      totalTokens,
      inputTokens: count("inputTokens"),
      outputTokens: count("outputTokens"),
      cacheReadTokens: count("cacheReadTokens"),
      cacheCreationTokens: count("cacheCreationTokens"),
    }),
    hasUsage: reported.length > 0,
    knownSubtotal:
      totalTokens === null && totals.length > 0
        ? totals.reduce((total, value) => total + value, 0)
        : null,
    reportedCalls: totals.length,
    modelCalls: reported.length,
    unknownReason: hasNestedCalls ? "ambiguous_nested_generations" : null,
  }
}

/** Session rows can predate canonical usage. An explicit unknown in the
 * current contract takes precedence over legacy fields, including zeroes. */
export function getSessionTurnTokens(trace: NativeTraceListItem) {
  if (trace.usage)
    return getCanonicalTraceUsageSummary(trace)?.totalTokens ?? null
  return measurementNumber(
    trace.total_tokens ?? trace["attributes.gen_ai.usage.total_tokens"]
  )
}

export function getTraceListUsageSummary(
  trace: NativeTraceListItem
): TraceUsageSummary {
  const canonical = getCanonicalTraceUsageSummary(trace)
  if (canonical) return canonical

  return legacyUsageSummary({
    totalTokens: measurementNumber(
      trace["attributes.gen_ai.usage.total_tokens"]
    ),
    inputTokens: measurementNumber(
      trace["attributes.gen_ai.usage.input_tokens"]
    ),
    outputTokens: measurementNumber(
      trace["attributes.gen_ai.usage.output_tokens"]
    ),
    cacheReadTokens: null,
    cacheCreationTokens: null,
  })
}

export function getSessionListUsageSummary(
  session: NativeSessionListItem
): TraceUsageSummary {
  const { usage, coverage } = session
  if (usage) {
    return canonicalUsageSummary(
      usage,
      coverage?.billableCalls,
      coverage
        ? {
            value: coverage.knownTokens,
            reportedCalls: coverage.knownUsageCalls,
          }
        : undefined
    )
  }

  return legacyUsageSummary({
    totalTokens: measurementNumber(session.total_tokens),
    inputTokens: measurementNumber(session.input_tokens),
    outputTokens: measurementNumber(session.output_tokens),
    cacheReadTokens: null,
    cacheCreationTokens: null,
  })
}

function legacyUsageSummary(usage: ReportedSpanUsage): TraceUsageSummary {
  return {
    ...usage,
    hasUsage: Object.values(usage).some((value) => value !== null),
    knownSubtotal: null,
  }
}

function reportingCounts({ modelCalls, reportedCalls }: TraceUsageSummary) {
  return modelCalls !== undefined &&
    modelCalls > 0 &&
    reportedCalls !== undefined
    ? { count: modelCalls, reported: reportedCalls, total: modelCalls }
    : null
}

export function traceUsageNotes(usage: TraceUsageSummary, t: TFunction) {
  const reporting = reportingCounts(usage)
  const notes = reporting ? [t("nativeSpanUsage.reportedCalls", reporting)] : []
  if (usage.unknownReason === "ambiguous_nested_generations")
    notes.push(t("nativeSpanUsage.overlappingReportedUsage"))
  return notes
}

/** Compact usage for list rows and headers. Reporting is independent of completeness. */
export function compactTraceUsage(usage: TraceUsageSummary, t: TFunction) {
  const count = usage.totalTokens ?? usage.knownSubtotal
  const amount =
    count === null
      ? t("traceLabels.unknown")
      : t("nativeSpanUsage.count", { count, tokens: formatTokenCount(count) })
  const reporting = reportingCounts(usage)
  const indicators: string[] = []
  if (usage.totalTokens === null && usage.knownSubtotal !== null)
    indicators.push(t("metrics.framework.knownSubtotalLabel"))
  if (reporting && reporting.reported < reporting.total)
    indicators.push(t("nativeSpanUsage.partialCoverage", reporting))
  if (usage.unknownReason === "ambiguous_nested_generations")
    indicators.push(t("nativeSpanUsage.overlapCompact"))
  return { amount, indicators }
}

/** Expanded text for the onboarding verification report. */
export function traceUsageText(
  usage: TraceUsageSummary,
  t: TFunction,
  locale?: string
): string {
  let value = t("metrics.framework.totalUnknown")
  if (usage.totalTokens !== null) {
    value = t("traceLabels.tokenCountValue", { count: usage.totalTokens })
  } else if (usage.knownSubtotal !== null) {
    value = t("metrics.framework.knownSubtotal", {
      count: usage.knownSubtotal,
      tokens: usage.knownSubtotal.toLocaleString(locale),
    })
  }
  return [value, ...traceUsageNotes(usage, t)].join(" · ")
}
