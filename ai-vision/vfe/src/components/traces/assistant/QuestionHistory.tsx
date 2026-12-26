import { useState } from "react"
import { useTranslation } from "react-i18next"
import {
  Activity,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  CircleHelp,
  CircleStop,
  History,
  Search,
  Trash2,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { formatDurationMs } from "@/components/traces-otel/format"
import { cn } from "@/lib/utils"
import type { EvidenceRow } from "./evidence"
import type { Topic } from "./analysis"
import { SaveRun, SavedRuns } from "./SavedRuns"
import { ExecutionLink } from "./ExecutionLink"
import { useExecutionPanel } from "./observability/panel"
import { RUN_LIMIT, useQuestionRuns, type RunState } from "./runs"

const icons = {
  answered: CheckCircle2,
  insufficient: CircleHelp,
  failed: CircleAlert,
  stopped: CircleStop,
}

export function QuestionHistory({
  hidden,
  conversation,
  rows,
  onInspect,
  onReuse,
}: {
  hidden: boolean
  conversation: symbol
  rows: EvidenceRow[]
  onInspect: (id: string) => void
  onReuse: (question: string, suggestion?: Topic | null) => void
}) {
  const { t, i18n } = useTranslation()
  const { runs, clear, savedPath } = useQuestionRuns()
  const panel = useExecutionPanel()
  const [saved, setSaved] = useState(false)
  const [search, setSearch] = useState("")
  const [filter, setFilter] = useState<RunState | "all">("all")
  const [confirm, setConfirm] = useState(false)
  const filtered = runs.filter(
    (r) =>
      (filter === "all" || r.state === filter) &&
      [r.question, r.text, r.model, t("traceAssistant.scope." + r.scope)]
        .join(" ")
        .toLowerCase()
        .includes(search.trim().toLowerCase())
  )
  return (
    <div
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
      data-testid="question-history"
      hidden={hidden}
    >
      <div className="mx-auto max-w-2xl space-y-4 px-4 py-4">
        <div className="flex flex-wrap items-center gap-1.5">
          <History className="size-4 text-chart-1" />
          <h3 className="mr-auto text-sm font-semibold">
            {t("traceAssistant.journal.title")}
          </h3>
          {!saved && !!runs.length && (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => setConfirm(!confirm)}
            >
              <Trash2 />
              {t(confirm ? "common.cancel" : "traceAssistant.journal.clear")}
            </Button>
          )}
        </div>
        {panel && (
          <button
            type="button"
            className="flex w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-left text-xs hover:bg-muted focus-visible:outline-ring"
            data-testid="assistant-history-traces"
            onClick={() => panel.open()}
          >
            <Activity className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 space-y-0.5">
              <span className="block font-medium">
                {t("assistantTraces.history")}
              </span>
              <span className="block text-muted-foreground">
                {t("assistantTraces.historyHint")}
              </span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
          </button>
        )}
        {savedPath && (
          <div className="flex gap-1 rounded-lg bg-muted p-1">
            {[false, true].map((value) => (
              <button
                key={String(value)}
                type="button"
                aria-pressed={saved === value}
                data-testid={value ? "saved-runs-tab" : "recent-runs-tab"}
                className="min-h-8 flex-1 rounded-md px-2 text-xs font-medium text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
                onClick={() => {
                  setSaved(value)
                  setConfirm(false)
                }}
              >
                {t(
                  value
                    ? "traceAssistant.saved.tab"
                    : "traceAssistant.saved.recent"
                )}
                {!value && " · " + runs.length}
              </button>
            ))}
          </div>
        )}
        {saved && savedPath ? (
          <SavedRuns path={savedPath} onReuse={onReuse} />
        ) : (
          <>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t("traceAssistant.journal.retention", { limit: RUN_LIMIT })}
            </p>
            {confirm && (
              <Button
                variant="destructive"
                size="sm"
                onClick={() => {
                  clear()
                  setConfirm(false)
                  setFilter("all")
                  setSearch("")
                }}
              >
                {t("traceAssistant.journal.confirm")}
              </Button>
            )}
            {!!runs.length && (
              <div className="flex min-w-0 flex-wrap gap-2 text-xs">
                <label className="flex min-w-0 flex-1 items-center gap-2 rounded-md border px-2 focus-within:border-ring">
                  <Search className="size-3.5 shrink-0 text-muted-foreground" />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={t("traceAssistant.journal.search")}
                    aria-label={t("traceAssistant.journal.search")}
                    className="h-9 min-w-0 flex-1 outline-none"
                  />
                </label>
                <select
                  aria-label={t("traceAssistant.journal.filter")}
                  className="max-w-[50%] rounded-md border bg-background px-2"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value as typeof filter)}
                >
                  {["all", ...Object.keys(icons)].map((v) => (
                    <option key={v} value={v}>
                      {t("traceAssistant.journal." + v)}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {!filtered.length && (
              <p className="py-12 text-center text-sm text-muted-foreground">
                {t(
                  runs.length
                    ? "traceAssistant.journal.noMatch"
                    : "traceAssistant.journal.empty"
                )}
              </p>
            )}
            <div className="divide-y">
              {filtered.map((run) => {
                const Icon = icons[run.state]
                const current = run.conversation === conversation
                const summary = run.summary
                return (
                  <details
                    className="group text-sm [overflow-wrap:anywhere]"
                    data-testid="question-run"
                    key={run.started + "-" + run.elapsed}
                  >
                    <summary className="flex cursor-pointer list-none items-start gap-2 py-3 [&::-webkit-details-marker]:hidden">
                      <Icon
                        aria-hidden="true"
                        className={cn(
                          "mt-0.5 size-4 shrink-0",
                          run.state === "failed"
                            ? "text-destructive"
                            : run.state === "answered"
                              ? "text-chart-1"
                              : "text-muted-foreground"
                        )}
                      />
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <p className="line-clamp-2 leading-snug font-medium group-open:line-clamp-none">
                          {run.question ?? t("traceAssistant.journal.private")}
                        </p>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                          <span>{t("traceAssistant.scope." + run.scope)}</span>
                          <span>
                            {t(
                              run.model && run.state === "insufficient"
                                ? "traceAssistant.tokenSummary.modelInsufficient"
                                : "traceAssistant.journal." + run.state
                            )}
                          </span>
                          <time>
                            {new Date(run.started).toLocaleTimeString(
                              i18n.language,
                              { hour12: false }
                            )}
                          </time>
                          <span className="tabular-nums">
                            {formatDurationMs(run.elapsed)}
                          </span>
                        </div>
                      </div>
                      <ChevronRight className="mt-1 size-4 shrink-0 text-muted-foreground group-open:rotate-90" />
                    </summary>
                    <div className="space-y-3 pb-4 pl-6">
                      <ol className="ml-1 space-y-2 border-l pl-4 text-xs">
                        <li className="relative before:absolute before:top-1 before:-left-5 before:size-2 before:rounded-full before:bg-chart-1">
                          {t("traceAssistant." + run.scope, {
                            count: run.count,
                          })}
                        </li>
                        <li className="relative before:absolute before:top-1 before:-left-5 before:size-2 before:rounded-full before:bg-chart-1">
                          <span>
                            AVA ·{" "}
                            {formatDurationMs(run.analysisMs ?? run.elapsed)}
                          </span>
                          {summary && (
                            <p className="mt-1 text-muted-foreground">
                              {t("traceAssistant.journal.coverage", {
                                measured: summary.duration_count,
                                known: summary.status_count,
                                errors: summary.error_count,
                              })}
                            </p>
                          )}
                        </li>
                        {run.model && run.analysisMs !== undefined && (
                          <li className="relative before:absolute before:top-1 before:-left-5 before:size-2 before:rounded-full before:bg-chart-2">
                            {run.model} ·{" "}
                            {formatDurationMs(run.elapsed - run.analysisMs)}
                            {run.sample !== undefined && (
                              <span>
                                {" "}
                                ·{" "}
                                {t("traceAssistant.journal.sample", {
                                  size: run.sample,
                                })}
                              </span>
                            )}
                          </li>
                        )}
                      </ol>
                      {run.text && (
                        <p className="rounded-lg bg-muted/50 p-3 leading-relaxed whitespace-pre-wrap">
                          {run.text}
                        </p>
                      )}
                      {run.state === "failed" && (
                        <p className="text-xs text-destructive">
                          {t(
                            run.analysisMs === undefined
                              ? "traceAssistant.analysisFailure"
                              : "traceAssistant.modelFailure"
                          )}
                        </p>
                      )}
                      {!!run.refs.length &&
                        (current ? (
                          <div className="flex flex-wrap gap-1.5">
                            {run.refs.map((ref) => {
                              const row = rows[ref - 1]
                              return (
                                row && (
                                  <button
                                    type="button"
                                    key={ref}
                                    onClick={() => onInspect(row.id)}
                                    className="max-w-full truncate rounded-md border px-2 py-1 text-xs hover:bg-muted"
                                  >
                                    [{ref}] {row.name || row.id}
                                  </button>
                                )
                              )
                            })}
                          </div>
                        ) : (
                          <p className="text-xs text-muted-foreground">
                            {t("traceAssistant.journal.archived")}
                          </p>
                        ))}
                      {run.receipt && <ExecutionLink receipt={run.receipt} />}
                      {run.question && (
                        <div className="flex flex-wrap items-center gap-2">
                          <SaveRun run={run} />
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() =>
                              onReuse(run.question!, run.suggestion ?? null)
                            }
                          >
                            {t("traceAssistant.journal.reuse")}
                          </Button>
                        </div>
                      )}
                    </div>
                  </details>
                )
              })}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
