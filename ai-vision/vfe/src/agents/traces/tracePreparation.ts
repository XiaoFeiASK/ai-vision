import type { QueryClient, QueryKey } from "@tanstack/react-query"
import { ApiBusinessError } from "@/lib/api"
import { parseTraceErrorRetryAfter } from "@/agents/traces/traceRetryAfter"

const MAX_TIMER_DELAY = 2_147_483_647

type TraceCapacityError = Error & {
  code?: number | string
  statusCode?: number
  data?: unknown
}

export function isTraceCapacityError(
  error: unknown
): error is TraceCapacityError {
  if (!(error instanceof Error)) return false
  const code = "code" in error ? Number(error.code) : Number.NaN
  const statusCode =
    "statusCode" in error ? Number(error.statusCode) : Number.NaN
  return code === 3036 || statusCode === 413
}

export function isTraceBusyError(error: unknown): boolean {
  if (error instanceof ApiBusinessError)
    return Number(error.code) === 3037 || error.statusCode === 429
  return (
    error instanceof Error && "statusCode" in error && error.statusCode === 429
  )
}

export function isTracePreparationError(
  error: unknown
): error is ApiBusinessError {
  return error instanceof ApiBusinessError && Number(error.code) === 3039
}

export function isTracePreparationFailed(
  error: unknown
): error is ApiBusinessError {
  return error instanceof ApiBusinessError && Number(error.code) === 3040
}

// An exact ID is inspected synchronously (3036). A prepared window reports
// the same limit as a failed job (3040). Both codes also have other causes.
export function isTraceContentInspectionLimit(error: unknown): boolean {
  if (!isTraceCapacityError(error) && !isTracePreparationFailed(error))
    return false
  const { data } = error
  return (
    data !== null &&
    typeof data === "object" &&
    "reason" in data &&
    data.reason === "content_inspection_limit"
  )
}

export function isTracePreparationRangeError(error: unknown): boolean {
  return error instanceof ApiBusinessError && Number(error.code) === 3041
}

// Check short jobs promptly, then ease off. The usual 2s server minimum
// gives 122s of scheduled waits without increasing the 15-poll request cap.
const MAX_PREPARATION_DELAY = 10_000
function preparationDelay(attempt: number, error: ApiBusinessError) {
  const minimum = parseTraceErrorRetryAfter(error)?.delayMs ?? 0
  return Math.max(
    minimum,
    2_000,
    Math.min(MAX_PREPARATION_DELAY, attempt * 2_000)
  )
}

// Create one policy per query. TanStack Query captures both callbacks for
// the fetch, counts all failures together and starts a fresh fetch at zero.
export function traceListRetryPolicy(
  queryClient: QueryClient,
  queryKey: QueryKey,
  { retryOtherErrors = true }: { retryOtherErrors?: boolean } = {}
) {
  let busyRetries = 0
  let otherRetries = 0
  const pollAttempt = (failures: number) =>
    Math.max(0, failures - busyRetries - otherRetries)

  return {
    retry(failureCount: number, error: Error) {
      if (failureCount === 0) {
        busyRetries = 0
        otherRetries = 0
      }
      if (
        isTraceCapacityError(error) ||
        isTracePreparationFailed(error) ||
        isTracePreparationRangeError(error)
      )
        return false
      if (isTracePreparationError(error)) {
        const attempt = pollAttempt(failureCount)
        return (
          attempt < 15 &&
          preparationDelay(attempt, error) <= MAX_PREPARATION_DELAY
        )
      }
      if (isTraceBusyError(error)) {
        const retryAfter = parseTraceErrorRetryAfter(error)
        if (retryAfter && retryAfter.delayMs > MAX_TIMER_DELAY) return false
        if (busyRetries) return false
        busyRetries++
        return true
      }
      if (!retryOtherErrors || failureCount > 0) return false
      otherRetries++
      return true
    },
    retryDelay(failureCount: number, error: Error) {
      if (isTracePreparationError(error))
        return preparationDelay(pollAttempt(failureCount), error)
      if (isTraceBusyError(error)) {
        const retryAfter = parseTraceErrorRetryAfter(error)
        if (retryAfter) return Math.min(retryAfter.delayMs, MAX_TIMER_DELAY)
      }
      // A retryable non-poll error always gets its first retry delay, even
      // when it follows several preparation polls.
      const configured =
        queryClient.getQueryDefaults(queryKey).retryDelay ??
        queryClient.getDefaultOptions().queries?.retryDelay
      return typeof configured === "function"
        ? configured(0, error)
        : (configured ?? 1_000)
    },
  }
}
