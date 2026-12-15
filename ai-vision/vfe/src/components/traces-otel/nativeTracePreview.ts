import { spanIO } from "./spanIO"
import type {
  NativeTraceDetailResponse,
  NativeIOSource,
  NativeSessionIOPreview,
  NativeTraceIOPreview,
  NativeTracePreviewSource,
  OTelSpan,
} from "./types"

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function exactKeys(record: Record<string, unknown>, keys: readonly string[]) {
  return (
    Object.keys(record).length === keys.length &&
    keys.every((key) => Object.hasOwn(record, key))
  )
}

function validTraceSource(value: unknown): value is NativeTracePreviewSource {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const source = value as Record<string, unknown>
  return (
    exactKeys(source, ["spanId", "rule"]) &&
    nonEmptyString(source.spanId) &&
    nonEmptyString(source.rule)
  )
}

export function validNativeIOSource(value: unknown): value is NativeIOSource {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const source = value as Record<string, unknown>
  return (
    exactKeys(source, ["traceId", "spanId", "rule"]) &&
    nonEmptyString(source.traceId) &&
    nonEmptyString(source.spanId) &&
    nonEmptyString(source.rule)
  )
}

function validPreviewText(value: unknown) {
  return (
    value === null ||
    (typeof value === "string" && Array.from(value).length <= 1024)
  )
}

function validOptionalTraceId(
  preview: Record<string, unknown>,
  field: "inputTraceId" | "outputTraceId"
) {
  return !Object.hasOwn(preview, field) || nonEmptyString(preview[field])
}

function sourceMatchesTraceId(
  source: NativeIOSource | null,
  traceId: unknown,
  hasTraceId: boolean
) {
  return source === null || !hasTraceId || source.traceId === traceId
}

function rootOutputMatches(rootSpan: OTelSpan | null, output: unknown) {
  if (!rootSpan || output === null || output === undefined) return false
  const recorded = spanIO(rootSpan.attributes ?? {}, "output")
  return (
    recorded !== undefined &&
    JSON.stringify(recorded.value) === JSON.stringify(output)
  )
}

/** Link canonical output only to a loaded source that proves ownership. */
export function resolveNativeOutputSourceSpanId({
  spans,
  rootSpan,
  semantics,
}: {
  spans: readonly Pick<OTelSpan, "span_id">[]
  rootSpan: OTelSpan | null
  semantics?: NativeTraceDetailResponse["semantics"]
}): string | undefined {
  if (!rootSpan || !semantics) return undefined
  const derived = semantics.ioSources?.output?.spanId
  if (derived)
    return semantics.output !== null &&
      semantics.output !== undefined &&
      spans.some((span) => span.span_id === derived)
      ? derived
      : undefined
  return ["available", "empty"].includes(semantics.outputState) &&
    rootOutputMatches(rootSpan, semantics.output)
    ? rootSpan.span_id
    : undefined
}

/** Missing or unrecognized contracts retain the legacy canonical IO request. */
export function getNativeTraceIOPreview(
  value: unknown
): NativeTraceIOPreview | null {
  if (!value || typeof value !== "object") return null
  const preview = value as Record<string, unknown>
  if (
    preview.version !== "native-trace-preview-v2" ||
    preview.complete !== true ||
    typeof preview.rootObservationId !== "string" ||
    !preview.rootObservationId.trim() ||
    (preview.input !== null && typeof preview.input !== "string") ||
    (preview.output !== null && typeof preview.output !== "string") ||
    !validPreviewText(preview.input) ||
    !validPreviewText(preview.output) ||
    typeof preview.inputTruncated !== "boolean" ||
    typeof preview.outputTruncated !== "boolean" ||
    (Object.hasOwn(preview, "rootSelectionReason") &&
      preview.rootSelectionReason !== "hermes_turn") ||
    !Object.hasOwn(preview, "inputSource") ||
    !Object.hasOwn(preview, "outputSource") ||
    (preview.inputSource !== null && !validTraceSource(preview.inputSource)) ||
    (preview.outputSource !== null &&
      !validTraceSource(preview.outputSource)) ||
    (preview.input === null && preview.inputSource !== null) ||
    (preview.output === null && preview.outputSource !== null)
  )
    return null
  return value as NativeTraceIOPreview
}

/** Session previews preserve explicit null/empty values and never power search. */
export function getNativeSessionIOPreview(
  value: unknown
): NativeSessionIOPreview | null {
  if (!value || typeof value !== "object") return null
  const preview = value as Record<string, unknown>
  if (
    preview.version !== "native-session-preview-v2" ||
    preview.complete !== true ||
    (preview.input !== null && typeof preview.input !== "string") ||
    (preview.output !== null && typeof preview.output !== "string") ||
    typeof preview.inputTruncated !== "boolean" ||
    typeof preview.outputTruncated !== "boolean" ||
    !Object.hasOwn(preview, "inputSource") ||
    !Object.hasOwn(preview, "outputSource") ||
    (preview.inputSource !== null &&
      !validNativeIOSource(preview.inputSource)) ||
    (preview.outputSource !== null &&
      !validNativeIOSource(preview.outputSource)) ||
    (preview.input === null && preview.inputSource !== null) ||
    (preview.output === null && preview.outputSource !== null) ||
    !validPreviewText(preview.input) ||
    !validPreviewText(preview.output) ||
    !validOptionalTraceId(preview, "inputTraceId") ||
    !validOptionalTraceId(preview, "outputTraceId") ||
    !sourceMatchesTraceId(
      preview.inputSource as NativeIOSource | null,
      preview.inputTraceId,
      Object.hasOwn(preview, "inputTraceId")
    ) ||
    !sourceMatchesTraceId(
      preview.outputSource as NativeIOSource | null,
      preview.outputTraceId,
      Object.hasOwn(preview, "outputTraceId")
    )
  )
    return null
  return value as NativeSessionIOPreview
}
