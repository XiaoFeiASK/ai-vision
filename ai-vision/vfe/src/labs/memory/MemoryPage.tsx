import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { AlertTriangle, Database, FileJson, Loader2, Plug } from "lucide-react"
import { useTranslation } from "react-i18next"
import { useSearchParams } from "react-router-dom"

import { SpaceAgentGuard } from "@/components/error/SpaceAgentGuard"
import { LabsAgentQueryNotice } from "@/components/labs/shared/LabsAgentQueryNotice"
import {
  LabsCatalogueOverview,
  LabsCatalogueResults,
} from "@/components/labs/shared/LabsCatalogueLayout"
import { LabsInventoryCounts } from "@/components/labs/shared/LabsInventoryCounts"
import {
  LabsServerCatalogueToolbar,
  type ServerCatalogueSort,
  type ServerInventoryFilter,
} from "@/components/labs/shared/LabsServerCatalogueToolbar"
import { PageBreadcrumb } from "@/components/layout/PageBreadcrumb"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { DialogContent } from "@/components/dialogs/DialogContent"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { deleteMcpConfig, listMcpConfigs } from "@/labs/mcp/mcpApi"
import { parseMcpDrawerTab } from "@/labs/mcp/mcpDisplay"
import type { McpHealth } from "@/labs/mcp/types"
import { memoryHealth } from "./memoryMcpPresentation"
import { McpConfigImportDialog } from "@/labs/mcp/McpConfigImportDialog"
import { useAgent } from "@/contexts/AgentContext"
import { useSpace } from "@/contexts/SpaceContext"
import { useTimeFilter } from "@/contexts/TimeFilterContext"

import { MemoryIntroBanner } from "./MemoryIntroBanner"
import { MemoryServerDrawer } from "./MemoryActivity"
import { MemoryOverview } from "./MemoryOverview"
import { MemoryServerCard } from "./MemoryServerCard"
import { MemoryServiceSetup } from "./MemoryServiceSetup"
import { createMemoryServiceIdentity } from "./memoryServiceApi"
import { isNativeMemoryUnsupported, listMemoryObservations } from "./memoryApi"
import { declaredMemorySemantics } from "./memoryDisplay"
import type { MemoryServer } from "./types"

type MemoryScope = "agent" | "space"
type ConnectFlow = {
  spaceId: string
  product: string
  token: number
}

export function MemoryPage() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const { currentSpace } = useSpace()
  const canManage = currentSpace?.role === 1
  const canManageServices =
    currentSpace?.role === 1 ||
    currentSpace?.permissions?.includes("agent.manage") === true
  const {
    currentAgent,
    agents = [],
    agentTypes = [],
    refreshAgents,
  } = useAgent()
  const { fromTimestamp, isCustom, timeRange, toTimestamp, refreshTick } =
    useTimeFilter()
  const [keyword, setKeyword] = useState("")
  const [health, setHealth] = useState<McpHealth | "all">("all")
  const [inventory, setInventory] = useState<ServerInventoryFilter>("all")
  const [sort, setSort] = useState<ServerCatalogueSort>("name")
  const [scope, setScope] = useState<MemoryScope>("agent")
  const [importTarget, setImportTarget] = useState<{
    spaceId: string
    serverId?: string
  } | null>(null)
  const [setupSpaceId, setSetupSpaceId] = useState<string | null>(null)
  const [guideTarget, setGuideTarget] = useState<{
    spaceId: string
    product: string
  } | null>(null)
  const [createdIdentities, setCreatedIdentities] = useState<
    Record<string, Record<string, { uuid: string; status?: number }>>
  >({})
  const [connectError, setConnectError] = useState<{
    spaceId: string
    product: string
    message: string
  } | null>(null)
  const connectFlow = useRef<ConnectFlow | null>(null)
  const nextConnectFlow = useRef(0)
  const [searchParams, setSearchParams] = useSearchParams()
  const openServerId = searchParams.get("server")
  const requestedTab = searchParams.get("tab")
  const initialTab =
    requestedTab && requestedTab !== "entries"
      ? parseMcpDrawerTab(requestedTab)
      : undefined
  const openServer = (serverId: string | null) => {
    setSearchParams((current) => {
      const next = new URLSearchParams(current)
      if (serverId) next.set("server", serverId)
      else next.delete("server")
      next.delete("tab")
      return next
    })
  }

  const spaceId = currentSpace?.id ?? ""
  const setupOpen = setupSpaceId === spaceId
  const spaceIdRef = useRef(spaceId)
  useLayoutEffect(() => {
    spaceIdRef.current = spaceId
    connectFlow.current = null
  }, [spaceId])
  const memoryServiceSetups = useMemo(() => {
    return agentTypes
      .filter(
        (agentType) =>
          agentType.capabilities?.service_identity === true &&
          agentType.capabilities?.memory_provider === true
      )
      .map((agentType) => ({
        agentType,
        agent: agents.find(
          (candidate) =>
            candidate.status !== 0 &&
            (candidate.agent_product === agentType.agent_product ||
              candidate.agent_name === agentType.agent_name)
        ),
      }))
      .filter(({ agent }) => canManageServices || !!agent)
  }, [agents, agentTypes, canManageServices])
  const canOpenSetup =
    canManage || (canManageServices && memoryServiceSetups.length > 0)
  const agentProduct =
    scope === "space" ? "" : (currentAgent?.agent_product ?? "")
  const agentUuid = scope === "space" ? undefined : currentAgent?.uuid
  const recordCreatedIdentity = (identity: {
    spaceId: string
    product: string
    uuid: string
    status?: number
  }) => {
    setCreatedIdentities((current) => ({
      ...current,
      [identity.spaceId]: {
        ...current[identity.spaceId],
        [identity.product]: {
          uuid: identity.uuid,
          status: identity.status,
        },
      },
    }))
  }
  const connectService = useMutation({
    mutationFn: ({
      spaceId: targetSpaceId,
      product,
    }: {
      spaceId: string
      product: string
      token: number
    }) => createMemoryServiceIdentity(targetSpaceId, product),
    onSuccess: (created, { spaceId: targetSpaceId, product, token }) => {
      const agentUuid = created.data.agent_uuid
      recordCreatedIdentity({
        spaceId: targetSpaceId,
        product,
        uuid: agentUuid,
        status: created.data.status,
      })
      const activeFlow = connectFlow.current
      if (
        activeFlow?.token === token &&
        activeFlow.spaceId === targetSpaceId &&
        spaceIdRef.current === targetSpaceId
      ) {
        connectFlow.current = null
        setConnectError(null)
        setSetupSpaceId(null)
        setGuideTarget({ spaceId: targetSpaceId, product })
      }
      void Promise.allSettled([
        refreshAgents({ silent: true }),
        queryClient.invalidateQueries({
          queryKey: ["agents", targetSpaceId],
        }),
        queryClient.invalidateQueries({ queryKey: ["agentTypes"] }),
      ])
    },
    onError: (error, { spaceId: targetSpaceId, product, token }) => {
      const activeFlow = connectFlow.current
      if (
        activeFlow?.token !== token ||
        activeFlow.spaceId !== targetSpaceId ||
        spaceIdRef.current !== targetSpaceId
      ) {
        return
      }
      setConnectError({
        spaceId: targetSpaceId,
        product,
        message: error instanceof Error ? error.message : "",
      })
    },
  })
  const params = useMemo(
    () => ({
      spaceId,
      agentProduct,
      agentUuid,
      timeRange,
      from: isCustom ? fromTimestamp : undefined,
      to: isCustom ? toTimestamp : undefined,
    }),
    [
      spaceId,
      agentProduct,
      agentUuid,
      timeRange,
      isCustom,
      fromTimestamp,
      toTimestamp,
    ]
  )

  const canQueryStats =
    !!spaceId && (scope === "space" || !!params.agentProduct)
  const statsQuery = useQuery({
    queryKey: ["labs", "memory", "observations", params],
    queryFn: ({ signal }) => listMemoryObservations(params, signal),
    retry: false,
    enabled: canQueryStats,
  })
  const { data, refetch } = statsQuery
  const memoryCapabilityUnsupported = isNativeMemoryUnsupported(
    statsQuery.error
  )
  const configsQueryKey = ["labs", "mcp", "configs", spaceId]
  const configsQuery = useQuery({
    queryKey: configsQueryKey,
    queryFn: ({ signal }) => listMcpConfigs(spaceId, signal),
    staleTime: 60_000,
    enabled: !!spaceId,
    retry: false,
  })
  const previousTick = useRef(refreshTick)
  useEffect(() => {
    if (previousTick.current === refreshTick) return
    previousTick.current = refreshTick
    void queryClient.invalidateQueries({ queryKey: ["labs", "memory"] })
  }, [refreshTick, queryClient])
  const configs = useMemo(() => configsQuery.data ?? [], [configsQuery.data])
  const configById = useMemo(
    () => new Map(configs.map((config) => [config.serverId, config])),
    [configs]
  )

  const observedServers = useMemo(
    () =>
      (data?.servers ?? []).map((server) => ({
        ...server,
        description:
          server.description ||
          configById.get(server.serverId)?.description ||
          "",
      })),
    [data?.servers, configById]
  )
  const observedIds = useMemo(
    () => new Set(observedServers.map((server) => server.serverId)),
    [observedServers]
  )
  const memoryConfigs = useMemo(() => {
    const declared = declaredMemorySemantics(configs)
    return configs.filter((config) => Object.hasOwn(declared, config.serverId))
  }, [configs])
  // Imported memory servers without calls in the window keep their card so
  // the setup stays visible even before the first trace arrives.
  const importedServers = useMemo<MemoryServer[]>(
    () =>
      memoryConfigs
        .filter((config) => !observedIds.has(config.serverId))
        .map<MemoryServer>((config) => ({
          serverId: config.serverId,
          description: config.description ?? "",
          declared: true,
          sourceAgents: [],
          lastSeen: config.importedAt,
          calls: 0,
          errors: 0,
          durationSamples: 0,
          errorRate: 0,
          p50Ms: null,
          p95Ms: null,
          searchCalls: 0,
          searchResultCalls: 0,
          searchHitCalls: 0,
          searchContentCalls: 0,
          searchDurationSamples: 0,
          searchHitRate: null,
          totalHits: 0,
          entryCount: null,
          entryCountIsPartial: false,
          entrySnapshot: null,
          tools: [],
          recentCalls: [],
          entries: [],
        })),
    [memoryConfigs, observedIds]
  )
  const totalServerCount = observedServers.length + importedServers.length
  const removeConfig = async (serverId: string) => {
    if (!canManage) return
    await deleteMcpConfig(spaceId, serverId)
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: configsQueryKey }),
      queryClient.invalidateQueries({
        queryKey: ["labs", "mcp", "config-tools", spaceId, serverId],
      }),
      canQueryStats ? refetch() : undefined,
    ])
  }
  const servers = useMemo(() => {
    const needle = keyword.trim().toLowerCase()
    return [...observedServers, ...importedServers]
      .filter(
        (server) =>
          (health === "all" || memoryHealth(server, !!data) === health) &&
          (inventory === "all" ||
            (inventory === "observed"
              ? observedIds.has(server.serverId)
              : !observedIds.has(server.serverId))) &&
          (!needle ||
            `${server.serverId} ${server.description}`
              .toLowerCase()
              .includes(needle))
      )
      .sort((a, b) => {
        if (sort === "calls")
          return b.calls - a.calls || a.serverId.localeCompare(b.serverId)
        if (sort === "errors")
          return (
            (b.errorRate ?? -1) - (a.errorRate ?? -1) ||
            a.serverId.localeCompare(b.serverId)
          )
        if (sort === "p95")
          return (
            (b.p95Ms ?? -1) - (a.p95Ms ?? -1) ||
            a.serverId.localeCompare(b.serverId)
          )
        return a.serverId.localeCompare(b.serverId)
      })
  }, [
    observedServers,
    importedServers,
    observedIds,
    keyword,
    health,
    inventory,
    sort,
    data,
  ])
  return (
    <SpaceAgentGuard>
      <div className="flex min-w-0 flex-col gap-4 overflow-hidden px-4 pt-3 pb-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--color-border-labs)] bg-[var(--color-bg-labs-tag)] text-[var(--color-labs)]">
              <Database className="size-4" aria-hidden="true" />
            </span>
            <PageBreadcrumb
              pageTitle={t("nav.labsMemory")}
              agentProduct={agentProduct}
            />
            <MemoryIntroBanner />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <ToggleGroup
              type="single"
              size="sm"
              variant="outline"
              value={scope}
              onValueChange={(value) => {
                if (value) setScope(value as MemoryScope)
              }}
            >
              <ToggleGroupItem value="agent">
                {t("labs.memory.scope.agent")}
              </ToggleGroupItem>
              <ToggleGroupItem value="space">
                {t("labs.memory.scope.space")}
              </ToggleGroupItem>
            </ToggleGroup>
            {canOpenSetup ? (
              <Button
                variant="outline"
                size="sm"
                className="border-[var(--color-border-labs)] text-[var(--color-labs)] hover:bg-[var(--color-bg-labs-tag)] hover:text-[var(--color-labs)] dark:hover:bg-[var(--color-bg-labs-tag)]"
                onClick={() => {
                  setConnectError(null)
                  setSetupSpaceId(spaceId)
                }}
              >
                <Plug className="size-4" />
                {t("labs.memory.setup.open")}
              </Button>
            ) : null}
          </div>
        </div>

        {scope === "agent" ? <LabsAgentQueryNotice /> : null}
        {canQueryStats ? (
          <LabsCatalogueOverview loading={statsQuery.isLoading}>
            {data ? (
              <MemoryOverview
                overview={data.overview}
                servers={observedServers}
              />
            ) : null}
          </LabsCatalogueOverview>
        ) : null}
        {scope === "space" && data?.evidence?.datasource ? (
          <p
            data-testid="memory-space-datasource"
            className="text-xs leading-5 text-muted-foreground"
          >
            {t("labs.memory.scope.spaceDatasource", {
              source:
                data.evidence.datasource.sourceSystem === "signoz"
                  ? "SigNoz"
                  : data.evidence.datasource.sourceSystem === "langfuse"
                    ? "Langfuse"
                    : data.evidence.datasource.sourceSystem,
              agent: data.evidence.datasource.agentProduct
                ? ` · ${data.evidence.datasource.agentProduct}`
                : "",
            })}
          </p>
        ) : null}
        {memoryServiceSetups.length > 0 ? (
          <section
            data-testid="memory-service-setups"
            className="flex flex-col gap-2"
          >
            <h2 className="text-sm font-medium text-foreground">
              {t("labs.memory.serviceSetup.sectionTitle")}
            </h2>
            <div className="flex flex-col gap-2">
              {memoryServiceSetups.map(({ agentType, agent }) => (
                <MemoryServiceSetup
                  key={agentType.agent_product}
                  agentType={agentType}
                  agent={agent}
                  agentUuidFallback={
                    createdIdentities[spaceId]?.[agentType.agent_product]?.uuid
                  }
                  onIdentityConfirmed={recordCreatedIdentity}
                  guideOpen={
                    guideTarget?.spaceId === spaceId &&
                    guideTarget.product === agentType.agent_product
                  }
                  onOpenServiceView={() => setScope("agent")}
                  onGuideOpenChange={(open) =>
                    setGuideTarget(
                      open
                        ? { spaceId, product: agentType.agent_product }
                        : null
                    )
                  }
                />
              ))}
            </div>
          </section>
        ) : null}
        <section className="flex flex-col gap-3">
          <LabsServerCatalogueToolbar
            title={t("labs.memory.serverList")}
            counts={
              <LabsInventoryCounts
                observed={data && observedServers.length}
                configured={configsQuery.data && memoryConfigs.length}
              />
            }
            shown={servers.length}
            total={servers.length}
            keyword={keyword}
            health={health}
            inventory={inventory}
            sort={sort}
            onKeywordChange={setKeyword}
            onHealthChange={setHealth}
            onInventoryChange={setInventory}
            onSortChange={setSort}
            onReset={() => {
              setKeyword("")
              setHealth("all")
              setInventory("all")
              setSort("name")
            }}
          />

          <LabsCatalogueResults
            observations={
              canQueryStats
                ? {
                    query: statsQuery,
                    failure: memoryCapabilityUnsupported
                      ? t("labs.memory.scanUnsupported")
                      : t("labs.memory.scanFailed"),
                    retryable: !memoryCapabilityUnsupported,
                  }
                : undefined
            }
            configs={{
              query: configsQuery,
              failure: t("labs.memory.tools.configsFailed"),
            }}
            empty={
              <p>
                {t(
                  totalServerCount
                    ? "labs.memory.list.noServers"
                    : "labs.memory.list.noInventory"
                )}
              </p>
            }
          >
            {servers.length ? (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,_320px),1fr))] gap-3">
                {servers.map((server) => (
                  <MemoryServerCard
                    key={server.serverId}
                    server={server}
                    config={configById.get(server.serverId)}
                    statsAvailable={!!data}
                    configStatus={
                      configsQuery.isError
                        ? "error"
                        : configsQuery.isLoading
                          ? "loading"
                          : "ready"
                    }
                    onOpen={openServer}
                    onImport={
                      canManage
                        ? () =>
                            setImportTarget({
                              spaceId,
                              serverId: server.serverId,
                            })
                        : undefined
                    }
                  />
                ))}
              </div>
            ) : null}
          </LabsCatalogueResults>
        </section>
        {data?.overview.truncated ? (
          <div
            role="status"
            className="flex items-center gap-2 rounded-[12px] border border-[var(--color-border)] bg-[var(--color-bg-warning)] px-3 py-2 text-xs leading-5 text-[var(--color-text-secondary)]"
          >
            <AlertTriangle
              className="size-4 shrink-0 text-[var(--color-warning)]"
              aria-hidden="true"
            />
            {t("labs.mcp.scanTruncated")}
          </div>
        ) : null}
        <MemoryServerDrawer
          window={data?.window}
          config={openServerId ? configById.get(openServerId) : undefined}
          statsAvailable={!!data}
          server={
            [...observedServers, ...importedServers].find(
              (server) => server.serverId === openServerId
            ) ?? null
          }
          onClose={() => openServer(null)}
          onImportConfig={(serverId) => setImportTarget({ spaceId, serverId })}
          onDeleteConfig={removeConfig}
          initialTab={initialTab}
          onTabChange={(tab) =>
            setSearchParams(
              (current) => {
                const next = new URLSearchParams(current)
                next.set("tab", tab)
                return next
              },
              { replace: true }
            )
          }
          callsLimit={data?.limits.recentCalls ?? 200}
        />
        <McpConfigImportDialog
          feature="memory"
          open={canManage && importTarget?.spaceId === spaceId}
          onOpenChange={(open) => {
            if (!open) {
              setImportTarget(null)
            }
          }}
          spaceId={spaceId}
          observedServerIds={[...observedIds]}
          targetServerId={importTarget?.serverId}
        />
        <Dialog
          open={canOpenSetup && setupOpen}
          onOpenChange={(open) => {
            setSetupSpaceId(open ? spaceId : null)
            if (!open) {
              connectFlow.current = null
              setConnectError(null)
            }
          }}
        >
          <DialogContent className="max-w-2xl">
            <DialogHeader>
              <DialogTitle>{t("labs.memory.setup.title")}</DialogTitle>
              <DialogDescription>
                {t("labs.memory.setup.description")}
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-3">
              {canManage ? (
                <div
                  data-testid="memory-setup-import-option"
                  className="flex items-start gap-3 rounded-xl border border-[var(--color-border-labs)] bg-background p-4"
                >
                  <FileJson
                    className="mt-0.5 size-4 shrink-0 text-[var(--color-labs)]"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1">
                    <h3 className="text-sm font-medium text-foreground">
                      {t("labs.memory.setup.importTitle")}
                    </h3>
                    <p className="mt-1 text-xs leading-5 text-muted-foreground">
                      {t("labs.memory.setup.importDescription")}
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setSetupSpaceId(null)
                      setImportTarget({ spaceId })
                    }}
                  >
                    {t("labs.memory.setup.importAction")}
                  </Button>
                </div>
              ) : null}
              {canManageServices ? (
                <div
                  data-testid="memory-setup-service-option"
                  className="flex items-start gap-3 rounded-xl border border-[var(--color-border-labs)] bg-background p-4"
                >
                  <Plug
                    className="mt-0.5 size-4 shrink-0 text-[var(--color-labs)]"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1">
                    <h3 className="text-sm font-medium text-foreground">
                      {t("labs.memory.setup.serviceTitle")}
                    </h3>
                    <p className="mt-1 text-xs leading-5 text-muted-foreground">
                      {t("labs.memory.setup.serviceDescription")}
                    </p>
                    {memoryServiceSetups.length ? (
                      <div className="mt-3 flex flex-col gap-2">
                        {memoryServiceSetups.map(({ agentType, agent }) => {
                          const product = agentType.agent_product
                          const name =
                            agentType.display_name ||
                            agentType.agent_name ||
                            product
                          const identity = createdIdentities[spaceId]?.[product]
                          const hasIdentity = !!(agent?.uuid ?? identity?.uuid)
                          const identityVerified =
                            agent?.status === 1 || identity?.status === 1
                          return (
                            <div
                              key={product}
                              data-testid={`memory-setup-service-${product}`}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--color-bg-labs-tag)] px-3 py-2"
                            >
                              <span className="flex flex-wrap items-center gap-2 text-xs">
                                <span className="font-medium text-foreground">
                                  {name}
                                </span>
                                <span
                                  className={
                                    identityVerified
                                      ? "text-[var(--color-success)]"
                                      : "text-muted-foreground"
                                  }
                                >
                                  {!hasIdentity
                                    ? t("labs.memory.serviceSetup.notConnected")
                                    : identityVerified
                                      ? t("labs.memory.serviceSetup.connected")
                                      : t(
                                          "labs.memory.serviceSetup.identityCreated"
                                        )}
                                </span>
                              </span>
                              {hasIdentity ? (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => {
                                    setSetupSpaceId(null)
                                    setGuideTarget({ spaceId, product })
                                  }}
                                >
                                  {t("labs.memory.setup.guide")}
                                </Button>
                              ) : (
                                <Button
                                  size="sm"
                                  disabled={
                                    connectService.isPending &&
                                    connectService.variables?.spaceId ===
                                      spaceId &&
                                    connectService.variables.product === product
                                  }
                                  onClick={() => {
                                    const token = ++nextConnectFlow.current
                                    connectFlow.current = {
                                      spaceId,
                                      product,
                                      token,
                                    }
                                    setConnectError(null)
                                    connectService.mutate({
                                      spaceId,
                                      product,
                                      token,
                                    })
                                  }}
                                >
                                  {connectService.isPending &&
                                  connectService.variables?.spaceId ===
                                    spaceId &&
                                  connectService.variables.product ===
                                    product ? (
                                    <Loader2
                                      className="mr-1.5 size-3.5 animate-spin"
                                      aria-hidden="true"
                                    />
                                  ) : null}
                                  {t("labs.memory.setup.connect", { name })}
                                </Button>
                              )}
                              {connectError?.spaceId === spaceId &&
                              connectError.product === product ? (
                                <p
                                  role="alert"
                                  className="basis-full text-xs text-[var(--color-error)]"
                                >
                                  {connectError.message ||
                                    t("labs.memory.setup.failed")}
                                </p>
                              ) : null}
                            </div>
                          )
                        })}
                      </div>
                    ) : (
                      <p className="mt-3 text-xs leading-5 text-muted-foreground">
                        {t("labs.memory.setup.serviceEmpty")}
                      </p>
                    )}
                  </div>
                </div>
              ) : null}
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </SpaceAgentGuard>
  )
}
