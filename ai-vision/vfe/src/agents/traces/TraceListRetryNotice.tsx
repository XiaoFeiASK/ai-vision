import { useEffect, useState, type ReactNode } from "react"
import { RefreshCw } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { TraceRetryAfter } from "./traceRetryAfter"

function RetryWait({
  retryAfter,
  until,
}: {
  retryAfter: TraceRetryAfter
  until: number
}) {
  const { t, i18n } = useTranslation()
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const remaining = until - Date.now()
    if (remaining <= 0) return
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.min(remaining, 1_000)
    )
    return () => clearTimeout(timer)
  }, [now, until])

  const retrySeconds = Math.max(0, Math.ceil((until - now) / 1_000))
  const retryAt = new Date(retryAfter.retryAt)
  return (
    <span aria-live="off">
      {t("traceLabels.retryAfterSeconds", { seconds: retrySeconds })}
      {retryAfter.source === "http-date" ? (
        <>
          {" "}
          <time dateTime={retryAt.toISOString()}>
            {t("traceLabels.retryAfterDate", {
              time: retryAt.toLocaleString(i18n.language),
            })}
          </time>
        </>
      ) : null}
    </span>
  )
}

export function TraceListRetryNotice({
  stale = false,
  updatedAt,
  retryAfter,
  cooldownUntil,
  errorDetail,
  onRetry,
  className,
}: {
  stale?: boolean
  updatedAt?: number
  retryAfter: TraceRetryAfter | null
  cooldownUntil: number | null
  errorDetail?: string
  onRetry: () => void
  className?: string
}) {
  const { t, i18n } = useTranslation()
  const waitUntil = cooldownUntil ?? retryAfter?.retryAt ?? null

  return (
    <div
      role="alert"
      data-stale={stale ? "true" : undefined}
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-[var(--color-border)] px-3 py-2 text-xs text-muted-foreground",
        className
      )}
    >
      <span>
        {stale ? t("metrics.refreshFailedRetained") : t("traceLabels.listBusy")}
      </span>
      {stale && updatedAt ? (
        <time dateTime={new Date(updatedAt).toISOString()}>
          {t("metrics.lastQuerySuccess", {
            time: new Date(updatedAt).toLocaleString(i18n.language),
          })}
        </time>
      ) : null}
      {retryAfter ? (
        <RetryWait
          key={`${retryAfter.retryAt}:${waitUntil}`}
          retryAfter={retryAfter}
          until={waitUntil ?? retryAfter.retryAt}
        />
      ) : (
        <span>{t("traceLabels.retryWhenReady")}</span>
      )}
      {errorDetail ? (
        <details className="min-w-0">
          <summary className="cursor-pointer rounded focus-visible:outline-2">
            {t("metrics.errorDetails")}
          </summary>
          <div className="max-h-40 overflow-auto py-2 break-all whitespace-pre-wrap">
            {errorDetail}
          </div>
        </details>
      ) : null}
      <RetryButton onRetry={onRetry} />
    </div>
  )
}

function RetryButton({ onRetry }: { onRetry: () => void }): ReactNode {
  const { t } = useTranslation()
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="ml-auto h-7 gap-1 px-2"
      onClick={onRetry}
    >
      <RefreshCw className="size-3" aria-hidden="true" />
      {t("common.retry")}
    </Button>
  )
}
