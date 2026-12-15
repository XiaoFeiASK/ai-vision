export type TraceRetryAfter = {
  raw: string
  delayMs: number
  retryAt: number
  source: "delta-seconds" | "http-date"
}

const MAX_DATE_MS = 8_640_000_000_000_000
const HTTP_DATE_PATTERN =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/

export function parseTraceRetryAfter(
  value: string | null | undefined,
  now = Date.now()
): TraceRetryAfter | null {
  if (typeof value !== "string") return null
  const raw = value.trim()
  if (!raw) return null

  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw)
    const delayMs = seconds * 1_000
    if (
      !Number.isSafeInteger(seconds) ||
      !Number.isSafeInteger(delayMs) ||
      !Number.isFinite(now + delayMs) ||
      Math.abs(now + delayMs) > MAX_DATE_MS
    )
      return null
    return {
      raw,
      delayMs,
      retryAt: now + delayMs,
      source: "delta-seconds",
    }
  }

  if (!HTTP_DATE_PATTERN.test(raw)) return null
  const retryAt = Date.parse(raw)
  if (!Number.isFinite(retryAt) || Math.abs(retryAt) > MAX_DATE_MS) return null
  return {
    raw,
    delayMs: Math.max(0, retryAt - now),
    retryAt,
    source: "http-date",
  }
}

export function traceErrorRetryAfter(error: unknown): string | null {
  if (
    error !== null &&
    typeof error === "object" &&
    "retryAfter" in error &&
    typeof error.retryAfter === "string" &&
    error.retryAfter.trim()
  )
    return error.retryAfter
  return null
}

export function traceErrorRetryAfterObservedAt(
  error: unknown,
  fallback = Date.now()
): number {
  if (
    error !== null &&
    typeof error === "object" &&
    "retryAfterObservedAt" in error &&
    typeof error.retryAfterObservedAt === "number" &&
    Number.isFinite(error.retryAfterObservedAt)
  )
    return error.retryAfterObservedAt
  return fallback
}

export function parseTraceErrorRetryAfter(
  error: unknown,
  fallbackNow = Date.now()
): TraceRetryAfter | null {
  return parseTraceRetryAfter(
    traceErrorRetryAfter(error),
    traceErrorRetryAfterObservedAt(error, fallbackNow)
  )
}
