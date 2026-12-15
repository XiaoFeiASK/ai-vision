import { isErrorSpan } from "@/labs/mcp/mcpDisplay"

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

export function hasExplicitErrorMarker(span: OTelSpan): boolean {
  if (isErrorSpan(span)) return true
  const code = normalizedStatusCode(span)
  if (code === "2" || (code !== null && code.endsWith("ERROR"))) return true
  return (
    String(span.attributes?.["langfuse.observation.level"] ?? "")
      .trim()
      .toUpperCase() === "ERROR"
  )
}
