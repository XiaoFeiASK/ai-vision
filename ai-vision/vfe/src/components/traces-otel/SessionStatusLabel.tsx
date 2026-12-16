import { useTranslation } from "react-i18next"

import { LabsMetricLabel } from "@/components/labs/shared/LabsMetricLabel"
import {
  sessionRootsEndedWithoutError,
  verifiedSessionRootEvidence,
} from "./rootCompletion"
import type { NativeSessionListItem } from "./types"

type SessionStatus = "error" | "ok" | "unset" | "unknown"

function verifiedCounts(session: NativeSessionListItem, status: SessionStatus) {
  const counts = session.trace_status_counts
  const total = session.trace_count
  if (
    !counts ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    ![counts.unset, counts.ok, counts.error].every(
      (value) => Number.isSafeInteger(value) && value >= 0
    ) ||
    counts.unset + counts.ok + counts.error !== total
  )
    return null

  const aggregate =
    counts.error > 0 ? "error" : counts.ok === total ? "ok" : "unset"
  return aggregate === status ? counts : null
}

/** Session state is evidence from complete-window Trace roots, not loaded children. */
export function SessionStatusLabel({
  session,
}: {
  session: NativeSessionListItem
}) {
  const { t } = useTranslation()
  const value: unknown = session.session_status
  const notReported =
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.trim() === "")
  const status: SessionStatus =
    value === "error" || value === "ok" || value === "unset" ? value : "unknown"
  const counts = verifiedCounts(session, status)
  const rootEvidence = counts ? verifiedSessionRootEvidence(session) : null
  let labelKey =
    status === "unknown"
      ? notReported
        ? "sessionFilters.statusNotReported"
        : "sessionFilters.statusUnrecognized"
      : `sessionFilters.statusValues.${status}`
  let descriptionKey =
    status === "unknown"
      ? `sessionFilters.statusDescriptions.${notReported ? "notReported" : "unrecognized"}`
      : `sessionFilters.statusDescriptions.${status}`
  if (status === "unset" && counts) {
    if (rootEvidence?.statusCounts.unknown) {
      const allMissing =
        rootEvidence.statusCounts.unknown === session.trace_count
      labelKey = allMissing
        ? "sessionFilters.statusAllMissing"
        : "sessionFilters.statusSomeMissing"
      descriptionKey = "sessionFilters.statusDescriptions.missing"
    } else if (
      rootEvidence &&
      rootEvidence.statusCounts.unset === session.trace_count &&
      rootEvidence.endedCounts.unfinished > 0
    ) {
      labelKey = "sessionFilters.statusUnfinished"
      descriptionKey = "sessionFilters.statusDescriptions.unfinished"
    } else {
      labelKey =
        counts.ok > 0
          ? "sessionFilters.statusSomeUnknown"
          : "sessionFilters.statusAllUnknown"
    }
  } else if (status === "error" && counts) {
    labelKey =
      counts.error === session.trace_count
        ? "sessionFilters.statusAllError"
        : "sessionFilters.statusSomeError"
  }
  const hasErrorMarker =
    status !== "error" &&
    rootEvidence !== null &&
    rootEvidence.errorMarkedCount > 0
  if (hasErrorMarker) {
    labelKey = "sessionFilters.statusErrorMarked"
    descriptionKey = "sessionFilters.statusDescriptions.errorMarked"
  }
  const completedUnset = sessionRootsEndedWithoutError(session, rootEvidence)
  if (completedUnset) {
    labelKey = "sessionFilters.statusEndedNoError"
    descriptionKey = "sessionFilters.statusDescriptions.endedUnset"
  }
  const help = [
    t(descriptionKey),
    rootEvidence
      ? t("sessionFilters.rootCompletionCounts", {
          ...rootEvidence.statusCounts,
          ...rootEvidence.endedCounts,
          errorMarked: rootEvidence.errorMarkedCount,
          total: session.trace_count,
        })
      : null,
    counts
      ? t("sessionFilters.statusCounts", {
          ...counts,
          total: session.trace_count,
        })
      : null,
  ]
    .filter(Boolean)
    .join("\n\n")

  return (
    <span
      className={
        status === "error" || hasErrorMarker
          ? "text-destructive"
          : "text-muted-foreground"
      }
    >
      <LabsMetricLabel label={t(labelKey)} help={help} />
    </span>
  )
}
