import { writeClipboardText } from "@/lib/clipboard"
import { useLayoutEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link, useSearchParams } from "react-router-dom"
import {
  ArrowLeft,
  ArrowRight,
  ChevronRight,
  Copy,
  ExternalLink,
  Info,
  Package,
  RefreshCw,
} from "lucide-react"

import { AppLogo } from "@/components/layout/AppLogo"
import { useUser } from "@/contexts/UserContext"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import {
  compareBuilds,
  frontendBuildInfo,
  installedRelease,
  versionReport,
  type BuildInfo,
} from "@/features/version-updates/versionInfo"
import {
  isNewerInInstalledChannel,
  releaseChannel,
  selectUpdate,
  type ReleaseInfo,
} from "@/features/version-updates/releaseInfo"
import { ReleaseHistory, type HistoryChannel } from "./ReleaseHistory"
import { hasUpgradeAssets } from "./upgradeAssets"
import { UpgradeGuide } from "./UpgradeGuide"
import { useReleaseUpdates } from "@/features/version-updates/useReleaseUpdates"
import { useVersionObservation } from "@/features/version-updates/useVersionObservation"

function BuildDetails({ info }: { info: BuildInfo }) {
  const { t } = useTranslation()
  const values = [
    ["productVersion", info.product_version],
    ["componentVersion", info.component_version],
    ["channel", info.target_channel === "unknown" ? null : info.target_channel],
    ["source", info.source_sha],
    ["buildId", info.build_id],
    ["builtAt", info.built_at],
    [
      "worktree",
      info.dirty === null
        ? null
        : t(info.dirty ? "about.dirty" : "about.clean"),
    ],
  ]
  return (
    <dl className="space-y-3">
      {values.map(([field, value]) => (
        <div
          key={field}
          className="grid gap-1 sm:grid-cols-[8rem_1fr] sm:gap-4"
        >
          <dt className="text-muted-foreground">
            {t(`about.fields.${field}`)}
          </dt>
          <dd className="min-w-0 font-mono text-xs leading-5 break-all">
            {value ?? t("about.unknown")}
          </dd>
        </div>
      ))}
    </dl>
  )
}

export default function AboutPage() {
  const { t, i18n } = useTranslation()
  const [params] = useSearchParams()
  const { user, loading: userLoading, refreshUser } = useUser()
  const hasAccount = Boolean(user?.user_uuid)
  const [frontend] = useState(frontendBuildInfo)
  const { backend, refreshBackend } = useVersionObservation()
  const enabled =
    backend.status === "ready"
      ? backend.observation.update_check_enabled !== false
      : undefined
  const { release, auto, setAuto, check } = useReleaseUpdates({ enabled })
  const comparison = compareBuilds(frontend, backend)
  const installed = installedRelease(backend)
  const { status: suggestedStatus, target } = selectUpdate(installed, release)
  const identityWarning =
    installed &&
    (comparison === "mixed" ||
      comparison === "dirty" ||
      comparison === "unknown")
      ? t(`about.identityWarning.${comparison}`)
      : undefined
  const status =
    suggestedStatus === "current" && identityWarning
      ? "manifestCurrent"
      : suggestedStatus
  const upgrade = status === "update" || status === "graduated" ? target : null
  const guideRef = useRef<HTMLDetailsElement | null>(null)
  // A saved catalog may identify a useful guide without confirming today's update status.
  const cachedGuide =
    ["idle", "disabled", "unavailable"].includes(release.status) &&
    release.releases?.length
      ? selectUpdate(installed, { ...release, status: "available" }).target
      : null
  const guide = upgrade ?? cachedGuide
  function openGuide() {
    const details = guideRef.current
    if (!details) return
    details.open = true
    details.querySelector("summary")?.focus({ preventScroll: true })
    details.scrollIntoView?.({ block: "start" })
  }
  const history = release.releases ?? []
  const records =
    release.latest &&
    !history.some((r) => r.version === release.latest?.version)
      ? [...history, release.latest].sort(
          (a, b) => Date.parse(b.published_at) - Date.parse(a.published_at)
        )
      : history
  const installedRecord = records.find(
    (r) => r.version === installed?.product_version
  )
  const linkedRecord = records.find((r) => r.version === params.get("release"))
  const defaultChannel =
    installed && installed.channel !== "dev" ? installed.channel : "all"
  const [filter, setFilter] = useState<HistoryChannel | null>(null)
  const channel =
    filter ?? (linkedRecord ? releaseChannel(linkedRecord) : defaultChannel)
  const [selection, setSelection] = useState<string | null>(null)
  const candidates = records.filter(
    (r) => channel === "all" || releaseChannel(r) === channel
  )
  const selected =
    candidates.find(
      (r) => r.version === (selection ?? linkedRecord?.version)
    ) ?? candidates[0]
  const notesRef = useRef<HTMLElement | null>(null)
  const [focusRequest, requestFocus] = useState(0)
  const locale = i18n.resolvedLanguage || i18n.language
  const checkDisabled = enabled === false || release.status === "disabled"
  const autoActive = hasAccount && !checkDisabled && auto
  const preferenceHint = checkDisabled
    ? "about.autoDisabled"
    : !hasAccount
      ? userLoading
        ? "about.profileLoading"
        : "about.profileUnavailable"
      : auto
        ? "about.autoOn"
        : "about.autoOff"
  const [copyState, setCopyState] = useState<
    "idle" | "copying" | "copied" | "failed"
  >("idle")

  function showNotes(item: ReleaseInfo, focus: boolean) {
    if (channel !== "all") setFilter(releaseChannel(item))
    setSelection(item.version)
    if (focus) requestFocus((value) => value + 1)
  }

  useLayoutEffect(() => {
    if (!focusRequest) return
    const panel = notesRef.current
    panel?.focus({ preventScroll: true })
    panel?.scrollIntoView?.({
      block: "nearest",
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "instant"
        : "smooth",
    })
  }, [focusRequest])
  async function copyReport() {
    setCopyState("copying")
    try {
      await writeClipboardText(versionReport(frontend, backend))
      setCopyState("copied")
    } catch {
      setCopyState("failed")
    }
  }

  return (
    <div className="min-h-svh bg-background text-foreground">
      <header className="flex h-14 items-center justify-between gap-3 border-b px-4 sm:h-[3.875rem] sm:px-9">
        <AppLogo
          aria-label="AI Vision"
          className="inline-flex shrink-0 items-center rounded-md focus-visible:ring-2 focus-visible:ring-ring"
        />
        <Button asChild variant="ghost" size="sm">
          <Link to="/">
            <ArrowLeft aria-hidden="true" />
            {t("about.back")}
          </Link>
        </Button>
      </header>
      <main className="px-4 py-6 sm:px-8 sm:py-9">
        <div className="mx-auto max-w-[66.5rem] space-y-6 sm:space-y-7">
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
            {t("about.title")}
          </h1>
          <div className="grid overflow-hidden rounded-xl border md:grid-cols-[minmax(0,1.62fr)_minmax(15.75rem,1fr)]">
            <section
              aria-label={t("about.currentVersion")}
              className="min-w-0 space-y-3 p-5 sm:p-6"
            >
              <h2 className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
                <Package aria-hidden="true" className="size-4" />
                {t("about.currentVersion")}
              </h2>
              <div className="flex flex-wrap items-center gap-2.5">
                <p className="min-w-0 font-mono text-xl font-semibold tracking-tighter [overflow-wrap:anywhere] sm:text-3xl">
                  {installed?.product_version ?? t("about.unknown")}
                </p>
                {installed && (
                  <Badge
                    variant="outline"
                    className={cn(
                      "rounded-md px-2 font-mono text-[11px]",
                      installed.channel === "stable"
                        ? "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300"
                        : "border-violet-200 bg-violet-50 text-violet-800 dark:border-violet-900 dark:bg-violet-950/40 dark:text-violet-300"
                    )}
                  >
                    {t(`about.channels.${installed.channel}`)}
                  </Badge>
                )}
              </div>
              {installedRecord && (
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <time dateTime={installedRecord.published_at}>
                    {t("about.publishedOn", {
                      date: new Date(
                        installedRecord.published_at
                      ).toLocaleDateString(locale),
                    })}
                  </time>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 text-primary hover:underline"
                    onClick={() => showNotes(installedRecord, true)}
                  >
                    {t("about.installedNotes")}
                    <ChevronRight aria-hidden="true" className="size-3.5" />
                  </button>
                </div>
              )}
              {installed &&
                !installedRecord &&
                release.status === "available" && (
                  <p className="text-xs text-muted-foreground">
                    {t("about.installedNotesMissing")}
                  </p>
                )}
              {backend.status !== "loading" && !installed && (
                <p className="text-xs text-muted-foreground">
                  {t("about.installedUnknown")}{" "}
                  <a
                    href="https://github.com/antgroup/ai-vision/blob/develop/docs/version-info.md#verify-a-release-or-daily-deployment"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-primary hover:underline"
                  >
                    {t("about.manifestHelp")}
                    <ExternalLink aria-hidden="true" className="size-3" />
                  </a>
                </p>
              )}
              {identityWarning && (
                <p
                  role="note"
                  className="text-sm text-amber-700 dark:text-amber-400"
                >
                  {identityWarning}
                </p>
              )}
              <section
                aria-label={t("about.updateLabel")}
                aria-live="polite"
                className={cn(
                  "flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-md bg-muted px-3 py-2 text-sm",
                  upgrade &&
                    "bg-violet-50 text-violet-900 dark:bg-violet-950/45 dark:text-violet-200",
                  status === "unavailable" &&
                    "bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300"
                )}
              >
                <Info aria-hidden="true" className="size-4 shrink-0" />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {t(`about.updates.${status}`, {
                    version: target?.version,
                    installed: installed?.product_version,
                    channel: installed
                      ? t(`about.channels.${installed.channel}`)
                      : "",
                  })}
                </span>
                {upgrade && (
                  <button
                    type="button"
                    className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-violet-700 hover:underline sm:ml-auto dark:text-violet-300"
                    onClick={() => showNotes(upgrade, true)}
                  >
                    {t("about.updateNotes")}
                    <ArrowRight aria-hidden="true" className="size-3.5" />
                  </button>
                )}
              </section>
            </section>
            <section className="space-y-3 border-t bg-muted/35 p-5 sm:p-6 md:border-t-0 md:border-l">
              <div className="flex items-center justify-between gap-3">
                <h2 id="auto-update-label" className="text-sm font-semibold">
                  {t("about.autoCheck")}
                </h2>
                <button
                  type="button"
                  role="switch"
                  aria-checked={autoActive}
                  aria-labelledby="auto-update-label"
                  aria-describedby="auto-update-hint"
                  disabled={checkDisabled || !hasAccount}
                  onClick={() => setAuto(!auto)}
                  className="inline-flex h-5 w-9 shrink-0 items-center rounded-full bg-muted-foreground/50 transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 aria-checked:bg-primary"
                >
                  <span
                    className={cn(
                      "size-4 translate-x-0.5 rounded-full bg-background shadow-sm transition-transform",
                      autoActive && "translate-x-[1.125rem]"
                    )}
                  />
                </button>
              </div>
              <p
                id="auto-update-hint"
                className="text-xs text-muted-foreground"
              >
                {t(preferenceHint)}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={
                    enabled === false ||
                    (!hasAccount && userLoading) ||
                    backend.status === "loading" ||
                    release.status === "loading"
                  }
                  onClick={hasAccount ? check : refreshUser}
                >
                  <RefreshCw
                    aria-hidden="true"
                    className={
                      release.status === "loading" ? "animate-spin" : ""
                    }
                  />
                  {t(
                    !hasAccount && !userLoading && !checkDisabled
                      ? "about.retryProfile"
                      : "about.checkUpdates"
                  )}
                </Button>
                {release.checked_at && (
                  <time
                    dateTime={release.checked_at}
                    className="text-xs text-muted-foreground"
                  >
                    {t("about.lastCheck", {
                      time: new Date(release.checked_at).toLocaleString(
                        locale,
                        {
                          dateStyle: "short",
                          timeStyle: "short",
                        }
                      ),
                    })}
                  </time>
                )}
              </div>
            </section>
          </div>
          {guide && (
            <UpgradeGuide
              key={guide.version}
              release={guide}
              detailsRef={guideRef}
              cached={Boolean(cachedGuide)}
              identityWarning={identityWarning}
            />
          )}
          <ReleaseHistory
            releases={records}
            releaseState={release}
            channel={channel}
            onChannelChange={setFilter}
            selected={selected}
            installedVersion={installed?.product_version}
            openGuide={
              guide && selected?.version === guide.version
                ? openGuide
                : undefined
            }
            selectedGuide={
              selected &&
              selected.version !== guide?.version &&
              Boolean(selection || linkedRecord) &&
              isNewerInInstalledChannel(installed, selected) &&
              hasUpgradeAssets(selected) ? (
                <UpgradeGuide
                  key={selected.version}
                  release={selected}
                  cached={release.status !== "available"}
                  identityWarning={identityWarning}
                />
              ) : undefined
            }
            onSelect={showNotes}
            notesRef={notesRef}
          />

          <details className="group border-t pt-5 text-sm">
            <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
              {t("about.diagnostics")}
            </summary>
            <div className="space-y-6 pt-5">
              <section
                aria-label={t("about.comparisonLabel")}
                className="text-muted-foreground"
              >
                {t(`about.comparison.${comparison}`)}
              </section>
              <div className="space-y-6">
                <section
                  aria-label={t("about.frontendTitle")}
                  className="space-y-4"
                >
                  <h3 className="font-medium">{t("about.frontendTitle")}</h3>
                  <BuildDetails info={frontend} />
                </section>
                <section
                  aria-label={t("about.backendTitle")}
                  className="space-y-4 border-t pt-5"
                  aria-busy={backend.status === "loading"}
                >
                  <h3 className="font-medium">{t("about.backendTitle")}</h3>
                  {backend.status === "ready" ? (
                    <>
                      <BuildDetails info={backend.observation.backend} />
                      <p className="text-xs text-muted-foreground">
                        {t("about.observedAt")}:{" "}
                        <time dateTime={backend.observation.observed_at}>
                          {backend.observation.observed_at}
                        </time>
                      </p>
                    </>
                  ) : (
                    <p className="text-muted-foreground">
                      {t(
                        backend.status === "loading"
                          ? "about.loading"
                          : "about.unavailable"
                      )}
                    </p>
                  )}
                </section>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={backend.status === "loading"}
                  onClick={() => {
                    setCopyState("idle")
                    refreshBackend()
                  }}
                >
                  <RefreshCw aria-hidden="true" />
                  {t("about.refresh")}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={copyState === "copying"}
                  onClick={() => void copyReport()}
                >
                  <Copy aria-hidden="true" />
                  {t("about.copy")}
                </Button>
              </div>
              <p
                role="status"
                aria-live="polite"
                className="text-xs text-muted-foreground"
              >
                {copyState === "copied"
                  ? t("about.copied")
                  : copyState === "failed"
                    ? t("about.copyFailed")
                    : ""}
              </p>
            </div>
          </details>
        </div>
      </main>
    </div>
  )
}
