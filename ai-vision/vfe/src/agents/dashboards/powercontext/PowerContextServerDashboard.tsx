import { useMemo } from "react"
import { useQuery } from "@tanstack/react-query"
import { ArrowRight, Database, Loader2, RefreshCw } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router-dom"

import type { DashboardContext } from "@/agents/types"
import { buildAgentScopedUrl } from "@/agents/lib/agentDashboardRoute"
import { formatMs, formatPercent } from "@/components/labs/shared/labsFormat"
import { Button } from "@/components/ui/button"
import { MemoryOverview } from "@/labs/memory/MemoryOverview"
import { listMemoryObservations } from "@/labs/memory/memoryApi"
import { getPresetTimeWindow } from "@/lib/timeFilter"

/**
 * Service view for the dedicated PowerContext Server identity.
 *
 * The identity exists so the Server can export with its own OTLP credential.
 * It does not produce Agent turns, so the regular Agent dashboard would be
 * empty. Reuse the existing Memory aggregation instead and keep the detailed
 * call list on the Memory page.
 */
export function PowerContextServerDashboard({
  agentProduct,
  agentUuid,
  spaceId,
  timeRange,
  refreshTick,
}: DashboardContext) {
  const { t } = useTranslation()
  const window = useMemo(() => {
    if (timeRange.type === "absolute") {
      return {
        from: new Date(timeRange.from).toISOString(),
        to: new Date(timeRange.to).toISOString(),
      }
    }
    const preset = getPresetTimeWindow(timeRange.range)
    return { from: preset.from, to: preset.to }
    // A refresh must freeze a new window for relative ranges.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeRange, refreshTick])

  const query = useQuery({
    queryKey: [
      "powercontext-server",
      "memory",
      spaceId,
      agentProduct,
      agentUuid ?? "",
      window.from,
      window.to,
      refreshTick,
    ],
    queryFn: ({ signal }) =>
      listMemoryObservations(
        {
          spaceId,
          agentProduct,
          agentUuid: agentUuid ?? undefined,
          timeRange: "24h",
          from: window.from,
          to: window.to,
        },
        signal
      ),
    enabled: !!spaceId && !!agentProduct,
    retry: false,
  })

  const memoryHref = buildAgentScopedUrl(
    "/labs/memory",
    agentProduct,
    "",
    agentUuid
  )
  const traceHref = buildAgentScopedUrl("/trace", agentProduct, "", agentUuid)
  const data = query.data

  return (
    <div className="flex min-w-0 flex-col gap-4 px-4 pb-6">
      <section className="flex flex-wrap items-start justify-between gap-4 rounded-xl border border-border bg-card p-4">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40 text-muted-foreground">
            <Database className="size-4" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <h2 className="text-sm font-medium text-foreground">
              {t("metrics.powerContextServer.title")}
            </h2>
            <p className="mt-1 max-w-3xl text-xs leading-5 text-muted-foreground">
              {t("metrics.powerContextServer.description")}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild variant="outline" size="sm">
            <Link to={traceHref}>
              {t("metrics.powerContextServer.openTrace")}
            </Link>
          </Button>
          <Button asChild size="sm">
            <Link to={memoryHref}>
              {t("metrics.powerContextServer.openMemory")}
              <ArrowRight className="ml-1.5 size-3.5" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </section>

      {query.isLoading ? (
        <div className="flex items-center justify-center rounded-xl border border-border bg-card py-16 text-sm text-muted-foreground">
          <Loader2 className="mr-2 size-4 animate-spin" aria-hidden="true" />
          {t("common.loading")}
        </div>
      ) : query.isError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--color-border-error)] bg-[var(--color-bg-error)] p-4 text-sm text-[var(--color-error)]"
        >
          <span>{t("metrics.powerContextServer.error")}</span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void query.refetch()}
          >
            <RefreshCw className="mr-1.5 size-3.5" aria-hidden="true" />
            {t("metrics.powerContextServer.retry")}
          </Button>
        </div>
      ) : data ? (
        <>
          <MemoryOverview overview={data.overview} servers={data.servers} />
          {data.overview.calls === 0 ? (
            <div
              role="status"
              className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground"
            >
              <p className="font-medium text-foreground">
                {t("metrics.powerContextServer.empty")}
              </p>
              <p className="mt-1 text-xs leading-5">
                {t("metrics.powerContextServer.emptyHelp")}
              </p>
            </div>
          ) : (
            <section className="space-y-3">
              <h3 className="text-sm font-medium text-foreground">
                {t("metrics.powerContextServer.servers")}
              </h3>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))] gap-3">
                {data.servers.map((server) => (
                  <div
                    key={server.serverId}
                    className="rounded-xl border border-border bg-card p-4"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="truncate text-sm font-medium text-foreground">
                        {server.serverId}
                      </h4>
                      <span
                        className={
                          server.errors > 0
                            ? "text-xs text-[var(--color-error)]"
                            : "text-xs text-[var(--color-success)]"
                        }
                      >
                        {t("metrics.powerContextServer.serverCalls", {
                          calls: server.calls,
                          errors: server.errors,
                        })}
                      </span>
                    </div>
                    <dl className="mt-3 grid grid-cols-2 gap-3 text-xs">
                      <div>
                        <dt className="text-muted-foreground">
                          {t("labs.memory.overview.hitRate")}
                        </dt>
                        <dd className="mt-1 font-medium text-foreground">
                          {formatPercent(server.searchHitRate)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">
                          {t("labs.common.percentile.p95")}
                        </dt>
                        <dd className="mt-1 font-medium text-foreground">
                          {server.calls > 0 ? formatMs(server.p95Ms) : "—"}
                        </dd>
                      </div>
                    </dl>
                  </div>
                ))}
              </div>
            </section>
          )}
        </>
      ) : null}
    </div>
  )
}
