import {
  TraceAssistant,
  TraceAssistantButton,
  TraceListWorkspace,
} from "@/components/traces/assistant/TraceAssistant"
import { TRACE_COLUMN_LABEL_KEYS } from "@/components/traces/shared/labels"
import { TraceDisplaySwitch } from "@/components/traces/shared/TraceDisplaySwitch"
import { TracePagination } from "@/agents/traces/TracePagination"
import { setAgentProductInSearch } from "@/agents/lib/agentDashboardRoute"
import { useState, useMemo, useEffect, useRef, useCallback, useId } from "react"
import type { ReactElement, ReactNode } from "react"
import { useLocation, useNavigate, useSearchParams } from "react-router-dom"
import {
  CancelledError,
  useQuery,
  useQueryClient,
  type FetchStatus,
} from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ExternalLink,
  GitCompareArrows,
  Info,
  LoaderCircle,
  OctagonAlert,
  SearchX,
  Play,
  X,
} from "lucide-react"

import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Button } from "@/components/ui/button"
import { useUser } from "@/contexts/UserContext"
import { TraceDiagnosisDialog } from "@/components/diagnose/TraceDiagnosisDialog"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { PageBreadcrumb } from "@/components/layout/PageBreadcrumb"
import { ApiBusinessError } from "@/lib/api"
import { SessionStatusLabel } from "@/components/traces-otel/SessionStatusLabel"
import { cn } from "@/lib/utils"

import {
  fetchNativeTraceList,
  fetchNativeTraceMetrics,
  fetchNativeTraceFacets,
  fetchNativeTraceIOBatch,
  fetchNativeSessionList,
  fetchNativeSessionIOBatch,
  type NativeTraceSourceSystem,
} from "@/components/traces-otel/api"
import type {
  NativeIOItem,
  NativeIOSource,
  NativeTraceListItem,
  NativeSessionListItem,
  NativeTraceListResponse,
  NativeTraceContentMatch,
} from "@/components/traces-otel/types"
import {
  getSessionListUsageSummary,
  getTraceListUsageSummary,
} from "@/components/traces-otel/traceUsage"
import { CompactTraceUsage } from "@/components/traces-otel/CompactTraceUsage"
import { TraceBadge } from "@/components/traces-otel/shared/TraceBadge"
import { TRACE_LIST_FIELDS } from "@/components/traces-otel/types"
import {
  getNativeTraceIOPreview,
  getNativeSessionIOPreview,
  validNativeIOSource,
} from "@/components/traces-otel/nativeTracePreview"
import {
  formatNanoTimestamp,
  formatNanoDuration,
  formatWholeSecondNanoDuration,
  extractMessageContent,
  isVisibleTraceTag,
  parseTags,
  isGenericAgentEntry,
} from "@/components/traces-otel/format"
import { NativeTraceDetail } from "@/components/traces-otel/NativeTraceDetail"
import { NativeSessionDetailPanel } from "@/components/traces-otel/NativeSessionDetailPanel"
import type { TracePageContext } from "@/agents/types/trace"
import type { TraceSearchValue } from "@/agents/types/trace"
import {
  TraceSearchBar,
  type TraceSearchBarHandle,
} from "@/agents/traces/TraceSearchBar"
import { TraceRowDensityToggle } from "@/pages/traces-lf/TraceRowDensityToggle"
import type { TraceRowDensity } from "@/pages/traces-lf/TraceRowDensityToggle"

type TraceViewMode = "trace" | "session"
type SortField = "timestamp" | "total_tokens" | "duration_ms"
type SortOrder = "asc" | "desc"
type ContentSearchErrorKind = "configuration" | "request"

const TRACE_TEXT_SEARCH_NOT_CONFIGURED_CODE = 3034

interface NativeListIO {
  input: string | null
  output: string | null
  inputSource: NativeIOSource | null
  outputSource: NativeIOSource | null
}

function traceListIO(
  traceId: string,
  preview: {
    input: string | null
    output: string | null
    inputSource: { spanId: string; rule: string } | null
    outputSource: { spanId: string; rule: string } | null
  }
): NativeListIO {
  return {
    input: preview.input,
    output: preview.output,
    inputSource: preview.inputSource
      ? { traceId, ...preview.inputSource }
      : null,
    outputSource: preview.outputSource
      ? { traceId, ...preview.outputSource }
      : null,
  }
}

function hydratedTraceListIO(item: NativeIOItem): NativeListIO {
  const preview = getNativeTraceIOPreview(item.ioPreview)
  if (preview) return traceListIO(item.id, preview)
  const input = item.input ?? null
  const output = item.output ?? null
  return {
    input,
    output,
    inputSource:
      input === null
        ? null
        : validNativeIOSource(item.inputSource)
          ? item.inputSource
          : null,
    outputSource:
      output === null
        ? null
        : validNativeIOSource(item.outputSource)
          ? item.outputSource
          : null,
  }
}

function hydratedSessionListIO(item: NativeIOItem): NativeListIO {
  const input = item.input ?? null
  const output = item.output ?? null
  return {
    input,
    output,
    inputSource:
      input === null
        ? null
        : validNativeIOSource(item.inputSource)
          ? item.inputSource
          : null,
    outputSource:
      output === null
        ? null
        : validNativeIOSource(item.outputSource)
          ? item.outputSource
          : null,
  }
}

function hasTraceOnlyFilters(filters: TraceListFilters) {
  return (
    filters.minSpanCount !== undefined || !!filters.scene || !!filters.content
  )
}

function sessionListFilters(filters: TraceListFilters): TraceListFilters {
  const supported = { ...filters }
  delete supported.minSpanCount
  delete supported.scene
  delete supported.content
  if (supported.thresholdInputs) {
    supported.thresholdInputs = { ...supported.thresholdInputs }
    delete supported.thresholdInputs.minSpanCount
    if (!Object.keys(supported.thresholdInputs).length)
      delete supported.thresholdInputs
  }
  return supported
}

function traceListFilters(filters: TraceListFilters): TraceListFilters {
  const supported = { ...filters }
  delete supported.minTraceCount
  if (supported.thresholdInputs) {
    supported.thresholdInputs = { ...supported.thresholdInputs }
    delete supported.thresholdInputs.minTraceCount
    if (!Object.keys(supported.thresholdInputs).length)
      delete supported.thresholdInputs
  }
  return supported
}

interface ContentSearchRequest {
  targetQueryKey: readonly unknown[]
  previousSearch: TraceSearchValue
  previousTraceIdDraft: string
  previousPage: number
  reject: (reason: Error) => void
  unsubscribe: () => void
}

import {
  computeTraceDetailTimeWindow,
  createLatestSearchParams,
  parseNanoToMs,
  parseTraceListFilters,
  parseTraceSearch,
  traceViewUrlKeys,
  traceViewFromUrl,
  sessionDetailFromUrl,
  syncTraceViewSearchParams,
} from "@/agents/traces/sofaTraceTime"
import type {
  TraceListFilters,
  TraceFacets,
  TraceQueryTimeRange,
} from "@/agents/types/langfuse"
import { TraceListFilters as TraceListFiltersBar } from "@/agents/traces/TraceListFilters"
import { TraceContentMarker } from "@/components/traces/shared/TraceContentMarker"
import {
  useTraceContentMarkerLabels,
  type MarkerLabels,
} from "@/components/traces/shared/traceContentIcons"
import { traceContentQuery } from "@/agents/traces/traceContentFilter"
import {
  restoreTraceListThresholdInputs,
  traceListThresholdErrors,
} from "@/agents/traces/traceListThresholds"
import { useDetailNavigation } from "@/agents/traces/useDetailNavigation"
import {
  isTraceBusyError,
  isTraceCapacityError,
  isTraceContentInspectionLimit,
  isTracePreparationError,
  isTracePreparationFailed,
  isTracePreparationRangeError,
  traceListRetryPolicy,
} from "@/agents/traces/tracePreparation"
import {
  keepTraceListPage,
  useTraceListDetailsQuery,
  useTraceListRefresh,
  useTraceListRetention,
  type TraceListRefresh,
  type TraceListWindow,
} from "@/agents/traces/useTraceListRefresh"
import { TraceListRetryNotice } from "@/agents/traces/TraceListRetryNotice"

const TRACE_ROW_DENSITY_CONFIG: Record<
  TraceRowDensity,
  { textLines: number; cellPaddingClassName: string }
> = {
  compact: { textLines: 1, cellPaddingClassName: "py-2" },
  default: { textLines: 3, cellPaddingClassName: "py-2.5" },
  relaxed: { textLines: 5, cellPaddingClassName: "py-3" },
}

const SORTABLE_COLUMNS: Record<string, SortField | undefined> = {
  Timestamp: "timestamp",
  Usage: "total_tokens",
  Latency: "duration_ms",
}

const traceHeaderCellClassName =
  "border-b border-border bg-[var(--color-bg-subtle)] px-3 py-2 text-left text-sm font-medium text-[var(--color-text-secondary)] whitespace-nowrap"

function nativeListNotice(
  error: Error | null,
  fetchStatus: FetchStatus = "idle",
  attempts = 0
) {
  if (fetchStatus === "paused")
    return { kind: "waiting", label: "traceLabels.listOffline" }
  if (!error) return null
  if (isTraceBusyError(error))
    return { kind: "error", label: "traceLabels.listBusy" }
  if (fetchStatus === "fetching") {
    if (!isTracePreparationError(error)) return null
    return {
      kind: "waiting",
      label:
        attempts >= 5
          ? "traceLabels.listPreparingLong"
          : "traceLabels.listPreparing",
    }
  }
  if (isTracePreparationError(error) || error instanceof CancelledError)
    return { kind: "stopped", label: "traceLabels.listPreparationDelayed" }
  if (isTraceContentInspectionLimit(error))
    return {
      kind: "error",
      label: "traceLabels.listContentInspectionLimit",
      retryable: false,
      clearContent: true,
    }
  if (isTracePreparationFailed(error))
    return { kind: "error", label: "traceLabels.listPreparationFailed" }
  if (isTracePreparationRangeError(error))
    return {
      kind: "error",
      label: "traceLabels.listPreparationRange",
      retryable: false,
    }
  return null
}

type NativeTracePageProps = TracePageContext & {
  sourceSystem: NativeTraceSourceSystem
  demoCost?: boolean
  onAssistantRange?: (from: string, to: string) => void
  listRefresh?: TraceListRefresh
  onTraceTimeRangeChange?: (timeRange: TraceQueryTimeRange) => void
}

export default function NativeTracePage({
  agentProduct,
  agentUuid,
  spaceId,
  timeRange: timeRangeProp,
  refreshTick,
  listRefresh,
  sourceToggle,
  initialSearchTraceId = "",
  selectedTraceId: selectedTraceIdProp = null,
  selectedTraceTimeRange = null,
  selectedTraceSessionTimeRange = null,
  focusSpanId: focusSpanIdProp = null,
  onTraceSelect,
  onTraceDeselect,
  onTraceTimeRangeChange,
  onAssistantRange,
  sourceSystem,
  demoCost,
}: NativeTracePageProps) {
  const { t } = useTranslation()
  const markerLabels = useTraceContentMarkerLabels(t)
  const { user } = useUser()
  const queryClient = useQueryClient()
  // URL params for trace/session linking
  const { pathname, search } = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const initialView = traceViewFromUrl(searchParams)
  const initialSession = sessionDetailFromUrl(searchParams, {
    from: timeRangeProp.fromTimestamp,
    to: timeRangeProp.toTimestamp,
  })

  const [view, setView] = useState<TraceViewMode>(initialView)
  const [page, setPage] = useState(1)
  const [assistantOpen, setAssistantOpen] = useState(false)
  const pageTimeKey = `${timeRangeProp.fromTimestamp}/${timeRangeProp.toTimestamp}`
  const [previousPageTimeKey, setPreviousPageTimeKey] = useState(pageTimeKey)
  if (previousPageTimeKey !== pageTimeKey) {
    setPreviousPageTimeKey(pageTimeKey)
    setPage(1)
  }
  const [environmentFacetRequest, setEnvironmentFacetRequest] = useState<
    string | null
  >(null)
  const [limit, setLimit] = useState(20)
  const detailNavigation = useDetailNavigation(
    initialSession ??
      (selectedTraceIdProp
        ? {
            kind: "trace",
            id: selectedTraceIdProp,
            timeRange: selectedTraceTimeRange,
            sessionTimeRange: selectedTraceSessionTimeRange,
          }
        : null)
  )
  const currentDetail = detailNavigation.current
  const { openFromList: openDetailFromList, clear: clearDetail } =
    detailNavigation
  const selectedSessionId =
    currentDetail?.kind === "session" ? currentDetail.id : null
  const selectedTraceId =
    currentDetail?.kind === "trace" ? currentDetail.id : null
  const contentMatchScope = JSON.stringify([
    spaceId,
    user?.user_uuid,
    agentProduct,
    agentUuid,
    sourceSystem,
  ])
  const [openedContentMatches, setOpenedContentMatches] = useState<{
    scope: string
    navigationKey: number
    sources: NativeTraceContentMatch[]
  } | null>(null)
  const sessionTimeRange =
    currentDetail?.kind === "session" ? (currentDetail.timeRange ?? null) : null
  // Span to focus inside the trace detail: seeded from the URL deep link
  // (focus_span) and updated when cards navigate across traces.
  const [focusSpanId, setFocusSpanId] = useState<string | null>(focusSpanIdProp)
  useEffect(() => {
    if (!currentDetail && selectedTraceIdProp) {
      onTraceDeselect?.()
    }
  }, [currentDetail, onTraceDeselect, selectedTraceIdProp])
  const [isSessionFullscreen, setIsSessionFullscreen] = useState(false)
  const [sortField, setSortField] = useState<SortField>("timestamp")
  const [sortOrder, setSortOrder] = useState<SortOrder>("desc")

  // Trace compare no longer keeps its own checkbox column: it reuses the
  // diagnosis multi-select and lives in the selection bar after 运行诊断.
  const navigate = useNavigate()

  // Search
  const initialTraceSearch = parseTraceSearch(
    searchParams,
    initialSearchTraceId
  )
  const [traceIdDraft, setTraceIdDraft] = useState(
    initialTraceSearch.type === "traceId" ? initialTraceSearch.keyword : ""
  )
  const [traceSearch, setTraceSearch] =
    useState<TraceSearchValue>(initialTraceSearch)
  const contentSearchRequestRef = useRef<ContentSearchRequest | null>(null)
  const traceSearchBarRef = useRef<TraceSearchBarHandle>(null)
  const initialSessionIdKeyword = searchParams.get("query_sessionid") || ""
  const [sessionIdDraft, setSessionIdDraft] = useState(initialSessionIdKeyword)
  const [sessionIdKeyword, setSessionIdKeyword] = useState(
    initialSessionIdKeyword
  )

  // Multi-dimension filters (env/scene/username/tags)
  const [listFilters, setListFilters] = useState<TraceListFilters>(() => {
    const restored = restoreTraceListThresholdInputs(
      searchParams,
      parseTraceListFilters(searchParams)
    )
    return initialView === "session"
      ? sessionListFilters(restored)
      : traceListFilters(restored)
  })
  const thresholdErrors = traceListThresholdErrors(listFilters)
  const thresholdValidationMessage = thresholdErrors
    .map((error) =>
      t("traceFilters.invalidListThreshold", {
        label: t(error.label),
        reason: t(
          error.kind === "duration"
            ? "traceFilters.invalidDuration"
            : error.kind === "nodes"
              ? "traceFilters.invalidNodes"
              : "sessionFilters.invalidThreshold",
          { minimum: error.minimum, maximum: Number.MAX_SAFE_INTEGER }
        ),
      })
    )
    .join(" ")
  const ensureValidThresholds = () => {
    if (thresholdErrors.length) throw new Error(thresholdValidationMessage)
  }
  const initialUnsupportedFiltersRef = useRef(
    initialView === "session" &&
      hasTraceOnlyFilters(parseTraceListFilters(searchParams))
  )
  useEffect(() => {
    if (!initialUnsupportedFiltersRef.current) return
    initialUnsupportedFiltersRef.current = false
    toast.info(t("traceSearch.traceOnlyFiltersCleared"))
  }, [t])

  // List display controls
  const [showSessionColumn, setShowSessionColumn] = useState(
    () => localStorage.getItem("trace-show-session-column") === "1"
  )
  const revealSessionColumn = useRef(false)
  const onSessionHeaderMount = useCallback(
    (header: HTMLTableCellElement | null) => {
      if (!header || !revealSessionColumn.current) return
      revealSessionColumn.current = false
      const viewport = header.closest<HTMLElement>(
        "[data-trace-table-viewport]"
      )
      if (!viewport) return
      const bounds = viewport.getBoundingClientRect()
      const column = header.getBoundingClientRect()
      // Keep the page and keyboard focus in place. Only move the table itself.
      if (column.left < bounds.left)
        viewport.scrollLeft += column.left - bounds.left
      else if (column.right > bounds.right)
        viewport.scrollLeft += Math.ceil(column.right - bounds.right)
    },
    []
  )
  const [desensitized, setDesensitized] = useState(
    () => localStorage.getItem("trace-desensitized") === "1"
  )
  const [rowDensity, setRowDensity] = useState<TraceRowDensity>(() => {
    const stored = localStorage.getItem("trace-row-density")
    if (stored === "compact" || stored === "default" || stored === "relaxed")
      return stored
    return "default"
  })
  const densityConfig = TRACE_ROW_DENSITY_CONFIG[rowDensity]

  const handleDensityChange = (density: TraceRowDensity) => {
    setRowDensity(density)
    localStorage.setItem("trace-row-density", density)
  }

  const submitTraceIdSearch = () => {
    const keyword = traceIdDraft.trim()
    setTraceIdDraft(keyword)
    setTraceSearch({ type: "traceId", keyword })
    setPage(1)
  }

  const submitSessionSearch = () => {
    setSessionIdKeyword(sessionIdDraft.trim())
    setPage(1)
  }

  const changeView = (newView: TraceViewMode) => {
    const supported =
      newView === "session"
        ? sessionListFilters(listFilters)
        : traceListFilters(listFilters)
    if (newView !== view) {
      // Trace and whole-session measures have different scopes.
      delete supported.status
      delete supported.minDurationMs
      delete supported.minTotalTokens
      if (supported.thresholdInputs) {
        supported.thresholdInputs = { ...supported.thresholdInputs }
        delete supported.thresholdInputs.minDurationMs
        delete supported.thresholdInputs.minTotalTokens
        if (!Object.keys(supported.thresholdInputs).length)
          delete supported.thresholdInputs
      }
      if (newView === "trace") {
        delete supported.minTraceCount
      }
    }
    if (JSON.stringify(supported) !== JSON.stringify(listFilters)) {
      setListFilters(supported)
      toast.info(t("traceSearch.traceOnlyFiltersCleared"))
    }
    setView(newView)
    if (newView === "session" && limit > 50) setLimit(50)
    setPage(1)
    return supported
  }

  const switchView = (newView: TraceViewMode) => {
    changeView(newView)
    onTraceDeselect?.()
    detailNavigation.clear()
  }

  // Shared exit for in-detail cards that switch to another trace (MCP drawer
  // recent calls): reuses the page's own navigation instead of same-URL
  // links, which would not remount the detail state.
  const navigateToTrace = (
    traceId: string,
    spanId?: string,
    createdAt?: string | null,
    sourceWindow?: NonNullable<NativeTracePageProps["selectedTraceTimeRange"]>
  ) => {
    setFocusSpanId(spanId ?? null)
    const traceFilters = changeView("trace")
    const traceSessionTimeRange =
      sourceWindow ??
      (currentDetail?.kind === "trace" && currentDetail.id === traceId
        ? currentDetail.sessionTimeRange
        : null)
    detailNavigation.openRelated({
      kind: "trace",
      id: traceId,
      timeRange: sourceWindow,
      sessionTimeRange: traceSessionTimeRange,
      focusSpanId: spanId ?? null,
    })
    const startMs = createdAt ? Date.parse(createdAt) : Number.NaN
    onTraceSelect?.(
      traceId,
      Number.isFinite(startMs) ? startMs : undefined,
      undefined,
      sourceWindow,
      spanId,
      traceFilters,
      ...(traceSessionTimeRange ? [traceSessionTimeRange] : [])
    )
  }

  const fromTimestamp = timeRangeProp.fromTimestamp
  const toTimestamp = timeRangeProp.toTimestamp
  const lastSyncedUrlRef = useRef(traceViewUrlKeys(searchParams))

  // Restore explicit navigation first. Record our own writes so they cannot
  // feed back into state and erase a draft while the user is typing.
  useEffect(() => {
    // A drawer can close before React Router delivers the location from opening it.
    if (
      window.location.pathname !== pathname ||
      window.location.search !== search
    )
      return

    const currentUrl = searchParams.toString()
    const urlKeys = traceViewUrlKeys(searchParams)
    const restoreList = urlKeys.list !== lastSyncedUrlRef.current.list
    const restoreSession = urlKeys.session !== lastSyncedUrlRef.current.session
    if (restoreList || restoreSession) {
      lastSyncedUrlRef.current = urlKeys
      if (restoreList) {
        const restoredSearch = parseTraceSearch(searchParams)
        setTraceSearch(restoredSearch)
        setTraceIdDraft(
          restoredSearch.type === "traceId" ? restoredSearch.keyword : ""
        )
        const sessionKeyword = searchParams.get("query_sessionid") ?? ""
        setSessionIdKeyword(sessionKeyword)
        setSessionIdDraft(sessionKeyword)
        const restoredView = traceViewFromUrl(searchParams)
        const restoredFilters = restoreTraceListThresholdInputs(
          searchParams,
          parseTraceListFilters(searchParams)
        )
        setListFilters(
          restoredView === "session"
            ? sessionListFilters(restoredFilters)
            : traceListFilters(restoredFilters)
        )
        if (restoredView === "session" && hasTraceOnlyFilters(restoredFilters))
          toast.info(t("traceSearch.traceOnlyFiltersCleared"))
        setView(restoredView)
        setPage(1)
      }
      if (restoreSession || (restoreList && selectedSessionId)) {
        const target = sessionDetailFromUrl(searchParams, {
          from: fromTimestamp,
          to: toTimestamp,
        })
        if (target) openDetailFromList(target)
        else if (selectedSessionId) clearDetail()
      }
      return
    }
    const next = createLatestSearchParams(searchParams)
    syncTraceViewSearchParams(next, {
      view,
      selectedSessionId,
      sessionTimeRange,
      traceIdKeyword: traceSearch.type === "traceId" ? traceSearch.keyword : "",
      contentSearch: traceSearch,
      sessionIdKeyword,
      fromTimestamp,
      toTimestamp,
      filters: listFilters,
    })
    if (next.toString() === currentUrl) return
    lastSyncedUrlRef.current = traceViewUrlKeys(next)
    setSearchParams(next, { replace: true })
  }, [
    pathname,
    search,
    searchParams,
    view,
    selectedSessionId,
    sessionTimeRange,
    traceSearch,
    sessionIdKeyword,
    fromTimestamp,
    toTimestamp,
    listFilters,
    setSearchParams,
    openDetailFromList,
    clearDetail,
    t,
  ])

  const filters = useMemo(() => {
    const result: { field: string; op: string; value: unknown }[] = []
    if (listFilters.env) {
      result.push({
        field: "environment",
        op: "=",
        value: listFilters.env,
      })
    }
    if (listFilters.username) {
      result.push({
        field: "userId",
        op: "=",
        value: listFilters.username,
      })
    }
    if (listFilters.scene) {
      result.push({
        field: "resource.attributes.ant.agent.scene",
        op: "=",
        value: listFilters.scene,
      })
    }
    if (listFilters.status) {
      result.push({
        field: "status_code",
        op: "=",
        value: { error: 2, ok: 1, unset: 0 }[listFilters.status],
      })
    }
    if (listFilters.minDurationMs !== undefined) {
      result.push({
        field: "duration_ms",
        op: ">=",
        value: listFilters.minDurationMs,
      })
    }
    if (listFilters.minSpanCount !== undefined) {
      result.push({
        field: "span_count",
        op: ">=",
        value: listFilters.minSpanCount,
      })
    }
    if (listFilters.minTotalTokens !== undefined) {
      result.push({
        field: "total_tokens",
        op: ">=",
        value: listFilters.minTotalTokens,
      })
    }
    return result.length > 0 ? result : undefined
  }, [
    listFilters.env,
    listFilters.username,
    listFilters.scene,
    listFilters.status,
    listFilters.minDurationMs,
    listFilters.minSpanCount,
    listFilters.minTotalTokens,
  ])

  const serverSortField =
    sortField === "timestamp" ? "start_time_unix_nano" : sortField
  const serverOrderBy = `${serverSortField}.${sortOrder}`

  const listWindow: TraceListWindow = [fromTimestamp, toTimestamp, refreshTick]
  const timeSelectionKey = listRefresh?.timeSelectionKey ?? pageTimeKey
  const readId = useId()
  // Include the active view in both keys to detach from pending requests
  // and retries when switching tabs, even with identical filters.
  const buildTraceQueryKey = (
    searchValue: TraceSearchValue,
    targetPage: number
  ) =>
    [
      "nativeTraceList",
      spaceId,
      agentProduct,
      sourceSystem,
      targetPage,
      limit,
      timeSelectionKey,
      serverOrderBy,
      searchValue.type,
      searchValue.keyword,
      listFilters.env,
      agentUuid,
      listFilters.scene,
      listFilters.username,
      listFilters.tags ?? [],
      listFilters.status,
      listFilters.minDurationMs,
      listFilters.minSpanCount,
      listFilters.minTotalTokens,
      listFilters.content,
      user?.user_uuid,
      readId,
      view,
      listWindow,
    ] as const

  const buildSessionQueryKey = (
    searchValue: TraceSearchValue,
    targetPage: number
  ) =>
    [
      "nativeSessionList",
      "canonical-trace-v1",
      spaceId,
      agentProduct,
      agentUuid,
      sourceSystem,
      targetPage,
      limit,
      timeSelectionKey,
      sessionIdKeyword,
      searchValue.type,
      searchValue.keyword,
      listFilters.env,
      listFilters.username,
      listFilters.tags ?? [],
      listFilters.status,
      listFilters.minDurationMs,
      listFilters.minTraceCount,
      listFilters.minTotalTokens,
      readId,
      view,
      listWindow,
    ] as const

  const effectiveTraceSearch = traceSearch
  const traceQueryKey = buildTraceQueryKey(effectiveTraceSearch, page)
  const sessionQueryKey = buildSessionQueryKey(traceSearch, page)
  const listEnabled = !!spaceId && !thresholdErrors.length
  // Shared scope keeps the on-demand facet scan identical to the displayed list.
  const tracePredicates = {
    filters,
    ...traceContentQuery(listFilters.content),
    agent_product: agentProduct || undefined,
    agent_uuid: agentUuid || undefined,
    searchType: effectiveTraceSearch.type,
    keyword: effectiveTraceSearch.keyword || undefined,
    tags:
      listFilters.tags && listFilters.tags.length > 0
        ? listFilters.tags
        : undefined,
    sourceSystem,
  }

  const traceQueryScope = {
    ...tracePredicates,
    from: fromTimestamp,
    to: toTimestamp,
  }

  function loadTracePage(
    range: { from: string; to: string },
    signal: AbortSignal
  ) {
    ensureValidThresholds()
    return fetchNativeTraceList(
      spaceId,
      {
        fields: TRACE_LIST_FIELDS,
        page,
        limit,
        orderBy: serverOrderBy,
        ...tracePredicates,
        from: range.from,
        to: range.to,
      },
      signal
    )
  }

  const {
    data: sessionsData,
    isPlaceholderData: sessionPagePlaceholder,
    isLoading: sessionQueryLoading,
    isError: sessionsError,
    error: sessionsQueryError,
    failureReason: sessionsFailureReason,
    refetch: refetchSessions,
    fetchStatus: sessionFetchStatus,
    dataUpdatedAt: sessionReadAt,
  } = useQuery<
    Awaited<ReturnType<typeof fetchNativeSessionList>> & {
      listWindow: TraceListWindow
    }
  >({
    queryKey: sessionQueryKey,
    placeholderData: (previousData, previousQuery) => {
      const page = keepTraceListPage(
        sessionQueryKey,
        previousData,
        previousQuery?.queryKey
      )
      return page?.data
        ? { ...page, data: { ...page.data, data: [], facets: undefined } }
        : undefined
    },
    queryFn: async ({ signal }) => {
      ensureValidThresholds()
      const response = await fetchNativeSessionList(
        spaceId,
        {
          page,
          limit,
          from: fromTimestamp,
          to: toTimestamp,
          agent_product: agentProduct || undefined,
          agent_uuid: agentUuid || undefined,
          session_semantics: "canonical-trace-v1",
          session_keyword: sessionIdKeyword || undefined,
          session_status: listFilters.status,
          min_duration_ms: listFilters.minDurationMs,
          min_trace_count: listFilters.minTraceCount,
          min_total_tokens: listFilters.minTotalTokens,
          env: listFilters.env || undefined,
          username: listFilters.username || undefined,
          tags: listFilters.tags?.length ? listFilters.tags : undefined,
          keyword:
            traceSearch.type !== "traceId"
              ? traceSearch.keyword || undefined
              : undefined,
          searchType:
            traceSearch.type !== "traceId" ? traceSearch.type : undefined,
          sourceSystem,
        },
        signal
      )
      return { ...response, listWindow }
    },
    enabled: listEnabled && view === "session",
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: ({ state }) => !nativeListNotice(state.error),
    ...traceListRetryPolicy(queryClient, sessionQueryKey),
  })

  const {
    data,
    isLoading: traceQueryLoading,
    isPlaceholderData: tracePagePlaceholder,
    isError: tracesError,
    error: tracesQueryError,
    failureReason: tracesFailureReason,
    failureCount: traceFailureCount,
    refetch: refetchTraces,
    fetchStatus: traceFetchStatus,
    dataUpdatedAt: traceReadAt,
  } = useQuery<
    Awaited<ReturnType<typeof fetchNativeTraceList>> & {
      listWindow: TraceListWindow
    }
  >({
    queryKey: traceQueryKey,
    placeholderData: (previousData, previousQuery) => {
      const page = keepTraceListPage(
        traceQueryKey,
        previousData,
        previousQuery?.queryKey
      )
      return page?.data
        ? { ...page, data: { ...page.data, data: [], facets: undefined } }
        : undefined
    },
    queryFn: async ({ signal }) => {
      const response = await loadTracePage(traceQueryScope, signal)
      return { ...response, listWindow }
    },
    enabled: listEnabled && view === "trace",
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: ({ state }) =>
      !nativeListNotice(state.error) && !isTraceCapacityError(state.error),
    ...traceListRetryPolicy(queryClient, traceQueryKey),
  })
  const traceListRetention = useTraceListRetention({
    queryKey: traceQueryKey,
    data,
    dataUpdatedAt: traceReadAt,
    error: tracesQueryError,
    failureReason: tracesFailureReason,
    isError: tracesError,
  })
  const sessionListRetention = useTraceListRetention({
    queryKey: sessionQueryKey,
    data: sessionsData,
    dataUpdatedAt: sessionReadAt,
    error: sessionsQueryError,
    failureReason: sessionsFailureReason,
    isError: sessionsError,
  })
  const sessionsLoading =
    !sessionListRetention.isStale &&
    !sessionListRetention.busyError &&
    (sessionQueryLoading ||
      sessionFetchStatus === "fetching" ||
      sessionFetchStatus === "paused")
  const isLoading =
    !traceListRetention.isStale &&
    !traceListRetention.busyError &&
    (traceQueryLoading ||
      traceFetchStatus === "fetching" ||
      traceFetchStatus === "paused")
  const traceCapacityExceeded = isTraceCapacityError(tracesQueryError)
  const activeListKey = view === "trace" ? traceQueryKey : sessionQueryKey
  const refetchList = view === "trace" ? refetchTraces : refetchSessions
  const activeListError = view === "trace" ? tracesError : sessionsError
  const activeQueryError =
    view === "trace" ? tracesQueryError : sessionsQueryError
  const activeFailureReason =
    view === "trace" ? tracesFailureReason : sessionsFailureReason
  const activeRetention =
    view === "trace" ? traceListRetention : sessionListRetention
  const rawNotice =
    view === "trace"
      ? nativeListNotice(
          tracesFailureReason ?? tracesQueryError,
          traceFetchStatus,
          traceFailureCount
        )
      : nativeListNotice(
          sessionsFailureReason ?? sessionsQueryError,
          sessionFetchStatus
        )
  const notice = activeRetention.isStale ? null : rawNotice

  useTraceListRefresh({
    refresh: listRefresh,
    queryKey: activeListKey,
    fetchStatus: view === "trace" ? traceFetchStatus : sessionFetchStatus,
    localSort: view === "trace" ? `${sortField}.${sortOrder}` : undefined,
    error: activeQueryError,
    failureReason: activeFailureReason,
    cooldownUntil: activeRetention.cooldownUntil,
    enabled: listEnabled,
    suspendTimer:
      activeListError &&
      (!!rawNotice || (view === "trace" && traceCapacityExceeded)),
  })

  const submitContentSearch = (value: TraceSearchValue): Promise<void> => {
    if (thresholdErrors.length)
      return Promise.reject(new Error(thresholdValidationMessage))
    const normalizedValue: TraceSearchValue = {
      type: value.type,
      keyword: value.keyword.trim(),
    }
    const targetQueryKey =
      view === "session"
        ? buildSessionQueryKey(normalizedValue, 1)
        : buildTraceQueryKey(normalizedValue, 1)
    const previousSearch = traceSearch
    const previousPage = page
    const reusingCurrentQuery =
      page === 1 &&
      traceSearch.type === normalizedValue.type &&
      traceSearch.keyword === normalizedValue.keyword

    return new Promise((resolve, reject) => {
      let sawFetching =
        queryClient.getQueryState(targetQueryKey)?.fetchStatus === "fetching"
      let unsubscribe: () => void = () => {}

      const finishRequest = () => {
        const state = queryClient.getQueryState(targetQueryKey)
        if (!state) return

        // Once background preparation starts, the page owns the wait. Let
        // the user see its status, change filters or stop waiting immediately.
        const waiting =
          state.fetchStatus === "paused" ||
          (view === "trace" &&
            isTracePreparationError(state.fetchFailureReason))
        if (state.fetchStatus === "fetching" && !waiting) {
          sawFetching = true
          return
        }
        if (!waiting && (!sawFetching || state.fetchStatus !== "idle")) return

        unsubscribe()
        if (
          contentSearchRequestRef.current?.targetQueryKey === targetQueryKey
        ) {
          contentSearchRequestRef.current = null
        }

        if (state.status === "error") {
          reject(
            state.error instanceof Error
              ? state.error
              : new Error(t("traceSearch.requestErrorDescription"))
          )
          return
        }
        resolve()
      }

      unsubscribe = queryClient.getQueryCache().subscribe(finishRequest)
      contentSearchRequestRef.current = {
        targetQueryKey,
        previousSearch,
        previousTraceIdDraft: traceIdDraft,
        previousPage,
        reject,
        unsubscribe,
      }

      setTraceIdDraft("")
      setTraceSearch(normalizedValue)
      setPage(1)

      if (reusingCurrentQuery) {
        void refetchList({ cancelRefetch: false })
      }
    })
  }

  const cancelContentSearch = () => {
    const request = contentSearchRequestRef.current
    if (!request) return

    contentSearchRequestRef.current = null
    request.unsubscribe()
    void queryClient.cancelQueries({
      queryKey: request.targetQueryKey,
      exact: true,
    })
    setTraceSearch(request.previousSearch)
    setTraceIdDraft(request.previousTraceIdDraft)
    setPage(request.previousPage)
    request.reject(new DOMException("Search cancelled", "AbortError"))
  }

  const clearContentSearch = () => {
    cancelContentSearch()
    setTraceIdDraft("")
    setTraceSearch({ type: "traceId", keyword: "" })
    setPage(1)
  }

  const clearAll = () => {
    clearContentSearch()
    setListFilters({})
    setSessionIdDraft("")
    setSessionIdKeyword("")
  }

  useEffect(
    () => () => {
      contentSearchRequestRef.current?.unsubscribe()
      contentSearchRequestRef.current = null
    },
    []
  )

  const traceDisplayData = traceListRetention.isStale
    ? traceListRetention.staleData
    : traceListRetention.busyError || tracesError
      ? undefined
      : data
  const sessionDisplayData = sessionListRetention.isStale
    ? sessionListRetention.staleData
    : sessionListRetention.busyError || sessionsError
      ? undefined
      : sessionsData
  const traceDisplayError =
    !traceListRetention.isStale &&
    (!!traceListRetention.busyError || tracesError)
  const sessionDisplayError =
    !sessionListRetention.isStale &&
    (!!sessionListRetention.busyError || sessionsError)
  const traceDisplayReadAt = traceListRetention.isStale
    ? (traceListRetention.staleUpdatedAt ?? traceReadAt)
    : traceReadAt
  const sessionDisplayReadAt = sessionListRetention.isStale
    ? (sessionListRetention.staleUpdatedAt ?? sessionReadAt)
    : sessionReadAt
  const tracesResp = (
    traceDisplayError || isLoading ? undefined : traceDisplayData?.data
  ) as NativeTraceListResponse | undefined
  const pinnedContentMatches =
    openedContentMatches?.scope === contentMatchScope &&
    openedContentMatches.navigationKey === currentDetail?.navigationKey
      ? openedContentMatches
      : null
  const liveContentMatches =
    selectedTraceId &&
    tracesResp?.data.some((row) => row.trace_id === selectedTraceId)
      ? tracesResp.meta.matchedContentSources?.[selectedTraceId]
      : undefined
  // An in-flight page can supply the locator directly. Once the server
  // queues the whole window, a deep link can resolve just its Trace ID.
  const waitForListContentMatches =
    view === "trace" &&
    listEnabled &&
    !traceListRetention.isStale &&
    traceFetchStatus !== "idle" &&
    !isTracePreparationError(tracesFailureReason)
  const facets: TraceFacets | undefined = tracesResp?.facets ?? undefined
  const meta = traceDisplayData?.data?.meta
  const partialItems = view === "trace" ? (meta?.partialItems ?? 0) : 0
  const incompleteItems = view === "trace" ? (meta?.incompleteItems ?? 0) : 0
  const unavailableFacets = tracesResp?.meta.unavailableFacets
  // Another full-window read cannot recover oversized rows or an option
  // list that exceeded the distinct-value limit.
  const needsEnvironmentFacets =
    !partialItems &&
    !unavailableFacets?.includes("env") &&
    tracesResp?.meta.environmentFacetsComplete === false
  const needsUserIdentityFacets =
    !partialItems &&
    !unavailableFacets?.includes("username") &&
    !!tracesResp &&
    tracesResp.meta.userIdentityFacetsComplete !== true
  const environmentFacetScope = JSON.stringify([
    spaceId,
    user?.user_uuid,
    tracePredicates,
    timeSelectionKey,
  ])
  const handleEnvironmentOpenChange = useCallback(
    (open: boolean) => {
      setEnvironmentFacetRequest(open ? environmentFacetScope : null)
    },
    [environmentFacetScope]
  )
  const {
    data: environmentFacets,
    isError: environmentFacetsError,
    refetch: refetchEnvironmentFacets,
  } = useTraceListDetailsQuery({
    queryKey: [
      "nativeTraceEnvironmentFacets",
      environmentFacetScope,
      readId,
      traceReadAt,
    ],
    request: listWindow,
    queryFn: ({ signal }) => {
      ensureValidThresholds()
      return fetchNativeTraceFacets(spaceId, traceQueryScope, signal)
    },
    enabled:
      !!spaceId &&
      !thresholdErrors.length &&
      view === "trace" &&
      (needsEnvironmentFacets || needsUserIdentityFacets) &&
      environmentFacetRequest === environmentFacetScope,
    retry: false,
  })

  // Session-level facets: from session list response
  const sessionFacets = useMemo(() => {
    const resp =
      sessionDisplayError || sessionsLoading
        ? undefined
        : sessionDisplayData?.data
    return (
      resp?.facets ?? {
        env: undefined,
        scene: undefined,
        username: undefined,
        tags: undefined,
      }
    )
  }, [sessionDisplayData?.data, sessionDisplayError, sessionsLoading])

  const response = tracesResp ?? null
  const rawTraces = useMemo<NativeTraceListItem[]>(
    () => response?.data ?? [],
    [response]
  )
  // Verified list previews avoid a second canonical IO scan for those rows.
  const previewMap = useMemo(() => {
    const map = new Map<string, NativeListIO>()
    for (const trace of rawTraces) {
      if (trace.summaryPartial) continue
      const preview = getNativeTraceIOPreview(trace.ioPreview)
      if (preview) map.set(trace.trace_id, traceListIO(trace.trace_id, preview))
    }
    return map
  }, [rawTraces])

  // A partial summary deliberately omits IO. Keep it out of the legacy
  // hydration batch so it cannot block previews for other rows.
  const traceIds = useMemo(
    () =>
      rawTraces
        .filter((trace) => !trace.summaryPartial)
        .map((trace) => trace.trace_id)
        .filter((id) => !!id && !previewMap.has(id)),
    [rawTraces, previewMap]
  )

  const traceIoWindow = traceDisplayData?.listWindow ?? listWindow
  const [rowWindowFrom, rowWindowTo] = traceIoWindow
  // Keep hydrated cells in the window of the rows currently displayed.
  const { data: ioData, isFetching: traceIoLoading } = useTraceListDetailsQuery(
    {
      queryKey: [
        "nativeTraceIOBatch",
        "listPreview",
        ...traceQueryKey.slice(0, -1),
        desensitized,
        traceDisplayReadAt,
      ],
      request: [traceIds, traceIoWindow],
      queryFn: ({ signal }) =>
        fetchNativeTraceIOBatch(
          spaceId,
          {
            traceIds,
            preview_only: "1",
            from: rowWindowFrom,
            to: rowWindowTo,
            agent_product: agentProduct || undefined,
            agent_uuid: agentUuid || undefined,
            sourceSystem,
          },
          signal
        ),
      enabled:
        !!spaceId &&
        !thresholdErrors.length &&
        view === "trace" &&
        !desensitized &&
        traceIds.length > 0,
    }
  )

  const ioMap = useMemo(() => {
    const map = new Map(previewMap)
    const resp = ioData
    if (!resp) return map
    for (const item of resp.data.data) {
      if (traceIds.includes(item.id))
        map.set(item.id, hydratedTraceListIO(item))
    }
    return map
  }, [previewMap, ioData, traceIds])

  const traces = useMemo<NativeTraceListItem[]>(
    () =>
      rawTraces.map((t) => {
        const io = ioMap.get(t.trace_id)
        if (!io) return t
        return {
          ...t,
          "attributes.gen_ai.input.messages": io.input ?? undefined,
          "attributes.gen_ai.output.messages": io.output ?? undefined,
        }
      }),
    [rawTraces, ioMap]
  )

  const sessionResponse =
    sessionDisplayError || sessionsLoading
      ? null
      : (sessionDisplayData?.data ?? null)
  const rawSessions = useMemo<NativeSessionListItem[]>(
    () => sessionResponse?.data ?? [],
    [sessionResponse]
  )
  const sessionMeta = sessionDisplayData?.data?.meta

  const sessionPreviewMap = useMemo(() => {
    const previews = new Map<string, NativeListIO>()
    for (const row of rawSessions) {
      const preview = getNativeSessionIOPreview(row.ioPreview)
      if (preview)
        previews.set(row.session_id, {
          input: preview.input,
          output: preview.output,
          inputSource: preview.inputSource,
          outputSource: preview.outputSource,
        })
    }
    return previews
  }, [rawSessions])

  // Older/malformed rows independently retain full IO hydration.
  const sessionIds = useMemo(
    () =>
      rawSessions
        .map((s) => s.session_id)
        .filter((id) => !!id && !sessionPreviewMap.has(id)),
    [rawSessions, sessionPreviewMap]
  )

  const sessionIoWindow = sessionDisplayData?.listWindow ?? listWindow
  const { data: sessionIoData, isFetching: sessionIoLoading } =
    useTraceListDetailsQuery({
      queryKey: [
        "nativeSessionIOBatch",
        ...sessionQueryKey.slice(0, -1),
        desensitized,
        sessionDisplayReadAt,
      ],
      request: [sessionIds, sessionIoWindow],
      queryFn: ({ signal }) =>
        fetchNativeSessionIOBatch(
          spaceId,
          {
            sessionIds,
            session_semantics: "canonical-trace-v1",
            from: sessionIoWindow[0],
            to: sessionIoWindow[1],
            agent_product: agentProduct || undefined,
            agent_uuid: agentUuid || undefined,
            sourceSystem,
          },
          signal
        ),
      enabled:
        !!spaceId &&
        !thresholdErrors.length &&
        view === "session" &&
        !desensitized &&
        sessionIds.length > 0,
    })

  const sessionIoMap = useMemo(() => {
    const map = new Map(sessionPreviewMap)
    const resp = sessionIoData
    if (!resp) return map
    for (const item of resp.data.data) {
      if (sessionIds.includes(item.id))
        map.set(item.id, hydratedSessionListIO(item))
    }
    return map
  }, [sessionPreviewMap, sessionIoData, sessionIds])

  const sessions = useMemo<NativeSessionListItem[]>(
    () =>
      rawSessions.map((s) => {
        const io = sessionIoMap.get(s.session_id)
        if (!io) return s
        return {
          ...s,
          "attributes.gen_ai.input.messages": io.input ?? undefined,
          "attributes.gen_ai.output.messages": io.output ?? undefined,
        }
      }),
    [rawSessions, sessionIoMap]
  )

  const openListTrace = (
    trace: NativeTraceListItem,
    focusSpanId?: string | null
  ) => {
    setFocusSpanId(focusSpanId ?? null)
    // Pin the window that produced this row, even during a rolling refresh.
    const bounds = { from: rowWindowFrom, to: rowWindowTo }
    const start = parseNanoToMs(trace.start_time_unix_nano)
    const timeRange =
      start === null
        ? bounds
        : computeTraceDetailTimeWindow(
            start,
            parseNanoToMs(trace.end_time_unix_nano),
            bounds
          )
    const navigationKey = detailNavigation.openFromList({
      kind: "trace",
      id: trace.trace_id,
      timeRange,
      sessionTimeRange: bounds,
      focusSpanId: focusSpanId ?? null,
    })
    setOpenedContentMatches({
      scope: contentMatchScope,
      navigationKey,
      sources: tracesResp?.meta.matchedContentSources?.[trace.trace_id] ?? [],
    })
    onTraceSelect?.(
      trace.trace_id,
      timeRange,
      undefined,
      undefined,
      focusSpanId ?? undefined,
      undefined,
      bounds
    )
  }

  const detailTimeRange = useMemo<{
    from: string | undefined
    to: string | undefined
  }>(() => {
    if (!selectedTraceId) return { from: undefined, to: undefined }
    // A detail link owns its window, including one restored by browser history.
    if (selectedTraceId === selectedTraceIdProp && selectedTraceTimeRange)
      return {
        from: selectedTraceTimeRange.from,
        to: selectedTraceTimeRange.to,
      }

    if (currentDetail?.timeRange) {
      return {
        from: currentDetail.timeRange.from,
        to: currentDetail.timeRange.to,
      }
    }

    const item = traces.find((t) => t.trace_id === selectedTraceId)
    const start = parseNanoToMs(item?.start_time_unix_nano)
    if (start !== null)
      return computeTraceDetailTimeWindow(
        start,
        parseNanoToMs(item?.end_time_unix_nano)
      )
    return {
      from: selectedTraceTimeRange?.from ?? fromTimestamp,
      to: selectedTraceTimeRange?.to ?? toTimestamp,
    }
  }, [
    currentDetail,
    fromTimestamp,
    selectedTraceId,
    selectedTraceIdProp,
    selectedTraceTimeRange,
    toTimestamp,
    traces,
  ])
  // A full Trace ID already inspected this window. Retrying it through
  // the drawer's equality filter would repeat the same over-budget read.
  const exactContentReadExceeded =
    view === "trace" &&
    traceCapacityExceeded &&
    effectiveTraceSearch.type === "traceId" &&
    effectiveTraceSearch.keyword.toLowerCase() === selectedTraceId &&
    parseNanoToMs(detailTimeRange.from) === parseNanoToMs(fromTimestamp) &&
    parseNanoToMs(detailTimeRange.to) === parseNanoToMs(toTimestamp)

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortOrder((prev) => (prev === "asc" ? "desc" : "asc"))
    } else {
      setSortField(field)
      setSortOrder("desc")
    }
    setPage(1)
  }

  const sortOptions = [
    ["timestamp", "traceLabels.timestamp"],
    ["total_tokens", "traceLabels.usage"],
    ["duration_ms", "traceFilters.duration"],
  ] as const
  const tokenSortCapacityExceeded =
    traceCapacityExceeded &&
    sortField === "total_tokens" &&
    !listFilters.content

  const columns = [
    "Timestamp",
    "Name",
    ...(showSessionColumn ? ["Session ID"] : []),
    "Input",
    "Output",
    "Usage",
    "Spans",
    "Latency",
    "Environment",
    "Tags",
  ]

  const activeMeta = view === "trace" ? meta : sessionMeta
  const activeResponse = view === "trace" ? tracesResp : sessionResponse
  const activeListLoading = view === "trace" ? isLoading : sessionsLoading
  const activeRowCount = view === "trace" ? traces.length : sessions.length
  const activeDisplayError =
    view === "trace" ? traceDisplayError : sessionDisplayError
  // Same-selection placeholder data retains pagination metadata only.
  const hasPaginationMeta =
    !!activeMeta &&
    Number.isSafeInteger(activeMeta.totalItems) &&
    activeMeta.totalItems > 0 &&
    Number.isSafeInteger(activeMeta.totalPages) &&
    activeMeta.totalPages > 0
  // A refresh can shrink the result set. Only a settled response for the
  // current selection can move us back to its last confirmed page.
  if (
    listEnabled &&
    !activeRetention.isStale &&
    !(view === "trace" ? tracePagePlaceholder : sessionPagePlaceholder) &&
    activeResponse?.data.length === 0 &&
    hasPaginationMeta &&
    page > activeMeta.totalPages
  ) {
    setPage(activeMeta.totalPages)
  }
  const showPagination =
    !thresholdErrors.length &&
    !activeDisplayError &&
    (activeListLoading || (page > 1 && activeRowCount === 0)
      ? hasPaginationMeta
      : activeRowCount > 0)
  const hasActiveContentSearch =
    (traceSearch.type === "input" || traceSearch.type === "output") &&
    traceSearch.keyword.trim().length > 0
  const showSessionMatches =
    hasActiveContentSearch ||
    !!listFilters.username ||
    !!listFilters.env ||
    !!listFilters.tags?.length
  const matchedKeyword = hasActiveContentSearch
    ? traceSearch.keyword
    : undefined
  const { adjustTraceTimeRange, captureSessionMatches } = detailNavigation
  // A direct link has no clicked row. Capture evidence if the list loads the
  // same window, so subsequent rolling results cannot replace its highlights.
  useEffect(() => {
    if (
      !showSessionMatches ||
      currentDetail?.kind !== "session" ||
      currentDetail.matches ||
      currentDetail.timeRange?.from !== sessionDisplayData?.listWindow[0] ||
      currentDetail.timeRange?.to !== sessionDisplayData?.listWindow[1]
    )
      return
    const ids = rawSessions.find(
      (row) => row.session_id === currentDetail.id
    )?.matched_trace_ids
    if (ids)
      captureSessionMatches(currentDetail.navigationKey, {
        traceIds: ids,
        keyword: matchedKeyword,
      })
  }, [
    captureSessionMatches,
    currentDetail,
    matchedKeyword,
    rawSessions,
    sessionDisplayData,
    showSessionMatches,
  ])

  const hasExternalSearch =
    view === "trace"
      ? !!traceSearch.keyword
      : !!sessionIdKeyword || hasActiveContentSearch
  const hasActiveMetadataFilters = Object.values(listFilters).some((value) =>
    Array.isArray(value) ? value.length > 0 : value !== undefined
  )
  const hasActiveListFilters = hasExternalSearch || hasActiveMetadataFilters
  const activeContentSearchType = hasActiveContentSearch
    ? t(`traceSearch.types.${traceSearch.type}`)
    : ""
  const contentSearchErrorKind: ContentSearchErrorKind | null =
    hasActiveContentSearch &&
    tracesError &&
    !traceCapacityExceeded &&
    !traceListRetention.isStale
      ? tracesQueryError instanceof ApiBusinessError &&
        Number(tracesQueryError.code) === TRACE_TEXT_SEARCH_NOT_CONFIGURED_CODE
        ? "configuration"
        : "request"
      : null
  const contentSearchError = contentSearchErrorKind
    ? {
        title: t(
          contentSearchErrorKind === "configuration"
            ? "traceSearch.configErrorTitle"
            : "traceSearch.requestErrorTitle"
        ),
        description: t(
          contentSearchErrorKind === "configuration"
            ? "traceSearch.configErrorDescription"
            : "traceSearch.requestErrorDescription"
        ),
      }
    : null

  const diagnosisScope = JSON.stringify([
    user?.user_uuid,
    spaceId,
    agentUuid,
    agentProduct,
    sourceSystem,
    timeSelectionKey,
    view,
    traceSearch,
    listFilters,
  ])
  const [checkedTraces, setCheckedTraces] = useState<{
    scope: string
    ids: string[]
  }>({ scope: diagnosisScope, ids: [] })
  const [diagnosisRun, setDiagnosisRun] = useState<{
    scope: string
    ids: string[]
  } | null>(null)
  const [diagnosisSource, setDiagnosisSource] = useState<{
    scope: string
    traceId: string
    spanId: string
  } | null>(null)
  if (checkedTraces.scope !== diagnosisScope) {
    setCheckedTraces({ scope: diagnosisScope, ids: [] })
    setDiagnosisRun(null)
  }
  const diagnosisEnabled =
    sourceSystem === "signoz" && !!agentUuid && !!user?.user_uuid
  const checkedIds =
    checkedTraces.scope === diagnosisScope ? checkedTraces.ids : []
  const openDiagnosis = (ids: string[]) => {
    if (diagnosisEnabled && ids.length > 0 && ids.length <= 10) {
      setDiagnosisSource(null)
      setDiagnosisRun({ scope: diagnosisScope, ids: [...ids] })
    }
  }
  const toggleDiagnosisTrace = (id: string, checked: boolean) =>
    setCheckedTraces((current) => {
      const ids = current.scope === diagnosisScope ? current.ids : []
      return {
        scope: diagnosisScope,
        ids: checked
          ? ids.includes(id) || ids.length >= 10
            ? ids
            : [...ids, id]
          : ids.filter((value) => value !== id),
      }
    })

  return (
    <TraceListWorkspace
      assistant={
        assistantOpen &&
        view === "trace" && (
          <TraceAssistant
            snapshotKey={JSON.stringify([
              diagnosisScope,
              pageTimeKey,
              refreshTick,
              page,
              limit,
              serverOrderBy,
              traceReadAt,
            ])}
            source="nativeTraces"
            selection={
              onAssistantRange && {
                apply: onAssistantRange,
                scope: JSON.stringify([
                  agentUuid,
                  agentProduct,
                  sourceSystem,
                  traceSearch,
                  listFilters,
                ]),
                from: fromTimestamp,
                to: toTimestamp,
                failed: !!tracesError,
              }
            }
            demoCost={demoCost}
            items={listEnabled && !isLoading && !tracesError ? rawTraces : []}
            period={
              listEnabled &&
              traceFetchStatus === "idle" &&
              !tracesError &&
              meta?.page === page &&
              meta.limit === limit
                ? {
                    source: "signoz",
                    from: fromTimestamp,
                    to: toTimestamp,
                    meta,
                    load: loadTracePage,
                    // Never widen a filtered list to an unfiltered metric.
                    metrics:
                      sourceSystem === "signoz" &&
                      agentProduct &&
                      !tracePredicates.keyword &&
                      !tracePredicates.tags &&
                      !tracePredicates.content_types &&
                      !tracePredicates.content_direction
                        ? {
                            agent_product: agentProduct,
                            agent_uuid: agentUuid || undefined,
                            filters,
                            load: (params, signal) =>
                              fetchNativeTraceMetrics(spaceId, params, signal),
                          }
                        : undefined,
                  }
                : undefined
            }
            spaceId={spaceId}
            onClose={() => setAssistantOpen(false)}
            onInspect={(id) => {
              const trace = rawTraces.find((row) => row.trace_id === id)
              if (trace) openListTrace(trace)
            }}
          />
        )
      }
      onDismiss={() => setAssistantOpen(false)}
      data-product-guide="trace-list"
      data-guide-diagnosis-source={
        diagnosisSource?.scope === diagnosisScope &&
        diagnosisSource.traceId === selectedTraceId
          ? diagnosisSource.spanId
          : undefined
      }
      data-guide-state={
        isLoading
          ? "loading"
          : traceDisplayError
            ? "error"
            : response && rawTraces.length === 0
              ? "empty"
              : response
                ? "ready"
                : "loading"
      }
      className="flex min-w-0 flex-col gap-4 overflow-x-clip px-4 pt-3 pb-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="max-w-full min-w-0 [overflow-wrap:anywhere]">
          <PageBreadcrumb
            pageTitle={t("agentAccess.trace")}
            agentProduct={agentProduct}
          />
        </div>
        <div className="ml-auto flex max-w-full min-w-0 flex-wrap items-center justify-end gap-2">
          {(
            [
              { key: "trace" as const, label: t("traceLabels.trace") },
              { key: "session" as const, label: t("traceLabels.session") },
            ] as const
          ).map((item) => (
            <Button
              key={item.key}
              variant={view === item.key ? "default" : "outline"}
              size="sm"
              aria-pressed={view === item.key}
              onClick={() => switchView(item.key)}
            >
              {item.label}
            </Button>
          ))}
          {sourceToggle}
          {view === "trace" && (
            <TraceAssistantButton
              open={assistantOpen}
              onClick={() => setAssistantOpen((v) => !v)}
            />
          )}
        </div>
      </div>

      <Card className="overflow-hidden">
        <CardHeader>
          <div className="flex w-full flex-wrap items-center gap-x-2 gap-y-1">
            <div
              className={cn(
                "flex flex-1 flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground",
                partialItems > 0 && "min-w-[min(100%,20rem)]"
              )}
            >
              {typeof activeMeta?.totalItems === "number" &&
                (!incompleteItems || activeMeta.totalItems > 0) && (
                  <span>
                    {t(
                      incompleteItems
                        ? "traceSearch.incompleteTotal"
                        : "common.total",
                      { count: activeMeta.totalItems }
                    )}
                  </span>
                )}
              {partialItems > 0 && (!incompleteItems || traces.length > 0) && (
                <span role="status" className="inline-flex items-center gap-1">
                  <Info className="size-4 shrink-0" aria-hidden="true" />
                  {incompleteItems
                    ? t("traceLabels.incompleteMatches", {
                        count: incompleteItems,
                      })
                    : t("traceLabels.partialWindow", { count: partialItems })}
                </span>
              )}
            </div>
            <div className="order-last flex w-full flex-wrap items-center gap-x-1 gap-y-0.5 sm:order-none sm:w-auto">
              {view === "trace" && (
                <TraceDisplaySwitch
                  label={t("traceLabels.showSessionIdColumn")}
                  checked={showSessionColumn}
                  onCheckedChange={(checked) => {
                    revealSessionColumn.current = checked
                    setShowSessionColumn(checked)
                    localStorage.setItem(
                      "trace-show-session-column",
                      checked ? "1" : "0"
                    )
                  }}
                />
              )}
              <TraceDisplaySwitch
                label={t("traceLabels.showIOPreview")}
                checked={!desensitized}
                onCheckedChange={(show) => {
                  setDesensitized(!show)
                  localStorage.setItem("trace-desensitized", show ? "0" : "1")
                }}
              />
            </div>
            <TraceRowDensityToggle
              density={rowDensity}
              onChange={handleDensityChange}
            />
          </div>

          {/* 第二行：筛选器 + 搜索框 */}
          {(view === "trace" || view === "session") && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {view === "trace" && (
                <>
                  <TraceListFiltersBar
                    facetScope={environmentFacetScope}
                    unavailableFacets={[
                      ...(unavailableFacets ?? []),
                      ...(
                        environmentFacets?.data.meta?.unavailableFacets ?? []
                      ).filter(
                        (key) =>
                          (key === "env" && needsEnvironmentFacets) ||
                          (key === "username" && needsUserIdentityFacets)
                      ),
                    ]}
                    facets={{
                      env: needsEnvironmentFacets
                        ? environmentFacets?.data.data.env
                        : facets?.env,
                      scene: facets?.scene,
                      username: needsUserIdentityFacets
                        ? environmentFacets?.data.data.username
                        : facets?.username,
                      tags: facets?.tags?.filter(({ value }) =>
                        isVisibleTraceTag(value)
                      ),
                    }}
                    environmentOptions={
                      needsEnvironmentFacets
                        ? {
                            onOpenChange: handleEnvironmentOpenChange,
                            loading:
                              !environmentFacets && !environmentFacetsError,
                            error: !!environmentFacetsError,
                            onRetry: () => void refetchEnvironmentFacets(),
                          }
                        : undefined
                    }
                    usernameOptions={
                      needsUserIdentityFacets
                        ? {
                            onOpenChange: handleEnvironmentOpenChange,
                            loading:
                              !environmentFacets && !environmentFacetsError,
                            error: !!environmentFacetsError,
                            onRetry: () => void refetchEnvironmentFacets(),
                          }
                        : undefined
                    }
                    loading={isLoading}
                    error={
                      !!tracesError &&
                      !traceListRetention.isStale &&
                      !hasActiveContentSearch &&
                      !traceCapacityExceeded &&
                      !notice
                    }
                    onRetry={() => void refetchTraces()}
                    filters={listFilters}
                    nativeMetrics
                    contentFilters
                    tokenMetrics
                    hasExternalSearch={hasExternalSearch}
                    onClearAll={clearAll}
                    onFilterChange={(next) => {
                      setListFilters(next)
                      setPage(1)
                    }}
                    enabledDims={["env", "username", "tags"]}
                  />
                  <select
                    aria-label={t("traceFilters.sort")}
                    className="h-8 max-w-full rounded-md border border-input bg-background px-2 text-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:hidden"
                    value={`${sortField}.${sortOrder}`}
                    onChange={(event) => {
                      const [field, direction] = event.target.value.split(".")
                      setSortField(field as SortField)
                      setSortOrder(direction as SortOrder)
                      setPage(1)
                    }}
                  >
                    {sortOptions.flatMap(([field, label]) =>
                      (["desc", "asc"] as const).map((direction) => (
                        <option
                          key={`${field}.${direction}`}
                          value={`${field}.${direction}`}
                        >
                          {t(`traceFilters.sortOrder.${direction}`, {
                            field: t(label),
                          })}
                        </option>
                      ))
                    )}
                  </select>
                  <TraceSearchBar
                    ref={traceSearchBarRef}
                    idSearchClassName="ml-auto w-full min-w-0 md:w-[280px]"
                    contentSearchEnabled
                    fuzzySearchEnabled={false}
                    traceIdValue={traceIdDraft}
                    onTraceIdChange={setTraceIdDraft}
                    onTraceIdSubmit={submitTraceIdSearch}
                    onTraceIdClear={() => {
                      setTraceIdDraft("")
                      if (traceSearch.type === "traceId") {
                        setTraceSearch({ type: "traceId", keyword: "" })
                      }
                      setPage(1)
                    }}
                    activeContentSearch={
                      traceSearch.type === "input" ||
                      traceSearch.type === "output"
                        ? traceSearch
                        : null
                    }
                    onContentSubmit={submitContentSearch}
                    onContentCancel={cancelContentSearch}
                    onContentClear={clearContentSearch}
                  />
                </>
              )}
              {view === "session" && (
                <>
                  <TraceListFiltersBar
                    facets={{
                      env: sessionFacets.env,
                      username: sessionFacets.username,
                      tags: sessionFacets.tags?.filter(({ value }) =>
                        isVisibleTraceTag(value)
                      ),
                    }}
                    loading={sessionsLoading}
                    error={
                      sessionsError && !sessionListRetention.isStale && !notice
                    }
                    onRetry={() => void refetchSessions()}
                    filters={listFilters}
                    sessionMetrics
                    hasExternalSearch={hasExternalSearch}
                    onClearAll={clearAll}
                    onFilterChange={(next) => {
                      setListFilters(next)
                      setPage(1)
                    }}
                    enabledDims={["username", "tags", "env"]}
                  />
                  <TraceSearchBar
                    ref={traceSearchBarRef}
                    idKind="session"
                    contentSearchEnabled
                    traceIdValue={sessionIdDraft}
                    onTraceIdChange={setSessionIdDraft}
                    onTraceIdSubmit={submitSessionSearch}
                    onTraceIdClear={() => {
                      setSessionIdDraft("")
                      setSessionIdKeyword("")
                      setPage(1)
                    }}
                    activeContentSearch={
                      traceSearch.type === "input" ||
                      traceSearch.type === "output"
                        ? traceSearch
                        : null
                    }
                    onContentSubmit={submitContentSearch}
                    onContentCancel={cancelContentSearch}
                    onContentClear={clearContentSearch}
                  />
                </>
              )}
            </div>
          )}
        </CardHeader>

        <CardContent>
          {!thresholdErrors.length && activeRetention.isStale ? (
            <TraceListRetryNotice
              stale
              updatedAt={activeRetention.staleUpdatedAt}
              retryAfter={activeRetention.retryAfter}
              cooldownUntil={activeRetention.cooldownUntil}
              errorDetail={(activeFailureReason ?? activeQueryError)?.message}
              onRetry={() => void refetchList()}
              className="mb-3"
            />
          ) : null}
          {thresholdErrors.length > 0 ? (
            <div role="alert" className="space-y-3 py-6 text-sm">
              <p className="text-destructive">{thresholdValidationMessage}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={clearAll}
              >
                {t("traceFilters.clearAll")}
              </Button>
            </div>
          ) : notice ? (
            notice.label === "traceLabels.listBusy" ? (
              <div className="mx-auto max-w-2xl py-6">
                <TraceListRetryNotice
                  retryAfter={activeRetention.retryAfter}
                  cooldownUntil={activeRetention.cooldownUntil}
                  errorDetail={
                    (activeFailureReason ?? activeQueryError)?.message
                  }
                  onRetry={() => void refetchList()}
                />
              </div>
            ) : (
              <div className="flex flex-col items-center gap-3 py-16 text-center">
                {notice.kind === "waiting" ? (
                  <LoaderCircle
                    className="size-5 text-muted-foreground motion-safe:animate-spin"
                    aria-hidden="true"
                  />
                ) : (
                  <Info
                    className="size-5 text-muted-foreground"
                    aria-hidden="true"
                  />
                )}
                <p
                  role={notice.kind === "error" ? "alert" : "status"}
                  className="max-w-xl text-sm text-muted-foreground"
                >
                  {t(notice.label)}
                </p>
                {notice.kind === "waiting" ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      void queryClient.cancelQueries(
                        { queryKey: activeListKey, exact: true },
                        // Show the stopped state instead of reverting to a
                        // placeholder page or a previous successful result.
                        { revert: false }
                      )
                    }
                  >
                    {t("traceLabels.stopWaiting")}
                  </Button>
                ) : notice.clearContent &&
                  view === "trace" &&
                  listFilters.content ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setListFilters({ ...listFilters, content: undefined })
                      setPage(1)
                    }}
                  >
                    {t("traceContentFilter.clear")}
                  </Button>
                ) : notice.retryable !== false ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void refetchList()}
                  >
                    {t("common.retry")}
                  </Button>
                ) : null}
              </div>
            )
          ) : view === "trace" ? (
            traceDisplayError ? (
              contentSearchError ? (
                <div className="flex min-h-72 flex-col items-center justify-center gap-3 px-6 text-center">
                  <p className="sr-only" role="alert" aria-live="assertive">
                    {contentSearchError.title} {contentSearchError.description}
                  </p>
                  <div className="flex size-12 items-center justify-center rounded-full bg-muted">
                    <SearchX
                      className="size-6 text-muted-foreground"
                      aria-hidden="true"
                    />
                  </div>
                  <div>
                    <p className="font-normal text-foreground">
                      {contentSearchError.title}
                    </p>
                    <p className="mt-1 max-w-xl text-sm text-muted-foreground">
                      {contentSearchError.description}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void refetchTraces()}
                    >
                      {t("traceSearch.retrySearch")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        traceSearchBarRef.current?.openContentSearch()
                      }
                    >
                      {t("traceSearch.editKeyword")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={clearContentSearch}
                    >
                      {t("traceSearch.clearSearch")}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={clearAll}>
                      {t("traceSearch.clearAll")}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-2 py-16 text-center">
                  <OctagonAlert className="size-5 text-destructive" />
                  <p className="text-sm text-muted-foreground">
                    {t(
                      tokenSortCapacityExceeded
                        ? "traceFilters.tokenSortCapacity"
                        : traceCapacityExceeded
                          ? "traceFilters.queryCapacity"
                          : "traceLabels.dataLoadFailed"
                    )}
                  </p>
                  {tokenSortCapacityExceeded ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setSortField("timestamp")
                        setSortOrder("desc")
                        setPage(1)
                      }}
                    >
                      {t("traceFilters.sortByTime")}
                    </Button>
                  ) : !traceCapacityExceeded ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void refetchTraces()}
                    >
                      {t("common.retry")}
                    </Button>
                  ) : null}
                </div>
              )
            ) : isLoading ? (
              <div className="flex flex-col gap-3">
                {Array.from({ length: 5 }).map((_, i) => (
                  <Skeleton key={i} className="h-10 w-full" />
                ))}
              </div>
            ) : traces.length === 0 &&
              meta?.totalItems === 0 &&
              incompleteItems > 0 ? (
              <div className="flex min-h-72 flex-col items-center justify-center gap-3 px-6 text-center">
                <Info
                  className="size-6 text-muted-foreground"
                  aria-hidden="true"
                />
                <div role="status">
                  <p>{t("traceLabels.noConfirmedMatches")}</p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {t("traceLabels.incompleteMatches", {
                      count: incompleteItems,
                    })}
                  </p>
                </div>
                <Button variant="outline" size="sm" onClick={clearAll}>
                  {t("traceSearch.clearAll")}
                </Button>
              </div>
            ) : traces.length === 0 ? (
              hasActiveContentSearch ? (
                <div className="flex min-h-72 flex-col items-center justify-center gap-3 px-6 text-center">
                  <p className="sr-only" role="status" aria-live="polite">
                    {t("traceSearch.completed", {
                      type: activeContentSearchType,
                      keyword: traceSearch.keyword,
                      count: meta?.totalItems ?? traces.length,
                    })}
                  </p>
                  <div className="flex size-12 items-center justify-center rounded-full bg-muted">
                    <SearchX
                      className="size-6 text-muted-foreground"
                      aria-hidden="true"
                    />
                  </div>
                  <div>
                    <p className="font-normal text-foreground">
                      {hasActiveMetadataFilters
                        ? t("traceSearch.combinedNoResultsTitle")
                        : t("traceSearch.noResultsTitle", {
                            type: activeContentSearchType,
                            keyword: traceSearch.keyword,
                          })}
                    </p>
                    <p className="mt-1 text-sm text-muted-foreground">
                      {t(
                        hasActiveMetadataFilters
                          ? "traceSearch.combinedFiltersHint"
                          : "traceSearch.noResultsDescription"
                      )}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {hasActiveMetadataFilters && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-8 rounded-md text-xs font-normal"
                        onClick={() => {
                          setListFilters({})
                          setPage(1)
                        }}
                      >
                        {t("traceSearch.clearOtherFilters")}
                      </Button>
                    )}
                    <Button
                      variant={hasActiveMetadataFilters ? "ghost" : "outline"}
                      size="sm"
                      className="h-8 rounded-md text-xs font-normal"
                      onClick={() =>
                        traceSearchBarRef.current?.openContentSearch()
                      }
                    >
                      {t("traceSearch.editKeyword")}
                    </Button>
                    {!hasActiveMetadataFilters && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 rounded-md text-xs font-normal"
                        onClick={clearContentSearch}
                      >
                        {t("traceSearch.clearSearch")}
                      </Button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex min-h-72 flex-col items-center justify-center gap-3 px-6 text-center">
                  <SearchX
                    className="size-6 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <p className="text-sm">
                    {t(
                      listFilters.content
                        ? "traceContentFilter.empty"
                        : "traceSearch.emptyRangeTitle"
                    )}
                  </p>
                  <p className="max-w-xl text-sm text-muted-foreground">
                    {t("traceSearch.emptyRangeDescription")}
                  </p>
                  {hasActiveListFilters && (
                    <Button variant="outline" size="sm" onClick={clearAll}>
                      {t("traceSearch.clearAll")}
                    </Button>
                  )}
                </div>
              )
            ) : (
              <>
                <div data-trace-table-viewport className="overflow-x-auto">
                  <table className="w-full border-collapse text-sm">
                    <thead className="sticky top-0 z-10">
                      <tr>
                        {diagnosisEnabled ? (
                          <th
                            scope="col"
                            className={traceHeaderCellClassName}
                            title={t("diagnose.quick.selectionHint")}
                          >
                            {t("traceLabels.select")}
                          </th>
                        ) : null}
                        {columns.map((col) => {
                          const field = SORTABLE_COLUMNS[col]
                          const isSorted = field && sortField === field
                          const label = t(TRACE_COLUMN_LABEL_KEYS[col] ?? col)
                          return (
                            <th
                              key={col}
                              ref={
                                col === "Session ID"
                                  ? onSessionHeaderMount
                                  : undefined
                              }
                              scope="col"
                              className={traceHeaderCellClassName}
                              aria-sort={
                                isSorted
                                  ? sortOrder === "asc"
                                    ? "ascending"
                                    : "descending"
                                  : undefined
                              }
                            >
                              {field ? (
                                <button
                                  type="button"
                                  className="inline-flex min-h-6 items-center gap-1 rounded-sm hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                                  aria-label={
                                    field === "total_tokens"
                                      ? t("traceFilters.sortByTokens")
                                      : field === "duration_ms"
                                        ? t("traceFilters.sortByDuration")
                                        : undefined
                                  }
                                  onClick={() => handleSort(field)}
                                >
                                  {label}
                                  {isSorted ? (
                                    sortOrder === "asc" ? (
                                      <ArrowUp
                                        aria-hidden="true"
                                        className="size-3.5"
                                      />
                                    ) : (
                                      <ArrowDown
                                        aria-hidden="true"
                                        className="size-3.5"
                                      />
                                    )
                                  ) : (
                                    <ArrowUpDown
                                      aria-hidden="true"
                                      className="size-3.5 opacity-30"
                                    />
                                  )}
                                </button>
                              ) : (
                                label
                              )}
                            </th>
                          )
                        })}
                      </tr>
                    </thead>
                    <tbody>
                      {traces.map((trace) => {
                        const traceId = trace.trace_id
                        const io = ioMap.get(traceId)
                        return (
                          <TraceRow
                            key={traceId}
                            trace={trace}
                            io={io}
                            markerLabels={markerLabels}
                            agentProduct={agentProduct}
                            onOpenSession={
                              showSessionColumn
                                ? (sessionId) =>
                                    detailNavigation.openFromList({
                                      kind: "session",
                                      id: sessionId,
                                      focusTraceId: traceId,
                                      timeRange: {
                                        from: traceIoWindow[0],
                                        to: traceIoWindow[1],
                                      },
                                    })
                                : undefined
                            }
                            sortField={sortField}
                            isSelected={traceId === selectedTraceId}
                            diagnosisSelection={
                              diagnosisEnabled
                                ? {
                                    checked: checkedIds.includes(traceId),
                                    disabled:
                                      checkedIds.length >= 10 &&
                                      !checkedIds.includes(traceId),
                                    onChange: (checked) =>
                                      toggleDiagnosisTrace(traceId, checked),
                                  }
                                : undefined
                            }
                            onClick={() => openListTrace(trace)}
                            onOpenSource={(spanId) =>
                              openListTrace(trace, spanId)
                            }
                            cellPadding={densityConfig.cellPaddingClassName}
                            textLines={densityConfig.textLines}
                            desensitized={desensitized}
                            ioLoading={traceIoLoading && !io}
                          />
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )
          ) : sessionDisplayError ? (
            <div className="flex flex-col items-center gap-2 py-16 text-center">
              <OctagonAlert className="size-5 text-destructive" />
              <p className="text-sm text-muted-foreground">
                {t("traceLabels.dataLoadFailed")}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void refetchSessions()}
              >
                {t("common.retry")}
              </Button>
            </div>
          ) : sessionsLoading ? (
            <div className="flex flex-col gap-3">
              {Array.from({ length: 5 }).map((_, i) => (
                <Skeleton key={i} className="h-10 w-full" />
              ))}
            </div>
          ) : sessions.length === 0 ? (
            <div className="flex min-h-72 flex-col items-center justify-center gap-3 px-6 text-center">
              <p className="text-sm">{t("sessionFilters.emptyTitle")}</p>
              <p className="max-w-xl text-sm text-muted-foreground">
                {t("sessionFilters.emptyDescription")}
              </p>
              {hasActiveListFilters && (
                <Button variant="outline" size="sm" onClick={clearAll}>
                  {t("traceSearch.clearAll")}
                </Button>
              )}
            </div>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-sm">
                  <thead className="sticky top-0 z-10">
                    <tr>
                      {[
                        "Last Activity",
                        "Session ID",
                        "Input",
                        "Output",
                        "Trace Count",
                        "Usage",
                        "Status",
                        "Duration",
                        "Environment",
                      ].map((col) => (
                        <th
                          key={col}
                          className="border-b border-border bg-[var(--color-bg-subtle)] px-3 py-2 text-left text-sm font-medium whitespace-nowrap text-[var(--color-text-secondary)]"
                        >
                          {col === "Duration" ? (
                            <span className="inline-flex items-center gap-1">
                              {t("sessionFilters.duration")}
                              <SessionTimeSpanTooltip
                                trigger={
                                  <button
                                    type="button"
                                    aria-label={t("labs.common.metricHelp", {
                                      metric: t("sessionFilters.duration"),
                                    })}
                                    className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                                  >
                                    <Info className="size-3.5" aria-hidden />
                                  </button>
                                }
                              >
                                {t("sessionFilters.durationHint")}
                              </SessionTimeSpanTooltip>
                            </span>
                          ) : (
                            t(TRACE_COLUMN_LABEL_KEYS[col] ?? col)
                          )}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {sessions.map((session) => {
                      const io = sessionIoMap.get(session.session_id)
                      return (
                        <SessionRow
                          key={session.session_id}
                          session={session}
                          io={io}
                          isSelected={session.session_id === selectedSessionId}
                          onClick={() => {
                            onTraceDeselect?.()
                            detailNavigation.openFromList({
                              kind: "session",
                              id: session.session_id,
                              matches:
                                showSessionMatches && session.matched_trace_ids
                                  ? {
                                      traceIds: session.matched_trace_ids,
                                      keyword: matchedKeyword,
                                    }
                                  : undefined,
                              timeRange: {
                                from: sessionIoWindow[0],
                                to: sessionIoWindow[1],
                              },
                            })
                          }}
                          onOpenSource={(source) =>
                            navigateToTrace(
                              source.traceId,
                              source.spanId,
                              session.created_at,
                              {
                                from: sessionIoWindow[0],
                                to: sessionIoWindow[1],
                              }
                            )
                          }
                          cellPadding={densityConfig.cellPaddingClassName}
                          textLines={densityConfig.textLines}
                          desensitized={desensitized}
                          ioLoading={sessionIoLoading && !io}
                        />
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
          {showPagination && (
            <TracePagination
              maxLimit={view === "session" ? 50 : undefined}
              page={page}
              totalPages={activeMeta?.totalPages ?? 1}
              totalItems={activeMeta?.totalItems ?? 0}
              totalIncomplete={incompleteItems > 0}
              limit={limit}
              setPage={setPage}
              setLimit={(v) => {
                setLimit(v)
                setPage(1)
              }}
            />
          )}
        </CardContent>
      </Card>

      {diagnosisEnabled && view === "trace" && checkedIds.length > 0 ? (
        <section
          aria-label={t("traceLabels.selectionActions")}
          className="sticky bottom-4 z-20 mx-auto flex w-fit max-w-full shrink-0 flex-wrap items-center justify-center gap-x-5 gap-y-3 rounded-2xl border border-border bg-card px-4 py-3 shadow-lg"
        >
          <span role="status" className="text-sm font-medium whitespace-nowrap">
            {t("diagnose.quick.selectedTraces", { count: checkedIds.length })}
          </span>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button size="sm" onClick={() => openDiagnosis(checkedIds)}>
              <Play className="size-3.5" aria-hidden="true" />
              {t("diagnose.quick.open")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="border-[var(--color-border-labs)] bg-[var(--color-bg-labs)] text-[var(--color-labs)] hover:bg-[var(--color-bg-labs-tag)] hover:text-[var(--color-labs)] focus-visible:ring-[var(--color-border-labs)] dark:hover:bg-[var(--color-bg-labs-tag)]"
              disabled={checkedIds.length !== 2}
              title={
                checkedIds.length !== 2
                  ? t("traceCompare.needTwoTraces")
                  : undefined
              }
              onClick={() => {
                const params = new URLSearchParams({
                  a: checkedIds[0],
                  b: checkedIds[1],
                })
                // Personal Spaces omit spaceId from the canonical URL.
                if (searchParams.has("spaceId")) params.set("spaceId", spaceId)
                const implicitSpaceReturn = params.has("spaceId")
                  ? null
                  : new URLSearchParams(searchParams)
                implicitSpaceReturn?.set("spaceId", spaceId)
                if (fromTimestamp) params.set("from", fromTimestamp)
                if (toTimestamp) params.set("to", toTimestamp)
                navigate(
                  `/trace/compare?${setAgentProductInSearch(
                    params.toString(),
                    agentProduct,
                    { agentUuid }
                  )}`,
                  {
                    state: {
                      fromTraceList: true,
                      implicitSpaceReturnSearch:
                        implicitSpaceReturn?.toString(),
                    },
                  }
                )
              }}
            >
              <GitCompareArrows className="size-3.5" aria-hidden="true" />
              {t("traceCompare.compare")}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label={t("diagnose.quick.clearSelection")}
              title={t("diagnose.quick.clearSelection")}
              onClick={() =>
                setCheckedTraces({ scope: diagnosisScope, ids: [] })
              }
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>
        </section>
      ) : null}

      <NativeTraceDetail
        spaceId={spaceId}
        userUuid={user?.user_uuid}
        allowAssistantExcerpts={!desensitized}
        agentUuid={agentUuid}
        demoCost={demoCost}
        onRunDiagnosis={
          diagnosisEnabled && selectedTraceId
            ? () => openDiagnosis([selectedTraceId])
            : undefined
        }
        traceId={selectedTraceId}
        listContentMatches={pinnedContentMatches?.sources ?? liveContentMatches}
        recoverContentMatches={
          !!selectedTraceId &&
          selectedTraceId === selectedTraceIdProp &&
          !exactContentReadExceeded &&
          !pinnedContentMatches
        }
        waitForListContentMatches={waitForListContentMatches}
        hideMediaContentMatches={desensitized}
        focusSpanId={focusSpanId}
        agentProduct={agentProduct}
        sourceSystem={sourceSystem}
        fromTimestamp={detailTimeRange.from}
        toTimestamp={detailTimeRange.to}
        navigationKey={
          currentDetail?.kind === "trace"
            ? currentDetail.navigationKey
            : undefined
        }
        sessionTimeRange={
          currentDetail?.kind === "trace"
            ? currentDetail.sessionTimeRange
            : undefined
        }
        onAdjustTimeRange={(timeRange) => {
          if (currentDetail?.kind === "trace") {
            adjustTraceTimeRange(currentDetail.navigationKey, timeRange)
          }
          onTraceTimeRangeChange?.(timeRange)
        }}
        onNavigateToTrace={navigateToTrace}
        onClose={() => {
          if (detailNavigation.returnTo) {
            changeView(detailNavigation.returnTo.kind)
          }
          detailNavigation.closeCurrent(currentDetail?.navigationKey)
        }}
        onNavigateToSession={(sessionId, focusTraceId, timeRange) => {
          const sessionDetailTimeRange =
            timeRange ??
            (detailTimeRange.from && detailTimeRange.to
              ? { from: detailTimeRange.from, to: detailTimeRange.to }
              : { from: fromTimestamp, to: toTimestamp })
          changeView("session")
          detailNavigation.openRelated({
            kind: "session",
            id: sessionId,
            timeRange: sessionDetailTimeRange,
            focusTraceId: focusTraceId ?? null,
          })
        }}
      />

      {diagnosisEnabled && diagnosisRun?.scope === diagnosisScope ? (
        <TraceDiagnosisDialog
          key={JSON.stringify([diagnosisScope, diagnosisRun.ids])}
          spaceId={spaceId}
          agentUuid={agentUuid!}
          agentProduct={agentProduct}
          userUuid={user!.user_uuid}
          traceIds={diagnosisRun.ids}
          onClose={() => setDiagnosisRun(null)}
          onOpenTrace={(traceId, spanId, createdAt) => {
            if (spanId)
              setDiagnosisSource({ scope: diagnosisScope, traceId, spanId })
            navigateToTrace(traceId, spanId, createdAt)
          }}
        />
      ) : null}

      <Sheet
        open={!!selectedSessionId}
        onOpenChange={(open) => {
          if (!open) {
            setIsSessionFullscreen(false)
            if (detailNavigation.returnTo) {
              changeView(detailNavigation.returnTo.kind)
            }
            detailNavigation.closeCurrent(currentDetail?.navigationKey)
          }
        }}
      >
        <SheetContent
          id="native-session-detail-sheet"
          tabIndex={-1}
          side="right"
          showCloseButton={false}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            requestAnimationFrame(() => {
              document.getElementById("native-session-detail-sheet")?.focus()
            })
          }}
          className={
            isSessionFullscreen
              ? "!w-screen !max-w-none p-0 focus:outline-none"
              : "!w-[70vw] !max-w-[calc(100vw-48px)] !min-w-[min(900px,calc(100vw-48px))] p-0 transition-[width] duration-200 focus:outline-none"
          }
        >
          <SheetTitle className="sr-only">
            {t("traceLabels.sessionDetail")}
          </SheetTitle>
          {selectedSessionId && (
            <NativeSessionDetailPanel
              sessionId={selectedSessionId}
              focusTraceId={
                currentDetail?.kind === "session"
                  ? currentDetail.focusTraceId
                  : undefined
              }
              sessionSemantics="canonical-trace-v1"
              matchedTraceIds={
                currentDetail?.kind === "session"
                  ? currentDetail.matches?.traceIds
                  : undefined
              }
              matchedSearchKeyword={
                currentDetail?.kind === "session"
                  ? currentDetail.matches?.keyword
                  : undefined
              }
              spaceId={spaceId}
              agentProduct={agentProduct}
              agentUuid={agentUuid || null}
              demoCost={demoCost}
              sourceSystem={sourceSystem}
              fromTimestamp={sessionTimeRange?.from ?? fromTimestamp}
              toTimestamp={sessionTimeRange?.to ?? toTimestamp}
              isFullscreen={isSessionFullscreen}
              onToggleFullscreen={() => setIsSessionFullscreen((prev) => !prev)}
              onClose={() => {
                setIsSessionFullscreen(false)
                if (detailNavigation.returnTo) {
                  changeView(detailNavigation.returnTo.kind)
                }
                detailNavigation.closeCurrent(currentDetail?.navigationKey)
              }}
              onNavigateToTrace={(traceId, startMs, endMs, spanId) => {
                setIsSessionFullscreen(false)
                setFocusSpanId(spanId ?? null)
                const traceFilters = changeView("trace")
                onTraceSelect?.(
                  traceId,
                  startMs,
                  endMs,
                  sessionTimeRange,
                  spanId,
                  traceFilters,
                  ...(sessionTimeRange ? [sessionTimeRange] : [])
                )
                detailNavigation.openRelated({
                  kind: "trace",
                  id: traceId,
                  timeRange: sessionTimeRange,
                  sessionTimeRange,
                  focusSpanId: spanId ?? null,
                })
              }}
              hideSourceLinks={desensitized}
            />
          )}
        </SheetContent>
      </Sheet>
    </TraceListWorkspace>
  )
}

function IOSourceLink({
  source,
  field,
  onOpen,
}: {
  source?: NativeIOSource | null
  field: "input" | "output"
  onOpen: (source: NativeIOSource) => void
}) {
  const { t } = useTranslation()
  if (!source) return null
  const label = t("traceLabels.source", {
    traceId: source.traceId,
    spanId: source.spanId,
  })
  return (
    <button
      type="button"
      data-io-source={field}
      aria-label={label}
      title={label}
      className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      onClick={(event) => {
        event.stopPropagation()
        onOpen(source)
      }}
    >
      <ExternalLink className="size-3" aria-hidden="true" />
    </button>
  )
}

function TraceRow({
  trace,
  io,
  markerLabels,
  agentProduct,
  sortField,
  isSelected,
  onClick,
  onOpenSource,
  onOpenSession,
  cellPadding,
  textLines,
  desensitized,
  ioLoading,
  diagnosisSelection,
}: {
  trace: NativeTraceListItem
  io?: NativeListIO
  markerLabels: MarkerLabels
  agentProduct?: string
  sortField: SortField
  isSelected: boolean
  onClick: () => void
  onOpenSource: (spanId: string) => void
  onOpenSession?: (sessionId: string) => void
  cellPadding: string
  textLines: number
  desensitized: boolean
  ioLoading: boolean
  diagnosisSelection?: {
    checked: boolean
    disabled: boolean
    onChange: (checked: boolean) => void
  }
}) {
  const { t, i18n } = useTranslation()
  const traceId = trace.trace_id
  const sessionId = trace.session_id
  const inputMessages = trace["attributes.gen_ai.input.messages"] as
    | string
    | undefined
  const outputMessages = trace["attributes.gen_ai.output.messages"] as
    | string
    | undefined
  const tags = parseTags(trace["attributes.langfuse.trace.tags"])
  const env = trace.environment
  const inputSource = desensitized ? null : (io?.inputSource ?? null)
  const outputSource = desensitized ? null : (io?.outputSource ?? null)
  const usage = getTraceListUsageSummary(trace)
  const missingValue = trace.summaryPartial ? t("traceLabels.unknown") : "-"
  const emptyUsageText = trace.usage ? missingValue : t("traceLabels.unknown")
  const timestampDisplay = formatNanoTimestamp(
    trace.start_time_unix_nano,
    i18n?.resolvedLanguage
  )
  // OTel status code 2 == ERROR. The list payload may surface it as a number
  // (2) or string ("2"/"ERROR"), so accept all shapes — mirrors SpanTimeline
  // and the execution-process view.
  const statusCode = trace.status_code as number | string | undefined
  const isError =
    statusCode === 2 || statusCode === "2" || statusCode === "ERROR"
  const latencyDisplay = formatNanoDuration(
    trace.start_time_unix_nano,
    trace.end_time_unix_nano
  )

  return (
    <tr
      data-product-guide="trace-row"
      data-guide-trace={traceId}
      className={cn(
        "cursor-pointer border-b border-border transition-colors hover:bg-accent",
        isSelected && "bg-accent"
      )}
      onClick={onClick}
    >
      {diagnosisSelection ? (
        <td
          className={`px-3 align-top ${cellPadding}`}
          onClick={(event) => event.stopPropagation()}
        >
          <Checkbox
            aria-label={t("diagnose.quick.selectTrace", { id: traceId })}
            checked={diagnosisSelection.checked}
            disabled={diagnosisSelection.disabled}
            onCheckedChange={(checked) =>
              diagnosisSelection.onChange(checked === true)
            }
          />
        </td>
      ) : null}
      <td
        className={`px-3 align-top whitespace-nowrap text-muted-foreground ${cellPadding}`}
      >
        {timestampDisplay}
      </td>
      <td
        className={cn(
          "truncate px-3 align-top text-foreground",
          trace.summaryPartial ? "max-w-[280px]" : "max-w-[200px]",
          cellPadding
        )}
      >
        <div className="flex items-center gap-1.5">
          <span
            className={cn(
              "min-w-0 truncate",
              isError ? "text-destructive" : "text-foreground"
            )}
            title={trace.name || traceId}
          >
            {agentProduct && traceId && isGenericAgentEntry(trace.name)
              ? t("traceLabels.agentTask", {
                  agent: agentProduct,
                  id: traceId.slice(0, 8),
                })
              : trace.name || traceId?.slice(0, 16) || "-"}
          </span>
          {isError && (
            <span className="shrink-0 rounded bg-destructive/10 px-1 text-xs font-medium text-destructive">
              {t("traceLabels.error")}
            </span>
          )}
          {!desensitized && !!trace.matchedContentTypes?.length && (
            <TraceContentMarker
              types={trace.matchedContentTypes}
              labels={markerLabels}
              showDetails
            />
          )}
          {trace.summaryPartial && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className="inline-flex shrink-0 cursor-pointer items-center rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <TraceBadge tone="warning" className="px-1.5">
                    {t("traceLabels.partialSummary")}
                  </TraceBadge>
                </button>
              </TooltipTrigger>
              <TooltipContent>
                {t("traceLabels.partialSummaryHint")}
              </TooltipContent>
            </Tooltip>
          )}
        </div>
        {(sortField === "total_tokens" || sortField === "duration_ms") && (
          <div className="mt-1 text-xs text-muted-foreground tabular-nums md:hidden">
            {sortField === "total_tokens" &&
              (usage.hasUsage ? (
                <CompactTraceUsage usage={usage} showDetails={false} />
              ) : (
                emptyUsageText
              ))}
            {sortField === "duration_ms" && latencyDisplay}
          </div>
        )}
      </td>
      {onOpenSession && (
        <td className={`px-3 align-top text-muted-foreground ${cellPadding}`}>
          {typeof sessionId === "string" && sessionId.trim() ? (
            <button
              type="button"
              title={sessionId}
              className="block max-w-40 truncate rounded-sm font-mono text-xs text-primary underline decoration-primary/35 underline-offset-4 hover:decoration-current focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              onClick={(event) => {
                event.stopPropagation()
                onOpenSession(sessionId)
              }}
            >
              {sessionId}
            </button>
          ) : (
            missingValue
          )}
        </td>
      )}
      <td
        className={`max-w-[200px] min-w-40 px-3 align-top text-muted-foreground ${cellPadding}`}
      >
        <div className="flex min-w-0 items-start gap-1">
          <div
            className="min-w-0 flex-1 overflow-hidden"
            style={{
              display: "-webkit-box",
              WebkitBoxOrient: "vertical",
              WebkitLineClamp: textLines,
            }}
          >
            {desensitized ? (
              "***"
            ) : trace.summaryPartial ? (
              missingValue
            ) : ioLoading && !inputMessages ? (
              <Skeleton className="h-4 w-[140px]" />
            ) : (
              extractMessageContent(inputMessages)
            )}
          </div>
          {!trace.summaryPartial ? (
            <IOSourceLink
              source={inputSource}
              field="input"
              onOpen={(source) => onOpenSource(source.spanId)}
            />
          ) : null}
        </div>
      </td>
      <td
        className={`max-w-[200px] min-w-40 px-3 align-top text-muted-foreground ${cellPadding}`}
      >
        <div className="flex min-w-0 items-start gap-1">
          <div
            className="min-w-0 flex-1 overflow-hidden"
            style={{
              display: "-webkit-box",
              WebkitBoxOrient: "vertical",
              WebkitLineClamp: textLines,
            }}
          >
            {desensitized ? (
              "***"
            ) : trace.summaryPartial ? (
              missingValue
            ) : ioLoading && !outputMessages ? (
              <Skeleton className="h-4 w-[140px]" />
            ) : (
              extractMessageContent(outputMessages)
            )}
          </div>
          {!trace.summaryPartial ? (
            <IOSourceLink
              source={outputSource}
              field="output"
              onOpen={(source) => onOpenSource(source.spanId)}
            />
          ) : null}
        </div>
      </td>
      <td
        className={`px-3 align-top font-mono text-xs whitespace-nowrap text-foreground ${cellPadding}`}
      >
        <div className="max-w-80 min-w-32 whitespace-normal">
          {usage.hasUsage ? (
            <CompactTraceUsage usage={usage} />
          ) : (
            emptyUsageText
          )}
        </div>
      </td>
      <td
        className={`px-3 text-center align-top text-foreground ${cellPadding}`}
      >
        {trace.span_count ?? missingValue}
      </td>
      <td
        className={`px-3 align-top whitespace-nowrap text-foreground ${cellPadding}`}
      >
        {latencyDisplay}
      </td>
      <td
        className={`max-w-[100px] truncate px-3 align-top text-muted-foreground ${cellPadding}`}
      >
        {env || missingValue}
      </td>
      <td className={`max-w-[200px] px-3 align-top ${cellPadding}`}>
        {tags.length > 0 ? (
          <div className="flex items-center gap-1">
            <Tooltip>
              <TooltipTrigger asChild>
                <Badge
                  variant="secondary"
                  className="max-w-[150px] text-xs font-normal"
                >
                  {/* truncate must live on a block-level child: text-overflow
                      ellipsis has no effect on the inline-flex Badge itself, so
                      the tag would hard-clip without a trailing "…". min-w-0
                      lets this flex item shrink below its content width. */}
                  <span className="min-w-0 truncate">{tags[0]}</span>
                </Badge>
              </TooltipTrigger>
              <TooltipContent side="top">{tags[0]}</TooltipContent>
            </Tooltip>
            {tags.length > 1 && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Badge
                    variant="outline"
                    className="shrink-0 text-xs font-normal"
                  >
                    +{tags.length - 1}
                  </Badge>
                </TooltipTrigger>
                <TooltipContent side="top">
                  <div className="flex flex-col gap-0.5">
                    {tags.slice(1).map((tag, index) => (
                      <span key={`${tag}-${index}`}>{tag}</span>
                    ))}
                  </div>
                </TooltipContent>
              </Tooltip>
            )}
          </div>
        ) : (
          missingValue
        )}
      </td>
    </tr>
  )
}

function SessionRow({
  session,
  io,
  isSelected,
  onClick,
  onOpenSource,
  cellPadding,
  textLines,
  desensitized,
  ioLoading,
}: {
  session: NativeSessionListItem
  io?: NativeListIO
  isSelected: boolean
  onClick: () => void
  onOpenSource: (source: NativeIOSource) => void
  cellPadding: string
  textLines: number
  desensitized: boolean
  ioLoading: boolean
}) {
  const { t, i18n } = useTranslation()
  const usage = getSessionListUsageSummary(session)
  const start = session.start_time_unix_nano
  const end = session.end_time_unix_nano ?? undefined
  const duration = formatNanoDuration(start, end)
  const inputMessages = session["attributes.gen_ai.input.messages"] as
    | string
    | undefined
  const outputMessages = session["attributes.gen_ai.output.messages"] as
    | string
    | undefined
  const inputSource = desensitized ? null : (io?.inputSource ?? null)
  const outputSource = desensitized ? null : (io?.outputSource ?? null)

  return (
    <tr
      className={cn(
        "cursor-pointer border-b border-border transition-colors hover:bg-accent",
        isSelected && "bg-accent"
      )}
      onClick={onClick}
    >
      <td
        className={`px-3 align-top whitespace-nowrap text-muted-foreground ${cellPadding}`}
      >
        {formatNanoTimestamp(
          session.last_activity ?? undefined,
          i18n?.resolvedLanguage
        )}
      </td>
      <td
        className={`max-w-[240px] truncate px-3 align-top font-mono text-xs text-foreground ${cellPadding}`}
      >
        {session.session_id}
      </td>
      <td
        className={`max-w-[200px] px-3 align-top text-muted-foreground ${cellPadding}`}
      >
        <div className="flex min-w-0 items-start gap-1">
          <div
            className="min-w-0 flex-1 overflow-hidden"
            style={{
              display: "-webkit-box",
              WebkitBoxOrient: "vertical",
              WebkitLineClamp: textLines,
            }}
          >
            {desensitized ? (
              "***"
            ) : ioLoading && !inputMessages ? (
              <Skeleton className="h-4 w-[140px]" />
            ) : (
              extractMessageContent(inputMessages)
            )}
          </div>
          <IOSourceLink
            source={inputSource}
            field="input"
            onOpen={onOpenSource}
          />
        </div>
      </td>
      <td
        className={`max-w-[200px] px-3 align-top text-muted-foreground ${cellPadding}`}
      >
        <div className="flex min-w-0 items-start gap-1">
          <div
            className="min-w-0 flex-1 overflow-hidden"
            style={{
              display: "-webkit-box",
              WebkitBoxOrient: "vertical",
              WebkitLineClamp: textLines,
            }}
          >
            {desensitized ? (
              "***"
            ) : ioLoading && !outputMessages ? (
              <Skeleton className="h-4 w-[140px]" />
            ) : (
              extractMessageContent(outputMessages)
            )}
          </div>
          <IOSourceLink
            source={outputSource}
            field="output"
            onOpen={onOpenSource}
          />
        </div>
      </td>
      <td
        className={`px-3 text-center align-top text-foreground ${cellPadding}`}
      >
        <div>{session.trace_count}</div>
        {session.matched_trace_count !== undefined &&
          session.matched_trace_count < session.trace_count && (
            <div className="text-xs text-muted-foreground">
              {t("sessionFilters.matchedCount", {
                count: session.matched_trace_count,
              })}
            </div>
          )}
      </td>
      <td
        className={`px-3 align-top whitespace-nowrap text-foreground ${cellPadding}`}
      >
        <div className="max-w-80 min-w-32 whitespace-normal">
          {usage.hasUsage ? (
            <CompactTraceUsage usage={usage} />
          ) : (
            t("traceLabels.unknown")
          )}
        </div>
      </td>
      <td className={`px-3 align-top whitespace-nowrap ${cellPadding}`}>
        <SessionStatusLabel session={session} />
      </td>
      <td
        className={`px-3 align-top whitespace-nowrap text-muted-foreground ${cellPadding}`}
      >
        {duration === "-" ? (
          duration
        ) : (
          <SessionTimeSpanTooltip
            trigger={
              <button
                type="button"
                className="cursor-pointer rounded-sm underline decoration-dotted underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                {duration}
              </button>
            }
          >
            <SessionTimeSpanDetails start={start} end={end} />
          </SessionTimeSpanTooltip>
        )}
      </td>
      <td
        className={`px-3 align-top whitespace-nowrap text-muted-foreground ${cellPadding}`}
      >
        {session.environment || "-"}
      </td>
    </tr>
  )
}

function SessionTimeSpanTooltip({
  trigger,
  children,
}: {
  trigger: ReactElement
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const focusedTrigger = useRef<HTMLElement | null>(null)
  return (
    <Tooltip
      open={open}
      onOpenChange={(nextOpen) => {
        const focused = focusedTrigger.current
        if (nextOpen && focused) {
          // The browser can scroll the table when Tab moves to the trigger.
          // Open after that scroll so Radix does not immediately dismiss it.
          requestAnimationFrame(() => {
            if (focused === focused.ownerDocument.activeElement) setOpen(true)
          })
        } else {
          setOpen(nextOpen)
        }
      }}
    >
      <TooltipTrigger
        asChild
        onFocus={(event) => {
          focusedTrigger.current = event.currentTarget
        }}
        onBlur={() => {
          focusedTrigger.current = null
        }}
      >
        {trigger}
      </TooltipTrigger>
      <TooltipContent
        sideOffset={6}
        collisionPadding={12}
        className="max-w-[min(22rem,calc(100vw-1.5rem))] data-closed:animate-none!"
      >
        {children}
      </TooltipContent>
    </Tooltip>
  )
}

function SessionTimeSpanDetails({
  start,
  end,
}: {
  start?: string
  end?: string
}) {
  const { t, i18n } = useTranslation()
  const language = i18n.resolvedLanguage
  return (
    <div className="space-y-1 tabular-nums">
      <div>
        {t("timeFilter.startTime")}:{" "}
        {formatNanoTimestamp(start, language, "seconds-offset")}
      </div>
      <div>
        {t("timeFilter.endTime")}:{" "}
        {formatNanoTimestamp(end, language, "seconds-offset")}
      </div>
      <div>
        {t("sessionFilters.duration")}:{" "}
        {formatWholeSecondNanoDuration(start, end)}
      </div>
    </div>
  )
}
