import { useEffect, useLayoutEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { ChevronRight, FileCode2, FileText, X } from "lucide-react"
import remarkGfm from "remark-gfm"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { DialogContent } from "@/components/dialogs/DialogContent"
import { PrivacyMarkdown } from "@/labs/privacy/PrivacyMarkdown"
import { PrivacyMarkedText } from "@/labs/privacy/PrivacyMarkedText"
import { TraceCopyButton } from "./TraceTextContent"
import TraceHtmlPreview from "./TraceHtmlPreview"
import { findTraceDocuments, type TraceDocument } from "./traceDocuments"
import { findTraceHtmlLinks } from "./traceHtmlLinks"
import { fetchTraceHtml, TraceHtmlRequestError } from "./traceMediaText"
import {
  tracePreviewFileName,
  traceRecordedFileName,
} from "./tracePreviewFileName"
import type { TraceHtmlPreviewSelection } from "./traceEnhancedVisibility"

type PreviewEntry = TraceDocument & { remote?: true }
type RemoteResult = { source: string } | { error: "request" | "response" }

function documentName(entry: PreviewEntry): string | undefined {
  if (entry.remote) return tracePreviewFileName(entry.source)
  // Discovery records object keys in dot notation or as JSON-quoted bracket keys.
  const quotedKey = /\[("(?:[^"\\]|\\.)*")\]$/u.exec(entry.path)
  const key: string | undefined = quotedKey
    ? JSON.parse(quotedKey[1])
    : /(?:^|\.)([\w-]+)$/u.exec(entry.path)?.[1]
  return key && /^https?:\/\//i.test(key)
    ? tracePreviewFileName(key)
    : traceRecordedFileName(key)
}

function DocumentDialog({
  entry,
  attachmentName,
}: {
  entry: PreviewEntry
  attachmentName?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState("preview")
  const [result, setResult] = useState<RemoteResult | null>(null)
  const [attempt, setAttempt] = useState(0)
  const label = t(`traceDocuments.${entry.format}`)
  const Icon = entry.format === "html" ? FileCode2 : FileText
  const format = entry.format === "html" ? "HTML" : "Markdown"
  const name = attachmentName ? `${label} · ${attachmentName}` : label
  const title = attachmentName ? `${attachmentName} · ${format}` : format
  const source = entry.remote
    ? result && "source" in result
      ? result.source
      : null
    : entry.source
  useEffect(() => {
    if (!open || !entry.remote) return
    const controller = new AbortController()
    fetchTraceHtml(entry.source, controller.signal, "error").then(
      (source) => {
        if (!controller.signal.aborted) setResult({ source })
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        setResult({
          error:
            error instanceof TraceHtmlRequestError ? "request" : "response",
        })
      }
    )
    return () => controller.abort()
  }, [attempt, entry.remote, entry.source, open])
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) {
          setMode("preview")
          setResult(null)
        }
      }}
    >
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={
            attachmentName
              ? "relative min-h-11 min-w-0 justify-start gap-2.5 rounded-none border-0 border-b border-border bg-transparent px-3 text-sm font-medium text-foreground last:border-b-0 hover:bg-muted focus-visible:z-10 focus-visible:ring-inset"
              : "trace-preview-action max-w-full gap-1.5 px-3 text-xs"
          }
          title={attachmentName || documentName(entry) || label}
          aria-label={name}
          data-trace-document={entry.format}
          data-trace-document-link={entry.remote ? "" : undefined}
        >
          <Icon
            className={
              attachmentName
                ? "size-4 shrink-0 text-sky-700 dark:text-sky-300"
                : "size-4 shrink-0"
            }
            aria-hidden
          />
          <span className="min-w-0 truncate">{attachmentName || label}</span>
          {attachmentName && (
            <>
              <span className="ml-auto shrink-0 pl-2 text-xs font-normal text-muted-foreground">
                {format}
              </span>
              <ChevronRight
                className="size-3.5 shrink-0 text-sky-700 dark:text-sky-300"
                aria-hidden
              />
            </>
          )}
        </Button>
      </DialogTrigger>
      <DialogContent
        size="workspace"
        fillHeight
        showCloseButton={false}
        aria-describedby={undefined}
        className="grid-rows-[auto_minmax(0,1fr)] gap-3 overflow-hidden p-3 sm:p-4"
      >
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
          <DialogTitle
            className="line-clamp-2 min-w-0 text-sm [overflow-wrap:anywhere]"
            title={title}
          >
            {title}
          </DialogTitle>
          {source !== null && (
            <div className="col-span-2 row-start-2 flex min-w-0 items-center justify-between gap-1.5 sm:col-span-1 sm:col-start-2 sm:row-start-1">
              <ToggleGroup
                type="single"
                value={mode}
                onValueChange={(value) => value && setMode(value)}
                className="gap-0 rounded-md border p-0.5"
                aria-label={t("traceView.contentMode")}
              >
                {(["preview", "source"] as const).map((value) => (
                  <ToggleGroupItem
                    key={value}
                    value={value}
                    className="h-11 !rounded-sm border-0 px-2 text-xs data-[state=on]:bg-foreground data-[state=on]:text-background sm:h-7"
                  >
                    {t(`traceDocuments.${value}`)}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
              <TraceCopyButton
                value={source}
                label={t("spanContent.copyContent")}
                className="size-11 sm:size-8"
              />
            </div>
          )}
          <DialogClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="col-start-2 row-start-1 size-11 shrink-0 bg-secondary sm:col-start-3 sm:size-8"
              aria-label={t("common.close")}
              title={t("common.close")}
            >
              <X aria-hidden />
            </Button>
          </DialogClose>
        </div>
        <div className="min-h-0 min-w-0 overflow-auto overscroll-contain rounded-md border bg-background">
          {source === null ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground">
              {result && "error" in result ? (
                <>
                  <div role="alert" className="max-w-md space-y-1">
                    <p className="font-medium text-foreground">
                      {t("traceDocuments.linkPreviewError")}
                    </p>
                    <p className="text-balance">
                      {t(
                        result.error === "request"
                          ? "traceDocuments.linkRequestHint"
                          : "traceDocuments.linkResponseHint"
                      )}
                    </p>
                  </div>
                  <div
                    data-trace-document-link-fallback
                    className="flex max-w-full flex-col items-center gap-3"
                  >
                    <span className="max-w-full font-mono text-xs [overflow-wrap:anywhere]">
                      {entry.source}
                    </span>
                    <div className="flex flex-wrap justify-center gap-2">
                      <TraceCopyButton
                        value={entry.source}
                        label={t("share.copyLink")}
                        showLabel
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setResult(null)
                          setAttempt((value) => value + 1)
                        }}
                      >
                        {t("common.retry")}
                      </Button>
                    </div>
                  </div>
                </>
              ) : (
                <p role="status">{t("common.loading")}</p>
              )}
            </div>
          ) : mode === "source" ? (
            <pre className="p-3 font-mono text-xs [overflow-wrap:anywhere] whitespace-pre-wrap">
              <PrivacyMarkedText text={source} />
            </pre>
          ) : entry.format === "html" ? (
            <TraceHtmlPreview source={source} />
          ) : (
            <div className="p-4 text-sm leading-6 [overflow-wrap:anywhere] [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_code]:font-mono [&_h1]:my-3 [&_h1]:text-xl [&_h2]:my-3 [&_h2]:text-lg [&_h3]:my-2 [&_h3]:text-base [&_li]:ml-5 [&_ol]:list-decimal [&_p]:my-2 [&_pre]:overflow-auto [&_pre]:rounded [&_pre]:bg-muted [&_pre]:p-3 [&_table]:border-collapse [&_td]:border [&_td]:px-2 [&_th]:border [&_th]:px-2 [&_ul]:list-disc">
              <PrivacyMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                  img: ({ alt }) => (alt ? <span>{alt}</span> : null),
                  a: ({ children }) => <span>{children}</span>,
                }}
              >
                {source.replace(
                  /^---\r?\n[\s\S]{1,16384}?\r?\n---(?:\r?\n|$)/,
                  ""
                )}
              </PrivacyMarkdown>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

export default function TraceDocumentPreviewContent({
  value,
  allowHtmlLinks,
  onHtmlPreviewSelection,
}: {
  value: unknown
  allowHtmlLinks: boolean
  onHtmlPreviewSelection?: (selection: TraceHtmlPreviewSelection) => void
}) {
  const { t } = useTranslation()
  const links = useMemo(
    () => (allowHtmlLinks ? findTraceHtmlLinks(value) : []),
    [allowHtmlLinks, value]
  )
  const entries = useMemo<PreviewEntry[]>(
    () => [
      ...findTraceDocuments(value),
      ...links.map((link) => ({
        ...link,
        format: "html" as const,
        remote: true as const,
      })),
    ],
    [links, value]
  )
  useLayoutEffect(() => {
    onHtmlPreviewSelection?.({
      value,
      sources: new Set(links.map((link) => link.source)),
    })
  }, [links, onHtmlPreviewSelection, value])
  const names = useMemo(() => entries.map(documentName), [entries])
  if (!entries.length) return null
  const collection = entries.length > 1
  return (
    <div
      data-trace-document-previews
      className={
        collection
          ? "mb-2 grid min-w-0 overflow-hidden rounded-lg border bg-muted/20"
          : "mb-2 flex min-w-0 flex-wrap gap-1.5"
      }
    >
      {entries.map((entry, index) => {
        const name = names[index]
        const sameName = entries.filter(
          (other, i) => other.format === entry.format && names[i] === name
        )
        const attachmentName = name
          ? sameName.length > 1
            ? `${name} · ${sameName.indexOf(entry) + 1}`
            : name
          : t("traceDocuments.unnamed", { number: index + 1 })
        return (
          <DocumentDialog
            key={JSON.stringify([
              entry.format,
              entry.remote ? entry.source : entry.path,
              index,
            ])}
            entry={entry}
            attachmentName={collection ? attachmentName : undefined}
          />
        )
      })}
    </div>
  )
}
