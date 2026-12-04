import { Fragment, type ReactNode, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { CalendarDays, ExternalLink, FileText, Tag } from "lucide-react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"

import { useIsMobile } from "@/hooks/use-mobile"
import { cn } from "@/lib/utils"
import {
  releaseChannel,
  RELEASES_URL,
  type ReleaseInfo,
  type ReleaseState,
} from "@/features/version-updates/releaseInfo"

function bareReleaseLink(href: string | undefined, children: ReactNode) {
  if (!href || children !== href) return children
  const repo = "https://github.com/antgroup/ai-vision/"
  if (!href.startsWith(repo)) return children
  const path = href.slice(repo.length)
  const pull = /^pull\/([1-9]\d*)\/?$/.exec(path)
  if (pull) return "#" + pull[1]
  const range = /^compare\/([^/?#]+)\.\.\.([^/?#]+)$/.exec(path)
  return range ? range[1] + " → " + range[2] : children
}

export type HistoryChannel = "all" | "stable" | "rc" | "daily"

type Props = {
  releases: ReleaseInfo[]
  releaseState: ReleaseState
  channel: HistoryChannel
  onChannelChange: (value: HistoryChannel) => void
  selected?: ReleaseInfo
  installedVersion?: string
  selectedGuide?: ReactNode
  openGuide?: () => void
  onSelect: (release: ReleaseInfo, focus: boolean) => void
  notesRef: RefObject<HTMLElement | null>
}

export function ReleaseHistory({
  releases,
  releaseState,
  channel,
  onChannelChange,
  selected,
  installedVersion,
  openGuide,
  selectedGuide,
  onSelect,
  notesRef,
}: Props) {
  const { t, i18n } = useTranslation()
  const mobile = useIsMobile()
  const locale = i18n.resolvedLanguage || i18n.language
  const date = (record: ReleaseInfo) =>
    new Date(record.published_at).toLocaleDateString(locale)
  const filtered = releases.filter(
    (r) => channel === "all" || releaseChannel(r) === channel
  )
  const cached =
    releases.length > 0 &&
    ["idle", "unavailable", "disabled"].includes(releaseState.status)
  const emptyMessage = () => {
    if (releaseState.status === "loading") return t("about.historyLoading")
    if (releaseState.status === "idle" && releases.length === 0)
      return t("about.historyUnchecked")
    if (
      (releaseState.status === "unavailable" ||
        releaseState.status === "disabled") &&
      releases.length === 0
    )
      return t("about.historyUnavailable")
    if (cached || releaseState.truncated) return t("about.historyNotListed")
    if (
      releaseState.status === "available" &&
      !releaseState.releases &&
      releaseState.latest
    )
      return t("about.historyLegacy")
    if (channel === "all") return t("about.historyEmpty")
    return t("about.channelEmpty", { channel: t(`about.channels.${channel}`) })
  }
  const notes = selected && (
    <article
      key={selected.version}
      ref={notesRef}
      tabIndex={mobile ? -1 : 0}
      aria-label={t("about.releaseNotes")}
      className="min-w-0 scroll-mt-4 space-y-4 rounded-md border bg-background p-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset md:max-h-[min(68svh,44rem)] md:overflow-y-auto md:rounded-none md:border-0 md:px-7 md:py-6 md:[scrollbar-gutter:stable] md:[&::-webkit-scrollbar]:w-2 md:[&::-webkit-scrollbar-thumb]:rounded-full md:[&::-webkit-scrollbar-thumb]:bg-muted-foreground/45"
    >
      <header className="space-y-1.5">
        <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <FileText aria-hidden="true" className="size-3.5" />
          {t("about.channelNotes", {
            channel: t(`about.channels.${releaseChannel(selected)}`),
          })}
        </p>
        <h3 className="sr-only font-mono text-xl font-semibold tracking-tight [overflow-wrap:anywhere] md:not-sr-only">
          {selected.version}
        </h3>
        <p className="hidden items-center gap-1.5 text-xs text-muted-foreground md:flex">
          <CalendarDays aria-hidden="true" className="size-3.5" />
          <time dateTime={selected.published_at}>{date(selected)}</time>
        </p>
      </header>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
        {openGuide ? (
          <button
            type="button"
            onClick={openGuide}
            className="inline-flex items-center gap-1 font-medium text-violet-700 hover:underline dark:text-violet-300"
          >
            <FileText aria-hidden="true" className="size-3.5" />
            {t("about.openGuide")}
          </button>
        ) : (
          <a
            href={`https://github.com/antgroup/ai-vision/blob/${selected.tag_name}/docs/deployment/README.md`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
          >
            {t("about.versionDeployment")}
            <ExternalLink aria-hidden="true" className="size-3.5" />
          </a>
        )}
        <a
          href={selected.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-sm text-primary underline-offset-4 hover:underline"
        >
          {t("about.fullNotes")}
          <ExternalLink aria-hidden="true" className="size-3.5" />
        </a>
      </div>
      {selectedGuide}
      {selected.body_truncated && (
        <p className="text-xs text-muted-foreground">
          {t("about.notesPreview")}
        </p>
      )}
      <div className="prose prose-sm dark:prose-invert prose-headings:font-medium prose-a:text-primary max-w-full min-w-0 text-sm leading-relaxed [overflow-wrap:anywhere] whitespace-normal [&_:not(pre)>code]:whitespace-normal [&_a]:[overflow-wrap:anywhere] [&_li]:min-w-0">
        {selected.body.trim() ? (
          <ReactMarkdown
            skipHtml
            disallowedElements={["img"]}
            remarkPlugins={[remarkGfm]}
            components={{
              a: ({ href, title, children }) => (
                <a
                  href={href}
                  title={title}
                  target="_blank"
                  rel="noreferrer"
                  className="underline-offset-2"
                >
                  {bareReleaseLink(href, children)}
                </a>
              ),
              pre: ({ children }) => (
                <pre
                  className="max-w-full overflow-x-auto overscroll-x-contain"
                  tabIndex={0}
                >
                  {children}
                </pre>
              ),
              table: ({ children }) => (
                <div
                  className="max-w-full overflow-x-auto overscroll-x-contain"
                  tabIndex={0}
                >
                  <table className="[&_td]:min-w-[6ch] [&_th]:min-w-[6ch]">
                    {children}
                  </table>
                </div>
              ),
            }}
          >
            {selected.body}
          </ReactMarkdown>
        ) : (
          <p className="text-muted-foreground">{t("about.noNotes")}</p>
        )}
      </div>
    </article>
  )
  return (
    <section aria-labelledby="release-history-title" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2
          id="release-history-title"
          className="text-xl font-semibold tracking-tight"
        >
          {t("about.historyTitle")}
        </h2>
        <a
          href={RELEASES_URL}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:underline"
        >
          GitHub Releases{" "}
          <ExternalLink aria-hidden="true" className="size-3.5" />
        </a>
      </div>
      <div className="overflow-hidden rounded-xl border">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b px-3 py-2.5 sm:px-4">
          <div
            role="group"
            aria-label={t("about.filterChannels")}
            className="flex flex-wrap gap-0.5"
          >
            {(["all", "stable", "rc", "daily"] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={channel === value}
                onClick={() => onChannelChange(value)}
                className="rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-foreground aria-pressed:text-background"
              >
                {t(`about.channels.${value}`)}
              </button>
            ))}
          </div>
          {(channel === "all" || channel === "daily") && (
            <p className="text-xs text-muted-foreground">
              {t("about.dailyRetention")}
            </p>
          )}
        </div>
        {cached && (
          <p className="border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
            {t("about.cachedHistory")}
          </p>
        )}
        {(releaseState.truncated ||
          (filtered.length > 0 &&
            releaseState.status === "available" &&
            !releaseState.releases)) && (
          <p className="border-b px-4 py-2 text-xs text-muted-foreground">
            {t(
              releaseState.truncated
                ? "about.truncatedHistory"
                : "about.historyLegacy"
            )}
          </p>
        )}
        {filtered.length ? (
          <div className="md:grid md:grid-cols-[minmax(14rem,0.94fr)_minmax(0,1.7fr)]">
            <div
              role="group"
              aria-label={t("about.versionList")}
              className="min-w-0 space-y-0.5 bg-muted/25 p-1.5 md:max-h-[min(68svh,44rem)] md:overflow-y-auto md:border-r md:p-2"
            >
              {filtered.map((item) => {
                const active = selected?.version === item.version
                return (
                  <Fragment key={item.version}>
                    <button
                      type="button"
                      aria-pressed={active}
                      onClick={() => onSelect(item, mobile)}
                      className={cn(
                        "relative block w-full rounded-md border border-transparent px-3 py-2 text-start hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset md:px-4 md:py-2.5",
                        active &&
                          "border-violet-200/70 bg-violet-100/70 text-violet-900 before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-r before:bg-violet-500 hover:bg-violet-100/80 dark:border-violet-900 dark:bg-violet-950/45 dark:text-violet-200"
                      )}
                    >
                      <span className="block font-mono text-sm font-semibold tracking-tight [overflow-wrap:anywhere]">
                        {item.version}
                      </span>
                      <span className="mt-1 flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
                        <time dateTime={item.published_at}>{date(item)}</time>
                        {channel === "all" && (
                          <span>
                            {t(`about.channels.${releaseChannel(item)}`)}
                          </span>
                        )}
                        {item.version === installedVersion && (
                          <span className="font-medium text-foreground">
                            {t("about.installedTag")}
                          </span>
                        )}
                      </span>
                    </button>
                    {mobile && active && notes}
                  </Fragment>
                )
              })}
            </div>
            {!mobile && notes}
          </div>
        ) : (
          <p className="flex min-h-36 items-center justify-center gap-2 px-5 py-8 text-center text-sm text-muted-foreground">
            <Tag aria-hidden="true" className="size-4 shrink-0" />
            {emptyMessage()}
          </p>
        )}
      </div>
    </section>
  )
}
