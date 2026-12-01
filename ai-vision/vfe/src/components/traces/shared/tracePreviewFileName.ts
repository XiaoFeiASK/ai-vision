import { hasPrivacyMarker } from "../../../labs/privacy/privacyMarkers.ts"

/** Accept a single readable filename, excluding paths, URL tokens and privacy markers. */
export function traceRecordedFileName(value: unknown): string | undefined {
  if (typeof value !== "string") return
  const name = value.trim()
  if (
    !name ||
    name === "." ||
    name === ".." ||
    /[\p{Cc}\p{Cf}/\\?#:]/u.test(value) ||
    hasPrivacyMarker(name) ||
    name.includes("[FILTERED_")
  )
    return
  return name
}

/** A display name never includes URL credentials, query parameters or fragments. */
export function tracePreviewFileName(source: string): string | undefined {
  if (!/^https?:\/\//i.test(source)) return
  try {
    const segment = new URL(source).pathname.split("/").at(-1)
    if (!segment) return
    return traceRecordedFileName(decodeURIComponent(segment))
  } catch {
    return
  }
}
