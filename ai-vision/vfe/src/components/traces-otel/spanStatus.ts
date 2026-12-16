import type { OTelSpan } from "./types"

/** Prefer the reported status object, then fall back to the flat status field. */
export function normalizedStatusCode(span: OTelSpan): string | null {
  const statusCode = span.status?.code
  const value =
    statusCode === undefined ||
    statusCode === null ||
    String(statusCode).trim() === ""
      ? span.status_code
      : statusCode
  if (value === undefined || value === null) return null
  const code = String(value).trim()
  return code === "" ? null : code.toUpperCase()
}

export function isRecognizedErrorStatusCode(
  code: string | null | undefined
): boolean {
  return code === "2" || code === "ERROR" || code === "STATUS_CODE_ERROR"
}

export function hasExplicitErrorMarker(span: OTelSpan): boolean {
  if (isRecognizedErrorStatusCode(normalizedStatusCode(span))) return true
  return (
    String(span.attributes?.["langfuse.observation.level"] ?? "")
      .trim()
      .toUpperCase() === "ERROR"
  )
}
