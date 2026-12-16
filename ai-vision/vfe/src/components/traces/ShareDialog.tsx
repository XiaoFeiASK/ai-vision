import { writeClipboardText } from "@/lib/clipboard"
import { useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { useQuery } from "@tanstack/react-query"
import { Check, Copy, Loader2 } from "lucide-react"
import { toast } from "sonner"

import { api } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DialogContent } from "@/components/dialogs/DialogContent"
import { formatShareExpiration } from "./shared/shareExpiration"

interface ShareDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  spaceId: string
  resourceType: "trace" | "session"
  resourceId: string
  agentProduct?: string
  agentUuid?: string | null
  protocol?: string
  /**
   * The viewer's current query time window. Persisted into the signed share
   * link so the public page reuses it; without it, SigNoz
   * session queries fall back to a 7-day scan and exceed the OSS file limit.
   */
  fromTimestamp?: string
  toTimestamp?: string
  focusSpanId?: string | null
  focusSpanLabel?: string
  focusSpanHasError?: boolean
}

interface GenerateResponse {
  code: number
  message?: string
  data?: {
    url: string
    expires_at?: string | null
  }
}

export function ShareDialog({
  open,
  onOpenChange,
  spaceId,
  resourceType,
  resourceId,
  agentProduct,
  agentUuid,
  protocol = "lf",
  fromTimestamp,
  toTimestamp,
  focusSpanId,
  focusSpanLabel,
  focusSpanHasError = false,
}: ShareDialogProps) {
  const { t, i18n } = useTranslation()
  const scopeRadioName = useId()
  const [copied, setCopied] = useState(false)
  const [shareScope, setShareScope] = useState<"selected-span" | "full-trace">(
    resourceType === "trace" && focusSpanId ? "selected-span" : "full-trace"
  )
  const canShareSelectedSpan = resourceType === "trace" && Boolean(focusSpanId)
  const requestedFocusSpanId =
    canShareSelectedSpan && shareScope === "selected-span"
      ? focusSpanId || undefined
      : undefined
  const targetLabel = [
    focusSpanLabel?.trim() || focusSpanId || "",
    focusSpanHasError ? t("share.statusError") : "",
  ]
    .filter(Boolean)
    .join(" · ")

  const { data, isLoading, error } = useQuery({
    queryKey: [
      "shareGenerate",
      spaceId,
      resourceType,
      resourceId,
      agentProduct,
      agentUuid,
      protocol,
      fromTimestamp,
      toTimestamp,
      requestedFocusSpanId,
    ],
    queryFn: () =>
      api.post<GenerateResponse>(`/spaces/${spaceId}/share-links/generate`, {
        resource_type: resourceType,
        resource_id: resourceId,
        agent_product: agentProduct || "",
        agent_uuid: agentUuid || undefined,
        protocol,
        from: fromTimestamp || "",
        to: toTimestamp || "",
        ...(requestedFocusSpanId
          ? { focus_span_id: requestedFocusSpanId }
          : {}),
      }),
    enabled: open,
    retry: false,
  })

  const generatedLink = data?.code === 0 ? data.data : undefined
  const rawUrl = generatedLink?.url ?? ""
  const shareUrl =
    rawUrl && rawUrl.startsWith("/")
      ? `${window.location.origin}${rawUrl}`
      : rawUrl
  const expiration = shareUrl
    ? formatShareExpiration(generatedLink?.expires_at, i18n.resolvedLanguage)
    : null
  const errorMessage = error
    ? t("share.generateFailed")
    : data && data.code !== 0
      ? data.message || t("share.generateFailed")
      : ""

  const handleCopy = async () => {
    try {
      await writeClipboardText(shareUrl)
      setCopied(true)
      toast.success(t("share.copied"))
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopied(false)
      toast.error(t("share.copyFailed"))
    }
  }

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setShareScope(
        resourceType === "trace" && focusSpanId ? "selected-span" : "full-trace"
      )
      setCopied(false)
    }
    onOpenChange(nextOpen)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent size="compact">
        <DialogHeader>
          <DialogTitle>
            {t("share.title")} -{" "}
            {resourceType === "trace"
              ? t("traceLabels.trace")
              : t("traceLabels.session")}
          </DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          {canShareSelectedSpan && (
            <fieldset className="space-y-2">
              <legend className="mb-2 text-xs font-medium text-muted-foreground">
                {t("share.openScope")}
              </legend>
              <label className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors hover:bg-muted/40 has-[:checked]:border-foreground/40 has-[:checked]:bg-muted/60">
                <input
                  type="radio"
                  name={scopeRadioName}
                  checked={shareScope === "selected-span"}
                  onChange={() => {
                    setShareScope("selected-span")
                    setCopied(false)
                  }}
                  className="mt-0.5 size-4 shrink-0 accent-foreground"
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium">
                    {t("share.openSelectedStep")}
                  </span>
                  <span className="block text-xs [overflow-wrap:anywhere] text-muted-foreground">
                    {t("share.openAtSpan", { span: targetLabel })}
                  </span>
                </span>
              </label>
              <label className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors hover:bg-muted/40 has-[:checked]:border-foreground/40 has-[:checked]:bg-muted/60">
                <input
                  type="radio"
                  name={scopeRadioName}
                  checked={shareScope === "full-trace"}
                  onChange={() => {
                    setShareScope("full-trace")
                    setCopied(false)
                  }}
                  className="mt-0.5 size-4 shrink-0 accent-foreground"
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium">
                    {t("share.openFullTrace")}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {t("share.openFullTraceDescription")}
                  </span>
                </span>
              </label>
            </fieldset>
          )}
          {isLoading ? (
            <div className="flex items-center justify-center py-6">
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : errorMessage ? (
            <p className="text-sm text-destructive">{errorMessage}</p>
          ) : (
            <>
              <Input
                value={shareUrl}
                readOnly
                onClick={(e) => (e.target as HTMLInputElement).select()}
                className="font-mono text-xs"
              />
              <Button onClick={handleCopy} disabled={!shareUrl}>
                {copied ? (
                  <>
                    <Check className="mr-2 size-4" />
                    {t("share.copied")}
                  </>
                ) : (
                  <>
                    <Copy className="mr-2 size-4" />
                    {t("share.copyLink")}
                  </>
                )}
              </Button>
              {expiration && (
                <p className="text-xs text-muted-foreground">
                  {t("share.expiresAt", { time: expiration })}
                </p>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
