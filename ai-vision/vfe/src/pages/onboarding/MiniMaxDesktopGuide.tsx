import { useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { Check, Copy, Download, Loader2 } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { writeClipboardText } from "@/lib/clipboard"

export interface MiniMaxDesktopGrant {
  base_url: string
  space_id: string
  agent_uuid: string
  installation_token: string
}

function Step({ title, children }: { title: string; children: ReactNode }) {
  return (
    <li className="ps-2 marker:font-semibold marker:text-muted-foreground">
      <h3 className="font-semibold text-foreground">{title}</h3>
      <div className="mt-1.5 space-y-2 text-muted-foreground">{children}</div>
    </li>
  )
}

export function MiniMaxDesktopGuide({
  download,
  grant,
  expiresAt,
  spaceName,
  canManage,
  pending,
  onGenerate,
  unavailableFields,
  onUseTerminal,
}: {
  download: { url: string; sha256: string }
  grant?: MiniMaxDesktopGrant
  expiresAt?: string
  spaceName: string
  canManage: boolean
  pending: boolean
  onGenerate: () => void
  unavailableFields?: string[]
  onUseTerminal: () => void
}) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    if (!grant) return
    try {
      await writeClipboardText(JSON.stringify(grant))
      setCopied(true)
    } catch {
      toast.error(t("common.copyFailed"))
    }
  }
  const validDownload =
    /^\/api\/public\/onboarding\/plugins\/minimax-code\/[\w.-]+\/aivision-minimax-[\w.-]+\.zip$/.test(
      download.url
    )
  let authorizationNotice: ReactNode
  if (unavailableFields) {
    const settings = [
      {
        field: "base_url",
        label: "publicAddress",
        setting: "AIVISION_PUBLIC_BASE_URL",
      },
      {
        field: "endpoint",
        label: "ingestAddress",
        setting: "AIVISION_OTLP_INGEST_ENDPOINT",
      },
    ].filter(({ field }) => unavailableFields.includes(field))
    authorizationNotice = (
      <section className="space-y-3 rounded-lg border bg-muted/25 p-4 text-sm">
        <h4 className="font-semibold text-foreground">
          {t("agentAccess.minimaxDesktop.unavailable")}
        </h4>
        <p className="leading-relaxed text-muted-foreground">
          {t(
            settings.length
              ? "agentAccess.minimaxDesktop.configureHttps"
              : "agentAccess.minimaxDesktop.unverified"
          )}
        </p>
        {settings.length > 0 && (
          <dl className="space-y-2">
            {settings.map(({ field, label, setting }) => (
              <div key={field}>
                <dt>{t(`agentAccess.minimaxDesktop.${label}`)}</dt>
                <dd className="font-mono text-xs break-all text-muted-foreground">
                  {setting}
                </dd>
              </div>
            ))}
          </dl>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onUseTerminal}
        >
          {t("agentAccess.minimaxDesktop.useTerminal")}
        </Button>
      </section>
    )
  }
  return (
    <ol className="list-decimal space-y-5 ps-6 text-sm leading-relaxed">
      <Step title={t("agentAccess.minimaxDesktop.installTitle")}>
        <p>{t("agentAccess.minimaxDesktop.install")}</p>
        {validDownload && (
          <Button asChild variant="outline" size="sm">
            <a href={download.url} download>
              <Download />
              {t("agentAccess.minimaxDesktop.download")}
            </a>
          </Button>
        )}
        <details className="text-xs">
          <summary className="w-fit cursor-pointer rounded focus-visible:outline-ring">
            {t("agentAccess.minimaxDesktop.packageDetails")}
          </summary>
          <div className="mt-2 space-y-1.5 rounded-md bg-muted p-3">
            <p>{t("agentAccess.minimaxDesktop.requirements")}</p>
            <p>
              <code>aivision-minimax/</code> +{" "}
              <code>aivision-minimax-desktop/</code>
            </p>
            <p className="break-all">
              SHA-256 <code>{download.sha256}</code>
            </p>
          </div>
        </details>
      </Step>
      <Step title={t("agentAccess.minimaxDesktop.openTitle")}>
        <p>{t("agentAccess.minimaxDesktop.open")}</p>
        <p
          className="rounded-md border-s-2 border-primary/50 bg-muted/60 px-3 py-2 font-medium text-foreground"
          dir="ltr"
        >
          Mini App › Installed › Ant AI Vision for MiniMax Code (Beta) › Use
        </p>
        <p>{t("agentAccess.minimaxDesktop.reuseBinding")}</p>
        <p className="text-xs">{t("agentAccess.minimaxDesktop.spaceKey")}</p>
      </Step>
      <Step
        title={t("agentAccess.minimaxDesktop.bindTitle", { space: spaceName })}
      >
        {authorizationNotice || (
          <>
            <p>{t("agentAccess.minimaxDesktop.bind")}</p>
            {canManage ? (
              <div className="flex flex-wrap items-center gap-2">
                {grant && (
                  <Button
                    type="button"
                    size="sm"
                    onClick={copy}
                    disabled={pending}
                  >
                    {copied ? <Check /> : <Copy />}
                    <span aria-live="polite">
                      {t(
                        copied
                          ? "common.copied"
                          : "agentAccess.minimaxDesktop.copy"
                      )}
                    </span>
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant={grant ? "ghost" : "default"}
                  disabled={pending}
                  onClick={onGenerate}
                >
                  {pending && <Loader2 className="animate-spin" />}
                  {t(
                    grant
                      ? "agentAccess.minimaxDesktop.regenerate"
                      : "agentAccess.minimaxDesktop.generate"
                  )}
                </Button>
              </div>
            ) : (
              <p>{t("agentAccess.contactAdmin")}</p>
            )}
            {grant && expiresAt && (
              <p className="text-xs">
                {t("agentAccess.minimaxDesktop.expires", {
                  time: new Date(expiresAt).toLocaleTimeString(),
                })}
              </p>
            )}
          </>
        )}
      </Step>
    </ol>
  )
}
