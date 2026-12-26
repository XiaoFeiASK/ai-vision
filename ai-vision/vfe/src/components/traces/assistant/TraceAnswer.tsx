import { useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowUpRight, CircleAlert, Workflow } from "lucide-react"
import { formatDurationMs } from "@/components/traces-otel/format"
import { ModelBadge } from "@/components/traces-otel/shared/TraceBadge"
import { AssistantPlot } from "./AssistantPlot"
import {
  localTopic,
  matchesCallType,
  matchingRefs,
  type CallFilters,
  requestedCallType,
  type Scope,
} from "./analysis"
import type { EvidenceRow } from "./evidence"
import type { Answer } from "./answers"
import { InsightResults } from "./InsightResults"
import { ExecutionLink } from "./ExecutionLink"
import { CallFilterBar } from "./CallFilters"

export function TraceAnswer({
  answer,
  rows,
  scope,
  onInspect,
  onFilter,
}: {
  answer: Answer
  rows: EvidenceRow[]
  scope: Scope
  onInspect: (id: string) => void
  onFilter?: (filters: CallFilters) => void
}) {
  const { t, i18n } = useTranslation()
  const { topic, selection, verifiedUsage } = answer
  // Do not enlarge journal entries or model context when browsing more calls.
  const [expanded, setExpanded] = useState<{ answer: Answer; refs: number[] }>()
  const refs = expanded?.answer === answer ? expanded.refs : answer.refs
  // A model may choose citations but never supplies chart values. References
  // were intersected with the submitted sample when parsing the answer.
  const intent = verifiedUsage
    ? "tokens"
    : answer.model
      ? localTopic(answer.question, scope)
      : topic
  const metric =
    selection?.filters.order ?? (intent === "tokens" ? "tokens" : "durationMs")
  const firstStart =
    topic === "sequence" ? (rows[refs[0] - 1]?.startMs ?? null) : null
  const ranked = topic === "tokens" || topic === "latency"
  const callType = answer.model ? requestedCallType(answer.question) : null
  const points =
    !verifiedUsage &&
    answer.supported !== false &&
    (intent === "tokens" || intent === "latency")
      ? refs
          .flatMap((ref) => {
            const row = rows[ref - 1]
            const value = row?.[metric]
            if (
              value === null ||
              value === undefined ||
              !matchesCallType(row, callType)
            )
              return []
            return [
              {
                tick: "[" + ref + "]",
                label: "[" + ref + "] " + (row.name || row.id),
                value,
                display:
                  metric === "tokens"
                    ? value.toLocaleString(i18n.language)
                    : formatDurationMs(value),
                inspect: () => onInspect(row.id),
              },
            ]
          })
          .slice(0, 5)
      : []
  const showChart = points.length > 1 && points.some((p) => p.value > 0)
  return (
    <div className="space-y-3 text-sm [overflow-wrap:anywhere]">
      <p className="ml-auto w-fit max-w-[90%] rounded-2xl rounded-br-sm bg-muted px-3.5 py-2 whitespace-pre-wrap">
        {answer.question}
      </p>
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <Workflow aria-hidden="true" className="size-4 shrink-0 text-chart-1" />
        {verifiedUsage ? (
          t("traceAssistant.tokenSummary.title")
        ) : answer.model ? (
          <ModelBadge model={answer.model} />
        ) : (
          "AVA"
        )}
        {!!answer.attached && (
          <span>
            {t("traceAssistant.attached", { count: answer.attached })}
          </span>
        )}
      </div>
      {selection && (
        <CallFilterBar
          rows={rows}
          filters={selection.filters}
          onChange={onFilter}
        />
      )}
      {!verifiedUsage && answer.supported === false && (
        <p className="font-medium">{t("traceAssistant.insufficient")}</p>
      )}
      {verifiedUsage ? (
        <p
          data-testid="recorded-tokens"
          className="rounded-lg border bg-muted/40 px-3 py-2.5 leading-relaxed whitespace-pre-wrap tabular-nums first-line:font-semibold"
        >
          {answer.text}
        </p>
      ) : (
        <p className="leading-relaxed whitespace-pre-wrap">{answer.text}</p>
      )}
      <InsightResults answer={answer} total={rows.length} />
      {scope !== "spans" &&
        (topic === "errors" ||
          topic === "overview" ||
          topic === "compare" ||
          topic === "recovery") &&
        rows.some((r) => r.status !== "unknown") && (
          <p className="text-xs text-muted-foreground">
            {t("traceAssistant.rootStatus")}
          </p>
        )}
      {!verifiedUsage && answer.sampled && answer.sampled < rows.length && (
        <p className="text-xs text-muted-foreground">
          {t("traceAssistant.sample", {
            shown: answer.sampled,
            total: rows.length,
          })}
        </p>
      )}
      {showChart && (
        <AssistantPlot
          kind="column"
          rows={points}
          title={t("traceAssistant.plots." + metric)}
        />
      )}
      {refs.length > 0 && (
        <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">
            {selection
              ? t("traceAssistant.filters.shown", {
                  shown: refs.length,
                  total: selection.total,
                })
              : t(ranked ? "traceAssistant.ranked" : "traceAssistant.sources", {
                  shown: refs.length,
                })}
          </p>
          {refs.map((ref) => {
            const row = rows[ref - 1]
            if (!row) return null
            const value = row[metric]
            const label = row.name || row.id
            const offset =
              firstStart !== null && row.startMs !== null
                ? row.startMs - firstStart
                : null
            return (
              <button
                type="button"
                data-testid="trace-evidence"
                key={ref}
                onClick={() => onInspect(row.id)}
                title={label + " · " + row.id}
                className="group flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-2 text-left hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
              >
                <span className="text-xs text-muted-foreground tabular-nums">
                  [{ref}]
                </span>
                {offset !== null && (
                  <span className="w-14 shrink-0 text-xs text-muted-foreground tabular-nums">
                    {offset === 0 ? "+0ms" : "+" + formatDurationMs(offset)}
                  </span>
                )}
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-1.5">
                    {row.status === "error" && (
                      <CircleAlert
                        className="size-3.5 shrink-0 text-destructive"
                        aria-label={t("traceAssistant.failed")}
                      />
                    )}
                    <span className="truncate font-medium">{label}</span>
                  </span>
                  {row.model && row.model !== label && (
                    <ModelBadge model={row.model} />
                  )}
                  {(row.skill || row.media?.length || selection) && (
                    <span className="block text-xs text-muted-foreground">
                      {[
                        row.skill,
                        ...(row.media ?? []).map((type) =>
                          t("traceAssistant.kinds." + type)
                        ),
                        selection && t("traceAssistant.status." + row.status),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  )}
                </span>
                <span className="shrink-0 text-xs tabular-nums">
                  {metric === "tokens"
                    ? value?.toLocaleString()
                    : formatDurationMs(value)}
                </span>
                <ArrowUpRight
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground"
                />
              </button>
            )
          })}
          {selection && refs.length < selection.total && (
            <button
              type="button"
              className="min-h-8 rounded-md px-2 text-xs font-medium text-primary hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() =>
                setExpanded({
                  answer,
                  refs: matchingRefs(rows, selection.filters, refs.length + 5),
                })
              }
            >
              {t("traceAssistant.filters.more", {
                n: Math.min(5, selection.total - refs.length),
              })}
            </button>
          )}
          {ranked && scope === "spans" && (
            <p className="text-xs text-muted-foreground">
              {t("traceAssistant.nested")}
            </p>
          )}
        </div>
      )}
      {answer.receipt && <ExecutionLink receipt={answer.receipt} />}
    </div>
  )
}
