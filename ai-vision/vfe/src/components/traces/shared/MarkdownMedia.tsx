import { tracePreviewFileName } from "./tracePreviewFileName"
import { readTraceMediaText } from "./traceMediaText"
import { hasPrivacyMarker } from "@/labs/privacy/privacyMarkers"
import { useTranslation } from "react-i18next"
/* eslint-disable react-refresh/only-export-components */
import { useEffect, useRef, useState, type ReactNode } from "react"
import { Dialog, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { DialogContent } from "@/components/dialogs/DialogContent"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"

type MediaType = "image" | "video" | "audio" | "file"
type ShowType = "embedded" | "popup" | "hover"

interface ParsedMedia {
  type: MediaType | null
  showType: ShowType
  alt: string
}

const MEDIA_TYPES: MediaType[] = ["image", "video", "audio", "file"]
const SHOW_TYPES: ShowType[] = ["embedded", "popup", "hover"]

const PREVIEWABLE_EXTENSIONS =
  /\.(md|markdown|txt|log|json|yaml|yml|toml|xml|csv|js|ts|tsx|jsx|py|go|java|rs|rb|sh|bash|zsh|fish|sql|html|css|scss|less|c|cpp|h|hpp|swift|kt|lua|r|pl|conf|ini|env|gitignore|dockerfile)(\?|$)/i

function parseMediaAlt(raw?: string): ParsedMedia {
  if (!raw) return { type: null, showType: "embedded", alt: "" }
  const parts = raw.split(":")
  const type = MEDIA_TYPES.includes(parts[0] as MediaType)
    ? (parts[0] as MediaType)
    : null
  if (!type) return { type: null, showType: "embedded", alt: raw }
  const showType = SHOW_TYPES.includes(parts[1] as ShowType)
    ? (parts[1] as ShowType)
    : null
  const alt = showType ? parts.slice(2).join(":") : parts.slice(1).join(":")
  return { type, showType: showType ?? "embedded", alt }
}

function isVideoUrl(url?: string): boolean {
  if (!url) return false
  return /\/video\//.test(url) || /\.(mp4|webm|mov)(\?|$)/i.test(url)
}

function isPreviewableFile(url?: string): boolean {
  if (!url) return false
  return PREVIEWABLE_EXTENSIONS.test(url)
}

function resolveType(parsed: ParsedMedia, src?: string): MediaType {
  if (parsed.type) return parsed.type
  if (isVideoUrl(src)) return "video"
  return "image"
}

function FilePreview({ src }: { src?: string }) {
  const { t } = useTranslation()
  const [content, setContent] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)

  useEffect(() => {
    if (!src) return
    let cancelled = false
    const controller = new AbortController()
    fetch(src, { signal: controller.signal })
      .then(readTraceMediaText)
      .then((text) => {
        if (!cancelled) {
          setContent(text)
          setLoading(false)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError(true)
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [src])

  if (src && loading)
    return (
      <span role="status" className="text-xs text-muted-foreground">
        {t("common.loading")}
      </span>
    )
  if (!src || error || content === null) {
    return (
      <span className="inline-flex flex-wrap items-center gap-2 text-sm">
        <span role="alert">{t("traceMedia.error")}</span>
        {src && (
          <a
            href={src}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary underline underline-offset-4"
          >
            {t("traceMedia.open")}
          </a>
        )}
      </span>
    )
  }

  return (
    <pre className="max-h-96 max-w-full overflow-auto rounded-lg bg-muted p-3 font-mono text-xs">
      <code>{content}</code>
    </pre>
  )
}

function FileElement({ src, alt }: { src?: string; alt: string }) {
  if (isPreviewableFile(src)) {
    return <FilePreview key={src} src={src} />
  }
  return (
    <a
      href={src}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-primary underline underline-offset-4"
    >
      {alt}
    </a>
  )
}

function MediaElement({
  type,
  src,
  alt,
}: {
  type: MediaType
  src?: string
  alt: string
}) {
  switch (type) {
    case "video":
      return (
        <video
          src={src}
          controls
          preload="metadata"
          aria-label={alt}
          className="max-h-[65vh] max-w-full rounded-lg object-contain"
        />
      )
    case "audio":
      return (
        <audio
          src={src}
          aria-label={alt}
          controls
          preload="metadata"
          className="w-full"
        />
      )
    case "file":
      return <FileElement src={src} alt={alt} />
    default:
      return (
        <img
          src={src}
          alt={alt}
          className="max-h-[65vh] max-w-full rounded-lg object-contain"
        />
      )
  }
}

const inlineAction =
  "trace-preview-action trace-inline-preview inline-flex max-w-full items-center gap-1.5 rounded-md px-2 py-1 text-start text-xs text-primary underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring"

function HoverMedia({
  name,
  label,
  children,
}: {
  name: string
  label: (granted: boolean) => ReactNode
  children: ReactNode
}) {
  const [granted, setGranted] = useState(false)
  const [open, setOpen] = useState(false)
  const pointerPreview = useRef(false)
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined
  )
  function cancelClose() {
    clearTimeout(leaveTimer.current)
  }
  function scheduleClose() {
    if (pointerPreview.current)
      leaveTimer.current = setTimeout(() => setOpen(false), 180)
  }
  useEffect(() => () => clearTimeout(leaveTimer.current), [])
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        cancelClose()
        pointerPreview.current = false
        if (next) setGranted(true)
        setOpen(next)
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className={inlineAction}
          onPointerEnter={(event) => {
            cancelClose()
            if (event.pointerType === "mouse" && granted && !open) {
              pointerPreview.current = true
              setOpen(true)
            }
          }}
          onPointerLeave={scheduleClose}
        >
          {label(granted)}
        </button>
      </PopoverTrigger>
      <PopoverContent
        aria-label={name}
        side="top"
        className="w-auto max-w-[min(32rem,90vw)] p-2"
        onPointerEnter={cancelClose}
        onPointerLeave={scheduleClose}
        onOpenAutoFocus={(event) => {
          if (pointerPreview.current) event.preventDefault()
        }}
        onCloseAutoFocus={(event) => {
          if (pointerPreview.current) event.preventDefault()
        }}
        onFocusCapture={() => {
          cancelClose()
          pointerPreview.current = false
        }}
      >
        {children}
      </PopoverContent>
    </Popover>
  )
}

export function DeferredMarkdownMedia({
  src,
  alt,
  active = true,
}: {
  src?: string
  alt?: string
  active?: boolean
}) {
  const { t } = useTranslation()
  const [loadedSource, setLoadedSource] = useState<string | null>(null)
  if (!active) return null
  if (src && (hasPrivacyMarker(src) || src.includes("[FILTERED_")))
    return <span>{t("traceMedia.filtered")}</span>
  if (!src) return <span>{t("traceMedia.invalid")}</span>

  const parsed = parseMediaAlt(alt)
  const type = resolveType(parsed, src)
  const format = t(
    type === "file" ? "traceMedia.type.text" : `traceMedia.type.${type}`
  )
  const name = parsed.alt || tracePreviewFileName(src) || format
  const loaded = loadedSource === src
  const media = <MediaElement type={type} src={src} alt={name} />
  const action = (label: string) => (
    <>
      <span className="shrink-0">{label}</span>
      <span className="min-w-0 truncate font-medium" title={name}>
        {name}
      </span>
    </>
  )
  if (parsed.showType === "popup")
    return (
      <Dialog key={src}>
        <DialogTrigger asChild>
          <button type="button" className={inlineAction}>
            {action(t("traceMedia.preview"))}
          </button>
        </DialogTrigger>
        <DialogContent size="workspace">
          <DialogTitle className="pr-8 [overflow-wrap:anywhere]">
            {name}
          </DialogTitle>
          <div className="flex max-h-[70vh] min-w-0 items-center justify-center overflow-auto">
            {media}
          </div>
        </DialogContent>
      </Dialog>
    )
  if (parsed.showType === "hover")
    return (
      <HoverMedia
        key={src}
        name={name}
        label={(granted) =>
          action(t(granted ? "traceMedia.preview" : "spanContent.loadMedia"))
        }
      >
        {media}
      </HoverMedia>
    )
  return (
    <>
      <button
        type="button"
        className={inlineAction}
        aria-expanded={loaded}
        onClick={() => setLoadedSource(loaded ? null : src)}
      >
        {action(t(loaded ? "traceMedia.close" : "spanContent.loadMedia"))}
      </button>
      {loaded && media}
    </>
  )
}

export const markdownMediaComponents = { img: DeferredMarkdownMedia }
