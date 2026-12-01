import { useTranslation } from "react-i18next"
import { CopyIconButton } from "../badcase-detail/TraceDetailSections"
import { skipReasonLabelKey } from "../diagnosisScope"
import type { CheckIdentity, DiagnosisStatsTask, SkippedCheck } from "../types"

export function SkippedChecks({ task }: { task: DiagnosisStatsTask }) {
  const { t } = useTranslation()
  const checks = task.global.categories.flatMap(
    (category) => category.diagnosers
  )
  const names = new Map(checks.map((check) => [check.uuid, check.name]))
  const reasons = Object.entries(task.skip_reasons ?? {})
  const examples =
    task.definition_source === "task_snapshot" ? task.check_examples : null
  const skipped = examples?.skipped ?? []
  const evaluated = examples?.evaluated ?? []
  const total = reasons.reduce(
    (sum, [, counts]) => sum + Object.values(counts).reduce((a, b) => a + b, 0),
    0
  )
  if (!total && !checks.some((check) => check.metrics.some((m) => m.skipped)))
    return null
  const label = (key: string) => t(`diagnose.skippedChecks.${key}`)
  const identity = (item: CheckIdentity | SkippedCheck) => (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <strong className="font-medium">{names.get(item.diagnoser_uuid)}</strong>
      {item.trace_id && (
        <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <span className="font-mono break-all">Trace {item.trace_id}</span>
          <CopyIconButton text={item.trace_id} />
        </span>
      )}
    </div>
  )
  const renderSkip = (item: SkippedCheck, index: number) => (
    <li
      key={JSON.stringify([item.trace_id, item.diagnoser_uuid, index])}
      className="space-y-1"
    >
      {identity(item)}
      <p className="text-xs text-muted-foreground">
        {label(`phase.${item.phase}`)} ·{" "}
        {t(skipReasonLabelKey(item.reason), {
          defaultValue: t("diagnose.scope.otherReason"),
        })}
      </p>
      {item.evidence.length
        ? item.evidence.map((key) => (
            <p key={key}>
              {label(
                `${item.reason === "privacy_redacted" ? "material" : "help"}.${key}`
              )}
            </p>
          ))
        : null}
      {item.reason === "privacy_redacted" ? (
        <p>{label("redacted")}</p>
      ) : !item.evidence.length ? (
        <p>
          {label(
            item.reason === "budget_exhausted"
              ? "budget"
              : item.reason === "not_applicable"
                ? "applicability"
                : "unspecified"
          )}
        </p>
      ) : null}
    </li>
  )

  return (
    <section
      aria-label={label("title")}
      className="space-y-2 rounded-lg border bg-card p-3 text-sm"
    >
      <h3 className="font-semibold">{label("title")}</h3>
      {skipped.length > 0 ? (
        <ul className="space-y-3">{skipped.slice(0, 3).map(renderSkip)}</ul>
      ) : null}
      {skipped.length > 3 ? (
        <details>
          <summary className="cursor-pointer text-xs text-primary">
            {t("diagnose.skippedChecks.more", { count: skipped.length - 3 })}
          </summary>
          <ul className="mt-2 space-y-3">{skipped.slice(3).map(renderSkip)}</ul>
        </details>
      ) : null}
      {skipped.length === 0 ? (
        <div className="space-y-1">
          {task.definition_source === "task_snapshot" &&
            reasons.map(([uuid, counts]) => (
              <p key={uuid} className="font-medium">
                {names.get(uuid)}{" "}
                <span className="font-normal text-muted-foreground">
                  {Object.entries(counts)
                    .filter(([, count]) => count > 0)
                    .map(
                      ([reason, count]) =>
                        `${t(skipReasonLabelKey(reason), { defaultValue: t("diagnose.scope.otherReason") })} (×${count})`
                    )
                    .join(" · ")}
                </span>
              </p>
            ))}
          <p>{label("historical")}</p>
        </div>
      ) : total > skipped.length ? (
        <p className="text-xs text-muted-foreground">
          {t("diagnose.skippedChecks.sample", { shown: skipped.length, total })}
        </p>
      ) : null}
      {evaluated.length > 0 ? (
        <div className="space-y-1 border-t pt-2">
          <h4 className="text-xs font-medium text-muted-foreground">
            {label("judged")}
          </h4>
          <ul className="max-h-40 space-y-2 overflow-y-auto">
            {evaluated.map((item) => (
              <li
                key={JSON.stringify([item.trace_id, item.diagnoser_uuid])}
                className="flex flex-wrap items-baseline justify-between gap-x-4"
              >
                {identity(item)}
                <span className="tabular-nums">
                  {t("diagnose.skippedChecks.score", {
                    score: ((100 * item.good) / (item.good + item.bad)).toFixed(
                      1
                    ),
                    good: item.good,
                    total: item.good + item.bad,
                  })}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  )
}
