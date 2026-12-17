import {
  TraceAssistant,
  TraceAssistantButton,
} from "@/components/traces/assistant/TraceAssistant"
import {
  ApiBusinessError,
  isSpaceAccessDenied,
  throwOnApiError,
} from "@/lib/api"
import { writeClipboardText } from "@/lib/clipboard"
import { parseStructuredTraceJson } from "@/components/traces/shared/traceJson"
import {
  DemoDataBadge,
  DemoExamplesButton,
} from "@/components/product-guide/DemoControls"
import { CostSummary } from "@/features/model-pricing/CostSummary"
import { usePricingCurrency } from "@/features/model-pricing/PricingCurrency"
import {
  useState,
  useMemo,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useId,
  type FormEvent,
} from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { useSearchParams } from "react-router-dom"
import { isTraceBusyError } from "@/agents/traces/tracePreparation"
import {
  parseTraceContentFilter,
  traceContentQuery,
} from "@/agents/traces/traceContentFilter"
import type { TraceQueryTimeRange } from "@/agents/types/langfuse"
import {
  formatTraceTimeRangeDisplay,
  getDateTimeLocalInputOptions,
  isValidTraceTimeRange,
  normalizeTraceTimeBound,
  resolveDateTimeLocalInputValue,
  toDateTimeLocalInputValue,
} from "@/agents/traces/sofaTraceTime"
import {
  Search,
  ChevronsDownUp,
  ChevronsUpDown,
  X,
  Maximize2,
  Minimize2,
  Copy,
  Check,
  ChevronLeft,
  ExternalLink,
  Share2,
  Download,
  ChevronUp,
  ChevronDown,
  ChartNoAxesGantt,
  WrapText,
  ListFilter,
  Settings2,
} from "lucide-react"
import { toast } from "sonner"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Badge } from "@/components/ui/badge"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card"
import { TraceDiagnosisHistory } from "@/components/diagnose/TraceDiagnosisHistory"
import { IOSection, DetailSection, MetadataTree } from "./shared/MetadataTree"
import { formatJsonHighlighted } from "./shared/JsonDetailWidgets"
import {
  TraceContentModeToggle,
  type TraceContentMode,
} from "./shared/TraceContentModeToggle"
import { deepParseJson } from "./shared/utils"
import { TraceEnhancedContent } from "./shared/TraceEnhancedContent"
import { spanIO } from "./spanIO"
import {
  fetchNativeTraceDetail,
  fetchNativeTraceList,
  type NativeTraceSourceSystem,
} from "./api"
import { SpanTree } from "./SpanTree"
import { TraceDetailLayout } from "./TraceDetailLayout"
import { SpanFilterBar } from "./SpanFilterBar"
import { TraceContentIndex } from "./TraceContentIndex"
import {
  buildTraceContentIndex,
  isFileContentTopic,
  outlineContentMatches,
} from "./traceContentIndexData"
import {
  traceContentSources,
  type TraceContentSource,
  type TraceContentTopic,
} from "./traceContent"
import {
  createSpanFilters,
  filterSpans,
  filterSpanTree,
  getCompletedTurnToolErrorIds,
  getSpanFilterOptions,
  getSpanSubtreeIds,
  hasSpanFilters,
  type SpanFilters,
} from "./spanFilters"
import { SpanTimeline } from "./SpanTimeline"
import { SpanGraphView } from "./graph"
import { SpanDetailPanel } from "./SpanDetailPanel"
import { SpanDetailErrorBoundary } from "./SpanDetailErrorBoundary"
import { ModelBadge, TraceBadge } from "./shared/TraceBadge"
import { getModelSpanPresentation } from "@/components/traces/shared/modelSpanPresentation"
import { TraceUserInput } from "@/components/traces/shared/TraceUserInputSummary"
import { TraceMediaOutputs } from "@/components/traces/shared/TraceMediaSummary"
import {
  collectTraceUserInput,
  type UserInputSource,
  type UserInputMessage,
} from "@/components/traces/shared/traceUserInput"
import { TraceProcessView } from "./TraceProcessView"
import { buildTraceProcess, resolveRecordedOutput } from "./traceProcess"
import {
  findProcessEntry,
  type TraceProcessLocation,
} from "./traceProcessNavigation"
import { TraceOverviewValue } from "./TraceOverviewValue"
import { documentationUrl } from "@/lib/documentation"
import { CompactTraceUsage } from "./CompactTraceUsage"
import {
  getCanonicalTraceUsageSummary,
  getLegacyTraceDetailUsageSummary,
  traceUsageNotes,
  type TraceUsageSummary,
} from "./traceUsage"
import { formatDurationMs, parseTags, parseTimestampMs } from "./format"
import { resolveNativeOutputSourceSpanId } from "./nativeTracePreview"
import {
  childToolErrorBadge,
  rootCompletionBadge,
  rootCompletionEvidence,
  summarizeChildToolErrors,
  type ChildToolErrorSummary,
  type RootCompletionEvidence,
} from "./rootCompletion"
import type {
  NativeTraceContentMatch,
  NativeTraceDetailResponse,
  OTelSpan,
} from "./types"
import {
  findNativeSpanAncestors,
  findNativeSpanSearchMatches,
  flattenNativeSpanTree,
  getNativeSpanDisplaySearchText,
} from "./spanSearch"
import { getToolSpanTitleFallback } from "./toolSpanPresentation"
import { hasExplicitErrorMarker } from "./spanStatus"
import { cn } from "@/lib/utils"
import { ShareDialog } from "@/components/traces/ShareDialog"
import { DecisionSummary } from "@/components/labs/decision/DecisionSummary"
import {
  enrichDecisionSpans,
  resolveDecisionSpanInfo,
} from "@/components/labs/decision/decisionDisplay"
import { resolveMcpSpanInfo } from "@/labs/mcp/mcpDisplay"
import { MemoryTraceSummary } from "@/labs/memory/MemoryTraceSummary"
import { McpTraceSummary } from "@/labs/mcp/McpTraceSummary"
import { SkillTraceSummary } from "@/labs/skill/SkillTraceSummary"
import { ContextCompactionCard } from "@/labs/context-compaction/ContextCompactionCard"
import type { ContextCompactionSource } from "@/labs/context-compaction/contextCompaction"
import { LabsMetricLabel } from "@/components/labs/shared/LabsMetricLabel"
import {
  buildNativeTraceExport,
  buildSpanTree,
  downloadJson,
  sanitizeTraceFilename,
} from "@/components/traces/shared/traceExport"

type ViewMode = "tree" | "graph" | "timeline"

function useChainPreference(key: string, defaultValue: boolean) {
  const [value, setValue] = useState(() => {
    try {
      const saved = localStorage.getItem(key)
      return saved === "1" ? true : saved === "0" ? false : defaultValue
    } catch {
      return defaultValue
    }
  })
  useEffect(() => {
    try {
      localStorage.setItem(key, value ? "1" : "0")
    } catch {
      // Keep the current-page preference when browser storage is unavailable.
    }
  }, [key, value])
  return [value, setValue] as const
}

function useThresholdPreference(
  key: string,
  defaultValue: number,
  integer = false
) {
  const [value, setValue] = useState(() => {
    try {
      const saved = localStorage.getItem(key)
      const parsed = saved?.trim() ? Number(saved) : NaN
      return Number.isFinite(parsed) &&
        parsed >= 0 &&
        (!integer || Number.isSafeInteger(parsed))
        ? parsed
        : defaultValue
    } catch {
      return defaultValue
    }
  })
  useEffect(() => {
    try {
      localStorage.setItem(key, String(value))
    } catch {
      /* Session-only fallback. */
    }
  }, [key, value])
  return [value, setValue] as const
}

interface NativeTraceDetailProps {
  spaceId: string
  userUuid?: string
  focusSpanId?: string | null
  traceId: string | null
  listContentMatches?: readonly NativeTraceContentMatch[]
  recoverContentMatches?: boolean
  waitForListContentMatches?: boolean
  hideMediaContentMatches?: boolean
  agentProduct?: string
  agentUuid?: string | null
  demoCost?: boolean
  sourceSystem?: NativeTraceSourceSystem
  fromTimestamp?: string
  toTimestamp?: string
  navigationKey?: number
  sessionTimeRange?: TraceQueryTimeRange | null
  onAdjustTimeRange?: (range: { from: string; to: string }) => void
  onClose: () => void
  onRunDiagnosis?: () => void
  onNavigateToSession?: (
    sessionId: string,
    focusTraceId?: string,
    timeRange?: TraceQueryTimeRange
  ) => void
  /** Lets in-detail cards (e.g. the MCP drawer's recent calls) switch the
   * page to another trace and focus a span there. */
  onNavigateToTrace?: import("@/agents/types/trace").NavigateToTraceSpan
  traceData?: NativeTraceDetailResponse | null
  /** Labs MCP/decision APIs are reachable; public trace links must pass false. */
  labsApi?: boolean
  showHeaderActions?: boolean
  /** Use authorized structured results locally without enabling excerpt selection. */
  allowAssistantEvidence?: boolean
  allowAssistantExcerpts?: boolean
  focusSpanUnavailableMessage?: string
  shareBanner?: React.ReactNode
}

interface AdjustRangeInitialState {
  from: string | undefined
  to: string | undefined
  fromInput: string
  toInput: string
  fromOffset: string
  toOffset: string
}

function matchingDateTimeLocalOffset(
  value: string | undefined,
  input: string
): string {
  const targetMs = value ? parseTimestampMs(value) : null
  if (targetMs === null) return ""
  return (
    getDateTimeLocalInputOptions(input).find((option) => {
      const optionMs = parseTimestampMs(option.value)
      return optionMs !== null && optionMs === targetMs
    })?.value ?? ""
  )
}

const KNOWN_IO_KEYS = new Set([
  "gen_ai.input.messages",
  "gen_ai.output.messages",
  "langfuse.observation.input",
  "langfuse.observation.output",
  "gen_ai.request.model",
  "gen_ai.response.model",
  "gen_ai.usage.input_tokens",
  "gen_ai.usage.output_tokens",
  "gen_ai.span.kind",
  "langfuse.trace.tags",
  "gen_ai.conversation.id",
  "ant.username",
  "ant.agent.env",
])

function extractRootSpan(spans: OTelSpan[]): OTelSpan | null {
  if (spans.length === 0) return null
  let earliest = spans[0]
  for (const s of spans) {
    if (!s.parent_span_id) return s
    const sTime = s.start_time_unix_nano
      ? new Date(s.start_time_unix_nano).getTime()
      : Infinity
    const eTime = earliest.start_time_unix_nano
      ? new Date(earliest.start_time_unix_nano).getTime()
      : Infinity
    if (sTime < eTime) earliest = s
  }
  return earliest
}

function spanNameWithToolFallback(span: OTelSpan): string {
  return getToolSpanTitleFallback(span)?.displayName ?? span.name
}

// A source revision also detects updates confined to span bodies.
// Storage may return equal-timestamp rows in a different order between the reads.
function previewSnapshot(trace: NativeTraceDetailResponse): string | null {
  if (
    !trace.meta?.complete ||
    trace.meta.expectedSpanCount !== trace.spans.length ||
    !trace.spans.length ||
    trace.spans.some(
      (span) =>
        span.contentUnavailableReason === "span_payload_limit" ||
        typeof span.source_row_revision !== "string" ||
        !span.source_row_revision.trim()
    )
  )
    return null
  const rows = trace.spans.map(
    (span) =>
      [
        span.span_id,
        span.source_row_revision,
        span.trace_id,
        span.parent_span_id,
        span.name,
        span.kind,
        span.start_time_unix_nano,
        span.end_time_unix_nano,
        span.duration_nano,
        span.status?.code ?? span.status_code,
        String(
          span.attributes?.["langfuse.observation.level"] ?? ""
        ).toUpperCase() === "ERROR",
      ] as const
  )
  rows.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return JSON.stringify([trace.traceId, trace.meta.from, trace.meta.to, rows])
}

function parseJsonString(value: unknown): unknown {
  if (typeof value !== "string") return value ?? null
  return parseStructuredTraceJson(value) ?? value
}

function canonicalMessageText(value: unknown): string | null {
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    const parts = value.flatMap((part): string[] => {
      if (typeof part === "string") return [part]
      if (!part || typeof part !== "object" || Array.isArray(part)) return []
      const record = part as Record<string, unknown>
      if (
        record.type !== undefined &&
        !["text", "input_text", "output_text"].includes(String(record.type))
      )
        return []
      if (typeof record.text === "string") return [record.text]
      if (typeof record.content === "string") return [record.content]
      return []
    })
    return parts.length > 0 ? parts.join("\n") : null
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    if (Object.hasOwn(record, "content"))
      return canonicalMessageText(record.content)
    if (Object.hasOwn(record, "parts"))
      return canonicalMessageText(record.parts)
  }
  return null
}

function canonicalInputSource({
  value,
  sourceSpanId,
  span,
  rootSpan,
  fallbackName,
}: {
  value: unknown
  sourceSpanId: string
  span?: OTelSpan
  rootSpan: OTelSpan | null
  fallbackName: string
}): UserInputSource {
  return {
    id: span?.span_id ?? sourceSpanId,
    name: span
      ? spanNameWithToolFallback(span) || span.span_id
      : sourceSpanId || fallbackName,
    isRoot: Boolean(span && span.span_id === rootSpan?.span_id),
    messages: [
      {
        index: 0,
        content: value,
        text: canonicalMessageText(value),
        copyText:
          typeof value === "string"
            ? value
            : (JSON.stringify(value, null, 2) ?? ""),
      },
    ],
  }
}

function traceHasExplicitInput(spans: OTelSpan[]): boolean {
  return spans.some((span) => {
    const attrs = span.attributes ?? {}
    return (
      Object.hasOwn(attrs, "langfuse.trace.input") &&
      attrs["langfuse.trace.input"] !== null &&
      attrs["langfuse.trace.input"] !== undefined
    )
  })
}

function getRemainingAttributes(
  attrs: Record<string, unknown> | undefined
): Record<string, unknown> | null {
  if (!attrs) return null
  const remaining: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(attrs)) {
    if (!KNOWN_IO_KEYS.has(key)) {
      remaining[key] = val
    }
  }
  return Object.keys(remaining).length > 0 ? remaining : null
}

function HeaderIconButton({
  label,
  children,
  onClick,
}: {
  label: string
  children: React.ReactNode
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={label}
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  )
}

export function NativeTraceDetail({
  spaceId,
  userUuid,
  traceId,
  listContentMatches,
  recoverContentMatches = false,
  waitForListContentMatches = false,
  hideMediaContentMatches = false,
  focusSpanId,
  agentProduct,
  agentUuid,
  demoCost,
  sourceSystem = "signoz",
  fromTimestamp,
  toTimestamp,
  navigationKey,
  sessionTimeRange,
  onAdjustTimeRange,
  onClose,
  onRunDiagnosis,
  onNavigateToSession,
  onNavigateToTrace,
  traceData: externalTraceData,
  labsApi = true,
  showHeaderActions = true,
  allowAssistantExcerpts = false,
  allowAssistantEvidence = allowAssistantExcerpts,
  focusSpanUnavailableMessage,
  shareBanner,
}: NativeTraceDetailProps) {
  const { t, i18n } = useTranslation()
  const [searchParams] = useSearchParams()
  const pricingCurrency = usePricingCurrency()
  const sheetRef = useRef<HTMLDivElement>(null)
  const [viewMode, setViewMode] = useState<ViewMode>("tree")
  const [requestedSpanId, setSelectedSpanId] = useState<string | null>(
    focusSpanId ?? null
  )
  const [selectedEventSource, setSelectedEventSource] =
    useState<ContextCompactionSource | null>(null)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [tab, setTab] = useState<"preview" | "process">("preview")
  const [selectedIO, setSelectedIO] = useState<"input" | "output">()
  const [contentSource, setContentSource] = useState<TraceContentSource | null>(
    null
  )
  const [contentFocusRequest, setContentFocusRequest] = useState(0)
  const [loadedContent, setLoadedContent] = useState<{
    key: string
    spanId: string
    sources: TraceContentSource[]
  } | null>(null)
  const [processVisited, setProcessVisited] = useState(false)
  const [processLocation, setProcessLocation] = useState<TraceProcessLocation>()
  const returnFocus = useRef<HTMLElement | null>(null)
  const backButton = useRef<HTMLButtonElement>(null)
  const tabButtons = useRef<
    Partial<Record<"preview" | "process", HTMLButtonElement | null>>
  >({})
  const [formatMode, setFormatMode] = useState<"formatted" | "json">(
    "formatted"
  )
  const [contentMode, setContentMode] = useState<TraceContentMode>("enhanced")
  const [callListOpen, setCallListOpen] = useState(!focusSpanId)
  const [adjustedRange, setAdjustedRange] = useState<{
    key: string
    from: string
    to: string
  } | null>(null)
  const [adjustOpenKey, setAdjustOpenKey] = useState<string | null>(null)
  const [adjustFrom, setAdjustFrom] = useState("")
  const [adjustTo, setAdjustTo] = useState("")
  const [adjustInitialRange, setAdjustInitialRange] =
    useState<AdjustRangeInitialState | null>(null)
  const [adjustFromTouched, setAdjustFromTouched] = useState(false)
  const [adjustToTouched, setAdjustToTouched] = useState(false)
  const [adjustFromOffset, setAdjustFromOffset] = useState("")
  const [adjustToOffset, setAdjustToOffset] = useState("")
  const [adjustError, setAdjustError] = useState(false)
  const normalizedFromTimestamp =
    normalizeTraceTimeBound(fromTimestamp) ?? undefined
  const normalizedToTimestamp =
    normalizeTraceTimeBound(toTimestamp) ?? undefined
  const normalizedSessionFromTimestamp =
    normalizeTraceTimeBound(sessionTimeRange?.from) ?? undefined
  const normalizedSessionToTimestamp =
    normalizeTraceTimeBound(sessionTimeRange?.to) ?? undefined
  const boundsKey = `${traceId ?? ""}|${normalizedFromTimestamp ?? ""}|${normalizedToTimestamp ?? ""}|${navigationKey ?? ""}`
  const adjustOpen = adjustOpenKey === boundsKey
  const effectiveFromTimestamp =
    adjustedRange?.key === boundsKey
      ? adjustedRange.from
      : normalizedFromTimestamp
  const effectiveToTimestamp =
    adjustedRange?.key === boundsKey ? adjustedRange.to : normalizedToTimestamp
  const navigateToSession = useCallback(
    (sessionId: string, focusTraceId?: string) => {
      if (!onNavigateToSession) return
      const adjusted =
        adjustedRange?.key === boundsKey &&
        isValidTraceTimeRange(adjustedRange.from, adjustedRange.to)
          ? { from: adjustedRange.from, to: adjustedRange.to }
          : undefined
      const listWindow =
        normalizedSessionFromTimestamp &&
        normalizedSessionToTimestamp &&
        isValidTraceTimeRange(
          normalizedSessionFromTimestamp,
          normalizedSessionToTimestamp
        )
          ? {
              from: normalizedSessionFromTimestamp,
              to: normalizedSessionToTimestamp,
            }
          : undefined
      const detailWindow =
        effectiveFromTimestamp &&
        effectiveToTimestamp &&
        isValidTraceTimeRange(effectiveFromTimestamp, effectiveToTimestamp)
          ? { from: effectiveFromTimestamp, to: effectiveToTimestamp }
          : undefined
      const timeRange = adjusted ?? listWindow ?? detailWindow
      if (timeRange) {
        onNavigateToSession(sessionId, focusTraceId, timeRange)
      } else {
        onNavigateToSession(sessionId, focusTraceId)
      }
    },
    [
      adjustedRange,
      boundsKey,
      effectiveFromTimestamp,
      effectiveToTimestamp,
      normalizedSessionFromTimestamp,
      normalizedSessionToTimestamp,
      onNavigateToSession,
    ]
  )
  const effectiveFormat = contentMode === "enhanced" ? "formatted" : formatMode
  const [copied, setCopied] = useState(false)
  const [globalCollapsed, setGlobalCollapsed] = useState(false)
  const [assistantOpen, setAssistantOpen] = useState<boolean | null>(null)
  const [showTimingBars, setShowTimingBars] = useChainPreference(
    "trace-chain-timing-bars",
    false
  )
  const [wrapLabels, setWrapLabels] = useChainPreference(
    "trace-chain-wrap-labels",
    true
  )
  const [searchTerm, setSearchTerm] = useState("")
  const [debouncedSearch, setDebouncedSearch] = useState("")
  const [searchMatchIndex, setSearchMatchIndex] = useState(0)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [filters, setFilters] = useState<SpanFilters>(createSpanFilters)
  const [filtersExpanded, setFiltersExpanded] = useState(false)
  const [branchSpanId, setBranchSpanId] = useState<string | null>(null)
  const [compactRepeats, setCompactRepeats] = useChainPreference(
    "trace-chain-compact-repeats",
    false
  )
  const [durationDefaultMs, setDurationDefaultMs] = useThresholdPreference(
    "trace-filter-duration-ms",
    1000
  )
  const [tokenDefault, setTokenDefault] = useThresholdPreference(
    "trace-filter-tokens",
    10000,
    true
  )
  const handleFiltersChange = useCallback(
    (next: SpanFilters) => {
      setFilters(next)
      setSearchMatchIndex(0)
      setGlobalCollapsed(false)
      if (next.minDurationMs !== null) setDurationDefaultMs(next.minDurationMs)
      if (next.minTokens !== null) setTokenDefault(next.minTokens)
    },
    [setDurationDefaultMs, setTokenDefault]
  )
  /* eslint-disable react-hooks/set-state-in-effect -- active conditions belong to the current trace, preferences do not */
  useEffect(() => {
    setAssistantOpen(null)
    setFilters(createSpanFilters())
    setFiltersExpanded(false)
    setBranchSpanId(null)
    setTab("preview")
    setSelectedIO(undefined)
    setContentSource(null)
    setProcessVisited(false)
    setProcessLocation(undefined)
    returnFocus.current = null
    setCallListOpen(true)
    setSearchTerm("")
    setDebouncedSearch("")
    setSearchMatchIndex(0)
    setSelectedEventSource(null)
    if (debounceRef.current) clearTimeout(debounceRef.current)
  }, [traceId, spaceId, sourceSystem])
  /* eslint-enable react-hooks/set-state-in-effect */
  const [shareOpen, setShareOpen] = useState(false)

  const handleSearchChange = useCallback((value: string) => {
    setSearchTerm(value)
    setContentSource(null)
    setSearchMatchIndex(0)
    if (debounceRef.current) clearTimeout(debounceRef.current)
    if (!value.trim()) {
      setDebouncedSearch("")
      return
    }
    debounceRef.current = setTimeout(() => setDebouncedSearch(value), 200)
  }, [])

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [])

  const queryClient = useQueryClient()
  const readId = useId()
  const traceDetailKey = useMemo(
    () => [
      "nativeTraceDetail",
      spaceId,
      userUuid,
      traceId,
      agentProduct,
      agentUuid,
      sourceSystem,
      effectiveFromTimestamp,
      effectiveToTimestamp,
      readId,
    ],
    [
      spaceId,
      userUuid,
      traceId,
      agentProduct,
      agentUuid,
      sourceSystem,
      effectiveFromTimestamp,
      effectiveToTimestamp,
      readId,
    ]
  )
  const downloadScope = JSON.stringify(traceDetailKey)
  const downloadController = useRef<AbortController | null>(null)
  useLayoutEffect(() => {
    const controller = new AbortController()
    downloadController.current = controller
    return () => controller.abort()
  }, [downloadScope])
  // An outline has no content-mode-dependent bodies. Keep it mounted while
  // the selected node loads its Original or Enhanced representation.
  const cachedTrace = (mode: TraceContentMode) =>
    queryClient.getQueryData<
      Awaited<ReturnType<typeof fetchNativeTraceDetail>>
    >([...traceDetailKey, mode])?.data
  const traceMode = cachedTrace(contentMode)
    ? contentMode
    : ((["enhanced", "raw"] as const).find(
        (mode) => cachedTrace(mode)?.view === "outline"
      ) ?? contentMode)
  const canReadTrace = !externalTraceData && !!spaceId && !!traceId
  const {
    data,
    dataUpdatedAt,
    isLoading: queryLoading,
    isFetching,
    error,
    isError,
    refetch,
  } = useQuery({
    queryKey: [...traceDetailKey, traceMode],
    queryFn: ({ signal }) =>
      fetchNativeTraceDetail(spaceId, traceId!, {
        agentProduct,
        agentUuid,
        from: effectiveFromTimestamp,
        to: effectiveToTimestamp,
        sourceSystem,
        mediaView: traceMode !== "raw",
        allowOutline: sourceSystem === "signoz",
        signal,
      }).then(throwOnApiError),
    enabled: canReadTrace,
    // Show offline failures immediately and recheck access on reconnect.
    networkMode: "offlineFirst",
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  })
  const firstDetail =
    !isFetching && !isError && data?.code === 0 ? data.data : null
  const outlineDetail =
    !externalTraceData && firstDetail?.view === "outline" ? firstDetail : null
  // Node bodies, Skill relations and full previews belong to this outline,
  // independent of which node or content mode is currently selected.
  const outlineReadKey = outlineDetail
    ? JSON.stringify([
        downloadScope,
        dataUpdatedAt,
        outlineDetail.meta?.canReadSensitiveContent,
      ])
    : undefined
  const releaseOutline = useCallback(() => {
    if (!outlineReadKey) return
    for (const queryKey of [
      ["nativeSpanDetail", spaceId, userUuid, traceId, outlineReadKey],
      [...traceDetailKey, "small-preview", outlineReadKey],
    ]) {
      // Let cancellation and observer teardown finish before removing entries.
      // The scheduler still drains any request already admitted by the server.
      void queryClient.cancelQueries({ queryKey }).then(() => {
        queryClient.removeQueries({ queryKey })
      })
    }
  }, [queryClient, spaceId, userUuid, traceId, traceDetailKey, outlineReadKey])
  useEffect(() => releaseOutline, [releaseOutline])
  const snapshot = useMemo(
    () =>
      outlineDetail?.meta?.fullPreviewAvailable === true
        ? previewSnapshot(outlineDetail)
        : null,
    [outlineDetail]
  )
  const detailFrom =
    effectiveFromTimestamp ?? outlineDetail?.meta?.from?.toString()
  const detailTo = effectiveToTimestamp ?? outlineDetail?.meta?.to?.toString()
  const preview = useQuery({
    queryKey: [
      ...traceDetailKey,
      "small-preview",
      outlineReadKey,
      snapshot,
      contentMode,
    ],
    enabled:
      !!snapshot &&
      !isFetching &&
      !!spaceId &&
      !!traceId &&
      sourceSystem === "signoz",
    queryFn: async ({ signal }) => {
      const response = await fetchNativeTraceDetail(spaceId, traceId!, {
        agentProduct,
        agentUuid,
        sourceSystem,
        from: detailFrom,
        to: detailTo,
        mediaView: contentMode !== "raw",
        smallPreview: true,
        signal,
      }).then(throwOnApiError)
      const full = response.data
      if (
        full?.view !== "preview" ||
        full.spans.length !== outlineDetail?.spans.length ||
        previewSnapshot(full) !== snapshot
      )
        return null
      return full
    },
    gcTime: snapshot ? undefined : 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    retry: false,
  })
  const statusCode =
    error && "statusCode" in error ? error.statusCode : undefined
  const canRetryTrace =
    canReadTrace &&
    (error instanceof TypeError ||
      isTraceBusyError(error) ||
      statusCode === 408 ||
      (typeof statusCode === "number" && statusCode >= 500) ||
      // The backend wraps upstream connection failures as HTTP 400 / 3012.
      (error instanceof ApiBusinessError && Number(error.code) === 3012))
  const failure = error instanceof ApiBusinessError ? error : data
  const incompleteTrace = Number(failure?.code) === 3035
  const recoveryReason =
    failure?.data &&
    typeof failure.data === "object" &&
    "reason" in failure.data
      ? failure.data.reason
      : undefined
  const narrowIncompleteTrace =
    recoveryReason === "span_count_mismatch" ||
    (recoveryReason === undefined &&
      failure?.message?.includes("narrow the time range"))
  const permissionLost =
    !externalTraceData &&
    ((error && isSpaceAccessDenied(error)) ||
      (snapshot && preview.error && isSpaceAccessDenied(preview.error)))
  const closeDeniedTrace = useCallback(() => {
    queryClient.removeQueries({ queryKey: traceDetailKey })
    releaseOutline()
    onClose()
  }, [queryClient, traceDetailKey, releaseOutline, onClose])
  useEffect(() => {
    if (permissionLost) closeDeniedTrace()
  }, [permissionLost, closeDeniedTrace])

  const isLoading = !externalTraceData && (queryLoading || isFetching)
  const traceDetail =
    externalTraceData ??
    (snapshot && !preview.isFetching && !preview.isError && preview.data
      ? preview.data
      : firstDetail)
  const outline = !externalTraceData && traceDetail?.view === "outline"
  const spans = useMemo(() => traceDetail?.spans ?? [], [traceDetail])
  const sourceUnavailable =
    !externalTraceData &&
    sourceSystem === "signoz" &&
    !!spaceId &&
    !!traceId &&
    (isError
      ? statusCode === 404 ||
        (error instanceof ApiBusinessError && Number(error.code) === 3019)
      : !isLoading &&
        (Number(data?.code) === 3019 || (!!traceDetail && spans.length === 0)))
  const traceTimeRangeDisplay = useMemo(
    () =>
      formatTraceTimeRangeDisplay(
        effectiveFromTimestamp,
        effectiveToTimestamp,
        { locale: i18n.resolvedLanguage || i18n.language }
      ),
    [
      effectiveFromTimestamp,
      effectiveToTimestamp,
      i18n.language,
      i18n.resolvedLanguage,
    ]
  )
  const adjustFromOptions = useMemo(
    () => getDateTimeLocalInputOptions(adjustFrom),
    [adjustFrom]
  )
  const adjustToOptions = useMemo(
    () => getDateTimeLocalInputOptions(adjustTo),
    [adjustTo]
  )
  const adjustFromId = `${readId}-adjust-from`
  const adjustToId = `${readId}-adjust-to`
  const adjustFromHelpId = `${readId}-adjust-from-offset-help`
  const adjustToHelpId = `${readId}-adjust-to-offset-help`
  const openAdjustRange = () => {
    const fromInput = toDateTimeLocalInputValue(effectiveFromTimestamp)
    const toInput = toDateTimeLocalInputValue(effectiveToTimestamp)
    const fromOffset = matchingDateTimeLocalOffset(
      effectiveFromTimestamp,
      fromInput
    )
    const toOffset = matchingDateTimeLocalOffset(effectiveToTimestamp, toInput)
    setAdjustInitialRange({
      from: effectiveFromTimestamp,
      to: effectiveToTimestamp,
      fromInput,
      toInput,
      fromOffset,
      toOffset,
    })
    setAdjustFrom(fromInput)
    setAdjustTo(toInput)
    setAdjustFromTouched(false)
    setAdjustToTouched(false)
    setAdjustFromOffset(fromOffset)
    setAdjustToOffset(toOffset)
    setAdjustError(false)
    setAdjustOpenKey(boundsKey)
  }
  const handleAdjustSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const from = adjustFromTouched
      ? resolveDateTimeLocalInputValue(adjustFrom, {
          selectedValue: adjustFromOffset,
        })
      : adjustInitialRange?.from
    const to = adjustToTouched
      ? resolveDateTimeLocalInputValue(adjustTo, {
          selectedValue: adjustToOffset,
        })
      : adjustInitialRange?.to
    if (!from || !to || !isValidTraceTimeRange(from, to)) {
      setAdjustError(true)
      return
    }
    setAdjustError(false)
    setAdjustOpenKey(null)
    setAdjustedRange({ key: boundsKey, from, to })
    if (from === effectiveFromTimestamp && to === effectiveToTimestamp) {
      void refetch()
    }
    onAdjustTimeRange?.({ from, to })
  }
  const listContentFilter = useMemo(
    () => parseTraceContentFilter(searchParams),
    [searchParams]
  )
  const tree = useMemo(() => buildSpanTree(spans), [spans])
  const rawSpanSearchMatches = useMemo(
    () =>
      findNativeSpanSearchMatches(tree, spans, debouncedSearch, (span) => {
        if (
          span.attributes &&
          (resolveDecisionSpanInfo(span.attributes) ||
            resolveMcpSpanInfo(span.attributes))
        )
          return ""
        return getNativeSpanDisplaySearchText(span, (key) => t(key))
      }),
    [tree, spans, debouncedSearch, t]
  )
  const spanById = useMemo(
    () => new Map(spans.map((s) => [s.span_id, s])),
    [spans]
  )
  const selectedSpanId =
    requestedSpanId && spanById.has(requestedSpanId) ? requestedSpanId : null
  const loadedContentKey = JSON.stringify([outlineReadKey, contentMode])
  const loadedOutlineContent =
    outline && loadedContent?.key === loadedContentKey ? loadedContent : null
  const onDirectSpanLoaded = useCallback(
    (span: OTelSpan) => {
      const outlineRevision = spanById.get(span.span_id)?.source_row_revision
      const sameRevision =
        !outlineRevision ||
        !span.source_row_revision ||
        outlineRevision === span.source_row_revision
      setLoadedContent({
        key: loadedContentKey,
        spanId: span.span_id,
        sources: sameRevision ? traceContentSources([span]) : [],
      })
    },
    [loadedContentKey, spanById]
  )
  const knownContentSources = useMemo(() => traceContentSources(spans), [spans])
  const outlineMediaPermission = traceDetail?.meta?.canReadSensitiveContent
  const canReadOutlineMedia =
    !hideMediaContentMatches && outlineMediaPermission === true
  const loadedSources = useMemo(
    () =>
      loadedOutlineContent?.sources.filter(
        (source) =>
          !isFileContentTopic(source.topic) ||
          (!hideMediaContentMatches && outlineMediaPermission !== false)
      ) ?? [],
    [loadedOutlineContent, hideMediaContentMatches, outlineMediaPermission]
  )
  const verifiedOutline =
    outline &&
    traceDetail.traceId === traceId &&
    traceDetail.meta?.complete &&
    traceDetail.meta.expectedSpanCount === spans.length
  const listOutlineMatches = useMemo(
    () =>
      traceId && verifiedOutline
        ? outlineContentMatches(
            listContentMatches,
            spanById,
            traceId,
            canReadOutlineMedia
          )
        : [],
    [
      traceId,
      verifiedOutline,
      listContentMatches,
      spanById,
      canReadOutlineMedia,
    ]
  )
  const recoveryFilter = useMemo(() => {
    if (!listContentFilter || canReadOutlineMedia) return listContentFilter
    const types = listContentFilter.types.filter(
      (topic) => !isFileContentTopic(topic)
    )
    if (
      !types.length ||
      (listContentFilter.mode === "all" &&
        types.length < listContentFilter.types.length)
    )
      return undefined
    return { ...listContentFilter, types }
  }, [listContentFilter, canReadOutlineMedia])
  const recoveryFrom = outlineDetail?.meta?.from?.toString() ?? detailFrom
  const recoveryTo = outlineDetail?.meta?.to?.toString() ?? detailTo
  const recoveredMatches = useQuery({
    queryKey: [
      ...traceDetailKey,
      "content-matches",
      recoveryFrom,
      recoveryTo,
      recoveryFilter,
    ],
    enabled:
      recoverContentMatches &&
      !waitForListContentMatches &&
      !!recoveryFilter &&
      !!recoveryFrom &&
      !!recoveryTo &&
      verifiedOutline === true &&
      outlineDetail?.meta?.fullPreviewAvailable === false &&
      !!traceId &&
      /^[a-f0-9]{32}$/.test(traceId) &&
      !listOutlineMatches.length,
    queryFn: async ({ signal }) => {
      if (!traceId) return []
      // The exact Trace ID keeps locator recovery out of the raw-window path.
      const { data: listing } = await fetchNativeTraceList(
        spaceId,
        {
          agent_product: agentProduct,
          agent_uuid: agentUuid,
          sourceSystem,
          from: recoveryFrom,
          to: recoveryTo,
          fields: ["trace_id"],
          filters: [{ field: "trace_id", op: "=", value: traceId }],
          limit: 1,
          ...traceContentQuery(recoveryFilter),
        },
        signal
      )
      return listing?.data[0]?.trace_id === traceId
        ? (listing.meta.matchedContentSources?.[traceId] ?? [])
        : []
    },
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  })
  useEffect(() => {
    if (
      recoverContentMatches &&
      recoveredMatches.error &&
      isSpaceAccessDenied(recoveredMatches.error)
    )
      closeDeniedTrace()
  }, [recoverContentMatches, recoveredMatches.error, closeDeniedTrace])
  const recoveredContentMatches = recoverContentMatches
    ? recoveredMatches.data
    : undefined
  const loadedSpanId = loadedOutlineContent?.spanId
  const contentIndex = useMemo(() => {
    if (!verifiedOutline || !traceId) {
      return buildTraceContentIndex(knownContentSources, listContentFilter)
    }
    const matches = (
      listOutlineMatches.length
        ? listOutlineMatches
        : outlineContentMatches(
            recoveredContentMatches,
            spanById,
            traceId,
            canReadOutlineMedia
          )
    ).filter(
      (source) =>
        source.spanId !== loadedSpanId ||
        loadedSources.some(
          (loaded) =>
            loaded.topic === source.topic &&
            (!source.direction || loaded.direction === source.direction)
        )
    )
    return buildTraceContentIndex(
      [...knownContentSources, ...loadedSources],
      listContentFilter,
      matches
    )
  }, [
    knownContentSources,
    verifiedOutline,
    traceId,
    listContentFilter,
    listOutlineMatches,
    recoveredContentMatches,
    spanById,
    canReadOutlineMedia,
    loadedSpanId,
    loadedSources,
  ])
  const scopeSpanIds = useMemo(
    () => (branchSpanId ? getSpanSubtreeIds(tree, branchSpanId) : undefined),
    [tree, branchSpanId]
  )
  const branchCandidate = useMemo(() => {
    if (!selectedSpanId) return null
    const span = spanById.get(selectedSpanId)
    if (!span) return null
    const size = getSpanSubtreeIds(tree, selectedSpanId).size
    return size > 1 && size < spans.length
      ? { spanId: selectedSpanId, label: spanNameWithToolFallback(span) }
      : null
  }, [tree, selectedSpanId, spanById, spans.length])
  const activeBranchScopeSpan = branchSpanId
    ? spanById.get(branchSpanId)
    : undefined
  const handleBranchScopeChange = useCallback((spanId: string | null) => {
    setBranchSpanId(spanId)
    setSearchMatchIndex(0)
    setGlobalCollapsed(false)
  }, [])
  const decisionContexts = useMemo(() => enrichDecisionSpans(spans), [spans])

  const lowConfidenceSpanIds = useMemo(
    () =>
      new Set(
        [...decisionContexts]
          .filter(([, contexts]) =>
            contexts.some(
              ({ info }) => info.band !== null && info.band !== "high"
            )
          )
          .map(([id]) => id)
      ),
    [decisionContexts]
  )
  const searchMatchIds = useMemo(
    () =>
      debouncedSearch.trim()
        ? new Set(rawSpanSearchMatches.map((match) => match.spanId))
        : undefined,
    [debouncedSearch, rawSpanSearchMatches]
  )
  const canonicalRootId = traceDetail?.semantics?.rootObservationId
  // The fallback root used for display does not establish completion.
  const completedTurnToolErrorIds = useMemo(
    () =>
      filters.hideCompletedTurnToolErrors && canonicalRootId
        ? getCompletedTurnToolErrorIds(spans, canonicalRootId, tree)
        : undefined,
    [canonicalRootId, filters.hideCompletedTurnToolErrors, spans, tree]
  )
  const matchingSpanIds = useMemo(
    () =>
      filterSpans(spans, filters, {
        searchMatchIds,
        lowConfidenceSpanIds,
        scopeSpanIds,
        completedTurnToolErrorIds,
        exchangeRates: pricingCurrency.exchangeRates?.rates,
      }),
    [
      spans,
      filters,
      searchMatchIds,
      lowConfidenceSpanIds,
      scopeSpanIds,
      completedTurnToolErrorIds,
      pricingCurrency.exchangeRates?.rates,
    ]
  )
  const filterActive =
    hasSpanFilters(filters) || !!debouncedSearch.trim() || branchSpanId !== null
  const filteredTree = useMemo(
    () => (filterActive ? filterSpanTree(tree, matchingSpanIds) : tree),
    [filterActive, tree, matchingSpanIds]
  )
  const visibleSpanIds = useMemo(
    () => new Set(flattenNativeSpanTree(filteredTree)),
    [filteredTree]
  )
  const filterOptions = useMemo(() => getSpanFilterOptions(spans), [spans])
  const spanSearchMatches = useMemo(
    () =>
      rawSpanSearchMatches.filter((match) => matchingSpanIds.has(match.spanId)),
    [rawSpanSearchMatches, matchingSpanIds]
  )
  const revealSpan = useCallback(
    (spanId: string) => {
      if (!spanById.has(spanId)) return
      setAssistantOpen((open) => (open === null ? null : false))
      setContentSource(null)
      setSelectedIO(undefined)
      setSelectedEventSource(null)
      handleSearchChange("")
      if (!visibleSpanIds.has(spanId)) {
        setFilters(createSpanFilters())
        setBranchSpanId(null)
      }
      setSelectedSpanId(spanId)
      setCallListOpen(false)
    },
    [spanById, handleSearchChange, visibleSpanIds]
  )

  const selectVisibleSpan = useCallback(
    (spanId: string) => {
      if (!spanById.has(spanId)) return
      if (!selectedSpanId && document.activeElement instanceof HTMLElement)
        returnFocus.current = document.activeElement
      setSelectedIO(undefined)
      setContentSource(null)
      setSelectedEventSource(null)
      setSelectedSpanId(spanId)
      setAssistantOpen((open) => (open === null ? null : false))
      setCallListOpen(false)
    },
    [spanById, selectedSpanId]
  )

  const contentSourceHidden =
    contentSource !== null && !visibleSpanIds.has(contentSource.spanId)
  const focusedContentSpanId =
    contentSource?.spanId === selectedSpanId && !contentSourceHidden
      ? selectedSpanId
      : null
  const loadedFocusedSource =
    focusedContentSpanId && contentSource
      ? loadedSources.find(
          (source) =>
            source.spanId === focusedContentSpanId &&
            source.topic === contentSource.topic &&
            (!contentSource.direction ||
              source.direction === contentSource.direction)
        )
      : undefined
  const focusedContentField = focusedContentSpanId
    ? (contentSource?.attributeKey ?? loadedFocusedSource?.attributeKey)
    : undefined
  const focusedIO =
    selectedIO ??
    (focusedContentField
      ? (contentSource?.direction ?? loadedFocusedSource?.direction)
      : undefined)
  const previewOutput =
    selectedIO === "output" && !contentSource && selectedSpanId
      ? spanById.get(selectedSpanId)
      : undefined
  const outputKey = useMemo(
    () =>
      previewOutput
        ? resolveRecordedOutput(previewOutput, traceDetail?.semantics?.output)
            .outputKey
        : undefined,
    [previewOutput, traceDetail?.semantics?.output]
  )
  useLayoutEffect(() => {
    if (
      selectedSpanId &&
      returnFocus.current &&
      !focusedIO &&
      !selectedEventSource
    )
      backButton.current?.focus({ preventScroll: true })
  }, [selectedSpanId, focusedIO, selectedEventSource])
  const traceContentBadges = useMemo(() => {
    const badges = new Map(contentIndex.listBadges)
    if (contentSource && focusedContentSpanId) {
      const labels = new Set(badges.get(focusedContentSpanId))
      labels.add(contentSource.topic)
      badges.set(focusedContentSpanId, labels)
    }
    return badges
  }, [contentIndex.listBadges, contentSource, focusedContentSpanId])

  const chooseContentTopic = (topic: TraceContentTopic) => {
    const group = contentIndex.sources.get(topic)
    if (!group?.size) return
    const sources = [...group.values()]
    const last =
      contentSource?.topic === topic
        ? sources.findIndex((source) => source.spanId === contentSource.spanId)
        : -1
    const source = sources[(last + 1) % sources.length]
    if (visibleSpanIds.has(source.spanId)) {
      setViewMode("tree")
      setTab("preview")
      selectVisibleSpan(source.spanId)
      setSelectedIO(source.attributeKey ? source.direction : undefined)
      setContentFocusRequest((request) => request + 1)
    }
    setContentSource(source)
  }

  const revealContentSource = () => {
    if (!contentSource) return
    setViewMode("tree")
    setTab("preview")
    revealSpan(contentSource.spanId)
    setSelectedIO(
      contentSource.attributeKey ? contentSource.direction : undefined
    )
    setContentFocusRequest((request) => request + 1)
    setContentSource(contentSource)
  }

  const activeSearchIndex =
    spanSearchMatches.length > 0
      ? Math.min(searchMatchIndex, spanSearchMatches.length - 1)
      : -1
  const activeSearchSpanId =
    activeSearchIndex >= 0
      ? (spanSearchMatches[activeSearchIndex]?.spanId ?? null)
      : null
  const forcedExpandedSpanIds = useMemo(
    () =>
      new Set(
        findNativeSpanAncestors(
          tree,
          focusedContentSpanId ??
            activeSearchSpanId ??
            selectedSpanId ??
            focusSpanId ??
            null
        )
      ),
    [
      tree,
      focusedContentSpanId,
      activeSearchSpanId,
      selectedSpanId,
      focusSpanId,
    ]
  )

  const moveSearchMatch = useCallback(
    (delta: number) => {
      if (spanSearchMatches.length === 0) return
      setContentSource(null)
      setSearchMatchIndex((current) => {
        const clamped = Math.min(current, spanSearchMatches.length - 1)
        return (
          (clamped + delta + spanSearchMatches.length) %
          spanSearchMatches.length
        )
      })
    },
    [spanSearchMatches.length]
  )

  const rootSpan = useMemo(
    () =>
      spans.find(
        (span) => span.span_id === traceDetail?.semantics?.rootObservationId
      ) ?? extractRootSpan(spans),
    [spans, traceDetail?.semantics?.rootObservationId]
  )
  const canonicalRootSpan = useMemo(
    () =>
      canonicalRootId
        ? (spans.find((span) => span.span_id === canonicalRootId) ?? null)
        : null,
    [canonicalRootId, spans]
  )
  const rootCompletion = useMemo(
    () => (isLoading ? null : rootCompletionEvidence(canonicalRootSpan)),
    [canonicalRootSpan, isLoading]
  )
  const childToolErrors = useMemo(
    () =>
      summarizeChildToolErrors(traceDetail, canonicalRootId, {
        outline,
        loading: isLoading,
        requestedTraceId: traceId,
      }),
    [traceDetail, canonicalRootId, outline, isLoading, traceId]
  )
  const sessionId = [
    traceDetail?.sessionId,
    rootSpan?.attributes?.["gen_ai.conversation.id"],
  ].find((id): id is string => typeof id === "string" && id.trim().length > 0)
  const semantics = traceDetail?.semantics
  const outputSourceSpanId = useMemo(
    () => resolveNativeOutputSourceSpanId({ spans, rootSpan, semantics }),
    [spans, semantics, rootSpan]
  )
  const processModel = useMemo(
    () =>
      buildTraceProcess(spans, {
        output: semantics?.output,
        outputSourceSpanId,
        outputState: semantics?.outputState,
      }),
    [spans, semantics, outputSourceSpanId]
  )
  const labsEnabled = labsApi
  const hasExplicitTraceInput = useMemo(
    () => traceHasExplicitInput(spans),
    [spans]
  )
  const userInputSources = useMemo(() => {
    const derived = semantics?.ioSources?.input
    const derivedSpanId =
      typeof derived?.spanId === "string" && derived.spanId.trim()
        ? derived.spanId
        : undefined
    const spanSources = spans.map((span) => ({
      id: span.span_id,
      name: spanNameWithToolFallback(span) || span.span_id,
      attributes: span.attributes,
      startTime: span.start_time_unix_nano,
      parentId: span.parent_span_id,
      isRoot: span.span_id === rootSpan?.span_id,
    }))
    if (
      derivedSpanId &&
      semantics &&
      semantics.input !== null &&
      semantics.input !== undefined
    ) {
      return [
        canonicalInputSource({
          value: semantics.input,
          sourceSpanId: derivedSpanId,
          span: spans.find((span) => span.span_id === derivedSpanId),
          rootSpan,
          fallbackName: t("traceLabels.ioSource"),
        }),
      ]
    }
    if (!semantics) return collectTraceUserInput(spanSources)
    return collectTraceUserInput([
      // A trace update can originate on any span. Keep its canonical value
      // separate from observation IO and do not invent a source-call link.
      ...(hasExplicitTraceInput
        ? [
            {
              id: "",
              name: t("traceUserInput.traceInput"),
              input: semantics.input,
              isRoot: true,
            },
          ]
        : []),
      ...spanSources,
    ])
  }, [spans, rootSpan, semantics, hasExplicitTraceInput, t])
  const inputNotRecorded =
    Boolean(semantics) &&
    (semantics?.input === null || semantics?.input === undefined) &&
    userInputSources.length === 0
  const selectedSpan = selectedSpanId ? spanById.get(selectedSpanId) : null
  const selectedSpanDisplayName = selectedSpan
    ? spanNameWithToolFallback(selectedSpan)
    : ""
  const selectedShareSpan =
    selectedSpan && selectedSpan.span_id !== rootSpan?.span_id
      ? selectedSpan
      : null

  /* eslint-disable react-hooks/set-state-in-effect -- selection belongs to the current trace and route focus */
  useEffect(() => {
    // Content views reload the same trace. The requested span remains selected
    // once it is available in the new projection.
    if (focusSpanId) setCallListOpen(false)
    setSelectedSpanId(focusSpanId ?? null)
  }, [
    spaceId,
    userUuid,
    agentUuid,
    agentProduct,
    sourceSystem,
    traceId,
    focusSpanId,
  ])
  /* eslint-enable react-hooks/set-state-in-effect */

  /* eslint-disable react-hooks/set-state-in-effect -- route focus decides whether the call list is needed */
  useEffect(() => {
    // A failed read cannot tell us whether the requested span is missing.
    if (focusSpanId && traceDetail && !spanById.has(focusSpanId)) {
      setCallListOpen(true)
    }
  }, [focusSpanId, traceDetail, spanById])
  /* eslint-enable react-hooks/set-state-in-effect */

  const totalDuration = useMemo(() => {
    if (spans.length === 0) return "-"
    let minStart = Infinity
    let maxEnd = -Infinity
    for (const s of spans) {
      if (s.start_time_unix_nano) {
        const ms = parseTimestampMs(s.start_time_unix_nano)
        if (ms !== null) {
          if (ms < minStart) minStart = ms
          if (ms > maxEnd) maxEnd = ms
        }
      }
      const endVal = s.end_time_unix_nano || s.start_time_unix_nano
      if (endVal) {
        const ms = parseTimestampMs(endVal)
        if (ms !== null) {
          if (ms > maxEnd) maxEnd = ms
        }
      }
    }
    if (minStart === Infinity) return "-"
    return formatDurationMs(maxEnd - minStart)
  }, [spans])

  const traceUsage = useMemo(() => {
    const canonical = getCanonicalTraceUsageSummary(traceDetail?.semantics)
    if (canonical) return canonical
    return getLegacyTraceDetailUsageSummary(spans)
  }, [spans, traceDetail?.semantics])

  const traceName = rootSpan?.name || "Trace"

  const handleCopyTraceId = async () => {
    if (!traceId) return
    try {
      await writeClipboardText(traceId)
    } catch {
      setCopied(false)
      toast.error(t("common.copyFailed"))
      return
    }
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const handleDownload = async () => {
    const signal = downloadController.current?.signal
    if (!traceId || !traceDetail || !signal || signal.aborted) return
    try {
      const raw = externalTraceData
        ? traceDetail
        : (
            await fetchNativeTraceDetail(spaceId, traceId, {
              agentProduct,
              agentUuid,
              from: effectiveFromTimestamp,
              to: effectiveToTimestamp,
              sourceSystem,
              signal,
            }).then(throwOnApiError)
          ).data
      if (signal.aborted) return
      const payload = buildNativeTraceExport(raw)
      downloadJson(`trace-${sanitizeTraceFilename(traceId)}.json`, payload)
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof Error && isSpaceAccessDenied(error)) {
        closeDeniedTrace()
        return
      }
      toast.error(t("traceLabels.downloadFailed"))
    }
  }

  const returnToTrace = () => {
    setContentSource(null)
    setSelectedSpanId(null)
    requestAnimationFrame(() => {
      const source = returnFocus.current
      const target =
        source?.isConnected && source.getClientRects().length
          ? source
          : tabButtons.current[tab]
      target?.focus({ preventScroll: true })
    })
  }
  const openTraceTab = (target: "preview" | "process") => {
    setContentSource(null)
    setSelectedSpanId(null)
    if (target === "process") setProcessVisited(true)
    setTab(target)
    requestAnimationFrame(() =>
      tabButtons.current[target]?.focus({ preventScroll: true })
    )
  }
  const openProcessMessage = (
    source: UserInputSource,
    message: UserInputMessage
  ) => {
    const entry = findProcessEntry(
      processModel,
      { spanId: source.id, field: "input", messageIndex: message.index },
      message.content
    )
    if (!entry) return false
    setProcessLocation((previous) => ({
      entryId: entry.id,
      request: (previous?.request ?? 0) + 1,
    }))
    setContentSource(null)
    setSelectedSpanId(null)
    setProcessVisited(true)
    setTab("process")
    return true
  }

  const renderSpanPanel = () => {
    if (selectedSpanId) {
      return (
        <div data-product-guide="span-details" className="flex h-full flex-col">
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
            <button
              type="button"
              onClick={returnToTrace}
              ref={backButton}
              data-return-trace
              className="inline-flex items-center gap-1 rounded-md bg-transparent px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
            >
              <ChevronLeft className="size-3.5" />
              {t(
                tab === "process"
                  ? "traceProcess.backToProcess"
                  : "labs.common.backToTrace"
              )}
            </button>
            <div className="flex-1" />
            <TraceContentModeToggle
              mode={contentMode}
              onModeChange={setContentMode}
              formatMode={formatMode}
              onFormatChange={setFormatMode}
            />
          </div>
          <div className="flex-1 overflow-auto">
            <SpanDetailErrorBoundary
              key={JSON.stringify([
                spaceId,
                userUuid,
                agentProduct,
                agentUuid,
                sourceSystem,
                traceId,
                selectedSpanId,
              ])}
              resetKey={JSON.stringify([effectiveFormat, contentMode])}
            >
              {selectedSpanId === rootSpan?.span_id && (
                <div
                  className="mx-4 mt-4 rounded-md border bg-muted/30 px-3 py-2"
                  data-root-detail-navigation
                >
                  <p className="text-xs leading-5 text-muted-foreground">
                    {t("traceProcess.rootDetailHint")}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      onClick={() => openTraceTab("preview")}
                    >
                      {t("traceProcess.viewOverview")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      onClick={() => openTraceTab("process")}
                    >
                      {t("traceProcess.viewProcess")}
                    </Button>
                  </div>
                </div>
              )}
              <SpanDetailPanel
                spaceId={spaceId}
                userUuid={userUuid}
                onAccessDenied={closeDeniedTrace}
                traceId={traceId!}
                spanId={selectedSpanId}
                agentProduct={agentProduct}
                agentUuid={agentUuid}
                demoCost={demoCost}
                sourceSystem={sourceSystem}
                fromTimestamp={detailFrom}
                toTimestamp={detailTo}
                formatMode={effectiveFormat}
                contentMode={contentMode}
                // Signed/public pages already receive span rows with the trace.
                // Reuse them instead of calling the protected span-detail API.
                spanData={outline ? undefined : selectedSpan}
                outlineSpan={outline ? selectedSpan : undefined}
                outlineReadKey={outline ? outlineReadKey : undefined}
                direct={outline}
                onDirectSpanLoaded={outline ? onDirectSpanLoaded : undefined}
                rootSpan={selectedSpanId === rootSpan?.span_id}
                focusIO={focusedIO}
                focusIOAttributeKey={outputKey ?? focusedContentField}
                focusIORequest={
                  focusedContentSpanId || focusedIO
                    ? contentFocusRequest
                    : undefined
                }
                focusOutput={
                  selectedIO === "output" &&
                  !contentSource &&
                  selectedSpanId !== null &&
                  selectedSpanId === outputSourceSpanId
                    ? (traceDetail?.semantics?.output ?? null)
                    : undefined
                }
                labsApi={labsEnabled}
                traceSpans={spans}
                onSelectSpan={selectVisibleSpan}
                focusEventIndex={
                  selectedEventSource?.traceId === traceId &&
                  selectedEventSource.spanId === selectedSpanId
                    ? selectedEventSource.eventIndex
                    : undefined
                }
                onNavigateToTrace={onNavigateToTrace}
              />
            </SpanDetailErrorBoundary>
          </div>
        </div>
      )
    }

    return null
  }

  const renderRightPanel = () => (
    <>
      <div className={cn("h-full", selectedSpanId && "hidden")}>
        <div className="flex h-full flex-col">
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3">
            <div className="flex">
              {(["preview", "process"] as const).map((tabKey) => (
                <button
                  type="button"
                  key={tabKey}
                  ref={(element) => {
                    tabButtons.current[tabKey] = element
                  }}
                  onClick={() => {
                    setTab(tabKey)
                    if (tabKey === "process") setProcessVisited(true)
                  }}
                  className={`border-b-2 px-4 py-2 text-sm transition-colors ${
                    tab === tabKey
                      ? "border-b-foreground font-medium text-foreground"
                      : "border-b-transparent text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {tabKey === "preview"
                    ? t("traceLabels.preview")
                    : t("traceProcess.tab")}
                </button>
              ))}
            </div>
            <div className="flex-1" />
            {tab === "preview" ? (
              <TraceContentModeToggle
                mode={contentMode}
                onModeChange={setContentMode}
                formatMode={formatMode}
                onFormatChange={setFormatMode}
              />
            ) : (
              <a
                href={documentationUrl("guides/trace-process", i18n.language)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                aria-label={t("nav.documentationNewTab")}
              >
                {t("nav.documentation")}
                <ExternalLink className="size-3" />
              </a>
            )}
          </div>
          <div
            key={`${spaceId}/${sourceSystem}/${traceId}/preview`}
            data-trace-panel="preview"
            className={cn(
              "min-h-0 flex-1 overflow-auto p-4",
              tab !== "preview" && "hidden"
            )}
          >
            {focusSpanId &&
            !isLoading &&
            !spans.some((span) => span.span_id === focusSpanId) ? (
              <p className="mb-3 text-xs text-muted-foreground">
                {focusSpanUnavailableMessage ??
                  t("diagnose.quick.sourceStepUnavailable")}
              </p>
            ) : null}
            {outline && (
              <p className="mb-3 text-sm text-muted-foreground" role="status">
                {t("traceLabels.outlineLoaded")}
              </p>
            )}
            <TracePreview
              key={JSON.stringify([spaceId, sourceSystem, traceId])}
              userInputSources={userInputSources}
              rootSpan={rootSpan}
              rootCompletion={rootCompletion}
              childToolErrors={childToolErrors}
              childErrorsLoading={isLoading}
              semantics={traceDetail?.semantics}
              inputNotRecorded={inputNotRecorded}
              outline={outline}
              usageSummary={traceUsage}
              demoCost={demoCost}
              spans={spans}
              formatMode={effectiveFormat}
              contentMode={contentMode}
              sessionId={sessionId}
              traceId={traceId}
              labsEnabled={labsEnabled}
              spaceId={spaceId}
              onNavigateToSession={
                onNavigateToSession ? navigateToSession : undefined
              }
              onSelectSpan={selectVisibleSpan}
              onViewMessage={openProcessMessage}
              onViewOutput={(spanId) => {
                selectVisibleSpan(spanId)
                setSelectedIO("output")
                setContentFocusRequest((request) => request + 1)
              }}
              onViewProcess={() => openTraceTab("process")}
              onViewCompactionSource={(source) => {
                selectVisibleSpan(source.spanId)
                setSelectedEventSource(source)
              }}
            />
          </div>
          <div
            key={`${spaceId}/${sourceSystem}/${traceId}/process`}
            data-trace-panel="process"
            className={cn(
              "min-h-0 flex-1 overflow-auto p-4",
              tab !== "process" && "hidden"
            )}
          >
            {processVisited && (
              <TraceProcessView
                key={JSON.stringify([
                  spaceId,
                  userUuid,
                  agentProduct,
                  agentUuid,
                  sourceSystem,
                  traceId,
                ])}
                model={processModel}
                location={processLocation}
                onSelectSpan={selectVisibleSpan}
                matchingSpanIds={filterActive ? matchingSpanIds : undefined}
                filterActive={filterActive}
                complete={traceDetail?.meta?.complete}
              />
            )}
          </div>
        </div>
      </div>
      {selectedSpanId && renderSpanPanel()}
    </>
  )

  function closeTrace() {
    setIsFullscreen(false)
    setSelectedSpanId(null)
    onClose()
  }

  return (
    <Sheet
      open={!!traceId}
      onOpenChange={(open) => {
        if (!open) closeTrace()
      }}
    >
      <SheetContent
        ref={sheetRef}
        onPointerDownOutside={(event) => {
          // The resizer prevents pointerdown in document capture. Radix's
          // React capture marker then misses it; an internal drag is not an
          // outside click. Keep real backdrop clicks and Escape unchanged.
          const target = event.detail.originalEvent.target
          if (target instanceof Node && sheetRef.current?.contains(target)) {
            event.preventDefault()
          }
        }}
        data-testid="native-trace-detail"
        data-guide-trace={traceId ?? undefined}
        data-guide-content-mode={contentMode}
        data-guide-state={
          permissionLost || sourceUnavailable || isError
            ? "error"
            : isLoading
              ? "loading"
              : traceDetail
                ? "ready"
                : "error"
        }
        data-guide-selected={selectedSpanId || ""}
        onEscapeKeyDown={(event) => {
          // An inner image preview owns Escape before the trace sheet.
          if (
            event.target instanceof Element &&
            event.target.ownerDocument.querySelector(
              '[data-trace-media-dialog][data-state="open"]'
            )
          ) {
            event.preventDefault()
            event.target.ownerDocument.dispatchEvent(
              new CustomEvent("trace-media-close-preview")
            )
            return
          }
          if (assistantOpen) {
            event.preventDefault()
            setAssistantOpen(false)
            return
          }
          // Field-level Escape cancels editing before dismissing the trace.
          if (
            event.target instanceof Element &&
            event.target.closest("[data-trace-filter-input]")
          ) {
            event.preventDefault()
          }
        }}
        side="right"
        showCloseButton={false}
        className={
          isFullscreen
            ? "!w-screen !max-w-none p-0"
            : // The project resets all --shadow-* tokens to none, so the Sheet's
              // built-in `shadow-xl` renders as nothing — leaving only a hard 1px
              // left border against the dimmed backdrop, which reads as a stray
              // "shadow line" with a gap (Dima 2026061700116804714). An arbitrary
              // box-shadow value bypasses the emptied tokens and restores a soft
              // left-edge shadow that hugs the drawer. Full-screen mode is flush
              // to the viewport edge, so no shadow is needed there.
              "!w-[calc(100vw-48px)] !max-w-none p-0 shadow-[-8px_0_24px_-8px_rgba(0,0,0,0.18)] transition-[width] duration-200"
        }
      >
        <SheetTitle className="sr-only">
          {t("traceLabels.traceDetail")}
        </SheetTitle>

        {permissionLost ? (
          <p className="p-4 text-sm">{t("diagnose.quick.permissionLost")}</p>
        ) : sourceUnavailable ? (
          <div
            className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm"
            data-testid="native-trace-unavailable"
          >
            <div
              role="status"
              className="flex max-w-xl flex-col items-center gap-2"
            >
              <p className="max-w-full font-mono break-all">{traceId}</p>
              <p className="text-muted-foreground">
                {t("traceLabels.traceNotFoundInWindow")}
              </p>
              {traceTimeRangeDisplay ? (
                <div
                  className="mt-1 flex max-w-full flex-col gap-1 rounded-lg border border-border bg-muted/40 px-4 py-3 text-xs text-muted-foreground"
                  data-testid="trace-searched-window"
                  data-from={effectiveFromTimestamp ?? ""}
                  data-to={effectiveToTimestamp ?? ""}
                >
                  <p data-testid="trace-searched-range">
                    {t("traceLabels.searchedTimeRange", {
                      start: traceTimeRangeDisplay.start,
                      end: traceTimeRangeDisplay.end,
                    })}
                  </p>
                  <p data-testid="trace-searched-timezone">
                    {t("traceLabels.timeZone", {
                      timeZone: traceTimeRangeDisplay.timeZone,
                      offset: traceTimeRangeDisplay.offset,
                    })}
                  </p>
                </div>
              ) : null}
            </div>
            {adjustOpen ? (
              <form
                className="flex w-full max-w-xl flex-col gap-3 rounded-xl border border-border bg-card p-4 text-left"
                onSubmit={handleAdjustSubmit}
                data-testid="trace-adjust-form"
              >
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
                    <label htmlFor={adjustFromId}>
                      {t("timeFilter.startTime")}
                    </label>
                    <Input
                      id={adjustFromId}
                      type="datetime-local"
                      step="0.001"
                      className="rounded-lg bg-background"
                      value={adjustFrom}
                      onChange={(event) => {
                        const value = event.target.value
                        const untouched =
                          value === adjustInitialRange?.fromInput
                        setAdjustFrom(value)
                        setAdjustFromTouched(!untouched)
                        setAdjustFromOffset(
                          untouched
                            ? (adjustInitialRange?.fromOffset ?? "")
                            : ""
                        )
                        setAdjustError(false)
                      }}
                      aria-describedby={
                        adjustFromOptions.length > 1
                          ? adjustFromHelpId
                          : undefined
                      }
                      aria-invalid={adjustError || undefined}
                      data-testid="trace-adjust-from"
                    />
                    {adjustFromOptions.length > 1 ? (
                      <div className="flex flex-col gap-1">
                        <select
                          className="h-9 rounded-lg border border-input bg-background px-2 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          value={adjustFromOffset}
                          onChange={(event) => {
                            setAdjustFromOffset(event.target.value)
                            setAdjustFromTouched(true)
                            setAdjustError(false)
                          }}
                          aria-label={`${t("timeFilter.startTime")}: ${t("traceLabels.selectLocalTimeOffset")}`}
                          aria-describedby={adjustFromHelpId}
                          aria-invalid={adjustError || undefined}
                          data-testid="trace-adjust-from-offset"
                        >
                          <option value="">
                            {t("traceLabels.selectLocalTimeOffset")}
                          </option>
                          {adjustFromOptions.map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.offset}
                            </option>
                          ))}
                        </select>
                        <p
                          id={adjustFromHelpId}
                          className="text-[11px] leading-relaxed"
                        >
                          {t("traceLabels.repeatedLocalTime")}
                        </p>
                      </div>
                    ) : null}
                  </div>
                  <div className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
                    <label htmlFor={adjustToId}>
                      {t("timeFilter.endTime")}
                    </label>
                    <Input
                      id={adjustToId}
                      type="datetime-local"
                      step="0.001"
                      className="rounded-lg bg-background"
                      value={adjustTo}
                      onChange={(event) => {
                        const value = event.target.value
                        const untouched = value === adjustInitialRange?.toInput
                        setAdjustTo(value)
                        setAdjustToTouched(!untouched)
                        setAdjustToOffset(
                          untouched ? (adjustInitialRange?.toOffset ?? "") : ""
                        )
                        setAdjustError(false)
                      }}
                      aria-describedby={
                        adjustToOptions.length > 1 ? adjustToHelpId : undefined
                      }
                      aria-invalid={adjustError || undefined}
                      data-testid="trace-adjust-to"
                    />
                    {adjustToOptions.length > 1 ? (
                      <div className="flex flex-col gap-1">
                        <select
                          className="h-9 rounded-lg border border-input bg-background px-2 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          value={adjustToOffset}
                          onChange={(event) => {
                            setAdjustToOffset(event.target.value)
                            setAdjustToTouched(true)
                            setAdjustError(false)
                          }}
                          aria-label={`${t("timeFilter.endTime")}: ${t("traceLabels.selectLocalTimeOffset")}`}
                          aria-describedby={adjustToHelpId}
                          aria-invalid={adjustError || undefined}
                          data-testid="trace-adjust-to-offset"
                        >
                          <option value="">
                            {t("traceLabels.selectLocalTimeOffset")}
                          </option>
                          {adjustToOptions.map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.offset}
                            </option>
                          ))}
                        </select>
                        <p
                          id={adjustToHelpId}
                          className="text-[11px] leading-relaxed"
                        >
                          {t("traceLabels.repeatedLocalTime")}
                        </p>
                      </div>
                    ) : null}
                  </div>
                </div>
                {adjustError && (
                  <p className="text-xs text-destructive" role="alert">
                    {t("traceLabels.invalidTimeRange")}
                  </p>
                )}
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setAdjustOpenKey(null)
                      setAdjustError(false)
                    }}
                  >
                    {t("common.cancel")}
                  </Button>
                  <Button type="submit" size="sm">
                    {t("common.retry")}
                  </Button>
                </div>
              </form>
            ) : (
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button
                  size="sm"
                  onClick={openAdjustRange}
                  data-testid="trace-adjust-range"
                >
                  {t("traceLabels.adjustTimeRange")}
                </Button>
                <Button variant="outline" size="sm" onClick={onClose}>
                  {t("common.close")}
                </Button>
              </div>
            )}
          </div>
        ) : incompleteTrace ? (
          <div
            className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-sm"
            role="status"
          >
            <p className="font-medium">{t("traceLabels.incompleteTrace")}</p>
            <p className="text-muted-foreground">
              {t(
                narrowIncompleteTrace
                  ? "traceLabels.incompleteTraceNarrow"
                  : recoveryReason === "snapshot_changed"
                    ? "traceLabels.incompleteTraceChanged"
                    : "traceLabels.incompleteTraceRetry"
              )}
            </p>
            <Button
              variant="outline"
              size="sm"
              onClick={narrowIncompleteTrace ? onClose : () => void refetch()}
            >
              {t(narrowIncompleteTrace ? "common.close" : "common.retry")}
            </Button>
          </div>
        ) : isLoading ? (
          <div className="flex h-full flex-col">
            <div className="flex shrink-0 items-center justify-between border-b p-4">
              <div className="min-w-0 flex-1 space-y-2">
                <Skeleton className="h-7 w-56 max-w-[70%]" />
                <Skeleton className="h-4 w-48 max-w-[60%]" />
              </div>
              <div className="ml-4 flex items-center gap-2">
                <Skeleton className="size-9 rounded-md" />
                {/* This button receives initial focus. A tooltip would consume
                    the first Escape instead of letting it close the drawer. */}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={t("common.close")}
                  onClick={closeTrace}
                >
                  <X className="size-4" />
                </Button>
              </div>
            </div>
            <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden max-lg:flex-col">
              <div className="hidden shrink-0 items-center gap-2 border-b px-3 py-1.5 max-lg:flex">
                <button
                  type="button"
                  data-testid="trace-call-list-toggle"
                  aria-expanded={callListOpen}
                  aria-controls="native-trace-call-list"
                  className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                  onClick={() => setCallListOpen((open) => !open)}
                >
                  <ChevronDown
                    className={cn("size-3.5", !callListOpen && "-rotate-90")}
                    aria-hidden="true"
                  />
                  {t("traceView.callList", { count: spans.length })}
                </button>
                <span
                  className="min-w-0 truncate text-xs text-muted-foreground"
                  title={selectedSpanDisplayName || undefined}
                >
                  {selectedSpanDisplayName || t("traceLabels.preview")}
                </span>
              </div>
              <div
                className="shrink-0 border-r p-3 max-lg:h-2/5 max-lg:!w-full max-lg:overflow-hidden"
                style={{ width: "35%" }}
              >
                {Array.from({ length: 6 }).map((_, i) => (
                  <Skeleton key={i} className="mb-3 h-12 w-full rounded-lg" />
                ))}
              </div>
              <div
                className={
                  isFullscreen
                    ? "min-h-0 min-w-0 flex-1 p-4"
                    : "shrink-0 p-4 max-lg:min-h-0 max-lg:!w-full max-lg:flex-1"
                }
                style={isFullscreen ? undefined : { width: "65%" }}
              >
                <Skeleton className="h-64 w-full" />
              </div>
            </div>
          </div>
        ) : isError || !traceDetail ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto p-4 text-center text-sm">
            <div role="alert" className="max-w-full space-y-1">
              <p className="font-medium">{t("traceLabels.traceLoadFailed")}</p>
              <p className="font-mono text-xs break-all text-muted-foreground">
                {traceId}
                {typeof statusCode === "number" && ` · HTTP ${statusCode}`}
              </p>
              {!isError && (
                <p className="text-muted-foreground">
                  {t("traceLabels.loadFailureHelp")}
                </p>
              )}
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              {canRetryTrace && (
                <Button size="sm" onClick={() => void refetch()}>
                  {t("common.retry")}
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={closeTrace}>
                {t("common.close")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex h-full flex-col">
            {shareBanner}
            {/* Header */}
            <div
              data-testid="native-trace-header"
              className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b p-4"
            >
              <div className="min-w-0 flex-1 basis-48">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <HoverCard openDelay={200} closeDelay={100}>
                    <HoverCardTrigger asChild>
                      <h3 className="min-w-0 cursor-default truncate text-base font-medium text-foreground">
                        {traceName}
                      </h3>
                    </HoverCardTrigger>
                    <HoverCardContent side="left" className="w-auto">
                      <p className="text-sm">{traceName}</p>
                    </HoverCardContent>
                  </HoverCard>
                  {demoCost && <DemoDataBadge />}
                </div>
                <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                  <p className="flex max-w-full min-w-0 items-center gap-1 font-mono text-xs text-muted-foreground">
                    <span className="truncate">{traceId}</span>
                    <button
                      type="button"
                      onClick={handleCopyTraceId}
                      className="inline-flex shrink-0 items-center rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
                      title={t("traceLabels.copyTraceId")}
                    >
                      {copied ? (
                        <Check className="size-3 text-emerald-500" />
                      ) : (
                        <Copy className="size-3" />
                      )}
                    </button>
                  </p>
                  <TraceContentIndex
                    key={traceId}
                    groups={contentIndex.groups}
                    listMatches={contentIndex.listMatches}
                    partial={outline}
                    selectedTopic={contentSource?.topic}
                    sourceHidden={contentSourceHidden}
                    onChoose={chooseContentTopic}
                    onReveal={revealContentSource}
                  />
                </div>
              </div>
              <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2">
                <span className="max-w-full text-xs [overflow-wrap:anywhere] text-muted-foreground">
                  {t("traceLabels.spanCountValue", { count: spans.length })} ·{" "}
                  {totalDuration}
                </span>
                {traceUsage.hasUsage && (
                  <CompactTraceUsage usage={traceUsage} />
                )}
                {sessionId && traceId && onNavigateToSession && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => navigateToSession(sessionId, traceId)}
                      >
                        {t("traceLabels.viewSession")}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent
                      side="bottom"
                      className="max-w-[min(24rem,calc(100vw-2rem))] [overflow-wrap:anywhere]"
                    >
                      {sessionId}
                    </TooltipContent>
                  </Tooltip>
                )}
                {showHeaderActions && (
                  <>
                    {!externalTraceData && (
                      <TraceAssistantButton
                        open={!!assistantOpen}
                        onClick={() => {
                          setAssistantOpen((v) => !v)
                          if (
                            !assistantOpen &&
                            window.matchMedia("(max-width: 1023px)").matches
                          )
                            setCallListOpen(false)
                        }}
                      />
                    )}
                    {demoCost && <DemoExamplesButton />}
                    {onRunDiagnosis ? (
                      <Button
                        variant="outline"
                        size="sm"
                        data-product-guide="open-check"
                        onClick={onRunDiagnosis}
                      >
                        {t("diagnose.quick.open")}
                      </Button>
                    ) : null}
                    {onRunDiagnosis &&
                    traceId &&
                    agentUuid &&
                    agentProduct &&
                    userUuid ? (
                      <TraceDiagnosisHistory
                        key={JSON.stringify([
                          userUuid,
                          spaceId,
                          agentUuid,
                          traceId,
                        ])}
                        {...{
                          spaceId,
                          agentUuid,
                          agentProduct,
                          userUuid,
                          traceId,
                        }}
                      />
                    ) : null}
                    <HeaderIconButton
                      label={t("share.title")}
                      onClick={() => setShareOpen(true)}
                    >
                      <Share2 className="size-4" />
                    </HeaderIconButton>
                    <HeaderIconButton
                      label={t("traceDetail.downloadJson")}
                      onClick={handleDownload}
                    >
                      <Download className="size-4" />
                    </HeaderIconButton>
                  </>
                )}
                <HeaderIconButton
                  label={
                    isFullscreen
                      ? t("traceDetail.exitFullscreen")
                      : t("traceDetail.fullscreen")
                  }
                  onClick={() => setIsFullscreen((prev) => !prev)}
                >
                  {isFullscreen ? (
                    <Minimize2 className="size-4" />
                  ) : (
                    <Maximize2 className="size-4" />
                  )}
                </HeaderIconButton>
                <HeaderIconButton
                  label={t("common.close")}
                  onClick={closeTrace}
                >
                  <X className="size-4" />
                </HeaderIconButton>
                {showHeaderActions && (
                  <ShareDialog
                    key={
                      shareOpen
                        ? (selectedShareSpan?.span_id ?? "full-trace")
                        : "closed"
                    }
                    open={shareOpen}
                    onOpenChange={setShareOpen}
                    spaceId={spaceId}
                    resourceType="trace"
                    resourceId={traceId || ""}
                    agentProduct={agentProduct}
                    agentUuid={agentUuid}
                    protocol="signoz"
                    fromTimestamp={effectiveFromTimestamp}
                    toTimestamp={effectiveToTimestamp}
                    focusSpanId={selectedShareSpan?.span_id}
                    focusSpanLabel={
                      selectedShareSpan
                        ? spanNameWithToolFallback(selectedShareSpan) ||
                          selectedShareSpan.span_id
                        : undefined
                    }
                    focusSpanHasError={
                      selectedShareSpan
                        ? hasExplicitErrorMarker(selectedShareSpan)
                        : false
                    }
                  />
                )}
              </div>
            </div>

            {/* Main: left tree + right detail */}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <div className="hidden shrink-0 items-center gap-2 border-b px-3 py-1.5 max-lg:flex">
                <button
                  type="button"
                  data-testid="trace-call-list-toggle"
                  aria-expanded={callListOpen}
                  aria-controls="native-trace-call-list"
                  className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                  onClick={() => setCallListOpen((open) => !open)}
                >
                  <ChevronDown
                    className={cn("size-3.5", !callListOpen && "-rotate-90")}
                    aria-hidden="true"
                  />
                  {t("traceView.callList", { count: spans.length })}
                </button>
                <span
                  className="min-w-0 truncate text-xs text-muted-foreground"
                  title={selectedSpanDisplayName || undefined}
                >
                  {selectedSpanDisplayName || t("traceLabels.preview")}
                </span>
              </div>
              <TraceDetailLayout
                viewMode={viewMode}
                callListOpen={callListOpen}
                filtersExpanded={filtersExpanded}
                navigation={
                  <div
                    className={cn(
                      "flex h-full min-w-0 flex-col overflow-hidden bg-muted/30 max-lg:overflow-y-auto",
                      !callListOpen && "max-lg:hidden"
                    )}
                    id="native-trace-call-list"
                    data-testid="trace-tree-pane"
                  >
                    <div
                      className="flex min-w-0 shrink-0 items-center gap-2 border-b px-3 py-2"
                      data-testid="trace-tree-toolbar"
                    >
                      <span className="min-w-0 truncate text-xs text-muted-foreground">
                        {t("traceDetail.title")} ({spans.length})
                      </span>
                      <ToggleGroup
                        type="single"
                        value={viewMode}
                        onValueChange={(v) => v && setViewMode(v as ViewMode)}
                        className="ml-auto shrink-0 gap-0 overflow-hidden rounded-md border"
                        aria-label={t("traceDetail.viewMode")}
                      >
                        <ToggleGroupItem
                          value="tree"
                          aria-label={t("traceLabels.chain")}
                          className="h-7 !rounded-none border-0 px-2 text-xs data-[state=on]:bg-foreground data-[state=on]:text-background"
                        >
                          {t("traceDetail.chainTab")}
                        </ToggleGroupItem>
                        <ToggleGroupItem
                          value="graph"
                          className="h-7 !rounded-none border-0 px-2 text-xs data-[state=on]:bg-foreground data-[state=on]:text-background"
                        >
                          {spans.length > 50 ? (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span>{t("traceLabels.graph")}</span>
                              </TooltipTrigger>
                              <TooltipContent>
                                {t("traceDetail.graphWarning")}
                              </TooltipContent>
                            </Tooltip>
                          ) : (
                            t("traceLabels.graph")
                          )}
                        </ToggleGroupItem>
                        <ToggleGroupItem
                          value="timeline"
                          aria-label={t("traceLabels.timeline")}
                          className="h-7 !rounded-none border-0 px-2 text-xs data-[state=on]:bg-foreground data-[state=on]:text-background"
                        >
                          {t("traceDetail.timelineTab")}
                        </ToggleGroupItem>
                      </ToggleGroup>
                      {viewMode === "tree" && (
                        <Popover>
                          <PopoverTrigger asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="size-7 shrink-0"
                              aria-label={t("traceDetail.displayOptions")}
                              title={t("traceDetail.displayOptions")}
                            >
                              <Settings2 className="size-3.5" />
                            </Button>
                          </PopoverTrigger>
                          <PopoverContent
                            align="end"
                            className="w-72 max-w-[calc(100vw-2rem)] gap-3 rounded-xl p-3"
                            aria-label={t("traceDetail.displayOptions")}
                          >
                            <p className="text-xs font-medium">
                              {t("traceDetail.displayOptions")}
                            </p>
                            {[
                              {
                                key: "wrapLabels",
                                enabled: wrapLabels,
                                toggle: () => setWrapLabels((prev) => !prev),
                                icon: WrapText,
                              },
                              {
                                key: "compactRepeats",
                                enabled: compactRepeats,
                                toggle: () =>
                                  setCompactRepeats((prev) => !prev),
                                icon: ListFilter,
                              },
                              {
                                key: "timingBars",
                                enabled: showTimingBars,
                                toggle: () =>
                                  setShowTimingBars((prev) => !prev),
                                icon: ChartNoAxesGantt,
                              },
                            ].map(({ key, enabled, toggle, icon: Icon }) => (
                              <label
                                key={key}
                                className="flex cursor-pointer items-start gap-2 rounded-md p-1 hover:bg-accent/60"
                              >
                                <input
                                  type="checkbox"
                                  className="mt-0.5 size-3.5 shrink-0 accent-primary"
                                  checked={enabled}
                                  onChange={toggle}
                                  aria-label={t(`traceDetail.${key}`)}
                                />
                                <span className="min-w-0 space-y-0.5">
                                  <span className="flex items-center gap-1.5 text-xs font-medium">
                                    <Icon className="size-3.5 shrink-0" />
                                    {t(`traceDetail.${key}`)}
                                  </span>
                                  <span className="block text-[11px] leading-relaxed text-muted-foreground">
                                    {t(`traceDetail.${key}Description`)}
                                  </span>
                                </span>
                              </label>
                            ))}
                          </PopoverContent>
                        </Popover>
                      )}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5">
                      <div
                        className={cn(
                          "relative min-w-0 flex-1",
                          debouncedSearch.trim() && "basis-full"
                        )}
                      >
                        <Search className="absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          data-trace-filter-input
                          placeholder={t("nativeSpanSearch.placeholder")}
                          value={searchTerm}
                          onChange={(e) => handleSearchChange(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing) return
                            if (e.key === "Escape") {
                              e.preventDefault()
                              e.stopPropagation()
                              handleSearchChange("")
                            } else if (e.key === "Enter") {
                              e.preventDefault()
                              moveSearchMatch(e.shiftKey ? -1 : 1)
                            }
                          }}
                          className="h-7 pr-7 pl-7 text-xs"
                        />
                        {searchTerm && (
                          <button
                            type="button"
                            aria-label={t("nativeSpanSearch.clear")}
                            onClick={() => handleSearchChange("")}
                            className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                          >
                            <X className="size-3" />
                          </button>
                        )}
                      </div>
                      {debouncedSearch.trim() && (
                        <div className="flex shrink-0 items-center gap-0.5">
                          <span className="min-w-8 text-center text-[10px] text-muted-foreground tabular-nums">
                            {activeSearchIndex >= 0
                              ? `${activeSearchIndex + 1}/${spanSearchMatches.length}`
                              : "0/0"}
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-7"
                            aria-label={t("nativeSpanSearch.previous")}
                            disabled={spanSearchMatches.length === 0}
                            onClick={() => moveSearchMatch(-1)}
                          >
                            <ChevronUp className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-7"
                            aria-label={t("nativeSpanSearch.next")}
                            disabled={spanSearchMatches.length === 0}
                            onClick={() => moveSearchMatch(1)}
                          >
                            <ChevronDown className="size-3.5" />
                          </Button>
                        </div>
                      )}
                      {viewMode !== "graph" && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-7 shrink-0"
                              aria-label={
                                globalCollapsed
                                  ? t("traceLabels.expandAll")
                                  : t("traceLabels.collapseAll")
                              }
                              onClick={() =>
                                setGlobalCollapsed((prev) => !prev)
                              }
                            >
                              {globalCollapsed ? (
                                <ChevronsUpDown className="size-3.5" />
                              ) : (
                                <ChevronsDownUp className="size-3.5" />
                              )}
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent side="bottom">
                            {globalCollapsed
                              ? t("traceLabels.expandAll")
                              : t("traceLabels.collapseAll")}
                          </TooltipContent>
                        </Tooltip>
                      )}
                    </div>
                    <>
                      <SpanFilterBar
                        key={`${spaceId}:${sourceSystem}:${traceId}`}
                        spaceId={spaceId}
                        search={searchTerm}
                        onApplyQuery={(query) => {
                          if (debounceRef.current)
                            clearTimeout(debounceRef.current)
                          setSearchTerm(query.search)
                          setDebouncedSearch(query.search)
                          handleFiltersChange(query.filters)
                        }}
                        filters={filters}
                        onChange={handleFiltersChange}
                        onExpandedChange={setFiltersExpanded}
                        kinds={filterOptions.kinds}
                        models={filterOptions.models}
                        toolNames={filterOptions.toolNames}
                        matchCount={matchingSpanIds.size}
                        totalCount={spans.length}
                        contextCount={
                          visibleSpanIds.size - matchingSpanIds.size
                        }
                        durationDefaultMs={durationDefaultMs}
                        tokenDefault={tokenDefault}
                        costCurrency={
                          pricingCurrency.format("0").currency as
                            | "USD"
                            | "CNY"
                            | "JPY"
                        }
                        costRates={pricingCurrency.exchangeRates?.rates}
                        costRateDate={pricingCurrency.exchangeRates?.rateDate}
                        costExchangeStatus={pricingCurrency.status}
                        branchScope={{
                          active: branchSpanId
                            ? {
                                spanId: branchSpanId,
                                label: activeBranchScopeSpan
                                  ? spanNameWithToolFallback(
                                      activeBranchScopeSpan
                                    )
                                  : branchSpanId,
                              }
                            : null,
                          candidate: branchCandidate,
                          onChange: handleBranchScopeChange,
                        }}
                      />
                      {selectedSpanId &&
                        filterActive &&
                        !contentSourceHidden &&
                        !visibleSpanIds.has(selectedSpanId) && (
                          <div
                            className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2 text-xs text-muted-foreground"
                            data-testid="filtered-selection-notice"
                          >
                            <span>{t("nativeSpanFilters.selectedHidden")}</span>
                            <button
                              type="button"
                              className="shrink-0 rounded px-1 text-foreground underline focus-visible:outline-2 focus-visible:outline-ring"
                              onClick={() => revealSpan(selectedSpanId)}
                            >
                              {t("nativeSpanFilters.revealSelected")}
                            </button>
                          </div>
                        )}
                    </>
                    <div
                      className="min-h-0 flex-1 overflow-auto max-lg:min-h-32"
                      data-testid="trace-tree-results"
                    >
                      {filterActive && matchingSpanIds.size === 0 ? (
                        <p
                          role="status"
                          className="px-4 py-8 text-center text-sm text-muted-foreground"
                        >
                          {t("nativeSpanFilters.empty")}
                        </p>
                      ) : viewMode === "tree" ? (
                        <SpanTree
                          enhanced={contentMode === "enhanced"}
                          tree={filteredTree}
                          spans={spans}
                          selectedSpanId={selectedSpanId}
                          onSelectSpan={selectVisibleSpan}
                          globalCollapsed={globalCollapsed}
                          searchMatches={spanSearchMatches}
                          activeSearchSpanId={activeSearchSpanId}
                          contentNavigationSpanId={focusedContentSpanId}
                          contentBadges={traceContentBadges}
                          forcedExpandedSpanIds={forcedExpandedSpanIds}
                          showTimingBars={showTimingBars}
                          wrapLabels={wrapLabels}
                          matchingSpanIds={
                            filterActive ? matchingSpanIds : undefined
                          }
                          compactRepeats={compactRepeats}
                          sourceTree={tree}
                        />
                      ) : viewMode === "graph" ? (
                        <SpanGraphView
                          key={
                            filterActive
                              ? JSON.stringify([...visibleSpanIds])
                              : "all"
                          }
                          spans={spans}
                          visibleSpanIds={
                            filterActive ? visibleSpanIds : undefined
                          }
                          matchingSpanIds={
                            filterActive ? matchingSpanIds : undefined
                          }
                          activeSearchSpanId={activeSearchSpanId}
                          selectedSpanId={selectedSpanId}
                          onSelectSpan={selectVisibleSpan}
                        />
                      ) : (
                        <SpanTimeline
                          tree={filteredTree}
                          spans={spans}
                          selectedSpanId={selectedSpanId}
                          onSelectSpan={selectVisibleSpan}
                          globalCollapsed={globalCollapsed}
                          searchMatches={spanSearchMatches}
                          activeSearchSpanId={activeSearchSpanId}
                          forcedExpandedSpanIds={forcedExpandedSpanIds}
                          matchingSpanIds={
                            filterActive ? matchingSpanIds : undefined
                          }
                        />
                      )}
                    </div>
                  </div>
                }
              >
                {assistantOpen !== null &&
                  !externalTraceData &&
                  showHeaderActions && (
                    <TraceAssistant
                      hidden={!assistantOpen}
                      masked={
                        !allowAssistantEvidence ||
                        traceDetail.meta?.canReadSensitiveContent === false
                      }
                      preview={
                        allowAssistantExcerpts
                          ? traceDetail.semantics
                          : undefined
                      }
                      key={JSON.stringify([
                        spaceId,
                        traceId,
                        sourceSystem,
                        agentUuid,
                        agentProduct,
                      ])}
                      snapshotKey={JSON.stringify([
                        fromTimestamp,
                        toTimestamp,
                        dataUpdatedAt,
                        traceDetail.view,
                        preview.data ? preview.dataUpdatedAt : null,
                      ])}
                      source="nativeSpans"
                      demoCost={demoCost}
                      costEvidence={
                        traceDetail.meta?.complete === false
                          ? undefined
                          : {
                              coverage:
                                traceDetail.semantics?.costCoverage ??
                                traceDetail.semantics?.usage?.costCoverage,
                              total: traceDetail.semantics?.usage?.cost?.total,
                            }
                      }
                      items={spans}
                      spaceId={spaceId}
                      onClose={() => setAssistantOpen(false)}
                      onInspect={(id) => {
                        if (visibleSpanIds.has(id)) selectVisibleSpan(id)
                        else revealSpan(id)
                      }}
                    />
                  )}
                {!assistantOpen && renderRightPanel()}
              </TraceDetailLayout>
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  )
}

/** Parse a possibly JSON-encoded array attribute; tolerate plain strings. */
function parseMaybeJsonArray(value: unknown): string[] | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        const list = parsed.filter(
          (item): item is string => typeof item === "string"
        )
        return list.length > 0 ? list : null
      }
    } catch {
      /* fall through */
    }
  }
  return [trimmed]
}

/** Unknown measurements stay distinct from reported zero in trace summaries. */
function UsageBreakdown({ usage }: { usage: TraceUsageSummary }) {
  const { t, i18n } = useTranslation()
  const percentOf = (value: number | null) =>
    value !== null && usage.totalTokens !== null && usage.totalTokens > 0
      ? `${((value / usage.totalTokens) * 100).toFixed(2)}%`
      : null
  const countText = (value: number | null) =>
    value?.toLocaleString(i18n.resolvedLanguage) ??
    t("metrics.framework.unknown")
  const cacheRows = [
    [
      t("nativeSpanUsage.cacheRead"),
      usage.cacheReadTokens,
      t("nativeSpanUsage.cacheReadHelp"),
    ],
    [
      t("nativeSpanUsage.cacheCreation"),
      usage.cacheCreationTokens,
      t("nativeSpanUsage.cacheCreationHelp"),
    ],
  ] as const
  return (
    <div className="min-w-0 space-y-1.5 py-1 text-sm">
      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0 text-muted-foreground">
          {t("nativeSpanUsage.input")}
        </span>
        <span className="flex shrink-0 items-center gap-2 font-mono text-xs tabular-nums">
          <span className="w-[7ch] shrink-0 text-right whitespace-nowrap text-muted-foreground">
            {percentOf(usage.inputTokens)}
          </span>
          <span className="min-w-16 text-right whitespace-nowrap">
            {countText(usage.inputTokens)}
          </span>
        </span>
      </div>
      {cacheRows.map(([label, tokens, help]) =>
        tokens !== null ? (
          <div
            key={label}
            className="flex items-center justify-between gap-3 pl-4"
          >
            <span className="min-w-0 text-xs text-muted-foreground">
              <LabsMetricLabel label={label} help={help} />
            </span>
            <span className="flex shrink-0 items-center gap-2 font-mono text-xs text-muted-foreground tabular-nums">
              <span className="min-w-16 text-right whitespace-nowrap">
                {countText(tokens)}
              </span>
            </span>
          </div>
        ) : null
      )}
      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0 text-muted-foreground">
          {t("nativeSpanUsage.output")}
        </span>
        <span className="flex shrink-0 items-center gap-2 font-mono text-xs tabular-nums">
          <span className="w-[7ch] shrink-0 text-right whitespace-nowrap text-muted-foreground">
            {percentOf(usage.outputTokens)}
          </span>
          <span className="min-w-16 text-right whitespace-nowrap">
            {countText(usage.outputTokens)}
          </span>
        </span>
      </div>
      <div className="flex items-center justify-between gap-3 border-t pt-1.5">
        <span className="min-w-0 font-medium">
          {t("nativeSpanUsage.total")}
        </span>
        <span className="flex shrink-0 items-center gap-2 font-mono text-xs font-medium tabular-nums">
          <span className="w-[7ch] shrink-0 text-right whitespace-nowrap">
            {percentOf(usage.totalTokens)}
          </span>
          <span className="min-w-16 text-right whitespace-nowrap">
            {countText(usage.totalTokens)}
          </span>
        </span>
      </div>
      {usage.knownSubtotal !== null && (
        <p className="text-xs text-muted-foreground">
          {t("metrics.framework.knownSubtotal", {
            count: usage.knownSubtotal,
            tokens: countText(usage.knownSubtotal),
          })}
        </p>
      )}
      {traceUsageNotes(usage, t).map((note) => (
        <p key={note} className="text-xs text-muted-foreground">
          {note}
        </p>
      ))}
    </div>
  )
}

function displayTraceUserId(value: unknown): string {
  if (typeof value === "string") return value || "-"
  if (typeof value === "boolean") return String(value)
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    (!Number.isInteger(value) || Number.isSafeInteger(value))
  )
    return String(value)
  return "-"
}

function TracePreview({
  userInputSources,
  rootSpan,
  rootCompletion,
  childToolErrors,
  childErrorsLoading,
  spans,
  semantics,
  inputNotRecorded,
  outline,
  usageSummary,
  demoCost,
  formatMode,
  contentMode = "enhanced",
  sessionId,
  traceId,
  labsEnabled,
  spaceId,
  onNavigateToSession,
  onSelectSpan,
  onViewMessage,
  onViewOutput,
  onViewProcess,
  onViewCompactionSource,
}: {
  userInputSources: UserInputSource[]
  rootSpan: OTelSpan | null
  rootCompletion?: RootCompletionEvidence | null
  childToolErrors: ChildToolErrorSummary
  childErrorsLoading?: boolean
  spans: OTelSpan[]
  outline: boolean
  semantics?: NativeTraceDetailResponse["semantics"]
  inputNotRecorded?: boolean
  usageSummary: TraceUsageSummary
  demoCost?: boolean
  formatMode: "formatted" | "json"
  contentMode?: TraceContentMode
  sessionId?: string | null
  traceId?: string | null
  labsEnabled: boolean
  spaceId: string
  onNavigateToSession?: (sessionId: string, focusTraceId?: string) => void
  onSelectSpan: (spanId: string) => void
  onViewMessage?: (
    source: UserInputSource,
    message: UserInputMessage
  ) => boolean
  onViewOutput?: (sourceSpanId: string) => void
  onViewProcess?: () => void
  onViewCompactionSource?: (source: ContextCompactionSource) => void
}) {
  const { t } = useTranslation()
  if (!rootSpan) {
    return (
      <div className="flex items-center justify-center py-20 text-sm text-muted-foreground">
        {t("traceLabels.rootSpanMissing")}
      </div>
    )
  }

  const attrs = rootSpan.attributes ?? {}
  const resource = rootSpan.resource ?? {}

  const userId = displayTraceUserId(
    semantics
      ? semantics.userId
      : (attrs["gen_ai.user.id"] ??
          resource["ant.username"] ??
          attrs["ant.username"])
  )
  const env = semantics
    ? semantics.environment
    : (resource["ant.agent.env"] as string) ||
      (attrs["ant.agent.env"] as string) ||
      null
  const SessionTag = onNavigateToSession ? "button" : "span"
  const model = getModelSpanPresentation(rootSpan).model
  const tags = parseTags(semantics?.tags ?? attrs["langfuse.trace.tags"])

  const finishReasons = parseMaybeJsonArray(
    attrs["gen_ai.response.finish_reasons"]
  )
  const rootBadge = rootCompletion ? rootCompletionBadge(rootCompletion) : null
  const childErrorBadge = childToolErrorBadge(childToolErrors, {
    loading: childErrorsLoading,
    outline,
  })

  let inputData =
    semantics && contentMode !== "raw"
      ? semantics.input
      : contentMode === "raw"
        ? spanIO(attrs, "input", { preserveValue: true })?.value
        : (parseJsonString(attrs["gen_ai.input.messages"]) ??
          parseJsonString(attrs["langfuse.observation.input"]))
  let outputData =
    semantics && contentMode !== "raw"
      ? semantics.output
      : spanIO(attrs, "output", { preserveValue: contentMode === "raw" })?.value

  // Trace-level canonical output can come from a different observation. Link
  // the root only when its own recorded output proves the displayed value.
  const recordedOutput = spanIO(attrs, "output")
  const displayedOutputPresent = outputData !== null && outputData !== undefined
  const rootOutputSourceSpanId =
    displayedOutputPresent &&
    recordedOutput !== undefined &&
    JSON.stringify(recordedOutput.value) === JSON.stringify(outputData)
      ? rootSpan.span_id
      : undefined
  let outputSourceSpanId =
    contentMode !== "raw" && semantics
      ? resolveNativeOutputSourceSpanId({ spans, rootSpan, semantics })
      : rootOutputSourceSpanId
  if (!semantics && contentMode !== "raw") {
    inputData ??= null
    const nonRootSpans = spans.filter(
      (span) => span.span_id !== rootSpan.span_id
    )
    if (inputData === null) {
      for (const span of nonRootSpans) {
        const spanAttrs = span.attributes ?? {}
        inputData =
          parseJsonString(spanAttrs["gen_ai.input.messages"]) ??
          parseJsonString(spanAttrs["langfuse.observation.input"])
        if (inputData !== null) break
      }
    }
    if (recordedOutput === undefined) {
      const outputs = nonRootSpans.flatMap((span) => {
        const output = spanIO(span.attributes ?? {}, "output")
        return output === undefined
          ? []
          : [{ spanId: span.span_id, value: output.value }]
      })
      if (outputs.length === 1) {
        outputData = outputs[0].value
        outputSourceSpanId = outputs[0].spanId
      }
    }
  }
  const hasCanonicalInput =
    Boolean(semantics?.ioSources?.input?.spanId) &&
    semantics?.input !== null &&
    semantics?.input !== undefined

  const remainingAttrs =
    contentMode === "raw" ? attrs : getRemainingAttributes(attrs)

  return (
    <div className="flex flex-col gap-4" data-testid="native-trace-root">
      {contentMode === "raw" && (
        <p
          data-testid="privacy-original-note"
          className="text-xs leading-5 text-muted-foreground"
        >
          {t("labs.privacy.originalHelp")}
        </p>
      )}
      <TraceEnhancedContent active={contentMode === "enhanced"}>
        <TraceUserInput
          key={traceId}
          sources={userInputSources}
          compact={Boolean(onViewProcess)}
          onViewMessage={hasCanonicalInput ? undefined : onViewMessage}
          onViewSource={onSelectSpan}
          emptyMessage={
            inputNotRecorded ? t("traceLabels.inputNotRecorded") : undefined
          }
        />
      </TraceEnhancedContent>
      <TraceEnhancedContent active={contentMode === "enhanced"}>
        <TraceMediaOutputs
          exclude={outputData}
          sources={spans.map((span) => ({
            id: span.span_id,
            name: spanNameWithToolFallback(span) || span.span_id,
            output: spanIO(span.attributes ?? {}, "output", {
              preserveValue: true,
            })?.value,
          }))}
          onViewSource={onSelectSpan}
        />
      </TraceEnhancedContent>
      {contentMode === "enhanced" && onViewProcess ? (
        <>
          {!outline && (
            <TraceOverviewValue
              value={
                outputData === null &&
                semantics &&
                !["available", "empty"].includes(semantics.outputState)
                  ? undefined
                  : outputData
              }
              title={t("nativeSpanUsage.output")}
              onViewSource={
                onViewOutput && outputSourceSpanId
                  ? () => onViewOutput(outputSourceSpanId!)
                  : undefined
              }
            />
          )}
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/20 px-3 py-2"
            data-overview-process-link
          >
            <p className="text-xs leading-5 text-muted-foreground">
              {t("traceProcess.overviewHint")}
            </p>
            <Button
              size="sm"
              variant="outline"
              className="h-8 gap-1 text-xs"
              onClick={onViewProcess}
            >
              {t("traceProcess.viewProcess")}
              <ExternalLink className="size-3" />
            </Button>
          </div>
        </>
      ) : outline ? null : (
        <IOSection
          title={t("nativeSpanUsage.output")}
          data={
            semantics || contentMode === "raw"
              ? outputData
              : (outputData ?? t("traceLabels.unknown"))
          }
          variant="output"
          viewMode={formatMode}
          rawText={contentMode === "raw"}
          preserveValue={Boolean(semantics) || contentMode === "raw"}
          valuePresent={contentMode === "raw" && outputData !== undefined}
        />
      )}
      <TraceEnhancedContent active={contentMode === "enhanced"}>
        <DecisionSummary spans={spans} onSelectSpan={onSelectSpan} />
        <ContextCompactionCard
          spans={spans}
          onViewSource={onViewCompactionSource}
        />
        <McpTraceSummary
          spans={spans}
          spaceId={spaceId}
          onSelectSpan={onSelectSpan}
          overviewLinks={labsEnabled}
        />
        <MemoryTraceSummary
          spans={spans}
          spaceId={spaceId}
          onSelectSpan={onSelectSpan}
          overviewLinks={labsEnabled}
        />
        <SkillTraceSummary
          spans={spans}
          spaceId={spaceId}
          onSelectSpan={onSelectSpan}
          overviewLinks={labsEnabled}
        />
      </TraceEnhancedContent>
      {semantics && (
        <p className="rounded-md border px-3 py-2 text-xs text-muted-foreground">
          {t("traceLabels.ioSource")}: {semantics.rootObservationId} ·{" "}
          <span title={semantics.rootSelectionReason}>
            {t(
              `traceLabels.rootSelection.${semantics.rootSelectionReason.replace(/^trace_root:/, "")}`,
              { defaultValue: semantics.rootSelectionReason }
            )}
          </span>
          {!outline && (
            <>
              {" "}
              · {t("traceLabels.outputState")}:{" "}
              {t(`traceLabels.ioState.${semantics.outputState}`)}
            </>
          )}
          {semantics.missingParentIds.length > 0 &&
            ` · ${t("traceLabels.missingParents")}: ${semantics.missingParentIds.join(", ")}`}
        </p>
      )}
      {/* Badges row */}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {rootBadge && (
          <TraceBadge tone={rootBadge.tone} data-testid="root-completion-badge">
            {t(rootBadge.key)}
          </TraceBadge>
        )}
        {childErrorBadge && (
          <TraceBadge
            tone={childErrorBadge.tone}
            data-testid="child-tool-errors-badge"
          >
            {t(
              childErrorBadge.key,
              childErrorBadge.count === undefined
                ? {}
                : { count: childErrorBadge.count }
            )}
          </TraceBadge>
        )}
        {sessionId && (
          <Badge
            asChild
            variant="secondary"
            className={`max-w-full gap-1 font-normal ${onNavigateToSession ? "cursor-pointer hover:opacity-80" : ""}`}
          >
            <SessionTag
              title={sessionId}
              type={onNavigateToSession ? "button" : undefined}
              onClick={
                onNavigateToSession &&
                (() => onNavigateToSession(sessionId, traceId || undefined))
              }
            >
              <span>{t("traceLabels.session")}:</span>
              <span className="min-w-0 truncate font-mono">{sessionId}</span>
              {onNavigateToSession && (
                <ExternalLink aria-hidden className="ml-0.5 size-3" />
              )}
            </SessionTag>
          </Badge>
        )}
        <Badge variant="secondary" className="gap-1 font-normal">
          <span>{t("traceLabels.userId")}:</span>
          <span className="font-mono">{userId}</span>
        </Badge>
        {(env || (outline && semantics?.environment === null)) && (
          <Badge variant="secondary" className="gap-1 font-normal">
            <span>{t("traceLabels.environment")}:</span>
            <span>{env ?? "—"}</span>
          </Badge>
        )}
        {model && (
          <ModelBadge model={model}>
            {t("traceLabels.model")}: {model}
          </ModelBadge>
        )}
        {usageSummary.hasUsage && (
          <Badge
            variant="secondary"
            className="h-auto min-h-5 max-w-full gap-1 font-normal whitespace-normal"
          >
            <span className="shrink-0 whitespace-nowrap">
              {t("traceLabels.usage")}:
            </span>
            <CompactTraceUsage usage={usageSummary} showDetails={false} />
          </Badge>
        )}
        {semantics && (
          <CostSummary
            total={semantics.usage?.cost?.total}
            coverage={semantics.costCoverage ?? semantics.usage?.costCoverage}
            simulated={demoCost}
            pricingHref={
              labsEnabled && spaceId
                ? `/model-pricing?spaceId=${encodeURIComponent(spaceId)}`
                : undefined
            }
          />
        )}
        {finishReasons && (
          <Badge variant="secondary" className="gap-1 font-normal">
            <span>{t("traceLabels.finish")}:</span>
            <span className="font-mono">{finishReasons.join(", ")}</span>
          </Badge>
        )}
      </div>

      {/* Usage breakdown — hide when the trace carries no token data */}
      {usageSummary.hasUsage && (
        <DetailSection
          title={t("traceLabels.usage")}
          collapsible
          defaultCollapsed
        >
          <UsageBreakdown usage={usageSummary} />
        </DetailSection>
      )}

      {/* Tags — hide the whole section when there is nothing to show */}
      {tags.length > 0 && (
        <DetailSection title={t("traceLabels.tags")}>
          <div className="flex flex-wrap gap-2">
            {tags.map((tag) => (
              <Badge key={tag} variant="secondary" className="font-normal">
                {tag}
              </Badge>
            ))}
          </div>
        </DetailSection>
      )}

      <DetailSection
        title={t("traceLabels.originalInput")}
        key={contentMode}
        collapsible
        defaultCollapsed={contentMode === "enhanced"}
      >
        <IOSection
          title={t("nativeSpanUsage.input")}
          data={
            semantics || contentMode === "raw"
              ? inputData
              : (inputData ?? t("traceLabels.unknown"))
          }
          variant="input"
          viewMode={formatMode}
          rawText={contentMode === "raw"}
          preserveValue={Boolean(semantics) || contentMode === "raw"}
          valuePresent={contentMode === "raw" && inputData !== undefined}
        />
      </DetailSection>

      {/* Metadata (remaining attributes) */}
      <DetailSection
        title={t("traceLabels.metadata")}
        collapsible
        defaultCollapsed
        count={remainingAttrs ? Object.keys(remainingAttrs).length : undefined}
      >
        {remainingAttrs ? (
          formatMode === "json" ? (
            <pre className="overflow-x-auto rounded-lg bg-muted/50 p-3 font-mono text-xs leading-relaxed dark:bg-muted/30">
              <code>
                {formatJsonHighlighted(
                  JSON.stringify(
                    contentMode === "raw"
                      ? remainingAttrs
                      : deepParseJson(remainingAttrs),
                    null,
                    2
                  )
                )}
              </code>
            </pre>
          ) : (
            <MetadataTree data={remainingAttrs} floatToolbar />
          )
        ) : (
          <span className="text-sm text-muted-foreground">-</span>
        )}
      </DetailSection>

      {/* Resource attributes */}
      {Object.keys(resource).length > 0 && (
        <DetailSection
          title={t("traceLabels.resource")}
          collapsible
          defaultCollapsed
          count={Object.keys(resource).length}
        >
          {formatMode === "json" ? (
            <pre className="overflow-x-auto rounded-lg bg-muted/50 p-3 font-mono text-xs leading-relaxed dark:bg-muted/30">
              <code>
                {formatJsonHighlighted(
                  JSON.stringify(
                    contentMode === "raw" ? resource : deepParseJson(resource),
                    null,
                    2
                  )
                )}
              </code>
            </pre>
          ) : (
            <MetadataTree data={resource} floatToolbar />
          )}
        </DetailSection>
      )}
    </div>
  )
}
