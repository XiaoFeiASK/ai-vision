import { useEffect, useEffectEvent, useState } from "react"
import { useTranslation } from "react-i18next"
import { ChartNoAxesCombined, Loader2 } from "lucide-react"
import { cn } from "@/lib/utils"
import type { AssistantTrace, TraceReceipt } from "./execution"
import { ExecutionLink } from "./ExecutionLink"
import {
  analyzeWindow,
  type WindowAnalysis,
  type WindowMetrics,
} from "./windowAnalysis"
import {
  AggregateChat,
  type AggregateRequest,
  type InitialTurn,
} from "./AggregateChat"
import { initialAggregateTurn } from "./aggregateTypes"
import { answerWindow } from "./windowQuestions"
import { AssistantPlot } from "./AssistantPlot"
import { WindowChart } from "./WindowChart"

type Props = AggregateRequest & {
  range: { from: string; to: string }
  metrics: WindowMetrics
  startTrace: (signal: AbortSignal) => AssistantTrace | undefined
}

function Results({
  result,
  select,
}: {
  result: WindowAnalysis
  select: (topic: string) => void
}) {
  const { t, i18n } = useTranslation()
  const { previous, current, questions, labels } = result
  const [index, setIndex] = useState(0)
  const question = questions[index]
  const periods = [previous, current]
  const names = [
    t("traceAssistant.period.previous"),
    t("traceAssistant.period.current"),
  ]
  const formatDate = new Intl.DateTimeFormat(i18n.language, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  })
  const time = new Intl.DateTimeFormat(i18n.language, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  })
  const number = new Intl.NumberFormat(i18n.language, {
    maximumFractionDigits: 2,
  })
  const format = (value: number) =>
    value !== 0 && Math.abs(value) < 0.01 ? "<0.01" : number.format(value)
  const count = (value: number) => number.format(value)
  const unknown = t("common.noData")
  const { topic } = question
  const pct = topic === "tokens" || topic === "errors"
  const missing =
    current.coverage.billableCalls - current.coverage.knownUsageCalls
  function title(q: typeof question) {
    if (q.topic === "tokens" && missing)
      return t("traceAssistant.window.questions.gaps", {
        value: count(missing),
      })
    if (
      q.topic === "latency" &&
      q.delta &&
      Math.min(previous.latencyMs.count, current.latencyMs.count) >= 20
    )
      return t(
        q.delta > 0
          ? "traceAssistant.window.questions.slower"
          : "traceAssistant.window.questions.faster"
      )
    if (q.topic === "errors" && q.delta)
      return t(
        q.delta > 0
          ? "traceAssistant.window.questions.more"
          : "traceAssistant.window.questions.fewer"
      )
    if (q.topic === "models" && q.models[0].previous === q.models[0].current)
      return t("traceAssistant.window.questions.mix")
    return t("traceAssistant.window.questions." + q.topic)
  }
  const changes = (q: typeof question) => {
    if (q.topic === "models")
      return t("traceAssistant.window.modelCount", { count: labels.length })
    if (q.topic === "trend")
      return t("traceAssistant.insights.calls", {
        n: count(current.trend[q.peak].value),
      })
    if (q.delta === null) return "—"
    const value =
      (q.delta > 0 ? "+" : q.delta < 0 ? "−" : "") + format(Math.abs(q.delta))
    if (q.topic === "latency") return value + " ms"
    if (q.topic === "volume") return value
    return t("traceAssistant.period.points", { value })
  }
  const rows =
    question.topic === "trend"
      ? []
      : question.topic === "models"
        ? question.models.flatMap((m, rank) =>
            names.map((group, i) => ({
              label:
                rank +
                1 +
                ". " +
                (labels[m.id] || t("traceAssistant.window.unknownModel")),
              value: i ? m.current : m.previous,
              group,
            }))
          )
        : names.map((label, i) => ({
            label,
            value: i ? question.current : question.previous,
          }))
  function contribution() {
    if (
      question.topic !== "models" ||
      question.models[0].previous === question.models[0].current
    )
      return null
    const steps = question.models.flatMap(({ id, previous, current }, i) =>
      previous === current
        ? []
        : [
            {
              label: labels[id] || t("traceAssistant.window.unknownModel"),
              tick: String(i + 1),
              value: current - previous,
            },
          ]
    )
    if (question.other)
      steps.push({
        label: t("traceAssistant.plots.other"),
        tick: "…",
        value: question.other,
      })
    const changes = steps.map((s) => ({
      ...s,
      display: (s.value > 0 ? "+" : "") + count(s.value),
    }))
    const totals = periods.map((p, i) => ({
      label: names[i],
      tick: names[i],
      value: p.coverage.billableCalls,
      display: count(p.coverage.billableCalls),
    }))
    return (
      <AssistantPlot
        title={t("traceAssistant.plots.drivers")}
        kind="waterfall"
        initial={1}
        rows={[totals[0], ...changes, totals[1]]}
      />
    )
  }
  function detail(item: typeof current) {
    const { traceCount, errorCount, latencyMs, coverage } = item
    if (topic === "latency")
      return t("traceAssistant.window.measured", {
        known: count(latencyMs.count),
        total: count(traceCount),
      })
    if (topic === "errors")
      return t("traceAssistant.window.failed", {
        errors: count(errorCount),
        total: count(traceCount),
      })
    if (topic === "tokens") {
      if (coverage.knownTokens === null)
        return [
          t("nativeSpanUsage.partialCoverage", {
            reported: count(coverage.knownUsageCalls),
            total: count(coverage.billableCalls),
          }),
          t("nativeSpanUsage.overlapCompact"),
        ].join(" · ")
      return t("traceAssistant.window.usage", {
        known: count(coverage.knownUsageCalls),
        total: count(coverage.billableCalls),
        tokens: coverage.knownUsageCalls
          ? count(coverage.knownTokens)
          : unknown,
      })
    }
    return ""
  }
  const empty = !previous.traceCount && !current.traceCount
  return (
    <div
      data-testid="window-result"
      className="space-y-4 [overflow-wrap:anywhere]"
    >
      <dl className="space-y-2 text-xs">
        {periods.map((item, i) => {
          const start = new Date(item.from),
            end = new Date(item.to)
          return (
            <div key={i} className="flex items-baseline justify-between gap-2">
              <dt className="min-w-0 text-muted-foreground">
                <span className="mr-1.5 font-medium text-foreground">
                  {names[i]}
                </span>
                <span title={start.toISOString() + " – " + end.toISOString()}>
                  {formatDate.format(start)} –{" "}
                  {start.toDateString() === end.toDateString()
                    ? time.format(end)
                    : formatDate.format(end)}
                </span>
              </dt>
              <dd className="shrink-0 font-medium tabular-nums">
                {t("traceAssistant.window.total", {
                  value: count(item.traceCount),
                  count: item.traceCount,
                })}
              </dd>
            </div>
          )
        })}
      </dl>
      {empty ? (
        <p className="text-muted-foreground">
          {t("traceAssistant.window.empty")}
        </p>
      ) : (
        <>
          <div aria-live="polite" className="space-y-2.5">
            <h3 className="flex items-baseline justify-between gap-2 text-sm font-semibold">
              {title(question)}
              {question.topic !== "models" &&
                question.topic !== "trend" &&
                question.delta !== null && (
                  <span className="text-right text-chart-1 tabular-nums">
                    {changes(question)}
                  </span>
                )}
            </h3>
            {question.topic === "trend" ? (
              <AssistantPlot
                kind="line"
                title={t("traceAssistant.plots.hourly")}
                initial={question.peak}
                rows={current.trend.map(({ time: start, value }) => ({
                  label:
                    formatDate.format(start) +
                    " – " +
                    time.format(start + 3600000),
                  tick: time.format(start).slice(0, 5),
                  value,
                  display: t("traceAssistant.insights.calls", {
                    n: count(value),
                  }),
                }))}
              />
            ) : (
              <>
                {contribution()}
                <WindowChart
                  title={t("traceAssistant.window.chart." + topic)}
                  rows={rows}
                  formatValue={(v) => format(v) + (pct ? "%" : "")}
                />
              </>
            )}
            <div className="space-y-1 text-xs leading-relaxed text-muted-foreground">
              {topic === "trend" ? (
                <p>{t("traceAssistant.plots.hourNote")}</p>
              ) : topic === "models" ? (
                <p>{t("traceAssistant.window.modelNote")}</p>
              ) : (
                topic !== "volume" &&
                periods.map((item, i) => (
                  <p key={i}>
                    {names[i]} · {detail(item)}
                  </p>
                ))
              )}
              {topic === "latency" &&
                periods.some(
                  (p) => p.latencyMs.count > 0 && p.latencyMs.count < 20
                ) && <p>{t("traceAssistant.window.small")}</p>}
            </div>
          </div>
          <div className="space-y-1.5">
            <h4 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <ChartNoAxesCombined className="size-3.5" />
              {t("traceAssistant.window.suggest")}
            </h4>
            {questions.map((q, i) => (
              <button
                key={q.topic}
                type="button"
                aria-pressed={i === index}
                data-testid={"window-question-" + q.topic}
                onClick={() => {
                  setIndex(i)
                  select(q.topic)
                }}
                className={cn(
                  "flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-left text-xs hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring",
                  i === index && "border-chart-1/40 bg-chart-1/5"
                )}
              >
                <span>{title(q)}</span>
                <span className="shrink-0 text-right font-medium tabular-nums">
                  {changes(q)}
                </span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

// The parent re-keys the conversation on every list snapshot change. Keep
// the selected range stable while history or an execution record is open.
export default function WindowInsights(props: Props) {
  const { t, i18n } = useTranslation()
  const [request] = useState(props)
  const [attempt, retry] = useState(0)
  const [result, setResult] = useState<WindowAnalysis | "failed">()
  const [receipt, setReceipt] = useState<TraceReceipt>()
  const [initialTurn, setInitialTurn] = useState<InitialTurn>()
  // Read the current formatter and session on completion without refetching
  // metrics when the user changes language, types a draft or clears the chat.
  const startTrace = useEffectEvent((signal: AbortSignal) =>
    props.startTrace(signal)
  )
  const answerInitial = useEffectEvent(
    (data: WindowAnalysis): InitialTurn | undefined => {
      const initial = request.initialQuestion
      if (!initial) return
      if (initial.confirmedText)
        props.onValidated(initial, data.current.traceCount === 0)
      return initialAggregateTurn(initial, data.current.traceCount, t, () =>
        answerWindow(data, initial.text, initial.context, t, i18n.language)
      )
    }
  )
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function run() {
      if (signal.aborted) return
      const trace = startTrace(signal)
      try {
        const data = await analyzeWindow(
          request.range,
          request.metrics,
          signal,
          (total) => trace?.next("ava.analyze", total)
        )
        if (signal.aborted) return
        const turn = answerInitial(data)
        setInitialTurn(turn)
        setReceipt(
          trace?.finish(
            (turn?.reply.supported ??
              (data.current.traceCount && data.previous.traceCount))
              ? "answered"
              : "insufficient"
          )
        )
        setResult(data)
      } catch {
        if (signal.aborted) return
        setReceipt(trace?.finish("failed"))
        setResult("failed")
      }
    }
    queueMicrotask(() => void run())
    return () => controller.abort()
  }, [request, attempt])
  if (result && result !== "failed") {
    return (
      <AggregateChat
        scope="window"
        total={result.current.traceCount + result.previous.traceCount}
        receipt={receipt}
        initialTurn={initialTurn}
        startQuestion={props.startQuestion}
        draft={props.draft}
        setDraft={props.setDraft}
        onReset={props.onReset}
        route={props.route}
        answer={(question, context) =>
          answerWindow(result, question, context, t, i18n.language)
        }
      >
        {(select) => <Results result={result} select={select} />}
      </AggregateChat>
    )
  }
  return (
    <div className="mx-auto max-w-xl space-y-3 px-4 py-4 text-sm">
      {!result ? (
        <p role="status" className="flex items-center gap-2">
          <Loader2 className="size-4 motion-safe:animate-spin" />
          {t("traceAssistant.window.loading")}
        </p>
      ) : (
        <p role="alert">
          {t("traceAssistant.window.unavailable")}{" "}
          <button
            type="button"
            className="underline"
            data-testid="window-retry"
            onClick={() => {
              setReceipt(undefined)
              setResult(undefined)
              retry((n) => n + 1)
            }}
          >
            {t("common.retry")}
          </button>
        </p>
      )}
      {receipt && <ExecutionLink receipt={receipt} />}
    </div>
  )
}
