import { useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  useQuery,
  useQueryClient,
  type FetchStatus,
  type QueryKey,
  type QueryFunctionContext,
} from "@tanstack/react-query"
import { isTraceBusyError } from "./tracePreparation"
import {
  parseTraceErrorRetryAfter,
  type TraceRetryAfter,
} from "./traceRetryAfter"

export type TraceListWindow = readonly [
  from: string,
  to: string,
  refresh: number,
]

export type TraceListRefresh = {
  requestedTick: number
  manualTick: number
  timeSelectionKey: string
  admit: () => void
}

// Retention keeps the effective request bounds and excludes only the refresh
// generation, so a failed window cannot reuse confirmed rows from another
// interval.
export function traceListSelection(queryKey: QueryKey, identity?: string) {
  const window = queryKey[queryKey.length - 1]
  const selection = Array.isArray(window)
    ? [...queryKey.slice(0, -1), window.slice(0, 2)]
    : queryKey.slice(0, -1)
  return JSON.stringify(
    identity === undefined ? selection : [selection, identity]
  )
}

// Rolling refreshes and placeholder reuse stay scoped to the selected list
// while polling advances the request window and generation.
function traceListRefreshScope(queryKey: QueryKey) {
  return JSON.stringify(queryKey.slice(0, -1))
}

export function keepTraceListPage<T>(
  queryKey: QueryKey,
  previousData: T | undefined,
  previousQueryKey: QueryKey | undefined
) {
  if (
    previousQueryKey &&
    traceListRefreshScope(queryKey) === traceListRefreshScope(previousQueryKey)
  ) {
    return previousData
  }
}

export type TraceListSnapshot<T> = {
  data: T
  selection: string
  updatedAt: number
}

export type TraceListRetention<T> = {
  selection: string
  staleData?: T
  staleUpdatedAt?: number
  retryAfter: TraceRetryAfter | null
  cooldownUntil: number | null
  isStale: boolean
  busyError: Error | null
}

export function resolveTraceListDisplay<T>({
  retention,
  data,
  isError,
}: {
  retention: TraceListRetention<T>
  data: T | undefined
  isError: boolean
}): { data: T | undefined; error: boolean } {
  if (retention.isStale) return { data: retention.staleData, error: false }
  if (retention.busyError || isError) return { data: undefined, error: true }
  return { data, error: false }
}

// Keep the last confirmed response with the full selection identity that
// produced it. A busy refresh may display it again, but a new selection can
// never inherit rows from the previous one.
export function useTraceListRetention<T>({
  queryKey,
  identity,
  data,
  dataUpdatedAt = 0,
  error,
  failureReason,
  isError,
}: {
  queryKey: QueryKey
  identity?: string
  data: T | undefined
  dataUpdatedAt?: number
  error?: Error | null
  failureReason?: Error | null
  isError: boolean
}): TraceListRetention<T> {
  const selection = traceListSelection(queryKey, identity)
  const [snapshot, setSnapshot] = useState<TraceListSnapshot<T> | null>(null)
  const [cooldown, setCooldown] = useState<{
    error: Error
    selection: string
    retryAfter: TraceRetryAfter | null
    cooldownUntil: number | null
  } | null>(null)
  const busyCandidate = isError ? (error ?? failureReason) : failureReason
  const busyError =
    busyCandidate && isTraceBusyError(busyCandidate) ? busyCandidate : null

  if (
    data !== undefined &&
    dataUpdatedAt > 0 &&
    !isError &&
    !busyError &&
    (snapshot === null ||
      (snapshot.selection === selection &&
        (snapshot.data !== data || snapshot.updatedAt !== dataUpdatedAt)) ||
      (snapshot.selection !== selection &&
        snapshot.updatedAt !== dataUpdatedAt))
  ) {
    setSnapshot({ data, selection, updatedAt: dataUpdatedAt })
  }

  if (
    busyError &&
    (cooldown?.selection !== selection || cooldown.error !== busyError)
  ) {
    const retryAfter = parseTraceErrorRetryAfter(busyError)
    setCooldown({
      error: busyError,
      selection,
      retryAfter,
      cooldownUntil: retryAfter?.retryAt ?? null,
    })
  }

  const occupied = snapshot?.selection === selection ? snapshot : undefined
  const retained = busyError && occupied ? occupied : undefined
  const activeCooldown =
    busyError &&
    cooldown?.selection === selection &&
    cooldown.error === busyError
      ? cooldown
      : null
  return {
    selection,
    staleData: retained?.data,
    staleUpdatedAt: retained?.updatedAt,
    retryAfter: activeCooldown?.retryAfter ?? null,
    cooldownUntil: activeCooldown?.cooldownUntil ?? null,
    isStale: !!retained,
    busyError,
  }
}

// Keep one observer per user selection. A newer list can arrive while its
// previews or facet options are loading. Finish the active request, then fetch
// the latest window and IDs while the successful result remains visible.
export function useTraceListDetailsQuery<T>({
  request,
  queryFn,
  ...options
}: {
  queryKey: QueryKey
  request: QueryKey
  queryFn: (context: QueryFunctionContext) => Promise<T>
  enabled: boolean
  retry?: boolean
}) {
  const { queryKey, enabled } = options
  const requestKey = JSON.stringify([queryKey, request])
  const failedAttempt = useRef<{ requestKey: string; error: unknown } | null>(
    null
  )
  const { data, error, isError, isFetching, fetchStatus, refetch } = useQuery({
    ...options,
    queryFn: async (context) => {
      try {
        const value = await queryFn(context)
        // React Query accepts or discards the batch marker with its response.
        return { requestKey, value }
      } catch (error) {
        failedAttempt.current = { requestKey, error }
        throw error
      }
    },
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  })
  const completedRequest = data?.requestKey
  useEffect(() => {
    if (!enabled || fetchStatus !== "idle" || completedRequest === requestKey)
      return
    // Leave a failed batch to the query's retry policy or the user's Retry.
    // A cancelled request reverts to the previous cached result and error.
    const failure = failedAttempt.current
    if (
      isError &&
      failure?.requestKey === requestKey &&
      failure.error === error
    )
      return
    void refetch({ cancelRefetch: false })
  }, [
    enabled,
    fetchStatus,
    completedRequest,
    requestKey,
    isError,
    error,
    refetch,
  ])
  return { data: data?.value, isError, isFetching, refetch }
}

export function useTraceListRefresh({
  refresh,
  queryKey,
  fetchStatus,
  localSort,
  selectionKey,
  error,
  failureReason,
  cooldownUntil,
  enabled,
  suspendTimer = false,
}: {
  refresh?: TraceListRefresh
  queryKey: QueryKey
  fetchStatus: FetchStatus
  localSort?: string
  selectionKey?: string
  error?: Error | null
  failureReason?: Error | null
  cooldownUntil?: number | null
  enabled: boolean
  suspendTimer?: boolean
}) {
  const queryClient = useQueryClient()
  const selection =
    selectionKey ?? JSON.stringify([traceListRefreshScope(queryKey), localSort])
  const last = useRef({
    requestedTick: refresh?.requestedTick,
    manualTick: refresh?.manualTick,
    selection,
    pendingManual: false,
  })

  // Commit an admitted window before the next user action can target a list key.
  useLayoutEffect(() => {
    if (!refresh) return
    const { requestedTick, manualTick, admit } = refresh
    const previous = last.current
    const manual = manualTick !== previous.manualTick
    const timer = requestedTick !== previous.requestedTick
    const sameSelection = selection === previous.selection
    last.current = {
      requestedTick,
      manualTick,
      selection,
      pendingManual: false,
    }

    if (!enabled || !sameSelection) return
    // Stop also supersedes any refresh queued before the stop. A new
    // explicit refresh can still admit a new window.
    const pendingManual = manual || previous.pendingManual
    const busyFailure =
      isTraceBusyError(error) ||
      isTraceBusyError(failureReason) ||
      (cooldownUntil !== null &&
        cooldownUntil !== undefined &&
        Date.now() < cooldownUntil)
    if (busyFailure) {
      // Retry the failed window itself. Admitting a new rolling window would
      // change the query under the user's Retry action.
      if (pendingManual)
        void queryClient.refetchQueries({ queryKey, exact: true })
      return
    }
    if (suspendTimer && !manual) return
    if (!timer && !pendingManual) return
    // The cache may have started a fetch since the observer rendered.
    const busy =
      fetchStatus !== "idle" ||
      queryClient.getQueryState(queryKey)?.fetchStatus !== "idle"
    if (busy) {
      // Timer ticks are covered by the active request. Keep an explicit
      // refresh queued for this selection until the request settles.
      last.current.pendingManual = pendingManual
      return
    }
    admit()
  }, [
    enabled,
    fetchStatus,
    queryClient,
    queryKey,
    refresh,
    cooldownUntil,
    error,
    failureReason,
    selection,
    suspendTimer,
  ])
}
