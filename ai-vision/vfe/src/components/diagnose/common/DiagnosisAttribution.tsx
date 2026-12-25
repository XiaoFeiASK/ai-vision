import { useTranslation } from "react-i18next"
import type { MetricAttribution } from "../types"

export function DiagnosisAttribution({
  attribution,
  metric,
}: {
  attribution: MetricAttribution
  metric?: string
}) {
  const { t } = useTranslation()
  const label = t("diagnose.detail.attribution")
  const reasonLabel = t("diagnose.detail.attributionReason")

  return (
    <div className="min-w-0 space-y-1 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="text-xs text-muted-foreground">
          {metric && (
            <span className="font-medium text-foreground">{metric} · </span>
          )}
          {label}
        </span>
        {attribution.status === "succeeded" ? (
          <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs font-medium whitespace-pre-wrap">
            {attribution.classification}
          </span>
        ) : (
          <span className="text-[var(--color-warning)]">
            {t(
              `diagnose.diagnoser.llmExecution.attributionErrors.${attribution.status}`
            )}
          </span>
        )}
      </div>
      {attribution.status === "succeeded" &&
        (attribution.reason.length > 160 ||
        attribution.reason.split("\n", 4).length >= 4 ? (
          <details>
            <summary className="cursor-pointer rounded-sm text-xs text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2">
              {reasonLabel}
            </summary>
            <p className="mt-1 whitespace-pre-wrap">{attribution.reason}</p>
          </details>
        ) : (
          <p className="whitespace-pre-wrap">
            <span className="mr-2 text-xs text-muted-foreground">
              {reasonLabel}
            </span>
            {attribution.reason}
          </p>
        ))}
    </div>
  )
}
