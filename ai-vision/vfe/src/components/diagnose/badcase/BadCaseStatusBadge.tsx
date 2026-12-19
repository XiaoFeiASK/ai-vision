import { useTranslation } from "react-i18next"

import type { DiagnosisVerdict, ReviewStatus } from "../types"

const normal = {
  badgeClass: "bg-[var(--color-bg-success)]",
  textClass: "text-[var(--color-success)]",
  dotClass: "bg-[var(--color-success)]",
}
const issue = {
  badgeClass: "bg-[var(--color-bg-error)]",
  textClass: "text-[var(--color-error)]",
  dotClass: "bg-[var(--color-error)]",
}

const STATUS_CONFIG: Record<
  ReviewStatus,
  { badgeClass: string; dotClass: string; textClass: string; labelKey: string }
> = {
  pending: {
    badgeClass: "bg-muted/60",
    textClass: "text-muted-foreground",
    dotClass: "bg-muted-foreground",
    labelKey: "diagnose.badcase.statusPending",
  },
  confirmed: {
    ...issue,
    labelKey: "diagnose.badcase.statusConfirmed",
  },
  falsePositive: {
    ...normal,
    labelKey: "diagnose.badcase.statusFalsePositive",
  },
  skipped: {
    badgeClass: "bg-[var(--color-bg-auxiliary)]",
    textClass: "text-[var(--color-auxiliary)]",
    dotClass: "bg-[var(--color-auxiliary)]",
    labelKey: "diagnose.badcase.statusSkipped",
  },
  cannotJudge: {
    badgeClass: "bg-[var(--color-bg-auxiliary)]",
    textClass: "text-[var(--color-auxiliary)]",
    dotClass: "bg-[var(--color-auxiliary)]",
    labelKey: "diagnose.badcase.statusCannotJudge",
  },
}

// The API stores agreement and disagreement under the same keys for both verdicts.
const PASSING_STATUS_CONFIG = {
  ...STATUS_CONFIG,
  pending: {
    ...normal,
    labelKey: "diagnose.badcase.statusNoAction",
  },
  confirmed: {
    ...normal,
    labelKey: "diagnose.badcase.statusConfirmedGood",
  },
  falsePositive: {
    ...issue,
    labelKey: "diagnose.badcase.statusFalseNegative",
  },
}

interface BadCaseStatusBadgeProps {
  status: ReviewStatus
  verdict: DiagnosisVerdict
}

export function BadCaseStatusBadge({
  status,
  verdict,
}: BadCaseStatusBadgeProps) {
  const { t } = useTranslation()
  const config =
    verdict === "good" ? PASSING_STATUS_CONFIG[status] : STATUS_CONFIG[status]

  return (
    <span
      className={`inline-flex h-5 items-center gap-1 rounded-3xl px-2 text-xs font-normal whitespace-nowrap ${config.badgeClass} ${config.textClass}`}
    >
      <span className={`size-1.5 shrink-0 rounded-full ${config.dotClass}`} />
      {t(config.labelKey)}
    </span>
  )
}
