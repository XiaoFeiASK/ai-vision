import { useEffect, useEffectEvent, useState } from "react"
import { useTranslation } from "react-i18next"
import { Loader2 } from "lucide-react"
import { CostSummary } from "@/features/model-pricing/CostSummary"
import { usePricingCurrency } from "@/features/model-pricing/PricingCurrency"
import { CostGuidance } from "./CostGuidance"
import {
  AggregateChat,
  type AggregateRequest,
  type InitialTurn,
} from "./AggregateChat"
import { initialAggregateTurn } from "./aggregateTypes"
import { answerCost } from "./costQuestions"
import { AssistantPlot } from "./AssistantPlot"
import { WindowChart } from "./WindowChart"
import { ExecutionLink } from "./ExecutionLink"
import type { AssistantTrace, TraceReceipt } from "./execution"
import {
  analyzeCosts,
  type CostSource,
  type CostAnalysis,
} from "./costAnalysis"

type Props = AggregateRequest & {
  source: CostSource
  spaceId: string
  simulated?: boolean
  startTrace: (signal: AbortSignal) => AssistantTrace | undefined
}

function Results({
  source,
  spaceId,
  simulated,
  result,
  refresh,
}: Omit<Props, "startTrace"> & { result: CostAnalysis; refresh: () => void }) {
  const { t, i18n } = useTranslation()
  const pricing = usePricingCurrency()
  const { periods, delta, ranked, range } = result
  const names = range
    ? [t("traceAssistant.period.previous"), t("traceAssistant.period.current")]
    : [t("traceAssistant.cost." + source.kind)]
  const formatted = delta && pricing.format(delta.amount)
  const periodAmounts = periods.map((p) => pricing.format(p.total))
  const reasons = Object.fromEntries(
    periods
      .flatMap((p) => Object.entries(p.coverage.unknownReasons))
      .filter(([, v]) => v > 0)
  )
  const date = new Intl.DateTimeFormat(i18n.language, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
  const coverage = (known: number, total: number) =>
    t("traceAssistant.cost.known", { known, total })
  const additive = periods.every((p) => p.coverage.additive)
  const empty = periods.every((p) => !p.coverage.billableCalls)
  // Never chart a subtotal as a total. When coverage is partial, let the
  // user compare missing calls instead of ranking spend.
  const byModel = ranked.map(({ price, label, calls, known }, i) => {
    const total = price?.total
    const money = pricing.format(total ?? null)
    return {
      label: label ?? t("traceAssistant.window.unknownModel"),
      tick: String(i + 1),
      value: result.unpriced
        ? calls - known
        : total !== null &&
            total !== undefined &&
            price?.coverage.currency === "USD"
          ? Number(total)
          : NaN,
      display: result.unpriced
        ? t("traceAssistant.insights.calls", { n: calls - known })
        : money.currency + " " + money.amount,
    }
  })
  const chartModels =
    byModel.length >= 2 &&
    byModel.every((row) => Number.isFinite(row.value)) &&
    periods.at(-1)?.coverage.additive
  return (
    <div
      data-testid="cost-result"
      className="space-y-3 text-xs leading-relaxed [overflow-wrap:anywhere]"
    >
      <h3 className="text-sm font-semibold">
        {t("traceAssistant.cost." + source.kind)}
      </h3>
      {periods.map(({ coverage: c, total }, i) => {
        const boundary = range && range.from + (range.to - range.from) / 2
        return (
          <div key={i} className="space-y-1 rounded-lg border px-3 py-2.5">
            {range && boundary !== undefined && (
              <p className="text-muted-foreground">
                <span className="font-medium text-foreground">{names[i]}</span>
                {" · "}
                {date.format(i ? boundary : range.from)} –{" "}
                {date.format(i ? range.to : boundary)}
              </p>
            )}
            {!c.billableCalls ? (
              <p>{t("traceAssistant.cost.empty")}</p>
            ) : (
              <>
                <CostSummary
                  total={total}
                  coverage={c}
                  simulated={simulated}
                  prominent={!range}
                />
                {(!c.additive ||
                  !c.knownCostCalls ||
                  c.knownCostCalls === c.billableCalls) && (
                  <p className="text-muted-foreground">
                    {coverage(c.knownCostCalls, c.billableCalls)}
                  </p>
                )}
              </>
            )}
          </div>
        )
      })}
      {!empty && (
        <>
          {!additive ? (
            <p>{t("traceAssistant.cost.overlap")}</p>
          ) : delta && formatted ? (
            <p className="font-medium">
              {t("traceAssistant.cost.delta", {
                value: formatted.currency + " " + delta.sign + formatted.amount,
              })}
            </p>
          ) : (
            range && (
              <p className="text-muted-foreground">
                {t("traceAssistant.cost.limited")}
              </p>
            )
          )}
          {range && delta ? (
            <WindowChart
              title={t("traceAssistant.cost.amounts")}
              rows={periods.map((p, i) => ({
                label: names[i],
                // Approximate numbers control SVG width only. The labels and
                // differences retain the original decimal precision.
                value: Number(p.total),
              }))}
              formatValue={(_, label) => {
                const shown = periodAmounts[names.indexOf(label)]
                return shown.currency + " " + shown.amount
              }}
            />
          ) : (
            range && (
              <WindowChart
                title={t("traceAssistant.cost.coverage")}
                rows={periods.map((p, i) => ({
                  label: names[i],
                  value: p.percent,
                }))}
                formatValue={(v) =>
                  v.toLocaleString(i18n.language, {
                    maximumFractionDigits: 2,
                  }) + "%"
                }
              />
            )
          )}
          {ranked.length > 0 && (
            <div data-testid="cost-models" className="space-y-1">
              {chartModels ? (
                <AssistantPlot
                  kind="column"
                  title={t(
                    result.unpriced
                      ? "traceAssistant.cost.gaps"
                      : "traceAssistant.cost.models"
                  )}
                  rows={byModel}
                />
              ) : (
                <h4 className="font-medium">
                  {t(
                    result.unpriced
                      ? "traceAssistant.cost.gaps"
                      : "traceAssistant.cost.models"
                  )}
                </h4>
              )}
              {ranked.map((row, i) => (
                <div
                  key={i}
                  className="flex flex-wrap items-baseline justify-between gap-x-2 border-b py-1.5"
                >
                  <div className="min-w-0">
                    <bdi>
                      {chartModels && i + 1 + ". "}
                      {row.label ?? t("traceAssistant.window.unknownModel")}
                    </bdi>
                    {(!row.price ||
                      !periods.at(-1)?.coverage.additive ||
                      !row.known ||
                      row.known === row.calls) && (
                      <div className="text-muted-foreground">
                        {coverage(row.known, row.calls)}
                      </div>
                    )}
                  </div>
                  {row.price && periods.at(-1)?.coverage.additive && (
                    <CostSummary
                      total={row.price.total}
                      coverage={row.price.coverage}
                      compact
                      simulated={simulated}
                      showCurrencyNote={false}
                    />
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}
      <CostGuidance
        spaceId={spaceId}
        range={range}
        unknownReasons={reasons}
        onRefresh={range ? refresh : undefined}
      />
    </div>
  )
}

export default function CostInsights(props: Props) {
  const { t, i18n } = useTranslation()
  const pricing = usePricingCurrency()
  const [question, setQuestion] = useState(props.initialQuestion)
  const [request] = useState(props)
  const [attempt, setAttempt] = useState(0)
  const [outcome, setOutcome] = useState<{
    initialTurn?: InitialTurn
    data?: CostAnalysis
    receipt?: TraceReceipt
  }>()
  const retry = () => {
    setOutcome(undefined)
    setAttempt((n) => n + 1)
  }
  // Read the current formatter and session on completion without refetching
  // metrics when the user changes language, types a draft or clears the chat.
  const startTrace = useEffectEvent((signal: AbortSignal) =>
    props.startTrace(signal)
  )
  const answerInitial = useEffectEvent(
    (data: CostAnalysis): InitialTurn | undefined => {
      const initial = question
      if (!initial) return
      if (initial.confirmedText)
        props.onValidated(initial, data.currentTraceCount === 0)
      return initialAggregateTurn(initial, data.currentTraceCount, t, () =>
        answerCost(
          data,
          initial.text,
          initial.context,
          t,
          i18n.language,
          pricing.format
        )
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
        const data = await analyzeCosts(request.source, signal, (count) =>
          trace?.next("ava.analyze", count)
        )
        if (signal.aborted) return
        if (request.source.kind !== "window") trace?.next("answer.local")
        const initialTurn = answerInitial(data)
        setOutcome({
          data,
          initialTurn,
          receipt: trace?.finish(
            (initialTurn?.reply.supported ??
              data.periods.some((p) => p.coverage.billableCalls))
              ? "answered"
              : "insufficient"
          ),
        })
      } catch {
        if (!signal.aborted) setOutcome({ receipt: trace?.finish("failed") })
      }
    }
    queueMicrotask(() => void run())
    return () => controller.abort()
  }, [request, attempt])
  const data = outcome?.data
  if (data) {
    const prompts = !data.range
      ? ["askTotal", "askCoverage"]
      : data.unpriced
        ? ["askGaps", "askCoverage"]
        : ["askChange", "askDrivers"]
    return (
      <AggregateChat
        scope="cost"
        route={props.route}
        total={data.totalRows}
        receipt={outcome.receipt}
        initialTurn={outcome.initialTurn}
        startQuestion={props.startQuestion}
        draft={props.draft}
        setDraft={props.setDraft}
        onReset={() => {
          setQuestion(undefined)
          props.onReset()
        }}
        prompts={prompts.map((key) => t("traceAssistant.costQA." + key))}
        answer={(text, context) =>
          answerCost(data, text, context, t, i18n.language, pricing.format)
        }
      >
        {() => (
          <Results
            {...request}
            result={data}
            refresh={() => {
              if (!outcome.initialTurn?.unanswered) setQuestion(undefined)
              retry()
            }}
          />
        )}
      </AggregateChat>
    )
  }
  return (
    <div className="mx-auto max-w-xl space-y-3 px-4 py-4 text-sm">
      {!outcome ? (
        <p role="status" className="flex items-center gap-2">
          <Loader2 className="size-4 motion-safe:animate-spin" />
          {t("traceAssistant.cost.loading")}
        </p>
      ) : (
        <p role="alert">
          {t("traceAssistant.cost.error")}{" "}
          <button
            type="button"
            data-testid="cost-retry"
            className="underline"
            onClick={retry}
          >
            {t("common.retry")}
          </button>
        </p>
      )}
      {outcome?.receipt && <ExecutionLink receipt={outcome.receipt} />}
    </div>
  )
}
