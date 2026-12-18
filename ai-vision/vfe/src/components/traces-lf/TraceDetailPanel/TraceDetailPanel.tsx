import {
  TraceAssistant,
  TraceAssistantButton,
} from "@/components/traces/assistant/TraceAssistant"
import { writeClipboardText } from "@/lib/clipboard"
import { ReportedCost } from "@/features/model-pricing/ReportedCost"
import {
  useState,
  useMemo,
  useRef,
  useEffect,
  useCallback,
  type ReactNode,
} from "react"
import { useQuery } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { useSearchParams } from "react-router-dom"
import { parseTraceContentFilter } from "@/agents/traces/traceContentFilter"
import { parseTraceRetryAfter } from "@/agents/traces/traceRetryAfter"
import {
  X,
  Maximize2,
  Minimize2,
  ExternalLink,
  ChevronLeft,
  List,
  Copy,
  Check,
  CircleAlert,
  Route,
  Clock,
  ChevronsDownUp,
  ChevronsUpDown,
  Search,
  Download,
  Share2,
  Loader2,
} from "lucide-react"
import { toast } from "sonner"

import { api, ApiBusinessError, throwOnApiError } from "@/lib/api"
import { documentationUrl } from "@/lib/documentation"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { ObservationTraceUserInput } from "@/components/traces/shared/TraceUserInputSummary"
import { TraceMediaOutputs } from "@/components/traces/shared/TraceMediaSummary"
import { TraceContentIndex } from "@/components/traces-otel/TraceContentIndex"
import { buildTraceContentIndex } from "@/components/traces-otel/traceContentIndexData"
import {
  traceContentSources,
  type TraceContentSource,
  type TraceContentTopic,
} from "@/components/traces-otel/traceContent"
import { spanIOAttribute } from "@/components/traces-otel/spanIO"
import { Skeleton } from "@/components/ui/skeleton"
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import type {
  LangfuseTraceDetail,
  LangfuseObservation,
  TraceQueryTimeRange,
} from "@/agents/types/langfuse"
import {
  IOSection,
  AlternateIOSection,
  DetailSection,
  MetadataTree,
  FormatToggle,
  type TraceIOFocus,
} from "../shared/MetadataTree"
import { formatJsonHighlighted } from "../shared/JsonDetailWidgets"
import { DetailCloseButton } from "../shared/DetailCloseButton"
import { langfuseContentAttributes } from "../shared/langfuseContentAttributes"
import { deepParseJson, matchesObservationChainSearch } from "../shared/utils"
import { TraceChainDiagram } from "./components/TraceChainDiagram"
import { AgentGraphView } from "../graph"
import { TraceTimelineView } from "../TraceTimelineView"
import { ObservationTraceProcess } from "@/components/traces/shared/ObservationTraceProcess"
import { ObservationDetailPanel } from "../ObservationDetailPanel"
import {
  buildLangfuseTraceExport,
  downloadJson,
  sanitizeTraceFilename,
} from "@/components/traces/shared/traceExport"
import { ShareDialog } from "@/components/traces/ShareDialog"

const LEFT_WIDTH: Record<string, number> = {
  chain: 400,
  graph: 520,
  timeline: 620,
}

function HeaderIconButton({
  label,
  children,
  onClick,
}: {
  label: string
  children: ReactNode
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

function getTimeRange(values: number[]) {
  if (values.length === 0) return null
  let min = Infinity
  let max = -Infinity
  for (const value of values) {
    if (value < min) min = value
    if (value > max) max = value
  }
  return { min, max }
}

function langfuseContentSearchAttributes(record: { metadata?: unknown }) {
  const attributes = langfuseContentAttributes(record)
  // An explicit execute_tool operation resolves the general kind to TOOL.
  // Keep original MCP evidence alongside it for the content shortcut.
  const isMcp = [
    "type" in record ? record.type : undefined,
    attributes["langfuse.observation.type"],
    attributes["gen_ai.span.kind"],
    attributes["openinference.span.kind"],
  ].some((kind) => typeof kind === "string" && kind.toUpperCase() === "MCP")
  return isMcp ? { ...attributes, "agentic.tool.type": "mcp" } : attributes
}

function observationContentSources(trace: LangfuseTraceDetail) {
  return traceContentSources(
    (trace.observations ?? []).map((observation) => {
      const { input, output, type } = observation
      const attributes = langfuseContentSearchAttributes(observation)
      return {
        trace_id: trace.id,
        span_id: observation.id,
        name: observation.name ?? "",
        attributes: {
          ...attributes,
          "langfuse.observation.type":
            attributes["langfuse.observation.type"] ??
            attributes["gen_ai.span.kind"] ??
            attributes["openinference.span.kind"] ??
            type,
          "langfuse.observation.input": input,
          "langfuse.observation.output": output,
        },
      }
    })
  )
}

interface ContentLocation {
  traceId: string
  source: TraceContentSource
  observationId?: string
  request: number
}

type TraceDetailResponse = {
  code: number
  message?: string
  data: LangfuseTraceDetail
}

interface TraceDetailFailure {
  code?: number | string
  statusCode?: number
  message?: string
  retryAfter?: string | null
  retryAfterObservedAt?: number
  definitive: boolean
  retryable: boolean
}

type TraceErrorFields = Pick<
  TraceDetailFailure,
  "code" | "statusCode" | "message" | "retryAfter" | "retryAfterObservedAt"
>

function readTraceError(error: unknown): TraceErrorFields {
  if (!error || typeof error !== "object") return {}
  const candidate = error as {
    code?: unknown
    statusCode?: unknown
    retryAfter?: unknown
    retryAfterObservedAt?: unknown
  }
  return {
    code:
      typeof candidate.code === "string" || typeof candidate.code === "number"
        ? candidate.code
        : undefined,
    statusCode:
      typeof candidate.statusCode === "number"
        ? candidate.statusCode
        : undefined,
    message:
      error instanceof ApiBusinessError && error.message
        ? error.message
        : undefined,
    retryAfter:
      typeof candidate.retryAfter === "string" || candidate.retryAfter === null
        ? candidate.retryAfter
        : undefined,
    retryAfterObservedAt:
      typeof candidate.retryAfterObservedAt === "number" &&
      Number.isFinite(candidate.retryAfterObservedAt)
        ? candidate.retryAfterObservedAt
        : undefined,
  }
}

function traceDetailFailure(
  error: unknown,
  response?: TraceDetailResponse
): TraceDetailFailure {
  const fields = readTraceError(error)
  const responseFailure = response && response.code !== 0 ? response : undefined
  const code = fields.code ?? responseFailure?.code
  const statusCode = fields.statusCode
  const message = fields.message ?? responseFailure?.message
  const retryAfter = fields.retryAfter
  const retryAfterObservedAt = fields.retryAfterObservedAt
  const numericCode = Number(code)
  const definitive = numericCode === 3019 || statusCode === 404
  const unclassifiedError =
    error !== undefined &&
    error !== null &&
    code === undefined &&
    statusCode === undefined
  const retryable =
    !definitive &&
    (unclassifiedError ||
      error instanceof TypeError ||
      statusCode === 408 ||
      statusCode === 429 ||
      (typeof statusCode === "number" && statusCode >= 500) ||
      [3012, 3013, 3037, 3039].includes(numericCode) ||
      (!error && response?.code === 0))

  return {
    code,
    statusCode,
    message,
    retryAfter,
    retryAfterObservedAt,
    definitive,
    retryable,
  }
}

export interface TraceDetailPanelProps {
  traceId: string
  traceTimeRange?: TraceQueryTimeRange | null
  spaceId: string
  agentProduct?: string
  agentUuid?: string | null
  desensitized: boolean
  isFullscreen: boolean
  showLangfuseLink?: boolean
  langfuseProjectUrl?: string
  onToggleFullscreen: () => void
  onClose: () => void
  onNavigateToSession?: (sessionId: string, focusTraceId?: string) => void
  traceData?: LangfuseTraceDetail | null
  observationPathBuilder?: (observationId: string) => string
  showHeaderActions?: boolean
}

export function TraceDetailPanel({
  traceId,
  traceTimeRange,
  spaceId,
  agentProduct,
  agentUuid,
  desensitized,
  isFullscreen,
  showLangfuseLink,
  langfuseProjectUrl,
  onToggleFullscreen,
  onClose,
  onNavigateToSession,
  traceData,
  observationPathBuilder,
  showHeaderActions = true,
}: TraceDetailPanelProps) {
  const { t, i18n } = useTranslation()
  const [searchParams] = useSearchParams()
  const [tab, setTab] = useState<"preview" | "process">("preview")
  const [selectedObsId, setSelectedObsId] = useState<string | null>(null)
  const [contentLocation, setContentLocation] =
    useState<ContentLocation | null>(null)
  const [viewMode, setViewMode] = useState<"chain" | "graph" | "timeline">(
    "chain"
  )
  const [formatMode, setFormatMode] = useState<"formatted" | "json">(
    "formatted"
  )
  const [copied, setCopied] = useState(false)
  const [globalCollapsed, setGlobalCollapsed] = useState(false)
  const [assistantOpen, setAssistantOpen] = useState<boolean | null>(null)
  const [searchTerm, setSearchTerm] = useState("")
  const [debouncedSearch, setDebouncedSearch] = useState("")
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined)
  const [shareOpen, setShareOpen] = useState(false)

  const handleSearchChange = useCallback((value: string) => {
    setContentLocation(null)
    setSearchTerm(value)
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => setDebouncedSearch(value), 200)
  }, [])

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [])

  const {
    data: traceResp,
    error,
    isFetching,
    isLoading,
    dataUpdatedAt,
    refetch,
  } = useQuery({
    queryKey: [
      "traceDetail",
      spaceId,
      traceId,
      agentProduct,
      agentUuid,
      formatMode,
      traceTimeRange?.from,
      traceTimeRange?.to,
    ],
    queryFn: () => {
      const params = new URLSearchParams()
      if (agentProduct) params.set("agent_product", agentProduct)
      if (agentUuid) params.set("agent_uuid", agentUuid)
      if (formatMode === "formatted") params.set("media_view", "1")
      if (traceTimeRange?.from) {
        params.set("from", traceTimeRange.from)
      }
      if (traceTimeRange?.to) {
        params.set("to", traceTimeRange.to)
      }
      const suffix = params.toString() ? `?${params.toString()}` : ""
      return api
        .get<{
          code: number
          message?: string
          data: LangfuseTraceDetail
        }>(`/spaces/${spaceId}/lf/trace/${traceId}/detail${suffix}`)
        .then(throwOnApiError)
    },
    enabled: !traceData && !!traceId,
    networkMode: "always",
    refetchOnWindowFocus: false,
    retry: false,
  })

  const trace: LangfuseTraceDetail | null =
    traceData ?? (traceResp && traceResp.code === 0 ? traceResp.data : null)
  const failure = traceDetailFailure(error, traceResp)
  const requestContext = [
    failure.statusCode ? `HTTP ${failure.statusCode}` : null,
    failure.code !== undefined && failure.code !== 0
      ? t("traceLabels.errorCode", { code: failure.code })
      : null,
  ].filter(Boolean)
  const retryAfter = parseTraceRetryAfter(
    failure.retryAfter,
    failure.retryAfterObservedAt
  )
  const retryAfterMessage = retryAfter
    ? retryAfter.source === "delta-seconds"
      ? t("traceLabels.retryAfterSeconds", {
          seconds: Math.ceil(retryAfter.delayMs / 1000),
        })
      : t("traceLabels.retryAfterDate", {
          time: new Date(retryAfter.retryAt).toLocaleString(i18n.language),
        })
    : null
  const retryHelp = retryAfterMessage
    ? t("traceLabels.traceLoadRetryWaitHelp")
    : t("traceLabels.traceLoadRetryHelp")
  const refreshFailure =
    trace && error !== null && error !== undefined ? failure : null

  const contentIndex = useMemo(() => {
    const filter = parseTraceContentFilter(searchParams)
    const visibleTrace = desensitized ? null : trace
    const index = buildTraceContentIndex(
      visibleTrace ? observationContentSources(visibleTrace) : [],
      filter
    )
    if (!visibleTrace) return { ...index, overview: null }
    // Trace-level IO is displayed in the overview and has no observation ID.
    const overview = buildTraceContentIndex(
      traceContentSources([
        {
          trace_id: visibleTrace.id,
          span_id: visibleTrace.id,
          name: visibleTrace.name ?? "",
          attributes: {
            ...langfuseContentSearchAttributes(visibleTrace),
            "input.value": visibleTrace.input,
            "output.value": visibleTrace.output,
          },
        },
      ]),
      filter
    )
    for (const topic of overview.groups.keys()) {
      if (!index.groups.has(topic)) index.groups.set(topic, 0)
      if (overview.listMatches.has(topic)) index.listMatches.add(topic)
    }
    return { ...index, overview }
  }, [trace, desensitized, searchParams])
  const contentSelection =
    contentLocation?.traceId === trace?.id ? contentLocation : null
  const contentObservation = contentSelection?.observationId
    ? trace?.observations?.find(
        (observation) => observation.id === contentSelection.observationId
      )
    : undefined
  const sourceHidden =
    !!contentObservation &&
    !!debouncedSearch &&
    !matchesObservationChainSearch(contentObservation, debouncedSearch, t)
  const activeContentObservationId =
    contentObservation?.id === selectedObsId && !sourceHidden
      ? contentObservation.id
      : undefined
  const contentBadges = useMemo(() => {
    if (!activeContentObservationId || !contentSelection)
      return contentIndex.listBadges
    const result = new Map(contentIndex.listBadges)
    const badges = new Set(result.get(activeContentObservationId))
    badges.add(contentSelection.source.topic)
    result.set(activeContentObservationId, badges)
    return result
  }, [activeContentObservationId, contentSelection, contentIndex.listBadges])

  function selectContent(topic: TraceContentTopic) {
    if (!trace) return
    const sources: Array<{
      source: TraceContentSource
      observationId?: string
    }> = Array.from(
      contentIndex.sources.get(topic)?.values() ?? [],
      (source) => ({
        source,
        observationId: source.spanId,
      })
    )
    const overview = contentIndex.overview?.sources.get(topic)?.get(trace.id)
    if (overview) {
      // Preserve the overview as a distinct destination. Put it after matching
      // observations and before nonmatching ones when it matches the list filter.
      const firstNonmatch = contentIndex.overview?.listMatches.has(topic)
        ? sources.findIndex(
            ({ source }) =>
              !contentIndex.listBadges.get(source.spanId)?.has(topic)
          )
        : -1
      sources.splice(firstNonmatch < 0 ? sources.length : firstNonmatch, 0, {
        source: overview,
      })
    }
    if (!sources.length) return
    const previous =
      contentSelection?.source.topic === topic
        ? sources.findIndex(
            ({ observationId }) =>
              observationId === contentSelection.observationId
          )
        : -1
    const { source, observationId } = sources[(previous + 1) % sources.length]
    setContentLocation({
      traceId: trace.id,
      source,
      observationId,
      request: (contentSelection?.request ?? 0) + 1,
    })
    const observation = trace.observations?.find(
      (item) => item.id === observationId
    )
    if (
      observation &&
      debouncedSearch &&
      !matchesObservationChainSearch(observation, debouncedSearch, t)
    )
      return
    setViewMode("chain")
    setTab("preview")
    showObservation(observationId ?? null)
  }

  function revealContent() {
    if (!contentSelection?.observationId) return
    if (debounceRef.current) clearTimeout(debounceRef.current)
    setSearchTerm("")
    setDebouncedSearch("")
    setViewMode("chain")
    setTab("preview")
    showObservation(contentSelection.observationId)
  }

  function showObservation(id: string | null) {
    setAssistantOpen((open) => (open === null ? null : false))
    setSelectedObsId(id)
  }

  function selectObservation(id: string | null) {
    setContentLocation(null)
    showObservation(id)
  }

  const handleDownload = async () => {
    if (!trace) return
    try {
      const params = new URLSearchParams()
      if (agentProduct) params.set("agent_product", agentProduct)
      if (agentUuid) params.set("agent_uuid", agentUuid)
      if (traceTimeRange?.from) params.set("from", traceTimeRange.from)
      if (traceTimeRange?.to) params.set("to", traceTimeRange.to)
      const raw =
        traceData ??
        (
          await api.get<{ code: number; data: LangfuseTraceDetail }>(
            `/spaces/${spaceId}/lf/trace/${traceId}/detail?${params}`
          )
        ).data
      const payload = buildLangfuseTraceExport(raw)
      downloadJson(`trace-${sanitizeTraceFilename(trace.id)}.json`, payload)
    } catch {
      toast.error(t("traceLabels.downloadFailed"))
    }
  }

  const { traceStartTime, traceTotalDuration } = useMemo(() => {
    if (!trace?.observations?.length)
      return { traceStartTime: 0, traceTotalDuration: 0 }
    const starts = trace.observations.map((obs) =>
      new Date(obs.startTime).getTime()
    )
    const ends = trace.observations
      .filter((obs) => obs.endTime)
      .map((obs) => new Date(obs.endTime!).getTime())
    const startRange = getTimeRange(starts)
    const endRange = getTimeRange(ends)
    if (!startRange) return { traceStartTime: 0, traceTotalDuration: 0 }
    const max = endRange?.max ?? startRange.max
    return {
      traceStartTime: startRange.min,
      traceTotalDuration: max - startRange.min,
    }
  }, [trace])

  const selectedObservation: LangfuseObservation | null = useMemo(() => {
    if (!trace || !selectedObsId) return null
    return trace.observations?.find((obs) => obs.id === selectedObsId) || null
  }, [trace, selectedObsId])

  const focusedIO = useMemo((): TraceIOFocus | undefined => {
    const direction = contentSelection?.source.direction
    const attributeKey = contentSelection?.source.attributeKey
    if (desensitized || !contentSelection || !direction || !attributeKey)
      return undefined
    const observation = contentSelection.observationId
    const record = observation
      ? activeContentObservationId === observation && selectedObservation
      : selectedObsId === null && trace
    if (!record) return undefined

    const primaryKey = observation
      ? `langfuse.observation.${direction}`
      : `${direction}.value`
    return {
      direction,
      request: contentSelection.request,
      alternate:
        attributeKey === primaryKey
          ? undefined
          : spanIOAttribute(langfuseContentAttributes(record), attributeKey, {
              preserveValue: true,
            }),
    }
  }, [
    activeContentObservationId,
    contentSelection,
    desensitized,
    selectedObservation,
    selectedObsId,
    trace,
  ])
  const overviewFocus = selectedObsId === null ? focusedIO : undefined

  if (isLoading) {
    return (
      <div className="flex h-full flex-col">
        <div className="flex shrink-0 items-center justify-between border-b p-4">
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className="h-7 w-56 max-w-[70%]" />
            <Skeleton className="h-4 w-48 max-w-[60%]" />
          </div>
          <div className="ml-4 flex items-center gap-2">
            <Skeleton className="size-9 rounded-md" />
            {showHeaderActions && <DetailCloseButton onClose={onClose} />}
          </div>
        </div>
        <div className="flex min-w-0 flex-1 overflow-hidden">
          <div
            className="shrink-0 border-r p-3"
            style={{ width: LEFT_WIDTH.chain }}
          >
            {Array.from({ length: 6 }).map((_, index) => (
              <Skeleton key={index} className="mb-3 h-12 w-full rounded-lg" />
            ))}
          </div>
          <div
            className={isFullscreen ? "min-w-0 flex-1 p-4" : "shrink-0 p-4"}
            style={isFullscreen ? undefined : { width: "60vw" }}
          >
            <Skeleton className="h-64 w-full" />
          </div>
        </div>
      </div>
    )
  }

  if (!trace) {
    return (
      <div className="relative flex h-full flex-col items-center justify-center gap-4 overflow-auto p-6 text-center">
        {showHeaderActions && (
          <div className="absolute top-4 right-4">
            <DetailCloseButton onClose={onClose} />
          </div>
        )}
        <div
          role="alert"
          data-testid="langfuse-trace-error"
          className="flex max-w-lg flex-col items-center gap-2"
        >
          <p className="text-base font-medium">
            {failure.definitive
              ? t("traceLabels.traceNotFound")
              : t("traceLabels.traceLoadFailed")}
          </p>
          <p className="text-sm text-muted-foreground">
            {failure.definitive
              ? t("traceLabels.traceOutOfRange")
              : failure.retryable
                ? retryHelp
                : t("traceLabels.traceLoadNoRetryHelp")}
          </p>
          {retryAfterMessage && (
            <p className="text-xs text-muted-foreground">{retryAfterMessage}</p>
          )}
          <div className="mt-1 flex max-w-full flex-wrap items-center justify-center gap-x-2 gap-y-1 font-mono text-xs break-all text-muted-foreground">
            <span>
              {t("traceLabels.traceIdLabel")}: {traceId}
            </span>
            {requestContext.map((part) => (
              <span key={part}>· {part}</span>
            ))}
          </div>
          {failure.message && (
            <p className="max-w-full text-xs break-words text-muted-foreground">
              {failure.message}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {failure.retryable && (
            <Button
              size="sm"
              disabled={isFetching}
              onClick={() => void refetch()}
            >
              {isFetching && <Loader2 className="animate-spin" />}
              {t("common.retry")}
            </Button>
          )}
          {showHeaderActions && failure.retryable && (
            <Button variant="outline" size="sm" onClick={onClose}>
              {t("common.close")}
            </Button>
          )}
        </div>
      </div>
    )
  }

  const observations = trace.observations || []

  const renderObservationPanel = () => {
    if (selectedObsId) {
      return (
        <div className="flex h-full flex-col">
          <div className="flex shrink-0 items-center border-b px-4 py-2">
            <button
              type="button"
              onClick={() => selectObservation(null)}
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
            <FormatToggle mode={formatMode} onChange={setFormatMode} />
          </div>
          <div className="flex-1 overflow-auto">
            {selectedObservation &&
              !selectedObservation.parentObservationId && (
                <div className="px-4 pt-4">
                  {formatMode === "formatted" && (
                    <ObservationTraceUserInput
                      trace={trace}
                      masked={desensitized}
                      onViewSource={(id) => {
                        if (debounceRef.current)
                          clearTimeout(debounceRef.current)
                        setSearchTerm("")
                        setDebouncedSearch("")
                        setGlobalCollapsed(false)
                        selectObservation(id)
                      }}
                    />
                  )}
                </div>
              )}
            <ObservationDetailPanel
              observationId={selectedObsId}
              traceId={trace.id || traceId}
              spaceId={spaceId}
              agentProduct={agentProduct}
              agentUuid={agentUuid}
              desensitized={desensitized}
              traceTimeRange={traceTimeRange}
              path={observationPathBuilder?.(selectedObsId)}
              observationData={selectedObservation}
              formatMode={formatMode}
              focusedIO={focusedIO}
            />
          </div>
        </div>
      )
    }
    return null
  }

  const renderRightPanel = () => (
    <>
      <div className={selectedObsId ? "hidden h-full" : "h-full"}>
        <div className="flex h-full flex-col">
          <div className="flex shrink-0 items-center border-b px-4">
            <div className="flex">
              {(["preview", "process"] as const).map((tabKey) => (
                <button
                  type="button"
                  key={tabKey}
                  onClick={() => setTab(tabKey)}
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
              <FormatToggle mode={formatMode} onChange={setFormatMode} />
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
          <div className="min-h-0 flex-1 overflow-auto p-4">
            {tab === "preview" ? (
              <div className="flex flex-col gap-4">
                {formatMode === "formatted" && (
                  <ObservationTraceUserInput
                    trace={trace}
                    masked={desensitized}
                    onViewSource={(id) => {
                      if (debounceRef.current) clearTimeout(debounceRef.current)
                      setSearchTerm("")
                      setDebouncedSearch("")
                      setGlobalCollapsed(false)
                      selectObservation(id)
                    }}
                  />
                )}
                {!desensitized && formatMode === "formatted" && (
                  <TraceMediaOutputs
                    exclude={trace.output}
                    sources={(trace.observations ?? []).map((obs) => ({
                      id: obs.id,
                      name: obs.name || obs.id,
                      output: obs.output,
                    }))}
                    onViewSource={(id) => {
                      if (debounceRef.current) clearTimeout(debounceRef.current)
                      setSearchTerm("")
                      setDebouncedSearch("")
                      setGlobalCollapsed(false)
                      selectObservation(id)
                    }}
                  />
                )}
                <div className="flex flex-wrap gap-2 text-sm">
                  {trace.sessionId && (
                    <Badge
                      variant="secondary"
                      className={`gap-1 font-normal ${onNavigateToSession ? "cursor-pointer hover:opacity-80" : ""}`}
                      onClick={() =>
                        onNavigateToSession?.(trace.sessionId!, trace.id)
                      }
                    >
                      <span>{t("traceLabels.session")}:</span>
                      <span className="font-mono">{trace.sessionId}</span>
                      {onNavigateToSession && (
                        <ExternalLink className="ml-0.5 size-3" />
                      )}
                    </Badge>
                  )}
                  <Badge variant="secondary" className="gap-1 font-normal">
                    <span>{t("traceLabels.userId")}:</span>
                    <span className="font-mono">
                      {(() => {
                        const metadata = trace.metadata as Record<
                          string,
                          unknown
                        > | null
                        const attrs = metadata?.attributes as
                          | Record<string, unknown>
                          | undefined
                        return (
                          (attrs?.["ant.username"] as string) ||
                          trace.userId ||
                          "-"
                        )
                      })()}
                    </span>
                  </Badge>
                  <ReportedCost value={trace.totalCost} />
                  {trace.environment && (
                    <Badge variant="secondary" className="gap-1 font-normal">
                      <span>{t("traceLabels.environment")}:</span>
                      <span>{trace.environment}</span>
                    </Badge>
                  )}
                </div>
                <DetailSection title={t("traceLabels.tags")} collapsible>
                  {trace.tags && trace.tags.length > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      {trace.tags.map((tag) => (
                        <Badge
                          key={tag}
                          variant="secondary"
                          className="font-normal"
                        >
                          {tag}
                        </Badge>
                      ))}
                    </div>
                  ) : (
                    <span className="text-sm text-muted-foreground">
                      {t("traceLabels.noTags")}
                    </span>
                  )}
                </DetailSection>
                <AlternateIOSection
                  focus={overviewFocus}
                  viewMode={formatMode}
                />
                <IOSection
                  title={t("nativeSpanUsage.input")}
                  data={desensitized ? "***" : trace.input}
                  variant="input"
                  viewMode={formatMode}
                  focusRequest={
                    overviewFocus?.direction === "input" &&
                    !overviewFocus.alternate
                      ? overviewFocus.request
                      : undefined
                  }
                />
                <IOSection
                  title={t("nativeSpanUsage.output")}
                  data={desensitized ? "***" : trace.output}
                  variant="output"
                  viewMode={formatMode}
                  focusRequest={
                    overviewFocus?.direction === "output" &&
                    !overviewFocus.alternate
                      ? overviewFocus.request
                      : undefined
                  }
                />
                <DetailSection title={t("traceLabels.metadata")} collapsible>
                  {trace.metadata ? (
                    formatMode === "json" ? (
                      <pre className="overflow-x-auto rounded-lg bg-muted/50 p-3 font-mono text-xs leading-relaxed dark:bg-muted/30">
                        <code>
                          {formatJsonHighlighted(
                            JSON.stringify(
                              deepParseJson(trace.metadata),
                              null,
                              2
                            )
                          )}
                        </code>
                      </pre>
                    ) : (
                      <MetadataTree data={trace.metadata} floatToolbar />
                    )
                  ) : (
                    <span className="text-sm text-muted-foreground">-</span>
                  )}
                </DetailSection>
              </div>
            ) : (
              <ObservationTraceProcess
                key={JSON.stringify([
                  spaceId,
                  agentProduct,
                  agentUuid,
                  traceId,
                ])}
                trace={trace}
                masked={desensitized}
                onSelectObservation={selectObservation}
              />
            )}
          </div>
        </div>
      </div>
      {selectedObsId && renderObservationPanel()}
    </>
  )

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      <div
        data-testid="langfuse-trace-header"
        className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b p-4"
      >
        <div className="min-w-0 flex-1 basis-48 max-lg:basis-full">
          <HoverCard openDelay={200} closeDelay={100}>
            <HoverCardTrigger asChild>
              <h3 className="cursor-default truncate text-base font-medium text-foreground">
                {trace.name || t("traceLabels.trace")}
              </h3>
            </HoverCardTrigger>
            <HoverCardContent side="left" className="w-auto">
              <p className="text-sm">{trace.name || t("traceLabels.trace")}</p>
            </HoverCardContent>
          </HoverCard>
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <p className="flex max-w-full min-w-0 items-center gap-1 font-mono text-xs text-muted-foreground">
              <span className="truncate">{trace.id || "-"}</span>
              {trace.id && (
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await writeClipboardText(trace.id!)
                    } catch {
                      setCopied(false)
                      toast.error(t("common.copyFailed"))
                      return
                    }
                    setCopied(true)
                    setTimeout(() => setCopied(false), 2000)
                  }}
                  className="inline-flex shrink-0 items-center rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
                  title={t("traceLabels.copyTraceId")}
                >
                  {copied ? (
                    <Check className="size-3 text-emerald-500" />
                  ) : (
                    <Copy className="size-3" />
                  )}
                </button>
              )}
            </p>
            <TraceContentIndex
              key={traceId}
              groups={contentIndex.groups}
              listMatches={contentIndex.listMatches}
              selectedTopic={contentSelection?.source.topic}
              sourceHidden={sourceHidden}
              onChoose={selectContent}
              onReveal={revealContent}
            />
          </div>
        </div>
        <div className="ml-auto flex max-w-full flex-wrap items-center gap-2">
          {showLangfuseLink && langfuseProjectUrl && (
            <HeaderIconButton
              label={t("traceLabels.openTrace")}
              onClick={() =>
                window.open(
                  `${langfuseProjectUrl}/traces/${trace.id}`,
                  "_blank"
                )
              }
            >
              <ExternalLink className="size-4" />
            </HeaderIconButton>
          )}
          {showHeaderActions && !traceData && (
            <TraceAssistantButton
              open={!!assistantOpen}
              onClick={() => setAssistantOpen((v) => !v)}
            />
          )}
          {showHeaderActions ? (
            <>
              <HeaderIconButton
                label={t("traceDetail.downloadJson")}
                onClick={handleDownload}
              >
                <Download className="size-4" />
              </HeaderIconButton>
              <HeaderIconButton
                label={t("traceLabels.share")}
                onClick={() => setShareOpen(true)}
              >
                <Share2 className="size-4" />
              </HeaderIconButton>
              <HeaderIconButton
                label={
                  isFullscreen
                    ? t("traceDetail.exitFullscreen")
                    : t("traceDetail.fullscreen")
                }
                onClick={onToggleFullscreen}
              >
                {isFullscreen ? (
                  <Minimize2 className="size-4" />
                ) : (
                  <Maximize2 className="size-4" />
                )}
              </HeaderIconButton>
              <HeaderIconButton label={t("common.close")} onClick={onClose}>
                <X className="size-4" />
              </HeaderIconButton>
            </>
          ) : null}
          <ShareDialog
            open={shareOpen}
            onOpenChange={setShareOpen}
            spaceId={spaceId}
            resourceType="trace"
            resourceId={traceId}
            agentProduct={agentProduct}
            protocol="lf"
            fromTimestamp={traceTimeRange?.from}
            toTimestamp={traceTimeRange?.to}
          />
        </div>
      </div>

      {refreshFailure && (
        <div
          role="alert"
          data-testid="langfuse-trace-refresh-error"
          className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b bg-muted/50 px-4 py-2.5"
        >
          <CircleAlert
            aria-hidden="true"
            className="size-4 shrink-0 text-amber-600 dark:text-amber-400"
          />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">
              {t("traceLabels.traceRefreshFailed")}
            </p>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <span>
                {refreshFailure.definitive
                  ? t("traceLabels.traceOutOfRange")
                  : refreshFailure.retryable
                    ? retryHelp
                    : t("traceLabels.traceLoadNoRetryHelp")}
              </span>
              {retryAfterMessage && <span>{retryAfterMessage}</span>}
              {requestContext.map((part) => (
                <span key={part}>{part}</span>
              ))}
              {refreshFailure.message && (
                <span className="break-words">{refreshFailure.message}</span>
              )}
            </div>
          </div>
          {refreshFailure.retryable && (
            <Button
              size="sm"
              variant="outline"
              disabled={isFetching}
              onClick={() => void refetch()}
            >
              {isFetching && <Loader2 className="animate-spin" />}
              {t("common.retry")}
            </Button>
          )}
        </div>
      )}

      {/* Main content: left Chain + right Preview/Process */}
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden max-lg:flex-col">
        {/* Left panel: Chain / Graph / Timeline — view-specific width */}
        <div
          className={`flex shrink-0 flex-col overflow-hidden bg-muted/30 max-lg:h-2/5 max-lg:!w-full ${assistantOpen ? "max-lg:hidden" : ""}`}
          style={{ width: LEFT_WIDTH[viewMode] }}
        >
          {/* Row 1: label + view toggle */}
          <div className="flex items-center justify-between border-b px-3 py-2">
            <span className="text-xs font-normal text-muted-foreground">
              {t("traceLabels.trace")} ({observations.length})
            </span>
            <ToggleGroup
              type="single"
              value={viewMode}
              onValueChange={(v) => {
                if (v) {
                  setViewMode(v as typeof viewMode)
                }
              }}
              variant="default"
              size="sm"
              className="h-7 gap-0 overflow-hidden rounded-sm border"
            >
              <ToggleGroupItem
                value="chain"
                className="gap-1 !rounded-none border-0 px-2 text-xs data-[state=on]:bg-foreground data-[state=on]:text-background"
              >
                <List className="size-3" />
                {t("traceLabels.chain")}
              </ToggleGroupItem>
              <ToggleGroupItem
                value="graph"
                className="gap-1 !rounded-none border-0 px-2 text-xs data-[state=on]:bg-foreground data-[state=on]:text-background"
              >
                <Route className="size-3" />
                {t("traceLabels.graph")}
              </ToggleGroupItem>
              <ToggleGroupItem
                value="timeline"
                className="gap-1 !rounded-none border-0 px-2 text-xs data-[state=on]:bg-foreground data-[state=on]:text-background"
              >
                <Clock className="size-3" />
                {t("traceLabels.timeline")}
              </ToggleGroupItem>
            </ToggleGroup>
          </div>
          {/* Row 2: search + collapse — only for chain/timeline */}
          {viewMode !== "graph" && (
            <div className="flex items-center gap-2 border-b px-3 py-1.5">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={searchTerm}
                  onChange={(e) => handleSearchChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") handleSearchChange("")
                  }}
                  placeholder={t("traceLabels.searchSpans")}
                  className="h-7 !rounded-sm pr-7 pl-7 text-xs"
                />
                {searchTerm && (
                  <button
                    type="button"
                    onClick={() => handleSearchChange("")}
                    className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </div>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7 shrink-0"
                    onClick={() => setGlobalCollapsed((v) => !v)}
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
            </div>
          )}
          {viewMode === "chain" && (
            <div className="flex-1 overflow-auto">
              <TraceChainDiagram
                observations={observations}
                selectedObsId={selectedObsId}
                onSelect={selectObservation}
                globalCollapsed={globalCollapsed}
                searchTerm={debouncedSearch}
                contentNavigationObsId={activeContentObservationId}
                contentBadges={contentBadges}
              />
            </div>
          )}
          {viewMode === "graph" && (
            <div className="flex-1 overflow-hidden">
              <AgentGraphView
                observations={observations}
                selectedObsId={selectedObsId}
                onSelect={selectObservation}
              />
            </div>
          )}
          {viewMode === "timeline" && (
            <div className="flex-1 overflow-hidden">
              <TraceTimelineView
                observations={observations}
                traceStartTime={traceStartTime}
                traceTotalDuration={traceTotalDuration}
                selectedObsId={selectedObsId}
                onSelect={selectObservation}
                globalCollapsed={globalCollapsed}
                searchTerm={debouncedSearch}
              />
            </div>
          )}
        </div>

        {/* Right panel: Preview / Log View — 60vw when windowed; fills the
            remaining width in fullscreen so no blank gap is left on the right
            (Dima 2026061800116826795). */}
        <div
          className={
            isFullscreen || assistantOpen
              ? "min-h-0 min-w-0 flex-1 overflow-hidden border-l max-lg:!w-full"
              : "shrink-0 overflow-hidden border-l max-lg:min-h-0 max-lg:!w-full max-lg:flex-1"
          }
          style={isFullscreen ? undefined : { width: "60vw" }}
        >
          {assistantOpen !== null && !traceData && showHeaderActions && (
            <TraceAssistant
              hidden={!assistantOpen}
              masked={desensitized}
              preview={desensitized ? undefined : trace}
              key={JSON.stringify([spaceId, traceId, agentUuid, agentProduct])}
              snapshotKey={JSON.stringify([traceTimeRange, dataUpdatedAt])}
              source="langfuseSpans"
              items={observations}
              spaceId={spaceId}
              onClose={() => setAssistantOpen(false)}
              onInspect={selectObservation}
            />
          )}
          {!assistantOpen && renderRightPanel()}
        </div>
      </div>
    </div>
  )
}
