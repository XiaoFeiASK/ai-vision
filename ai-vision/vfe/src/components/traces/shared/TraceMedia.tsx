import {
  fetchTraceHtml,
  readTraceMediaText,
  TRACE_HTML_PREVIEW_MAX_BYTES,
} from "./traceMediaText"
import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"
import {
  AudioLines,
  ExternalLink,
  FileText,
  FileCode2,
  FileJson,
  FileWarning,
  Film,
  LoaderCircle,
  Maximize2,
  X,
  type LucideIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogTitle } from "@/components/ui/dialog"
import { DialogContent } from "@/components/dialogs/DialogContent"
import { PrivacyMarkedText } from "@/labs/privacy/PrivacyMarkedText"
import { PrivacyMarkdown } from "@/labs/privacy/PrivacyMarkdown"
import remarkGfm from "remark-gfm"
import { fetchWithAuth } from "@/lib/api"
import {
  traceMediaParts,
  traceMediaKind,
  type TraceMediaPart,
} from "./traceMediaProjection"

import { TraceImageCard } from "./TraceImageCard"
import { tracePreviewFileName } from "./tracePreviewFileName"
import { TraceEnhancedVisibility } from "./traceEnhancedVisibility"
import { TraceDocumentPreviews } from "./TraceDocumentPreviews"
import { TraceFencedText } from "./TraceCodeSnippet"
import { traceCodeFences } from "./traceCodeFences"
import { traceMediaCodeParts } from "./traceCodeTextParts"
import { cn } from "@/lib/utils"

const PdfPreview = lazy(() => import("./TracePdfPreview"))
const HtmlPreview = lazy(() => import("./TraceHtmlPreview"))
type MediaPart = Extract<TraceMediaPart, { kind: "media" }>
const mediaIcons: Record<string, LucideIcon> = {
  audio: AudioLines,
  video: Film,
  pdf: FileText,
  html: FileCode2,
  text: FileText,
}

function RenderText({
  value,
  mime,
  expanded = false,
}: {
  value: string
  mime: string
  expanded?: boolean
}) {
  const { t } = useTranslation()
  if (mime === "text/html")
    return (
      <Suspense fallback={<span>{t("common.loading")}</span>}>
        <HtmlPreview
          source={value}
          className={cn(
            "block w-full bg-white",
            expanded ? "h-[65vh]" : "h-64"
          )}
        />
      </Suspense>
    )
  if (mime !== "text/markdown")
    return (
      <>
        {!expanded &&
          mime === "text/plain" &&
          value.length <= TRACE_HTML_PREVIEW_MAX_BYTES &&
          value.trimStart().startsWith("<") && (
            <TraceDocumentPreviews value={value} />
          )}
        <pre className="break-words whitespace-pre-wrap">
          <PrivacyMarkedText text={value} />
        </pre>
      </>
    )
  return (
    <div className="prose prose-sm dark:prose-invert max-w-none">
      <PrivacyMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          img: () => null,
          a: ({ children }) => <span>{children}</span>,
        }}
      >
        {value}
      </PrivacyMarkdown>
    </div>
  )
}

function Media({
  part,
  collection = false,
  label,
}: {
  part: MediaPart
  collection?: boolean
  label?: string
}) {
  const { t } = useTranslation()
  const mime = part.mime.toLowerCase()
  const html = mime === "text/html"
  const kind = traceMediaKind(part.mime)
  const Icon = mime === "application/json" ? FileJson : mediaIcons[kind]
  const format =
    mime === "text/markdown"
      ? "Markdown"
      : mime === "application/json"
        ? "JSON"
        : t(`traceMedia.type.${kind}`)
  const fileName = part.fileName ?? tracePreviewFileName(part.source)
  const name = fileName ?? label ?? format
  const [attempt, setAttempt] = useState(0)
  const [assetReady, setAssetReady] = useState(false)
  const [pdfPage, setPdfPage] = useState(1)
  const playbackTime = useRef(0)
  const player = useRef<HTMLMediaElement | null>(null)
  const primaryAction = useRef<HTMLButtonElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  const effectiveSource = part.source
  const [loadedSource, setLoadedSource] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [position, setPosition] = useState({ x: 0, y: 0 })
  const dialogTitle = useRef<HTMLHeadingElement>(null)
  const drag = useRef<{
    x: number
    y: number
    left: number
    top: number
  } | null>(null)
  const changeOpen = useCallback(
    (next: boolean) => {
      if (player.current) playbackTime.current = player.current.currentTime
      setOpen(next)
    },
    [setOpen]
  )
  useEffect(() => {
    if (!open) return
    const close = () => changeOpen(false)
    document.addEventListener("trace-media-close-preview", close)
    return () =>
      document.removeEventListener("trace-media-close-preview", close)
  }, [open, changeOpen])
  const loaded = loadedSource === effectiveSource
  const [attachmentBlob, setAttachmentBlob] = useState<string | null>(null)
  useEffect(() => {
    if (!loaded || !effectiveSource.startsWith("aivision-attachment:")) return
    const controller = new AbortController()
    let objectUrl: string | undefined
    const [attachmentId, scope] = effectiveSource
      .slice("aivision-attachment:".length)
      .split("?")
    fetchWithAuth(
      `/trace-attachments/${attachmentId}/content${scope ? `?${scope}` : ""}`,
      { signal: controller.signal, skipAuthRedirect: true }
    )
      .then(async (response) => {
        if (
          !response.ok ||
          response.headers.get("content-type")?.split(";")[0].toLowerCase() !==
            part.mime.toLowerCase()
        )
          throw new Error()
        const blob = await response.blob()
        if (controller.signal.aborted) return
        objectUrl = URL.createObjectURL(blob)
        setAttachmentBlob(objectUrl)
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true)
      })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
      setAttachmentBlob(null)
    }
  }, [loaded, effectiveSource, part.mime, attempt])
  const mediaSource = effectiveSource.startsWith("aivision-attachment:")
    ? attachmentBlob
    : effectiveSource
  const text = mime.startsWith("text/") || mime === "application/json"
  const [remoteText, setRemoteText] = useState<string | null>(null)
  useEffect(() => {
    if (
      !loaded ||
      !text ||
      !mediaSource ||
      !/^(https?:|blob:)/i.test(mediaSource)
    )
      return
    const controller = new AbortController()
    const request = html
      ? fetchTraceHtml(mediaSource, controller.signal)
      : fetch(mediaSource, { signal: controller.signal }).then(
          readTraceMediaText
        )
    request
      .then((value) => {
        if (!controller.signal.aborted) setRemoteText(value)
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true)
      })
    return () => controller.abort()
  }, [loaded, text, mediaSource, html, attempt])
  let decoded = remoteText ?? ""
  let decodeError = false
  if (loaded && text && effectiveSource.startsWith("data:")) {
    try {
      const binary = atob(part.source.split(",")[1])
      if (html && binary.length > TRACE_HTML_PREVIEW_MAX_BYTES)
        throw new Error("HTML preview too large")
      const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    } catch {
      decodeError = true
    }
  }
  const failed = error || decodeError
  const ready =
    !!mediaSource &&
    (text
      ? remoteText !== null || effectiveSource.startsWith("data:")
      : assetReady)
  const pending = loaded && !failed && !ready
  const originalHref =
    !html && (/^https?:\/\//i.test(effectiveSource) || (loaded && !text))
      ? mediaSource
      : null
  function load() {
    setError(false)
    setRemoteText(null)
    setAssetReady(false)
    setPdfPage(1)
    playbackTime.current = 0
    setLoadedSource(effectiveSource)
    setAttempt((value) => value + 1)
  }
  function hide() {
    setOpen(false)
    setLoadedSource(null)
    setError(false)
    primaryAction.current?.focus({ preventScroll: true })
  }
  function enlarge() {
    opener.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    setZoom(1)
    setPosition({ x: 0, y: 0 })
    changeOpen(true)
  }
  function attachmentContent(expanded: boolean) {
    if (!mediaSource || failed) return null
    if (kind === "video" || kind === "audio") {
      const Player = kind
      return (
        <Player
          controls
          preload="metadata"
          aria-label={name}
          ref={(element) => {
            player.current = element
          }}
          src={mediaSource}
          className={cn(
            "block w-full",
            kind === "video" &&
              "aspect-video rounded-md bg-muted object-contain",
            kind === "video" && (expanded ? "max-h-[70vh]" : "max-h-80"),
            !expanded && "max-w-xl"
          )}
          onLoadedMetadata={(event) => {
            if (playbackTime.current)
              event.currentTarget.currentTime = playbackTime.current
            setAssetReady(true)
          }}
          onError={() => setError(true)}
        />
      )
    }
    if (kind === "pdf")
      return (
        <Suspense fallback={null}>
          <PdfPreview
            source={mediaSource}
            page={pdfPage}
            onPageChange={setPdfPage}
            onReady={() => setAssetReady(true)}
            onError={() => setError(true)}
          />
        </Suspense>
      )
    if (text && ready)
      return <RenderText value={decoded} mime={mime} expanded={expanded} />
    return null
  }
  const actionLabel = failed
    ? t("common.retry")
    : pending
      ? t("common.loading")
      : loaded
        ? t("traceMedia.preview")
        : t("spanContent.loadMedia")
  const auxiliary =
    "inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
  return (
    <>
      {kind === "image" ? (
        <TraceImageCard
          name={name}
          groupLabel={label}
          source={mediaSource}
          originalHref={originalHref}
          collection={collection}
          loaded={loaded}
          error={failed}
          onLoad={load}
          onHide={hide}
          onError={() => setError(true)}
          onEnlarge={enlarge}
        />
      ) : (
        <div
          data-trace-media
          data-trace-media-entry
          role="group"
          aria-label={label ?? name}
          className="min-w-0 overflow-hidden rounded-lg border bg-card text-sm"
        >
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2.5 py-1.5">
            <Icon
              aria-hidden
              className="size-4 shrink-0 text-sky-700 dark:text-sky-300"
            />
            <div className="min-w-12 flex-1">
              <div className="truncate font-medium" title={name}>
                {name}
              </div>
              {name !== format && (
                <div className="text-xs text-muted-foreground">{format}</div>
              )}
            </div>
            <div className="ml-auto flex max-w-full items-center gap-0.5">
              <Button
                ref={primaryAction}
                type="button"
                variant="ghost"
                size="sm"
                aria-label={actionLabel}
                aria-disabled={pending || undefined}
                aria-busy={pending || undefined}
                className="trace-preview-action h-8 px-2 text-xs"
                onClick={() => {
                  if (failed || !loaded) load()
                  else if (ready) enlarge()
                }}
              >
                {pending ? (
                  <LoaderCircle
                    aria-hidden
                    className="size-3.5 motion-safe:animate-spin"
                  />
                ) : (
                  loaded &&
                  !failed && <Maximize2 aria-hidden className="size-3.5" />
                )}
                <span role={pending ? "status" : undefined}>{actionLabel}</span>
              </Button>
              {loaded && (
                <button
                  type="button"
                  className={auxiliary}
                  aria-label={t("traceMedia.close")}
                  title={t("traceMedia.close")}
                  onClick={hide}
                >
                  <X aria-hidden className="size-3.5" />
                </button>
              )}
              {originalHref && (
                <a
                  href={originalHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  download={
                    originalHref.startsWith("data:") ? "attachment" : undefined
                  }
                  className={auxiliary}
                  aria-label={t("traceMedia.open")}
                  title={t("traceMedia.open")}
                >
                  <ExternalLink aria-hidden className="size-3.5" />
                </a>
              )}
            </div>
          </div>
          {failed ? (
            <p role="alert" className="border-t px-3 py-2 text-xs">
              {t("traceMedia.error")}
            </p>
          ) : (
            loaded &&
            !open &&
            mediaSource &&
            (!text || ready) && (
              <div className="max-h-80 min-w-0 overflow-auto border-t p-2 [overflow-wrap:anywhere]">
                {attachmentContent(false)}
              </div>
            )
          )}
        </div>
      )}
      <Dialog open={open && loaded} onOpenChange={changeOpen}>
        <DialogContent
          data-trace-media-dialog
          size="workspace"
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            dialogTitle.current?.focus({ preventScroll: true })
          }}
          onCloseAutoFocus={(event) => {
            if (!opener.current?.isConnected) return
            event.preventDefault()
            opener.current.focus({ preventScroll: true })
          }}
        >
          <DialogTitle
            ref={dialogTitle}
            tabIndex={-1}
            className="min-w-0 pr-8 [overflow-wrap:anywhere]"
          >
            {name}
          </DialogTitle>
          {mediaSource && part.mime.startsWith("image/") ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setZoom((z) => Math.max(1, z - 0.25))}
                >
                  {t("traceMedia.zoomOut")}
                </Button>
                <span>{Math.round(zoom * 100)}%</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setZoom((z) => Math.min(4, z + 0.25))}
                >
                  {t("traceMedia.zoomIn")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setZoom(1)
                    setPosition({ x: 0, y: 0 })
                  }}
                >
                  {t("traceMedia.resetZoom")}
                </Button>
              </div>
              <div
                className="flex h-[65vh] touch-none items-center justify-center overflow-hidden rounded bg-muted/30 focus-visible:outline-2 focus-visible:outline-ring"
                tabIndex={0}
                aria-label={t("traceMedia.panHint")}
                onPointerDown={(e) => {
                  drag.current = {
                    x: e.clientX,
                    y: e.clientY,
                    left: position.x,
                    top: position.y,
                  }
                  e.currentTarget.setPointerCapture(e.pointerId)
                }}
                onPointerMove={(e) => {
                  if (drag.current)
                    setPosition({
                      x: drag.current.left + e.clientX - drag.current.x,
                      y: drag.current.top + e.clientY - drag.current.y,
                    })
                }}
                onPointerUp={() => {
                  drag.current = null
                }}
                onPointerCancel={() => {
                  drag.current = null
                }}
                onKeyDown={(e) => {
                  const d: Record<string, [number, number]> = {
                    ArrowLeft: [-20, 0],
                    ArrowRight: [20, 0],
                    ArrowUp: [0, -20],
                    ArrowDown: [0, 20],
                  }
                  if (d[e.key]) {
                    e.preventDefault()
                    setPosition((p) => ({
                      x: p.x + d[e.key][0],
                      y: p.y + d[e.key][1],
                    }))
                  }
                }}
              >
                <img
                  src={mediaSource}
                  alt={name}
                  draggable={false}
                  className="max-h-full max-w-full object-contain"
                  style={{
                    transform: `translate(${position.x}px, ${position.y}px) scale(${zoom})`,
                  }}
                />
              </div>
            </>
          ) : failed ? (
            <p role="alert">{t("traceMedia.error")}</p>
          ) : (
            <div className="max-h-[70vh] min-w-0 overflow-auto [overflow-wrap:anywhere]">
              {attachmentContent(true)}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}

export function TraceMediaContent({ value }: { value: unknown }) {
  const parts = traceMediaParts(value)
  if (!parts) return null
  const resultSummary =
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).summary === "string"
      ? ((value as Record<string, unknown>).summary as string)
      : null
  return (
    <div className="min-w-0 space-y-2" data-trace-media-content>
      {resultSummary && (
        <p className="break-words whitespace-pre-wrap">
          <PrivacyMarkedText text={resultSummary} />
        </p>
      )}
      <TraceMediaPartsContent parts={traceMediaCodeParts(parts)} />
    </div>
  )
}

export function TraceMediaPartsContent({ parts }: { parts: TraceMediaPart[] }) {
  const { t } = useTranslation()
  const active = useContext(TraceEnhancedVisibility)
  if (!active) return null
  const groups: Array<MediaPart[] | Exclude<TraceMediaPart, MediaPart>> = []
  for (const part of parts) {
    const previous = groups.at(-1)
    if (
      part.kind === "invalid" &&
      !Array.isArray(previous) &&
      previous?.kind === "invalid" &&
      previous.reason === part.reason
    )
      continue
    if (part.kind !== "media") groups.push(part)
    else if (
      Array.isArray(previous) &&
      traceMediaKind(previous[0].mime) === traceMediaKind(part.mime)
    )
      previous.push(part)
    else groups.push([part])
  }
  const positions = new Map<string, number>()
  return (
    <div className="min-w-0 space-y-2">
      {groups.map((part, index) =>
        Array.isArray(part) ? (
          <div
            key={index}
            data-trace-media-group={traceMediaKind(part[0].mime)}
            className={
              part.length > 1 && traceMediaKind(part[0].mime) === "image"
                ? "grid grid-cols-[repeat(auto-fill,minmax(min(100%,8rem),1fr))] items-start gap-2"
                : "space-y-2"
            }
          >
            {part.map((media, mediaIndex) => {
              const kind = traceMediaKind(media.mime)
              const position = (positions.get(kind) ?? 0) + 1
              positions.set(kind, position)
              return (
                <Media
                  key={`${mediaIndex}:${media.source}`}
                  part={media}
                  collection={part.length > 1}
                  label={
                    part.length > 1
                      ? `${t(`traceMedia.type.${kind}`)} ${position}`
                      : undefined
                  }
                />
              )
            })}
          </div>
        ) : part.kind === "text" ? (
          <TraceFencedText
            key={index}
            value={part.text}
            fences={traceCodeFences(part.text)}
            renderText={(text) => (
              <p className="break-words whitespace-pre-wrap">
                <PrivacyMarkedText text={text} />
              </p>
            )}
          />
        ) : part.kind === "invalid" ? (
          <p
            key={index}
            role="alert"
            data-trace-media-entry
            className="flex items-start gap-2 rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground"
          >
            <FileWarning aria-hidden className="mt-0.5 size-4 shrink-0" />
            {t(`traceMedia.${part.reason}`)}
          </p>
        ) : (
          <pre
            key={index}
            className="max-h-40 overflow-auto break-all whitespace-pre-wrap"
          >
            {JSON.stringify(part.value, null, 2)}
          </pre>
        )
      )}
    </div>
  )
}
