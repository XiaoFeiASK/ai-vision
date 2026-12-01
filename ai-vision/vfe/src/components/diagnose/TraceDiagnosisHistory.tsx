import { useState } from "react"
import { useTranslation } from "react-i18next"
import { useQuery } from "@tanstack/react-query"
import { Link } from "react-router-dom"
import { X } from "lucide-react"
import {
  Dialog,
  DialogClose,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { DialogContent } from "@/components/dialogs/DialogContent"
import { Button } from "@/components/ui/button"
import { qualityResultsUrl } from "./qualityResultsUrl"
import { ApiBusinessError } from "@/lib/api"
import { getTraceHistory } from "./diagnosisRunApi"

interface HistoryScope {
  spaceId: string
  agentUuid: string
  agentProduct: string
  userUuid: string
  traceId: string
}

const labels = "traceDetail.diagnosisHistory"

export function TraceDiagnosisHistory(props: HistoryScope) {
  const { t } = useTranslation()
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          {t(`${labels}.title`)}
        </Button>
      </DialogTrigger>
      <DialogContent
        size="detail"
        showCloseButton={false}
        aria-describedby={undefined}
        className="gap-4 overflow-y-auto"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <DialogTitle>{t(`${labels}.title`)}</DialogTitle>
            <p className="mt-1 font-mono text-xs break-all text-muted-foreground">
              {props.traceId}
            </p>
          </div>
          <DialogClose asChild>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t("common.close")}
            >
              <X />
            </Button>
          </DialogClose>
        </div>
        <HistoryPage {...props} />
      </DialogContent>
    </Dialog>
  )
}

function HistoryPage({
  spaceId,
  agentUuid,
  agentProduct,
  userUuid,
  traceId,
}: HistoryScope) {
  const { t, i18n } = useTranslation()
  const [cursors, setCursors] = useState<string[]>([])
  const before = cursors.at(-1)
  const query = useQuery({
    queryKey: [
      "trace-diagnosis-history",
      userUuid,
      spaceId,
      agentUuid,
      traceId,
      before,
    ],
    queryFn: () => getTraceHistory(spaceId, agentUuid, traceId, before),
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchInterval: ({ state }) => {
      const error = state.error
      if (!(error instanceof ApiBusinessError) || error.statusCode !== 503)
        return false
      return error.message === "QUICK_HISTORY_INDEXING" ? 2000 : 15000
    },
  })
  if (
    query.error instanceof ApiBusinessError &&
    query.error.message === "QUICK_HISTORY_INDEXING"
  )
    return <p role="status">{t(`${labels}.indexing`)}</p>
  if (query.isFetching) return <p role="status">{t("common.loading")}</p>
  if (query.isError || !query.data) {
    const denied =
      query.error instanceof ApiBusinessError &&
      [401, 403, 404].includes(query.error.statusCode ?? 0)
    return (
      <div role="alert" className="flex items-center gap-3">
        {t(denied ? "diagnose.quick.permissionLost" : `${labels}.error`)}
        <Button
          variant="outline"
          size="sm"
          onClick={() => void query.refetch()}
        >
          {t("common.retry")}
        </Button>
      </div>
    )
  }
  const { items, next_cursor } = query.data
  const scope = { spaceId, agentUuid, agentProduct }
  return (
    <>
      {items.length === 0 && (
        <p role="status" className="text-muted-foreground">
          {t(`${labels}.${next_cursor || before ? "emptyPage" : "empty"}`)}
        </p>
      )}
      <ol className="divide-y">
        {items.map((run) => (
          <li key={run.task_uuid} className="space-y-2 py-3 first:pt-0">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <time dateTime={run.scheduled_at}>
                {new Date(run.scheduled_at).toLocaleString(
                  i18n.resolvedLanguage
                )}
              </time>
              <span>{t(`diagnose.job.taskStatus.${run.status}`)}</span>
            </div>
            {run.checks.map((check) => (
              <div
                key={check.diagnoser_uuid}
                className="flex flex-wrap items-baseline gap-x-3 gap-y-1"
              >
                <span className="min-w-0 font-medium break-words">
                  {check.name ?? check.diagnoser_uuid}
                </span>
                <span className="text-sm text-muted-foreground">
                  {t(`${labels}.outcomes.${check.outcome}`)}
                </span>
                {check.record_uuid && (
                  <Link
                    className="text-sm text-primary underline underline-offset-4"
                    state={{ traceHistoryRecordUuid: check.record_uuid }}
                    to={qualityResultsUrl(
                      scope,
                      run.job_uuid,
                      run.task_uuid,
                      check.record_uuid
                    )}
                  >
                    {t(`${labels}.record`)}
                  </Link>
                )}
              </div>
            ))}
            <Link
              className="text-sm text-primary underline underline-offset-4"
              to={qualityResultsUrl(scope, run.job_uuid, run.task_uuid)}
            >
              {t("diagnose.quick.openQualityResults")}
            </Link>
          </li>
        ))}
      </ol>
      {(before || next_cursor) && (
        <nav
          aria-label={t(`${labels}.title`)}
          className="flex justify-end gap-2"
        >
          <Button
            variant="outline"
            size="sm"
            disabled={!before}
            onClick={() => setCursors((values) => values.slice(0, -1))}
          >
            {t(`${labels}.newer`)}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!next_cursor}
            onClick={() =>
              next_cursor && setCursors((values) => [...values, next_cursor])
            }
          >
            {t(`${labels}.older`)}
          </Button>
        </nav>
      )}
    </>
  )
}
