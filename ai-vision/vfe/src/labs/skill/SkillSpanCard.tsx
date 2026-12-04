import { hashKey, useQuery } from "@tanstack/react-query"
import { ArrowUpRight, Blocks, ChevronLeft } from "lucide-react"
import {
  useCallback,
  useMemo,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react"
import { useTranslation } from "react-i18next"
import { useLocation } from "react-router-dom"

import type { NavigateToTraceSpan } from "@/agents/types/trace"
import { LabsSection } from "@/components/labs/shared/LabsSection"
import { TraceTextContent } from "@/components/traces/shared/TraceTextContent"
import {
  formatDurationMs,
  formatNanoTimestamp,
} from "@/components/traces-otel/format"
import { spanIO } from "@/components/traces-otel/spanIO"
import { SpanTypedContent } from "@/components/traces-otel/SpanTypedContent"
import { formatTokenCount } from "@/components/traces-otel/spanUsage"
import type { OTelSpan } from "@/components/traces-otel/types"
import { useAgent } from "@/contexts/AgentContext"
import { useSpace } from "@/contexts/SpaceContext"
import { useTimeFilter } from "@/contexts/TimeFilterContext"
import { mcpCallDurationMs } from "@/labs/mcp/mcpDisplay"
import { getPresetTimeWindow } from "@/lib/timeFilter"
import { cn } from "@/lib/utils"

import { SkillConfigImportDialog } from "./SkillConfigImportDialog"
import { SkillDrawer } from "./SkillDrawer"
import {
  listSkillConfigs,
  listSkillStats,
  listSkillCallHistory,
} from "./skillApi"
import {
  conflictingSkillName,
  resolveSkillDetailFields,
  resolveSkillReadEvidence,
  resolveSkillRelatedSpans,
  resolveSkillSpanDetail,
  skillTraceHref,
  type SkillRelatedFile,
} from "./skillDisplay"
import type { SkillQueryParams } from "./types"

const LINK_CLASS =
  "rounded-[6px] text-xs leading-5 text-[var(--color-labs)] underline decoration-[var(--color-border-labs)] underline-offset-4 hover:decoration-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-labs)]"

const DISCLOSURE_CLASS =
  "cursor-pointer rounded-md bg-[var(--color-bg-labs-tag)] px-2 py-1.5 text-[var(--color-labs)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-labs)]"

/** Related-file chip: the whole row is the navigation target. */
const FILE_CLASS =
  "inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--color-border-labs)] bg-[var(--color-bg-page)] px-2 py-1 text-left text-[var(--color-text-primary)]"

const ROW_GRID_CLASS =
  "grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 leading-5"

type Translator = ReturnType<typeof useTranslation>["t"]

export function SkillSpanCard({
  span,
  traceSpans = [],
  spaceId,
  traceId,
  onSelectSpan,
  onNavigateToTrace,
  sourceSystem,
  onBackToTrace,
  overviewLinks = true,
  labsApi = true,
  children,
  detailHeader = false,
  sourceInContent = false,
}: {
  span: OTelSpan
  traceSpans?: OTelSpan[]
  spaceId: string
  /** Current trace id; the drawer's call history uses it to tell in-trace
   * calls (locate) from other traces' (switch page). */
  traceId?: string
  /** Lets the drawer's call history locate their span in the trace tree. */
  onSelectSpan?: (spanId: string) => void
  /** Lets the drawer's call history switch the page to another trace (and
   * focus the called span there) instead of rendering a dead same-URL link. */
  onNavigateToTrace?: NavigateToTraceSpan
  sourceSystem?: SkillQueryParams["sourceSystem"]
  onBackToTrace?: () => void
  /** Off on shared trace pages, where the overview links are not reachable. */
  overviewLinks?: boolean
  /** Gates the config / scan queries; public pages must pass false. */
  labsApi?: boolean
  /** Shared tool IO owns the arguments and output when supplied by the
   * span detail panel. */
  children?: ReactNode
  /** The outer detail panel already presents span duration and errors. */
  detailHeader?: boolean
  /** The shared tool IO already lists the Skill source as a field. */
  sourceInContent?: boolean
}) {
  const { t } = useTranslation()
  // In-place overview-style drawer: closing returns to the trace detail
  // because the page never navigated away.
  const [configOpen, setConfigOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const fields = resolveSkillSpanDetail(span, traceSpans)
  const configQuery = useQuery({
    queryKey: ["labs", "skill", "configs", spaceId],
    queryFn: ({ signal }) => listSkillConfigs(spaceId, signal),
    staleTime: 60_000,
    enabled: labsApi && !!spaceId && !!fields,
  })
  if (!fields) return null

  const attrs = span.attributes ?? {}
  const durationMs = mcpCallDurationMs(span)
  const reportedInput = attrs["agentic.skill.input"]
  const reportedOutput = attrs["agentic.skill.output"]
  const callInput = spanIO(attrs, "input")
  const callOutput = spanIO(attrs, "output")
  const input = Object.hasOwn(attrs, "agentic.skill.input")
    ? reportedInput
    : callInput !== undefined
      ? callInput.value
      : (fields.input ?? fields.rawArguments ?? undefined)
  const output = Object.hasOwn(attrs, "agentic.skill.output")
    ? reportedOutput
    : callOutput !== undefined
      ? callOutput.value
      : (fields.output ?? undefined)
  const related = resolveSkillRelatedSpans(span, traceSpans)
  const { call: callOutcome, read: readOutcome } = resolveSkillReadEvidence(
    span,
    related.call && fields.entryReadPath ? fields.info.name : null
  )
  const entryRead = Boolean(fields.entryReadPath) || readOutcome === "error"
  const derivedLoad = fields.info.derived && !entryRead
  const outcome = entryRead ? readOutcome : callOutcome
  const sharedContent =
    children !== undefined && children !== null && children !== false
  const rawArguments =
    !sharedContent && fields.rawArguments !== input ? fields.rawArguments : null
  const invocation =
    fields.invocation !== fields.rawName ? fields.invocation : null
  const configs = labsApi ? (configQuery.data ?? []) : []
  const config = fields.info.name
    ? configs.find((item) => item.name === fields.info.name)
    : undefined
  const hasConfigDetails = Boolean(
    config?.allowedTools.length || config?.license || config?.compatibility
  )
  const unreported = t("labs.skill.span.unreported")
  const relatedCall = related.call
  const relatedRead = related.read
  // The other side of the explicit link: a native call without a reported
  // entry path borrows the read's path, and a shape-derived read borrows the
  // call's description.
  const relatedDetail = resolveSkillDetailFields(
    (relatedRead ?? relatedCall)?.attributes ?? {}
  )
  const entryPath = fields.entryPath ?? relatedDetail?.entryPath ?? null
  // The imported config is the last resort and is labelled as such.
  const configDescription = config?.description ?? null
  const description =
    fields.description ??
    relatedDetail?.description ??
    configDescription ??
    unreported
  const descriptionLabel =
    !fields.description && !relatedDetail?.description && configDescription
      ? "labs.skill.span.configDescription"
      : "labs.skill.span.description"
  const outcomeText = t(
    outcome === "error"
      ? entryRead
        ? "labs.skill.span.readFailed"
        : "labs.skill.span.failed"
      : outcome === "ok"
        ? entryRead
          ? "labs.skill.span.readSucceeded"
          : "labs.skill.span.completed"
        : "labs.skill.span.unreported"
  )
  const conflictingName = conflictingSkillName(attrs, fields.info.name)
  const versionAndFiles = {
    version: fields.version,
    entryRead,
    files: related.files,
    onSelectSpan,
  }

  return (
    <LabsSection
      icon={Blocks}
      feature="skill"
      title={t("labs.skill.span.title")}
      variant="detail"
      summary={
        <>
          {!detailHeader && durationMs !== null ? (
            <span className="text-[var(--color-text-description)]">
              {formatDurationMs(durationMs)}
            </span>
          ) : null}
          {labsApi && overviewLinks && fields.info.name ? (
            // Mirrors the MCP card: the entry opens the in-place config
            // drawer without leaving the trace page.
            <button
              type="button"
              onClick={() => setConfigOpen(true)}
              className={LINK_CLASS}
            >
              {t("labs.skill.span.viewConfig")}
            </button>
          ) : null}
          {onBackToTrace ? (
            // Deep links land on the span detail; this exits back to the
            // trace preview without hunting for the panel's back button.
            <button
              type="button"
              onClick={onBackToTrace}
              className={cn(LINK_CLASS, "inline-flex items-center gap-0.5")}
            >
              <ChevronLeft className="size-3.5 shrink-0" />
              {t("labs.common.backToTrace")}
            </button>
          ) : null}
        </>
      }
    >
      <dl
        className={cn(
          ROW_GRID_CLASS,
          "rounded-md border border-[var(--color-border-labs)] bg-[var(--color-bg-page)] p-3 text-xs"
        )}
      >
        <Row label={t("labs.skill.span.name")} value={fields.info.name} mono />
        <Row label={t(descriptionLabel)} value={description} wrap />
        <Row
          label={t("labs.skill.span.entryPath")}
          value={entryPath}
          mono
          wrap
        />
        <Row label={t("labs.skill.span.result")} value={outcomeText} />
      </dl>

      <details className="text-xs" data-skill-call-details open>
        <summary className="cursor-pointer rounded-md bg-[var(--color-bg-labs-tag)] px-2 py-1.5 text-[var(--color-labs)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-labs)]">
          {t("traceLabels.callInfo")}
        </summary>
        <dl className={cn("mt-2", ROW_GRID_CLASS)}>
          <Row
            label={t("labs.skill.span.rawName")}
            value={fields.rawName ?? span.name}
            mono
          />
          <Row
            label={t("labs.skill.span.callId")}
            value={fields.callId ?? unreported}
            mono
          />
          {fields.info.id !== fields.callId && (
            <Row
              label={t("labs.skill.span.toolId")}
              value={fields.info.id}
              mono
            />
          )}
          {!sourceInContent && (
            <Row
              label={t("labs.skill.span.source")}
              value={fields.source}
              mono
            />
          )}
          <Row
            label={t("labs.skill.span.invocation")}
            value={invocation}
            mono
          />
          <Row
            label={t("labs.skill.span.byteRange")}
            value={fields.byteRange}
            mono
          />
          {detailHeader && durationMs !== null ? (
            <Row
              label={t("traceLabels.latency")}
              value={formatDurationMs(durationMs)}
            />
          ) : null}
          <Row label={t("labs.skill.span.owner")} value={fields.owner} />
          <Row label={t("labs.skill.span.provider")} value={fields.provider} />
          <Row
            label={t("labs.skill.span.tags")}
            value={fields.tags?.join(", ")}
          />
          <Row label={t("labs.skill.span.phase")} value={fields.phase} />
          <TokenRow
            label={t("labs.skill.span.inputTokens")}
            value={fields.tokens?.input ?? null}
          />
          <TokenRow
            label={t("labs.skill.span.outputTokens")}
            value={fields.tokens?.output ?? null}
          />
          <TokenRow
            label={t("labs.skill.span.totalTokens")}
            value={fields.tokens?.total ?? null}
          />
          <Row
            label={t("labs.skill.span.error")}
            value={fields.errorType}
            mono
          />
          {entryRead &&
          readOutcome !== callOutcome &&
          callOutcome !== "unknown" ? (
            <Row
              label={t("labs.skill.span.toolCallResult")}
              value={t(
                callOutcome === "error"
                  ? "labs.skill.span.failed"
                  : "labs.skill.span.completed"
              )}
            />
          ) : null}
          {rawArguments !== null && (
            <FullTextRow
              label={t("labs.skill.span.rawArgs")}
              value={rawArguments}
            />
          )}
        </dl>
        {sharedContent ? (
          // Reuse the shared span viewer and its access controls.
          children
        ) : (
          <dl className={cn("mt-2", ROW_GRID_CLASS, "gap-y-2")}>
            <FullTextRow label={t("labs.skill.span.arguments")} value={input} />
            <FullTextRow
              label={t("labs.skill.span.outputText")}
              value={output}
            />
          </dl>
        )}
      </details>

      {fields.entryReadPath || derivedLoad || conflictingName ? (
        <details className="text-xs" open>
          <summary className={DISCLOSURE_CLASS}>
            {t("labs.skill.span.evidence")}
          </summary>
          {fields.entryReadPath ? (
            <p className="py-2">
              {t(
                fields.entryReadPath === "SKILL.md"
                  ? "labs.skill.span.linkedReadEvidence"
                  : "labs.skill.span.pathEvidence",
                { result: outcomeText }
              )}
            </p>
          ) : null}
          {derivedLoad ? (
            <p className="py-2">{t("labs.skill.span.derivedLoadEvidence")}</p>
          ) : null}
          {conflictingName ? (
            <p className="py-2">
              {t("labs.skill.span.nameConflict", {
                name: fields.info.name,
                conflictingName,
              })}
            </p>
          ) : null}
          {relatedCall && onSelectSpan && (
            <button
              type="button"
              className={LINK_CLASS}
              onClick={() => onSelectSpan(relatedCall.span_id)}
            >
              {t("labs.skill.span.relatedCall")}
            </button>
          )}
          {relatedRead && onSelectSpan && (
            <button
              type="button"
              className={LINK_CLASS}
              onClick={() => onSelectSpan(relatedRead.span_id)}
            >
              {t("labs.skill.span.relatedRead")}
            </button>
          )}
        </details>
      ) : null}

      {labsApi && traceId && fields.info.name ? (
        <SkillVersionAndFilesWithHistory
          key={span.span_id}
          spaceId={spaceId}
          name={fields.info.name}
          traceId={traceId}
          traceSpans={traceSpans}
          sourceSystem={sourceSystem}
          onNavigateToTrace={onNavigateToTrace}
          {...versionAndFiles}
        />
      ) : (
        <SkillVersionAndFiles key={span.span_id} {...versionAndFiles} />
      )}

      {hasConfigDetails && (
        <details className="text-xs" data-skill-config-details>
          <summary className="cursor-pointer rounded-md bg-[var(--color-bg-labs-tag)] px-2 py-1.5 text-[var(--color-labs)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-labs)]">
            {t("labs.skill.drawer.metadata")}
          </summary>
          <dl className={cn("mt-2", ROW_GRID_CLASS)}>
            <Row
              label={t("labs.skill.span.allowedTools")}
              value={config?.allowedTools.join(", ")}
              mono
            />
            <Row
              label={t("labs.skill.span.license")}
              value={config?.license}
              mono
            />
            <Row
              label={t("labs.skill.span.compatibility")}
              value={config?.compatibility}
            />
          </dl>
        </details>
      )}

      {/* Full overview-style drawer rendered in place: the SKILL.md tab opens
          by default and a missing config shows the import guide. In-trace
          call history locates its span; closing the drawer lands back on the
          trace detail. Delete stays on the overview page. */}
      {labsApi && overviewLinks ? (
        <>
          <SkillSpanConfigDrawer
            spaceId={spaceId}
            sourceSystem={sourceSystem}
            skillName={configOpen ? (fields.info.name ?? null) : null}
            config={config}
            configState={
              configQuery.data
                ? "ready"
                : configQuery.isError
                  ? "error"
                  : configQuery.isLoading
                    ? "loading"
                    : "ready"
            }
            configError={configQuery.isError}
            onRetryConfig={() => void configQuery.refetch()}
            onClose={() => setConfigOpen(false)}
            onImport={() => setImportOpen(true)}
            currentTraceId={traceId}
            onSelectSpan={
              onSelectSpan
                ? (spanId) => {
                    setConfigOpen(false)
                    onSelectSpan(spanId)
                  }
                : undefined
            }
            onNavigateToTrace={
              onNavigateToTrace
                ? (traceId, spanId, _, window) => {
                    setConfigOpen(false)
                    onNavigateToTrace(traceId, spanId, undefined, window)
                  }
                : undefined
            }
          />
          <SkillConfigImportDialog
            open={importOpen}
            onOpenChange={setImportOpen}
            spaceId={spaceId}
            observedSkillNames={fields.info.name ? [fields.info.name] : []}
          />
        </>
      ) : null}
    </LabsSection>
  )
}

function useSkillTraceScope(
  spaceId: string,
  sourceSystem?: SkillQueryParams["sourceSystem"]
) {
  const { currentAgent } = useAgent()
  const {
    timeRange: globalTimeRange,
    isCustom,
    fromTimestamp,
    toTimestamp,
    refreshTick,
  } = useTimeFilter()
  const location = useLocation()
  const searchParams = new URLSearchParams(location.search)
  const agentProduct =
    searchParams.get("agent") || currentAgent?.agent_product || ""
  const urlRange = searchParams.get("range")
  const timeRange = urlRange || globalTimeRange
  const urlFrom = searchParams.get("from")
  const urlTo = searchParams.get("to")
  const hasUrlWindow = !!urlFrom && !!urlTo
  const window = useMemo(() => {
    void refreshTick
    return hasUrlWindow
      ? { from: urlFrom!, to: urlTo! }
      : !urlRange && isCustom && fromTimestamp && toTimestamp
        ? { from: fromTimestamp, to: toTimestamp }
        : getPresetTimeWindow(timeRange)
  }, [
    hasUrlWindow,
    urlFrom,
    urlTo,
    urlRange,
    isCustom,
    fromTimestamp,
    toTimestamp,
    timeRange,
    refreshTick,
  ])
  const scanParams = {
    spaceId,
    agentProduct,
    timeRange,
    from: window.from,
    to: window.to,
    agentUuid: searchParams.get("agent_uuid") || undefined,
    sourceSystem,
  }
  // Fallback for hosts without in-page handlers: deep-link the called span.
  const traceHref = useCallback(
    (
      traceId: string,
      spanId: string,
      call?: import("./types").SkillCallRef
    ) => {
      const exactSearch = new URLSearchParams(location.search)
      exactSearch.set("range", "custom")
      exactSearch.set("from", window.from)
      exactSearch.set("to", window.to)
      return skillTraceHref(
        exactSearch.toString(),
        call ?? { traceId, spanId, agentProduct },
        agentProduct
      )
    },
    [location.search, agentProduct, window]
  )
  return { scanParams, refreshTick, traceHref, window }
}

type SkillVersionAndFilesProps = {
  version: string | null
  entryRead: boolean
  files: SkillRelatedFile[]
  onSelectSpan?: (spanId: string) => void
}

function SkillVersionAndFiles({
  version,
  entryRead,
  files,
  onSelectSpan,
  history,
  onToggle,
}: SkillVersionAndFilesProps & {
  history?: ReactNode
  onToggle?: (open: boolean) => void
}) {
  const { t } = useTranslation()
  if (!version && !history && !files.length) return null

  return (
    <details
      className="text-xs"
      open
      onToggle={(event) => onToggle?.(event.currentTarget.open)}
    >
      <summary className={DISCLOSURE_CLASS}>
        {t("labs.skill.span.versionsAndFiles")}
      </summary>
      {version ? (
        <dl className={cn("py-2", ROW_GRID_CLASS)}>
          <dt className="text-[var(--color-text-description)]">
            {t("labs.skill.span.currentRunVersion")}
          </dt>
          <dd className="min-w-0 break-words whitespace-normal text-[var(--color-text-primary)]">
            <span className="font-mono">{version}</span>
            {" · "}
            {t("labs.skill.span.runtimeReported")}
          </dd>
        </dl>
      ) : null}
      {history}
      {files.length ? (
        <>
          <h4 className="font-medium">{t("labs.skill.span.relatedFiles")}</h4>
          <ul className="space-y-1 py-1">
            {files.map((file) => (
              <li key={file.span.span_id}>
                {onSelectSpan && !file.current ? (
                  <button
                    type="button"
                    className={cn(
                      FILE_CLASS,
                      "hover:bg-[var(--color-bg-labs-tag)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-labs)]"
                    )}
                    onClick={() => onSelectSpan(file.span.span_id)}
                    title={file.span.span_id}
                  >
                    {fileRow(file, t)}
                    <ArrowUpRight
                      className="size-3 shrink-0 text-[var(--color-labs)]"
                      aria-hidden="true"
                    />
                  </button>
                ) : (
                  <span className={FILE_CLASS}>{fileRow(file, t)}</span>
                )}
              </li>
            ))}
          </ul>
          {entryRead && files.length === 1 ? (
            <p className="py-1 text-muted-foreground">
              {t("labs.skill.span.unverifiedFiles")}
            </p>
          ) : null}
        </>
      ) : null}
    </details>
  )
}

/** `<code>path</code> · <action outcome>`: `SKILL.md · 入口读取成功`. */
function fileRow(file: SkillRelatedFile, t: Translator) {
  const action =
    file.action === "execute"
      ? "fileExecute"
      : file.entry
        ? "entryRead"
        : "fileRead"
  const outcome =
    file.result === "unknown"
      ? `labs.skill.span.${action}Unknown`
      : `labs.skill.span.${action}${file.result === "ok" ? "Succeeded" : "Failed"}`
  return (
    <>
      <code className="break-all">{file.path}</code>
      {" · "}
      {t(outcome)}
    </>
  )
}

function SkillVersionAndFilesWithHistory({
  spaceId,
  name,
  traceId,
  traceSpans,
  sourceSystem,
  onNavigateToTrace,
  ...props
}: SkillVersionAndFilesProps & {
  spaceId: string
  name: string
  traceId: string
  traceSpans: OTelSpan[]
  sourceSystem?: SkillQueryParams["sourceSystem"]
  onNavigateToTrace?: NavigateToTraceSpan
}) {
  const { t, i18n } = useTranslation()
  const { scanParams, refreshTick, traceHref, window } = useSkillTraceScope(
    spaceId,
    sourceSystem
  )
  const [open, setOpen] = useState(true)
  const scopeKey = ["labs", "skill", "versions", scanParams, refreshTick, name]
  const scope = hashKey(scopeKey)
  const [pagination, setPagination] = useState({ scope, page: 1 })
  const page = pagination.scope === scope ? pagination.page : 1
  if (pagination.scope !== scope) setPagination({ scope, page })
  const query = useQuery({
    queryKey: [...scopeKey, page],
    placeholderData: (previous, previousQuery) =>
      previousQuery && hashKey(previousQuery.queryKey.slice(0, -1)) === scope
        ? previous
        : undefined,
    queryFn: () =>
      listSkillCallHistory(
        scanParams,
        name,
        {
          page,
          limit: 5,
          status: "all",
          provenance: "all",
          sort: "recent",
        },
        true
      ),
    enabled: open && Boolean(spaceId && scanParams.agentProduct),
  })
  const unreported = t("labs.skill.span.unreported")
  const { onSelectSpan } = props
  const versions = query.data?.calls.filter((call) => call.version) ?? []
  const showHistory = versions.length > 0 || query.isError || page > 1
  const history = showHistory ? (
    <section className="space-y-1 py-2">
      <h4 className="font-medium">{t("labs.skill.span.versionHistory")}</h4>
      {query.isError && (
        <div className="flex flex-wrap items-baseline gap-x-2">
          <p role="status">{t("labs.skill.span.versionHistoryFailed")}</p>
          <button
            type="button"
            className={LINK_CLASS}
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            {t("common.retry")}
          </button>
        </div>
      )}
      <ul className="space-y-1">
        {versions.map((call) => {
          const inCurrentTrace = call.traceId === traceId
          const navigate =
            inCurrentTrace &&
            onSelectSpan &&
            (!traceSpans.length ||
              traceSpans.some((item) => item.span_id === call.spanId))
              ? () => onSelectSpan(call.spanId)
              : onNavigateToTrace
                ? () =>
                    onNavigateToTrace(
                      call.traceId,
                      call.spanId,
                      undefined,
                      window
                    )
                : null
          // `1.4.0 · 本次运行 · 11月30日 15:42`: the current run is called
          // out by name instead of its trace id.
          const label = [
            call.version,
            inCurrentTrace ? t("labs.skill.span.currentRun") : null,
            call.timestamp
              ? formatNanoTimestamp(call.timestamp, i18n.resolvedLanguage)
              : unreported,
          ]
            .filter(Boolean)
            .join(" · ")
          const content = (
            <>
              {label}
              <ArrowUpRight
                className="ml-0.5 inline size-3 align-text-bottom"
                aria-hidden="true"
              />
            </>
          )
          return (
            <li key={call.version} className="break-all">
              {navigate ? (
                <button
                  type="button"
                  className={LINK_CLASS}
                  onClick={navigate}
                  title={call.spanId}
                >
                  {content}
                </button>
              ) : (
                <a
                  className={LINK_CLASS}
                  href={traceHref(call.traceId, call.spanId, call)}
                >
                  {content}
                </a>
              )}
            </li>
          )
        })}
      </ul>
      <div className="flex gap-3">
        {page > 1 && (
          <button
            type="button"
            className={LINK_CLASS}
            onClick={() => setPagination({ scope, page: page - 1 })}
          >
            {t("common.prev")}
          </button>
        )}
        {query.data && page < query.data.totalPages && (
          <button
            type="button"
            className={LINK_CLASS}
            disabled={query.isPlaceholderData}
            onClick={() => setPagination({ scope, page: page + 1 })}
          >
            {t("common.next")}
          </button>
        )}
      </div>
    </section>
  ) : null

  return (
    <SkillVersionAndFiles {...props} history={history} onToggle={setOpen} />
  )
}

// Same keys the overview page carries into trace deep links, so the drawer
// fallback keeps the current space / window context.

// Public trace pages do not provide private Agent/TimeFilter contexts.
// Keep their consumers inside the Labs-only drawer branch.
function SkillSpanConfigDrawer({
  spaceId,
  sourceSystem,
  onNavigateToTrace,
  ...props
}: Omit<ComponentProps<typeof SkillDrawer>, "stat" | "onNavigateToTrace"> & {
  spaceId: string
  sourceSystem?: SkillQueryParams["sourceSystem"]
  onNavigateToTrace?: NavigateToTraceSpan
}) {
  const { currentSpace } = useSpace()
  const canManage = currentSpace?.role === 1
  const { scanParams, refreshTick, traceHref, window } = useSkillTraceScope(
    spaceId,
    sourceSystem
  )
  const { agentProduct, timeRange, from, to } = scanParams
  const { skillName } = props
  const statsQuery = useQuery({
    queryKey: ["labs", "skill", "stats", scanParams, refreshTick],
    queryFn: () => listSkillStats(scanParams),
    enabled:
      !!skillName &&
      !!spaceId &&
      !!agentProduct &&
      (!!timeRange || (!!from && !!to)),
  })
  const data = statsQuery.data
  // Open immediately with the stored config, then fill stats from the same
  // observability window as the overview page.
  const stat = skillName
    ? (data?.skills.find((item) => item.name === skillName) ?? null)
    : null
  return (
    <SkillDrawer
      {...props}
      onNavigateToTrace={
        onNavigateToTrace
          ? (traceId, spanId) =>
              onNavigateToTrace(traceId, spanId, undefined, window)
          : undefined
      }
      stat={stat}
      statState={
        data
          ? "ready"
          : statsQuery.isError
            ? "error"
            : statsQuery.isLoading
              ? "loading"
              : "ready"
      }
      statsError={statsQuery.isError}
      onRetryStats={() => void statsQuery.refetch()}
      history={{ params: scanParams, load: listSkillCallHistory }}
      onImport={canManage ? props.onImport : undefined}
      traceHref={traceHref}
      // Read-only like the MCP drawer: reimport / remove stay on the
      // overview page; the no-config import guide still works.
      readOnly
    />
  )
}

/** Two-line evidence preview with full text and exact-content copy. */
function FullTextRow({
  label,
  value,
  copy = true,
}: {
  label: string
  value: unknown
  copy?: boolean
}) {
  const { t } = useTranslation()
  if (value === undefined) return null
  return (
    <Row
      label={label}
      wrap
      mono
      value={
        typeof value === "string" ? (
          <TraceTextContent
            content={value}
            previewLines={2}
            textClassName="leading-5"
            copyLabel={copy ? `${t("common.copy")}: ${label}` : undefined}
          />
        ) : (
          <SpanTypedContent
            value={value}
            copyLabel={copy ? `${t("common.copy")}: ${label}` : undefined}
          />
        )
      }
    />
  )
}

function TokenRow({ label, value }: { label: string; value: number | null }) {
  if (value === null || value === undefined) return null
  return <Row label={label} value={formatTokenCount(value)} mono />
}

function Row({
  label,
  value,
  mono,
  wrap,
}: {
  label: string
  value: React.ReactNode
  mono?: boolean
  wrap?: boolean
}) {
  if (value === null || value === undefined || value === "") return null
  return (
    <div className="contents">
      <dt className="text-[var(--color-text-description)]">{label}</dt>
      <dd
        className={cn(
          "min-w-0 text-[var(--color-text-primary)]",
          wrap
            ? "break-words whitespace-normal"
            : "break-all whitespace-normal",
          mono && "font-mono"
        )}
      >
        {value}
      </dd>
    </div>
  )
}
