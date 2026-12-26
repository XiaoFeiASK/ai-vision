import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react"
import { useTranslation } from "react-i18next"
import { useQuery } from "@tanstack/react-query"
import { Link } from "react-router-dom"
import {
  ArrowUp,
  ChartColumn,
  Coins,
  List,
  History,
  ArrowLeft,
  CircleAlert,
  Loader2,
  MessagesSquare,
  RotateCcw,
  Sparkles,
  Square,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { useIsMobile } from "@/hooks/use-mobile"
import { useSpace } from "@/contexts/SpaceContext"
import { useUser } from "@/contexts/UserContext"
import { listModelConnections } from "@/features/model-connections/api"
import { modelConnectionsPath } from "@/features/model-connections/navigation"
import type {
  LangfuseObservation,
  LangfuseTrace,
  LangfuseSessionTrace,
} from "@/agents/types/langfuse"
import type {
  OTelSpan,
  NativeTraceListItem,
} from "@/components/traces-otel/types"
import { cn } from "@/lib/utils"
import { languageOptions } from "@/i18n/locales"
import { formatDurationMs } from "@/components/traces-otel/format"
import { nativeTraces, langfuseTraces, type EvidenceRow } from "./evidence"
import {
  analyze,
  localTopic,
  type Analysis,
  assistantTopics,
  type Topic,
  type Scope,
} from "./analysis"
import type { TraceSource } from "@/agents/traces/sourceSelection"
import { createConversation } from "./execution"
import { ExecutionHistory } from "./observability/ExecutionHistory"
import {
  ExecutionPanel,
  useExecutionPanel,
  usePanelState,
} from "./observability/panel"
import { QuestionStarters } from "./QuestionStarters"
import { QuestionDraftDialog } from "./QuestionDraftDialog"
import { AggregateStatus } from "./AggregateStatus"
import { ModelDisclosure } from "./ModelDisclosure"
import { TraceExcerpts } from "./TraceExcerpts"
import { askModel, type Answer, type Excerpts } from "./answers"
import { nativeSpans, langfuseSpans } from "./signals"
import { topics, answerLocally, filteredAnswer } from "./local"
import { recordQuestion, useQuestionRuns } from "./runs"
import { JumpToBottom } from "./JumpToBottom"
import { PeriodComparison, type PeriodRequest } from "./PeriodComparison"
import { QuestionHistory } from "./QuestionHistory"
import { LocalSuggestions } from "./LocalSuggestions"
import { archivedMeasures } from "./insights"
import { RangePreview } from "./RangePreview"
import { questionTime, type Bounds, type Proposal } from "./questionTime"
import {
  modelCorrection,
  requestedPercentiles,
  windowMeasures,
} from "./questionParts"
import { periodWindow } from "./period"
import { asksCost } from "./costIntent"
import { AggregateComposer, type AggregateDraft } from "./AggregateComposer"
import type { AggregateSession } from "./useAggregateSession"
import type { WindowAnalysis } from "./windowAnalysis"
import type { AggregateQuestion, AggregateReply } from "./aggregateTypes"
import type { CostAnalysis, CostEvidence, CostSource } from "./costAnalysis"
import { TraceAnswer } from "./TraceAnswer"

const CostInsights = lazy(() => import("./CostInsights"))
const WindowInsights = lazy(() => import("./WindowInsights"))

export function TraceAssistantButton({
  open,
  onClick,
}: {
  open: boolean
  onClick: () => void
}) {
  const { t } = useTranslation()
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-testid="trace-assistant-open"
      aria-expanded={open}
      onClick={onClick}
    >
      <Sparkles aria-hidden="true" className="size-3.5 text-chart-1" />
      {t("traceAssistant.title")}
    </Button>
  )
}

export function TraceListWorkspace({
  assistant,
  onDismiss,
  className,
  ...props
}: ComponentProps<"div"> & {
  assistant: ReactNode
  onDismiss: () => void
}) {
  const mobile = useIsMobile()
  const { t } = useTranslation()
  return (
    <div className={assistant && !mobile ? "flex h-full min-w-0" : "contents"}>
      <div
        {...props}
        className={cn(
          className,
          assistant &&
            !mobile &&
            "min-h-0 flex-1 overflow-y-auto [&>div]:shrink-0"
        )}
      />
      {assistant &&
        (mobile ? (
          <Sheet
            open
            onOpenChange={(next) => {
              if (!next) onDismiss()
            }}
          >
            <SheetContent className="!w-full gap-0 p-0" showCloseButton={false}>
              <SheetTitle className="sr-only">
                {t("traceAssistant.title")}
              </SheetTitle>
              {assistant}
            </SheetContent>
          </Sheet>
        ) : (
          <div className="h-full w-[clamp(340px,29vw,440px)] shrink-0 border-l">
            {assistant}
          </div>
        ))}
    </div>
  )
}

type Source =
  | { source: "nativeTraces"; items: NativeTraceListItem[] }
  | { source: "nativeSpans"; items: OTelSpan[] }
  | {
      source: "langfuseTraces"
      items: (LangfuseTrace | LangfuseSessionTrace)[]
    }
  | { source: "langfuseSpans"; items: LangfuseObservation[] }

type Query = AggregateQuestion & { tab: "cost" | "window" }
type Transfer = {
  query?: Query
  empty?: boolean
  target: Bounds
  scope: string
  source: string
  delivered?: string
}
type Actions = {
  selection?: Bounds & {
    scope: string
    failed: boolean
    apply: (from: string, to: string) => void
  }
  period?: PeriodRequest
  costEvidence?: CostEvidence
  demoCost?: boolean
  hidden?: boolean
  preview?: { input: unknown; output: unknown }
  spaceId: string
  onInspect: (id: string) => void
  onClose: () => void
}

export function TraceAssistant({
  source,
  snapshotKey,
  items,
  preview,
  session = false,
  masked: desensitized = false,
  ...props
}: Source &
  Actions & { snapshotKey: string; session?: boolean; masked?: boolean }) {
  const { user } = useUser()
  const { currentSpace } = useSpace()
  const canReadSensitive =
    !!user &&
    currentSpace?.id === props.spaceId &&
    currentSpace.permissions.includes("telemetry.trace.read") &&
    currentSpace.permissions.includes("telemetry.trace.read_sensitive")
  // Structured tool results are private even when excerpts are unavailable.
  const masked = desensitized || (source === "nativeSpans" && !canReadSensitive)
  const rows = useMemo(() => {
    switch (source) {
      case "nativeTraces":
        return nativeTraces(items, session)
      case "nativeSpans":
        return nativeSpans(items, masked)
      case "langfuseTraces":
        return langfuseTraces(items)
      case "langfuseSpans":
        return langfuseSpans(items, masked)
    }
  }, [source, items, masked, session])
  const mobile = useIsMobile()
  if (!user || currentSpace?.id !== props.spaceId) return null
  const canAsk =
    currentSpace.permissions.includes("telemetry.trace.read") &&
    currentSpace.permissions.includes("diagnosis.execute") &&
    currentSpace.permissions.includes("model_connection.read")
  const canAttach = canAsk && !masked && !!preview && canReadSensitive
  return (
    <AssistantSession
      key={JSON.stringify([
        user.user_uuid,
        props.spaceId,
        source,
        currentSpace.permissions.includes("telemetry.trace.read"),
        canAsk,
        currentSpace.permissions.includes("model_pricing.read"),
        masked,
        session,
      ])}
      snapshotKey={JSON.stringify([snapshotKey, canAttach, rows.length])}
      preview={canAttach ? preview : undefined}
      {...props}
      onInspect={(id) => {
        if (mobile && source.endsWith("Traces")) props.onClose()
        props.onInspect(id)
      }}
      rows={rows}
      scope={
        session ? "session" : source.endsWith("Traces") ? "traces" : "spans"
      }
      canAsk={canAsk}
      traceSource={
        currentSpace.permissions.includes("telemetry.trace.read")
          ? source.startsWith("native")
            ? "signoz"
            : "langfuse"
          : undefined
      }
    />
  )
}

type Draft = { text: string; suggestion?: Topic }

function AssistantSession({
  snapshotKey,
  ...props
}: Omit<
  ComponentProps<typeof Conversation>,
  | "transfer"
  | "resume"
  | "onValidated"
  | "clearTransfer"
  | "draft"
  | "setDraft"
  | "selected"
  | "setSelected"
  | "aggregateDraft"
  | "setAggregateDraft"
> & {
  snapshotKey: string
}) {
  // The draft and model selection belong to this viewer and route. References, attachments
  // and pending requests belong to the current evidence snapshot only.
  const [draft, setDraft] = useState<Draft>({ text: "" })
  const [aggregateDraft, setAggregateDraft] = useState<AggregateDraft>()
  const [selected, setSelected] = useState("")
  const panel = usePanelState()
  // A confirmed selection is the only question allowed to cross a snapshot.
  // Never transfer amounts, charts, raw rows or old model candidates.
  const [transfer, setTransfer] = useState<Transfer>()
  const selection = props.selection
  const key = selection && JSON.stringify(periodWindow(selection))
  const arrived = transfer && key === JSON.stringify(transfer.target)
  const ready =
    arrived && props.period?.source === "signoz" && !!props.period.metrics
  if (transfer) {
    if (
      !selection ||
      selection.failed ||
      selection.scope !== transfer.scope ||
      (!arrived && (transfer.delivered || key !== transfer.source)) ||
      (transfer.delivered &&
        transfer.delivered !== snapshotKey &&
        !transfer.empty)
    ) {
      setTransfer(undefined)
    } else if (ready && transfer.delivered !== snapshotKey) {
      setTransfer({ ...transfer, delivered: snapshotKey })
    }
  }
  // Keep the mounted conversation stable when a confirmed request is
  // consumed. Only an empty, validated request may survive a list refresh.
  const delivered = transfer?.delivered === snapshotKey
  function clearTransfer() {
    setTransfer((current) =>
      current?.delivered
        ? { ...current, query: undefined, empty: false }
        : undefined
    )
  }
  return (
    <ExecutionPanel.Provider value={props.traceSource ? panel : null}>
      <Conversation
        key={snapshotKey + (delivered ? "-confirmed" : "")}
        {...props}
        resume={delivered ? transfer.query : undefined}
        clearTransfer={clearTransfer}
        onValidated={(question, empty) => {
          // An inactive editor's draft now belongs to this snapshot only.
          if (
            transfer?.query === question &&
            aggregateDraft?.scope !== transfer.query.tab
          )
            setAggregateDraft(undefined)
          setTransfer((current) =>
            current?.query === question
              ? { ...current, empty, query: empty ? current.query : undefined }
              : current
          )
        }}
        transfer={(query, target) => {
          if (!selection || !key || (transfer && !transfer.delivered)) return
          setTransfer({ query, target, scope: selection.scope, source: key })
          selection.apply(target.from, target.to)
        }}
        selected={selected}
        setSelected={setSelected}
        aggregateDraft={aggregateDraft}
        setAggregateDraft={setAggregateDraft}
        draft={draft}
        setDraft={setDraft}
      />
    </ExecutionPanel.Provider>
  )
}

function Conversation({
  selection,
  resume,
  clearTransfer,
  onValidated,
  transfer,
  selected,
  setSelected,
  draft,
  setDraft,
  aggregateDraft,
  setAggregateDraft,
  period,
  costEvidence,
  demoCost,
  spaceId,
  hidden,
  preview,
  rows,
  scope,
  canAsk,
  traceSource,
  onInspect,
  onClose,
}: Actions & {
  resume?: Query
  clearTransfer: () => void
  onValidated: (question: AggregateQuestion, empty: boolean) => void
  transfer: (query: Query, target: Bounds) => void
  selected: string
  setSelected: (uuid: string) => void
  aggregateDraft?: AggregateDraft
  setAggregateDraft: (draft?: AggregateDraft) => void
  draft: Draft
  setDraft: (draft: Draft) => void
  rows: EvidenceRow[]
  scope: Scope
  canAsk: boolean
  traceSource?: TraceSource
}) {
  const { t } = useTranslation()
  const journal = useQuestionRuns()
  const metrics =
    period?.source === "signoz" && traceSource === "signoz"
      ? period.metrics
      : undefined
  const costSource: CostSource | undefined =
    traceSource === "signoz"
      ? metrics && period
        ? { kind: "window", range: period, metrics }
        : scope !== "traces" && costEvidence?.coverage && rows.length
          ? {
              kind: scope === "spans" ? "trace" : "session",
              evidence: costEvidence,
            }
          : undefined
      : undefined
  // On a new snapshot keep only the unsent text and its destination. Do
  // not query the new range or record a turn just for opening an inspection.
  const [view, setView] = useState<"page" | "window" | "cost">(
    resume?.tab ?? aggregateDraft?.scope ?? "page"
  )
  const [restored, setRestored] = useState(!!aggregateDraft && !resume)
  const [aggregateQuestion, setAggregateQuestion] = useState<
    AggregateQuestion | undefined
  >(resume)
  const [previewRange, setPreviewRange] = useState<{
    proposal: Proposal
    query: Query
    display: string
    alternative?: string
    canUseCurrent: boolean
  }>()
  const [queryId, setQueryId] = useState(0)
  const [windowSession, setWindowSession] =
    useState<AggregateSession<WindowAnalysis>>()
  const [costSession, setCostSession] =
    useState<AggregateSession<CostAnalysis>>()
  // A confirmed date change may route the answer to a different tab.
  // Keep the unsent text in the editor where it was typed.
  const [drafts, setDrafts] = useState({
    window: aggregateDraft?.scope === "window" ? aggregateDraft.text : "",
    cost: aggregateDraft?.scope === "cost" ? aggregateDraft.text : "",
  })
  const activeDraft = aggregateDraft?.scope === view ? aggregateDraft.text : ""
  const [rangeNotice, setRangeNotice] = useState<
    "unavailable" | "askRange" | "askMetric"
  >()
  const [notice, setNotice] = useState<
    "cost.unsupported" | "callScope" | "sessionScope"
  >()
  const fullWindow = !!metrics && view === "window"
  const costs = !!costSource && view === "cost"
  const analyzing = fullWindow || costs
  const [browsing, setBrowsing] = useState(false)
  const panel = useExecutionPanel()
  const inspecting = !!panel?.inspection
  const returnToChat = inspecting ? !browsing : browsing
  const [conversations, setConversations] = useState(() => ({
    page: createConversation(),
    window: createConversation(),
    cost: createConversation(),
  }))
  const conversation = conversations[analyzing ? view : "page"]
  const [answers, setAnswers] = useState<Answer[]>([])
  const [pending, setPending] = useState<Draft>()
  const [problem, setProblem] = useState<
    "modelFailure" | "analysisFailure" | null
  >(null)
  const [excerpts, setExcerpts] = useState<Excerpts>({})
  // Hiding a detail preserves the discussion, never pending consent.
  if (hidden && Object.keys(excerpts).length) setExcerpts({})
  // One local snapshot per visible evidence set. Previewing suggestions never
  // starts a recorded turn, calls a model or includes excerpts.
  const [snapshot, setSnapshot] = useState<{
    rows: EvidenceRow[]
    stats: Analysis
  }>()
  const previewStats = snapshot?.rows === rows ? snapshot.stats : undefined
  const showPreview =
    !analyzing &&
    !hidden &&
    !browsing &&
    !inspecting &&
    !pending &&
    !answers.length &&
    !selected
  useEffect(() => {
    if (!showPreview || !rows.length || previewStats) return
    const controller = new AbortController()
    const { signal } = controller
    void analyze(rows, signal)
      .then((stats) => {
        if (!signal.aborted) setSnapshot({ rows, stats })
      })
      .catch(() => {
        /* Keep ordinary starters usable. An explicit question retries analysis. */
      })
    return () => controller.abort()
  }, [rows, showPreview, previewStats])
  const request = useRef<AbortController | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const models = useQuery({
    queryKey: ["trace-assistant-models", spaceId],
    queryFn: () => listModelConnections(spaceId),
    enabled: canAsk && !hidden && !!rows.length,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const available =
    models.data?.items.filter(
      (m) => m.status === "available" && m.apiKeyConfigured
    ) ?? []
  const connection = canAsk
    ? available.find((m) => m.uuid === selected)
    : undefined
  useEffect(() => () => request.current?.abort(), [hidden])
  useLayoutEffect(() => {
    const el = scroll.current
    if (!el) return
    if (!pending && !problem && answers.length) {
      // Start each answer at its question, even when a chart or a long list
      // of citations extends below the visible area.
      const turn = el.querySelector('[role="log"]')?.lastElementChild
      if (turn) {
        el.scrollTop +=
          turn.getBoundingClientRect().top - el.getBoundingClientRect().top - 12
        return
      }
    }
    el.scrollTop = answers.length || pending || problem ? el.scrollHeight : 0
  }, [answers, pending, problem])

  function stop() {
    request.current?.abort()
    request.current = null
    if (pending) setDraft(pending)
    setPending(undefined)
    input.current?.focus()
  }

  // Typed, restored and clicked starters must share an intent. A call order
  // question and a session order question have different evidence scopes.
  function resolveStarter(question: string) {
    if (
      languageOptions.some(
        ({ locale }) =>
          t("traceAssistant.sessionOrder", { lng: locale }) === question
      )
    )
      return { topic: "sequence" as const, sessionOrder: true }
    const topic = assistantTopics.find((key) =>
      languageOptions.some(
        ({ locale }) =>
          t("traceAssistant.prompts." + key, { lng: locale }) === question
      )
    )
    return { topic, sessionOrder: false }
  }

  // Only the active unsent aggregate draft may cross a list refresh. Other
  // drafts and validated answers live inside this keyed evidence snapshot.
  function selectView(
    tab: typeof view,
    entry?: { source: "composer" | "preview"; question: AggregateQuestion }
  ) {
    // The preview consumed its question when it opened. Any text now in
    // the editor is a separate draft, even when the target tab is unchanged.
    const submitted = entry?.source === "composer"
    if (entry) {
      setExcerpts({})
      setNotice(undefined)
    }
    if (submitted && view === "page") setDraft({ text: "" })
    setPreviewRange(undefined)
    setRangeNotice(undefined)
    setRestored(false)
    if (view !== "page" && tab !== view) {
      setDrafts({ ...drafts, [view]: submitted ? "" : activeDraft })
      // A confirmed request with no matches must revalidate on return.
      if (view === "window" && windowSession?.turns.at(-1)?.unanswered)
        setWindowSession(undefined)
      if (view === "cost" && costSession?.turns.at(-1)?.unanswered)
        setCostSession(undefined)
    }
    if (tab !== view || submitted) {
      setAggregateDraft(
        tab !== "page" && tab !== view && drafts[tab]
          ? { scope: tab, text: drafts[tab] }
          : undefined
      )
    }
    setAggregateQuestion(
      entry?.question ?? (tab === resume?.tab ? resume : undefined)
    )
    setView(tab)
  }

  function openAggregate(
    tab: "window" | "cost",
    text: string,
    context?: AggregateReply
  ) {
    selectView(tab, { source: "composer", question: { text, context } })
  }

  function checkQuestion(
    text: string,
    context?: AggregateReply,
    unanswered?: AggregateQuestion
  ) {
    if (!selection || scope !== "traces") return false
    setRangeNotice(undefined)
    const time = questionTime(text, selection)
    const requested = requestedPercentiles(text)
    const percentile = requested.length > 0
    if (!time && !previewRange && view === "page") return false
    if (!time && !previewRange && !metrics) return false
    if (previewRange && !time) {
      if (view === "page") setDraft({ text: "" })
      if (/^(?:算了|取消|cancel|キャンセル)$/i.test(text.trim())) {
        setPreviewRange(undefined)
        return true
      }
      const replace = modelCorrection(text)
      if (replace && !previewRange.alternative) {
        const query = previewRange.query
        setPreviewRange({
          ...previewRange,
          display: replace(previewRange.display),
          query: { ...query, text: replace(query.text) },
        })
        return true
      }
      setPreviewRange(undefined)
    }
    if (unanswered && !time) {
      setRangeNotice("askRange")
      return true
    }
    const remaining = time?.question ?? text
    const cost = asksCost(remaining)
    const { errors, latency, tokens, volume, ambiguous } =
      windowMeasures(remaining)
    if (time && !cost && ambiguous) {
      setPreviewRange(undefined)
      setRangeNotice("askMetric")
      return true
    }
    const explicitWindow =
      percentile || errors || (time && (latency || tokens || volume))
    const tab = cost || (view === "cost" && !explicitWindow) ? "cost" : "window"
    if (!time && tab === view && !restored) return false
    if (!metrics || (tab === "cost" && !costSource)) {
      setRangeNotice("unavailable")
      return true
    }
    const previous = context?.supported || context?.period ? context : undefined
    const topic = previous?.topic
    const onlyRange = time?.question === ""
    const repeat = onlyRange ? unanswered : undefined
    // The empty reply has no measured topic. Reuse the original request
    // verbatim (minus its date), including any resolved model reference.
    let cleaned = repeat?.text ?? remaining
    if (onlyRange && !repeat) {
      if (tab === "cost" && previous?.supported) {
        cleaned = [previous.model, t("traceAssistant.costQA.askTotal")]
          .filter(Boolean)
          .join(" ")
      } else if (
        topic &&
        ["errors", "volume", "tokens", "latency"].includes(topic)
      ) {
        cleaned = t("traceAssistant.clarify." + topic)
      } else if (topic === "model" && previous?.model) {
        cleaned = previous.model
      } else {
        setRangeNotice("askMetric")
        return true
      }
    }
    const query: Query = {
      tab,
      text: cleaned,
      context:
        repeat?.context ??
        (previous && {
          topic: previous.topic,
          model: previous.model,
          period: time ? "current" : previous.period,
          text: "",
          supported: true,
        }),
    }
    if (time) {
      const bounds = time.options[0]
      const current = periodWindow(selection)
      if (
        time.options.length !== 1 ||
        Date.parse(bounds.from) !== Date.parse(current.from) ||
        Date.parse(bounds.to) !== Date.parse(current.to)
      ) {
        // A known unsupported percentile must not trigger a silent metric change.
        const alternative = requested.some((p) => p !== "95")
          ? requested.map((p) => "P" + p).join(", ")
          : undefined
        setPreviewRange({
          proposal: time,
          query: alternative ? { tab: "window", text: "P95" } : query,
          display: text,
          canUseCurrent: !unanswered,
          alternative,
        })
        setRangeNotice(undefined)
        if (view === "page") setDraft({ text: "" })
        else if (restored) setAggregateDraft()
        return true
      }
    }
    if (unanswered) {
      setRangeNotice("askRange")
      return true
    }
    setQueryId((id) => id + 1)
    openAggregate(tab, query.text, query.context)
    return true
  }

  async function ask(text: string, requested?: Topic) {
    const question = text.trim()
    if (!question || request.current || !rows.length || hidden) return
    const { topic, sessionOrder } = resolveStarter(question)
    const suggestion = topic ?? requested
    const needsSession = sessionOrder || suggestion === "recovery"
    const needsTrace =
      (!sessionOrder && suggestion === "sequence") ||
      suggestion === "skills" ||
      suggestion === "media"
    if (
      (needsSession && scope !== "session") ||
      (needsTrace && scope !== "spans")
    ) {
      setExcerpts({})
      setNotice(needsSession ? "sessionScope" : "callScope")
      return
    }
    if (!suggestion && checkQuestion(question)) return
    if (!suggestion && asksCost(question)) {
      if (costSource) openAggregate("cost", question)
      else {
        setExcerpts({})
        setNotice("cost.unsupported")
      }
      return
    }
    if (
      !suggestion &&
      metrics &&
      /完整时段|整个时段|所选时段|完整时间范围|上个时段|上一时段|全时段|選択期間|全期間|前の期間|\b(?:full|entire|selected|previous) (?:time )?(?:range|window|period)\b/i.test(
        question
      )
    ) {
      openAggregate("window", question)
      return
    }
    setNotice(undefined)
    const controller = new AbortController()
    const { signal } = controller
    request.current = controller
    setPending({ text: question, suggestion })
    setExcerpts({})
    setProblem(null)
    setDraft({ text: "" })
    const attached = !!connection && !!Object.keys(excerpts).length
    const trace =
      traceSource &&
      conversation.start(
        {
          spaceId,
          source: traceSource,
          scope,
          mode: connection ? "model" : "local",
          topic: suggestion ?? localTopic(question, scope) ?? "other",
          totalRows: rows.length,
          attached,
        },
        signal
      )
    const run = recordQuestion(
      {
        scope,
        count: rows.length,
        model: connection?.modelName,
        conversation: conversation.key,
        suggestion,
      },
      question,
      attached,
      signal,
      journal.add,
      trace
    )
    let modelStarted = false
    try {
      // Measure this turn independently of the unrecorded suggestion preview.
      const stats = await analyze(rows, signal)
      signal.throwIfAborted()
      run.analyzed(stats)
      if (!connection && !previewStats) setSnapshot({ rows, stats })
      trace?.next(connection ? "context.sample" : "answer.local")
      let answer: Answer
      if (connection) {
        modelStarted = true
        answer = await askModel({
          t,
          spaceId,
          connection,
          question,
          scope,
          rows,
          stats,
          answers,
          excerpts,
          signal,
          trace,
        })
      } else {
        answer = answerLocally({
          question,
          suggestion,
          scope,
          rows,
          stats,
          previous: answers.at(-1),
          t,
        })
      }
      if (!signal.aborted) {
        // Freeze the measured ranking before the source rows can change.
        // Historical references are plain text. Never copy row names or IDs.
        const ranking = answer.refs.flatMap((ref) => {
          const row = rows[ref - 1]
          if (!row || answer.model) return []
          if (answer.topic === "tokens" && row.tokens !== null)
            return [
              "[" +
                ref +
                "] · " +
                t("traceLabels.tokenCountValue", { count: row.tokens }),
            ]
          if (answer.topic === "latency" && row.durationMs !== null)
            return ["[" + ref + "] · " + formatDurationMs(row.durationMs)]
          return []
        })
        ranking.push(...archivedMeasures(answer, rows.length, t))
        const receipt = run.finish(
          answer.supported === false ? "insufficient" : "answered",
          ranking.length
            ? { ...answer, text: [answer.text, ...ranking].join("\n") }
            : answer
        )
        setAnswers((prev) => [...prev, { ...answer, receipt }])
      }
    } catch {
      if (!signal.aborted) {
        run.finish("failed")
        setProblem(modelStarted ? "modelFailure" : "analysisFailure")
        setDraft({ text: question, suggestion })
      }
    } finally {
      if (request.current === controller) {
        request.current = null
        setPending(undefined)
        input.current?.focus()
      }
    }
  }
  const [replacement, setReplacement] = useState<Draft>()
  if (hidden && replacement) setReplacement(undefined)

  function stageQuestion(next: Draft) {
    setDraft(next)
    setProblem(null)
    setNotice(undefined)
    requestAnimationFrame(() => input.current?.focus())
  }

  function chooseQuestion(text: string, suggestion?: Topic) {
    const next = { text, suggestion }
    if (draft.text.trim() && draft.text !== text) setReplacement(next)
    else if (draft.text.trim() || Object.keys(excerpts).length)
      stageQuestion(next)
    else void ask(text, suggestion)
  }

  const suggestions = useMemo(() => topics(rows, scope), [rows, scope])
  const promptFor = (topic: Topic) =>
    scope === "session" && topic === "sequence"
      ? t("traceAssistant.sessionOrder")
      : t("traceAssistant.prompts." + topic)
  const scopeText = t(`traceAssistant.${scope}`, { count: rows.length })
  const startPeriod = traceSource
    ? (signal: AbortSignal) =>
        conversation.start(
          {
            spaceId,
            source: traceSource,
            scope,
            mode: "period",
            topic: "period",
            totalRows: analyzing ? 0 : rows.length,
            attached: false,
          },
          signal
        )
    : undefined
  function startQuestion(total: number) {
    if (!traceSource || !total) return
    return conversation.start(
      {
        spaceId,
        source: traceSource,
        scope,
        mode: "local",
        topic: "other",
        totalRows: total,
        attached: false,
      },
      new AbortController().signal
    )
  }
  function resetConversation() {
    if (view === resume?.tab) clearTransfer()
    setAggregateQuestion(undefined)
    setPreviewRange(undefined)
    setRangeNotice(undefined)
    setConversations({
      ...conversations,
      [analyzing ? view : "page"]: createConversation(),
    })
    if (analyzing) return
    setAnswers([])
    setExcerpts({})
    setNotice(undefined)
    setProblem(null)
  }
  const controls = {
    startQuestion,
    draft: activeDraft,
    setDraft: (text: string) =>
      setAggregateDraft(
        text && view !== "page" ? { scope: view, text } : undefined
      ),
    onReset: resetConversation,
    onValidated,
    route: checkQuestion,
  }
  const welcome = !answers.length && !pending && !problem
  return (
    <section
      data-testid="trace-assistant"
      aria-label={t("traceAssistant.title")}
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-col bg-background",
        hidden && "hidden"
      )}
    >
      <header className="@container/header flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-3">
        <MessagesSquare aria-hidden="true" className="size-4 text-chart-1" />
        <h2 className="text-sm font-semibold">{t("traceAssistant.title")}</h2>
        <span className="text-xs text-muted-foreground">AVA</span>
        <div className="ml-auto flex items-center">
          {!analyzing &&
            !browsing &&
            !inspecting &&
            !!answers.length &&
            !pending &&
            !problem && (
              <JumpToBottom
                key={answers.length}
                viewport={scroll}
                input={input}
              />
            )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="question-history-open"
            disabled={!!pending}
            aria-pressed={browsing || inspecting}
            onClick={() =>
              inspecting ? panel.close() : setBrowsing(!browsing)
            }
          >
            {browsing || inspecting ? <ArrowLeft /> : <History />}
            {t(
              returnToChat
                ? "traceAssistant.journal.back"
                : "traceAssistant.journal.open"
            )}
          </Button>
          {!analyzing &&
            !browsing &&
            !inspecting &&
            (answers.length > 0 || problem) && (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                title={t("traceAssistant.clear")}
                aria-label={t("traceAssistant.clear")}
                disabled={!!pending}
                onClick={() => {
                  resetConversation()
                  setDraft({ text: "" })
                  input.current?.focus()
                }}
              >
                <RotateCcw />
              </Button>
            )}
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            onClick={onClose}
            title={t("common.close")}
            aria-label={t("common.close")}
          >
            <X />
          </Button>
        </div>
      </header>
      {(metrics || costSource) && !browsing && !inspecting && (
        <div className="@container/scope mx-auto w-full max-w-xl shrink-0 px-4 pt-3">
          <div className="flex rounded-xl bg-muted p-1 text-xs font-medium">
            {(["page", "window", "cost"] as const).map((tab) => {
              if (
                (tab === "window" && !metrics) ||
                (tab === "cost" && !costSource)
              )
                return null
              const Icon =
                tab === "cost"
                  ? Coins
                  : tab === "window"
                    ? ChartColumn
                    : metrics
                      ? List
                      : MessagesSquare
              const active = tab === "page" ? !analyzing : view === tab
              return (
                <button
                  type="button"
                  key={tab}
                  disabled={!!pending}
                  className={cn(
                    "flex min-h-8 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg px-1 py-1 text-balance text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60",
                    active && "bg-background text-foreground shadow-xs"
                  )}
                  aria-pressed={active}
                  data-testid={
                    tab === "cost"
                      ? "ask-cost"
                      : tab === "window"
                        ? "ask-period"
                        : "page-scope"
                  }
                  onClick={() => {
                    if (tab !== "page") setExcerpts({})
                    if (tab !== view) selectView(tab)
                    setNotice(undefined)
                  }}
                >
                  <Icon
                    aria-hidden="true"
                    className={cn(
                      "size-3.5 shrink-0",
                      active && "text-chart-1",
                      metrics && "hidden @min-[27rem]/scope:block"
                    )}
                  />
                  {tab === "cost"
                    ? t(
                        metrics
                          ? "traceAssistant.cost.rangeTab"
                          : "traceAssistant.cost.tab"
                      )
                    : tab === "window"
                      ? t("traceAssistant.window.action")
                      : metrics
                        ? t("traceAssistant.window.page", {
                            count: rows.length,
                          })
                        : t("traceAssistant.cost.chat")}
                </button>
              )
            })}
          </div>
        </div>
      )}
      {rangeNotice && (
        <p
          role="status"
          className="mx-auto w-full max-w-xl px-4 pt-3 text-sm text-muted-foreground"
        >
          {t("traceAssistant.clarify." + rangeNotice)}
        </p>
      )}
      {previewRange && !inspecting && !browsing && (
        <RangePreview
          proposal={previewRange.proposal}
          question={previewRange.display}
          alternative={previewRange.alternative}
          onCancel={() => setPreviewRange(undefined)}
          onCurrent={
            !previewRange.canUseCurrent
              ? undefined
              : () => {
                  const { query, display } = previewRange
                  setQueryId((id) => id + 1)
                  selectView(query.tab, {
                    source: "preview",
                    question: {
                      ...query,
                      confirmedText: [
                        display,
                        t("traceAssistant.clarify.current"),
                      ].join("\n"),
                    },
                  })
                }
          }
          onChoose={(target) => {
            setPreviewRange(undefined)
            const { query, display, alternative } = previewRange
            transfer(
              { ...query, confirmedText: alternative ? query.text : display },
              target
            )
          }}
        />
      )}
      {restored && analyzing && (
        <div hidden={browsing || inspecting} className="min-h-0 flex-1">
          <div className="flex h-full flex-col">
            <div className="min-h-0 flex-1 overflow-y-auto">
              <AggregateStatus scope={view} state="refreshed" />
            </div>
            <AggregateComposer
              scope={view}
              text={controls.draft}
              setText={controls.setDraft}
              onSubmit={(question) =>
                checkQuestion(
                  question,
                  undefined,
                  view === resume?.tab ? resume : undefined
                ) ||
                openAggregate(
                  costSource && asksCost(question) ? "cost" : view,
                  question
                )
              }
            />
          </div>
        </div>
      )}
      {!restored && costs && traceSource && startPeriod && (
        <div
          hidden={browsing || inspecting}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        >
          <Suspense fallback={<AggregateStatus scope="cost" />}>
            <CostInsights
              key={queryId}
              session={costSession}
              setSession={setCostSession}
              initialQuestion={aggregateQuestion}
              {...controls}
              spaceId={spaceId}
              simulated={demoCost}
              source={costSource}
              startTrace={
                costSource.kind === "window"
                  ? startPeriod
                  : (signal) =>
                      conversation.start(
                        {
                          spaceId,
                          source: traceSource,
                          scope,
                          mode: "local",
                          topic: "other",
                          totalRows: rows.length,
                          attached: false,
                        },
                        signal
                      )
              }
            />
          </Suspense>
        </div>
      )}
      {!restored && fullWindow && period && startPeriod && (
        <div
          hidden={browsing || inspecting}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        >
          <Suspense fallback={<AggregateStatus scope="window" />}>
            <WindowInsights
              key={queryId}
              session={windowSession}
              setSession={setWindowSession}
              initialQuestion={aggregateQuestion}
              {...controls}
              range={period}
              metrics={metrics}
              startTrace={startPeriod}
            />
          </Suspense>
        </div>
      )}
      {panel?.inspection && (
        <ExecutionHistory
          spaceId={spaceId}
          initialTraceId={panel.inspection.traceId}
        />
      )}
      {browsing && (
        <QuestionHistory
          hidden={inspecting}
          conversation={conversation.key}
          {...{ rows, onInspect }}
          onReuse={(question, starter) => {
            selectView("page")
            setBrowsing(false)
            setExcerpts({})
            setNotice(undefined)
            setDraft({ text: question, suggestion: starter ?? undefined })
            setProblem(null)
            requestAnimationFrame(() => input.current?.focus())
          }}
        />
      )}
      <div
        hidden={analyzing || browsing || inspecting}
        ref={scroll}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
      >
        <div
          className={cn(
            "mx-auto flex min-h-full max-w-xl flex-col px-4 py-4",
            !welcome && "gap-6"
          )}
        >
          <div
            className={cn(
              "space-y-2 empty:hidden",
              welcome &&
                "mx-auto my-auto w-full [&:has([data-period-open])_.assistant-intro]:hidden"
            )}
          >
            {welcome && (
              <QuestionStarters
                scope={scope}
                empty={!rows.length}
                suggestions={suggestions}
                stats={connection ? undefined : previewStats}
                promptFor={promptFor}
                choose={chooseQuestion}
              />
            )}
            {period && !metrics && (
              <PeriodComparison
                request={period}
                rows={rows}
                startTrace={startPeriod}
              />
            )}
          </div>
          <div role="log" aria-live="polite" className="space-y-6 empty:hidden">
            {answers.map((answer, i) => (
              <TraceAnswer
                key={i}
                {...{ answer, rows, scope, onInspect }}
                onFilter={
                  i === answers.length - 1 && !pending && !connection
                    ? (filters) => {
                        // Refine the active local view only. The recorded question,
                        // measurements and citations stay as originally answered.
                        const next = filteredAnswer(
                          answer.question,
                          rows,
                          filters,
                          t
                        )
                        setAnswers([
                          ...answers.slice(0, -1),
                          { ...next, receipt: answer.receipt },
                        ])
                      }
                    : undefined
                }
              />
            ))}
            {pending && (
              <div className="space-y-3 text-sm">
                <p className="ml-auto w-fit max-w-[90%] rounded-2xl bg-muted px-3 py-2 [overflow-wrap:anywhere]">
                  {pending.text}
                </p>
                <p className="flex items-center gap-2 text-muted-foreground">
                  <Loader2 className="size-4 motion-safe:animate-spin" />
                  {t("traceAssistant.thinking")}
                </p>
              </div>
            )}
          </div>
          {answers.length > 0 && !pending && !problem && !connection && (
            <div className="flex flex-wrap gap-2" data-testid="follow-ups">
              {scope === "traces" &&
                answers.at(-1)?.supported === false &&
                rows.some((r) => r.durationMs !== null) &&
                requestedPercentiles(answers.at(-1)?.question ?? "").some(
                  (p) => p !== "95"
                ) && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => chooseQuestion("P95")}
                  >
                    {t("traceAssistant.clarify.page")}
                  </Button>
                )}
              {previewStats && (
                <LocalSuggestions
                  stats={previewStats}
                  scope={scope}
                  ask={chooseQuestion}
                  after={answers[answers.length - 1].question}
                />
              )}
              {suggestions
                .filter((topic) => topic !== answers.at(-1)?.topic)
                .sort((a, b) =>
                  answers.at(-1)?.topic === "errors"
                    ? Number(b === "compare") - Number(a === "compare")
                    : 0
                )
                .slice(0, 2)
                .map((topic) => (
                  <button
                    key={topic}
                    type="button"
                    className="rounded-full border px-3 py-1.5 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                    onClick={() => chooseQuestion(promptFor(topic), topic)}
                  >
                    {promptFor(topic)}
                  </button>
                ))}
            </div>
          )}
          {problem && (
            <p role="alert" className="text-sm text-destructive">
              {t(`traceAssistant.${problem}`)}
            </p>
          )}
        </div>
      </div>
      {!analyzing && (
        <footer
          hidden={browsing || inspecting}
          className="mx-auto w-full max-w-xl shrink-0 space-y-2 p-4 pt-2"
        >
          {notice && (
            <div
              role="status"
              className="flex items-start gap-2 rounded-lg border bg-muted/50 px-3 py-2 text-xs leading-5"
            >
              <CircleAlert
                aria-hidden="true"
                className="mt-0.5 size-4 shrink-0 text-muted-foreground"
              />
              <span>
                {notice === "cost.unsupported"
                  ? t(
                      traceSource !== "signoz"
                        ? "traceAssistant.compose.unsupportedSource"
                        : "traceAssistant.cost.unsupported"
                    )
                  : t("traceAssistant." + notice)}
              </span>
            </div>
          )}
          {canAsk && models.isError && (
            <div className="text-xs text-muted-foreground">
              {t("traceAssistant.loadFailed")}{" "}
              <button
                type="button"
                className="underline"
                onClick={() => void models.refetch()}
              >
                {t("common.retry")}
              </button>
            </div>
          )}
          {canAsk && models.isSuccess && !available.length && (
            <Link
              className="block text-xs text-muted-foreground underline"
              to={modelConnectionsPath(spaceId)}
            >
              {t("traceAssistant.setup")}
            </Link>
          )}
          <div className="relative rounded-xl border bg-background p-2.5 focus-within:border-chart-1/70 focus-within:ring-2 focus-within:ring-chart-1/10">
            <textarea
              ref={input}
              disabled={!rows.length}
              readOnly={!!pending}
              rows={2}
              value={draft.text}
              onChange={(e) => {
                setNotice(undefined)
                setDraft({ text: e.target.value })
              }}
              placeholder={t(
                connection
                  ? "traceAssistant.modelPlaceholder"
                  : "traceAssistant.placeholder"
              )}
              aria-label={t("traceAssistant.question")}
              maxLength={1000}
              className="block w-full resize-none px-1 py-0.5 text-sm outline-none placeholder:text-muted-foreground"
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault()
                  void ask(draft.text, draft.suggestion)
                }
              }}
            />
            <div className="mt-2 flex items-center gap-1.5">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 text-xs">
                <span className="rounded-md bg-muted px-2 py-1">
                  {scopeText}
                </span>
                {canAsk && available.length ? (
                  <select
                    data-testid="trace-assistant-model"
                    aria-label={t("traceAssistant.model")}
                    disabled={!!pending}
                    className="max-w-full min-w-0 cursor-pointer truncate rounded-md border bg-background px-1 py-1 focus-visible:outline-2 focus-visible:outline-ring"
                    value={connection?.uuid ?? ""}
                    onChange={(e) => {
                      setNotice(undefined)
                      setSelected(e.target.value)
                      setExcerpts({})
                      setProblem(null)
                    }}
                  >
                    <option value="">{t("traceAssistant.local")}</option>
                    {available.map((m) => (
                      <option value={m.uuid} key={m.uuid}>
                        {m.name} · {m.modelName}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="text-muted-foreground">
                    {t("traceAssistant.local")}
                  </span>
                )}
                {!hidden && !browsing && connection && preview && (
                  <TraceExcerpts
                    key={connection.uuid}
                    preview={preview}
                    selected={excerpts}
                    onChange={setExcerpts}
                    disabled={!!pending}
                  />
                )}
              </div>
              {pending ? (
                <Button
                  type="button"
                  size="icon-sm"
                  aria-label={t("traceAssistant.stop")}
                  onClick={stop}
                >
                  <Square className="size-3" fill="currentColor" />
                </Button>
              ) : (
                <Button
                  type="button"
                  size="icon-sm"
                  aria-label={t("traceAssistant.send")}
                  disabled={!draft.text.trim() || !rows.length}
                  onClick={() => void ask(draft.text, draft.suggestion)}
                >
                  <ArrowUp />
                </Button>
              )}
            </div>
          </div>
          {connection && <ModelDisclosure />}
        </footer>
      )}
      {replacement && (
        <QuestionDraftDialog
          input={input}
          question={replacement.text}
          onCancel={() => setReplacement(undefined)}
          onReplace={() => stageQuestion(replacement)}
        />
      )}
    </section>
  )
}
