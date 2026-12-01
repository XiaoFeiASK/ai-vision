import { useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  ExternalLink,
  Image as ImageIcon,
  LoaderCircle,
  Maximize2,
  X,
} from "lucide-react"
import { cn } from "@/lib/utils"

export function TraceImageCard({
  name,
  groupLabel,
  source,
  originalHref,
  collection,
  loaded,
  error,
  onLoad,
  onError,
  onHide,
  onEnlarge,
}: {
  name: string
  groupLabel?: string
  source: string | null
  originalHref: string | null
  collection: boolean
  loaded: boolean
  error: boolean
  onLoad: () => void
  onError: () => void
  onHide: () => void
  onEnlarge: () => void
}) {
  const { t } = useTranslation()
  const nameId = useId()
  const action = useRef<HTMLButtonElement>(null)
  const [readySource, setReadySource] = useState<string | null>(null)
  const ready = loaded && !error && !!source && source === readySource
  const loading = loaded && !ready && !error
  const actionKey = error
    ? "common.retry"
    : ready
      ? "traceMedia.enlarge"
      : loading
        ? "common.loading"
        : "traceMedia.loadImage"
  const footerAction =
    "inline-flex size-8 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"

  return (
    <div
      className={cn(
        "flex min-w-0 flex-col overflow-hidden rounded-lg border bg-muted/20",
        collection && "aspect-square"
      )}
      data-trace-media
      data-trace-media-entry
      role="group"
      aria-label={groupLabel ?? name}
    >
      <button
        ref={action}
        type="button"
        className={cn(
          "relative flex min-h-0 flex-col items-center justify-center gap-1.5 overflow-hidden rounded-t-lg px-1 text-center text-xs font-medium text-sky-800 hover:bg-muted/70 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring dark:text-sky-200",
          collection ? "flex-1" : loaded ? "h-48" : "h-12 flex-row",
          ready && "cursor-zoom-in p-0",
          loading && "cursor-progress"
        )}
        aria-label={t(actionKey)}
        aria-describedby={nameId}
        aria-disabled={loading || undefined}
        aria-busy={loading || undefined}
        onClick={() => {
          if (loading) return
          if (ready) onEnlarge()
          else {
            setReadySource(null)
            onLoad()
          }
        }}
      >
        {loaded && source && !error && (
          <img
            src={source}
            alt={name}
            className={cn(
              "absolute inset-0 h-full w-full object-contain",
              !ready && "invisible"
            )}
            onLoad={() => setReadySource(source)}
            onError={onError}
          />
        )}
        {ready ? (
          <span
            aria-hidden
            className="absolute right-1.5 bottom-1.5 rounded bg-background/90 p-1 text-foreground shadow-sm"
          >
            <Maximize2 className="size-3.5" />
          </span>
        ) : (
          <>
            {error ? (
              <span role="alert" className="text-muted-foreground">
                {t("traceMedia.error")}
              </span>
            ) : loading ? (
              <LoaderCircle
                className="size-5 motion-safe:animate-spin"
                aria-hidden
              />
            ) : (
              <ImageIcon className="size-5" aria-hidden />
            )}
            <span role={loading ? "status" : undefined}>{t(actionKey)}</span>
          </>
        )}
      </button>
      <div className="flex min-h-8 shrink-0 items-center gap-0.5 border-t bg-card pr-0.5 pl-2 text-xs">
        <span id={nameId} className="min-w-0 flex-1 truncate" title={name}>
          {name}
        </span>
        {loaded && (
          <button
            type="button"
            className={footerAction}
            aria-label={t("traceMedia.close")}
            aria-describedby={nameId}
            title={t("traceMedia.close")}
            onClick={() => {
              setReadySource(null)
              onHide()
              action.current?.focus({ preventScroll: true })
            }}
          >
            <X className="size-3.5" aria-hidden />
          </button>
        )}
        {originalHref && (
          <a
            href={originalHref}
            className={footerAction}
            target="_blank"
            rel="noopener noreferrer"
            download={
              originalHref.startsWith("data:") ? "attachment" : undefined
            }
            aria-label={t("traceMedia.open")}
            aria-describedby={nameId}
            title={t("traceMedia.open")}
          >
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        )}
      </div>
    </div>
  )
}
