import { useEffect, useRef, useState } from "react"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowRight,
  CheckCircle2,
  CircleDashed,
  Loader2,
  Plug,
  Server,
} from "lucide-react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router-dom"

import { buildAgentScopedUrl } from "@/agents/lib/agentDashboardRoute"
import { OnboardingGuideSections } from "@/components/agents/guidance/OnboardingGuideSections"
import {
  detectPlatform,
  isConfigGuideV2,
  type ConfigGuide,
} from "@/components/agents/guidance/types"
import { Button } from "@/components/ui/button"
import { DialogContent } from "@/components/dialogs/DialogContent"
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { nativeApi } from "@/components/traces-otel/api"
import { useAgent, type Agent, type AgentType } from "@/contexts/AgentContext"
import { useSpace } from "@/contexts/SpaceContext"
import { ApplicationConnectionDetails } from "@/pages/onboarding/ApplicationConnectionDetails"
import { ensureCsrfToken, throwOnApiError } from "@/lib/api"
import { SpaceType } from "@/lib/schemas/space"

import { createMemoryServiceIdentity } from "./memoryServiceApi"

const FIRST_TRACE_WINDOW_MS = 30 * 60 * 1000

function firstTraceWindowStart(): string {
  return new Date(Date.now() - FIRST_TRACE_WINDOW_MS).toISOString()
}

interface MemoryServiceSetupProps {
  agentType: AgentType
  agent?: Agent
  /** UUID returned by a parent-owned create call before Agents refresh. */
  agentUuidFallback?: string
  guideOpen?: boolean
  onGuideOpenChange?: (open: boolean) => void
  onIdentityConfirmed?: (identity: {
    spaceId: string
    product: string
    uuid: string
    status?: number
  }) => void
  onOpenServiceView?: () => void
}

/**
 * Space-level setup for a shared memory service identity.
 *
 * The identity is created and verified once per Space rather than inside an
 * Agent marketplace card, because several Agents can report to one memory
 * service. Providers opt in through the `memory_provider` capability.
 */
export function MemoryServiceSetup({
  agentType,
  agent,
  agentUuidFallback = "",
  guideOpen: controlledGuideOpen,
  onGuideOpenChange,
  onIdentityConfirmed,
  onOpenServiceView,
}: MemoryServiceSetupProps) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const { currentSpace } = useSpace()
  const { agents = [], refreshAgents } = useAgent()
  const spaceId = currentSpace?.id ?? ""
  const [internalGuide, setInternalGuide] = useState<{
    spaceId: string
  } | null>(null)
  const guideOpen = controlledGuideOpen ?? internalGuide?.spaceId === spaceId
  const setGuideOpen = (open: boolean) => {
    if (onGuideOpenChange) onGuideOpenChange(open)
    else setInternalGuide(open ? { spaceId } : null)
  }
  const [createdIdentity, setCreatedIdentity] = useState<{
    spaceId: string
    uuid: string
    status?: number
  } | null>(null)
  const [inventoryRefreshPending, setInventoryRefreshPending] = useState(false)
  const canManage =
    currentSpace?.role === 1 ||
    currentSpace?.permissions?.includes("agent.manage") === true
  const agentProduct = agentType.agent_product
  const displayName =
    agentType.display_name || agentType.agent_name || agentProduct
  const supportsDashboard = agentType.capabilities?.supports_dashboard !== false
  const supportsTrace = agentType.capabilities?.supports_trace !== false
  const configGuide = agentType.config_guide as ConfigGuide | null | undefined
  const guide = isConfigGuideV2(configGuide) ? configGuide : undefined
  const [platform, setPlatform] = useState(() =>
    detectPlatform(
      guide?.sections.flatMap((section) =>
        section.type === "setup_steps" ? Object.keys(section.platforms) : []
      ) ?? []
    )
  )
  const createdAgentUuid =
    createdIdentity?.spaceId === spaceId ? createdIdentity.uuid : ""
  const createdAgentStatus =
    createdIdentity?.spaceId === spaceId ? createdIdentity.status : undefined
  const connectedUuid = agent?.uuid ?? (agentUuidFallback || createdAgentUuid)

  const traceQuery = useQuery({
    queryKey: [
      "labs",
      "memory",
      "service-first-trace",
      spaceId,
      agentProduct,
      connectedUuid,
    ],
    queryFn: async ({ signal }) => {
      await ensureCsrfToken()
      const from = firstTraceWindowStart()
      return nativeApi
        .post<{
          code: number
          message?: string
          data: { meta: { totalItems: number } }
        }>(
          `/spaces/${spaceId}/signoz/traces/list`,
          {
            page: 1,
            limit: 1,
            agent_product: agentProduct,
            agent_uuid: connectedUuid,
            from,
          },
          { signal }
        )
        .then(throwOnApiError)
    },
    enabled: !!spaceId && !!connectedUuid && supportsTrace,
    retry: false,
    refetchInterval: (query) =>
      guideOpen &&
      query.state.status !== "error" &&
      !query.state.data?.data?.meta?.totalItems
        ? 5000
        : false,
  })
  const traceCount = traceQuery.data?.data?.meta?.totalItems ?? 0
  const identityVerified =
    !!connectedUuid &&
    (agent?.status === 1 || createdAgentStatus === 1 || traceCount > 0)
  const refreshedTraceIdentity = useRef("")
  useEffect(() => {
    if (!connectedUuid || traceCount <= 0) return
    const identity = `${spaceId}:${agentProduct}:${connectedUuid}`
    if (refreshedTraceIdentity.current === identity) return
    refreshedTraceIdentity.current = identity
    void Promise.allSettled([
      refreshAgents({ silent: true }),
      queryClient.invalidateQueries({ queryKey: ["agents", spaceId] }),
    ])
  }, [
    agentProduct,
    connectedUuid,
    queryClient,
    refreshAgents,
    spaceId,
    traceCount,
  ])
  const previouslyGuideOpen = useRef(guideOpen)
  useEffect(() => {
    if (
      guideOpen &&
      !previouslyGuideOpen.current &&
      connectedUuid &&
      supportsTrace &&
      traceCount === 0 &&
      !traceQuery.isFetching
    ) {
      void traceQuery.refetch()
    }
    previouslyGuideOpen.current = guideOpen
  }, [connectedUuid, guideOpen, supportsTrace, traceCount, traceQuery])

  const createIdentity = useMutation({
    mutationFn: async ({
      spaceId: targetSpaceId,
      agentProduct: product,
    }: {
      spaceId: string
      agentProduct: string
    }) => {
      if (!targetSpaceId)
        throw new Error(t("labs.memory.serviceSetup.missingSpace"))
      return createMemoryServiceIdentity(targetSpaceId, product)
    },
    onSuccess: (created, { spaceId: targetSpaceId }) => {
      setCreatedIdentity({
        spaceId: targetSpaceId,
        uuid: created.data.agent_uuid,
        status: created.data.status,
      })
      onIdentityConfirmed?.({
        spaceId: targetSpaceId,
        product: agentProduct,
        uuid: created.data.agent_uuid,
        status: created.data.status,
      })
      if (targetSpaceId === spaceId) setGuideOpen(true)
      void Promise.allSettled([
        refreshAgents({ silent: true }),
        queryClient.invalidateQueries({ queryKey: ["agents", spaceId] }),
        queryClient.invalidateQueries({ queryKey: ["agentTypes"] }),
      ])
    },
  })

  const retryInventory = async () => {
    if (!connectedUuid || inventoryRefreshPending) return
    setInventoryRefreshPending(true)
    try {
      await refreshAgents({ silent: true })
      await queryClient.invalidateQueries({ queryKey: ["agents", spaceId] })
    } finally {
      setInventoryRefreshPending(false)
    }
  }

  if (!agent && !canManage) return null

  const serviceViewHref = connectedUuid
    ? buildAgentScopedUrl(
        "/labs/memory",
        agentProduct,
        "",
        connectedUuid,
        currentSpace?.type === SpaceType.Business ? currentSpace.id : null
      )
    : ""
  const inventoryHasConnectedUuid = agents.some(
    (candidate) => candidate.uuid === connectedUuid
  )

  return (
    <>
      <section
        data-testid={`memory-service-setup-${agentProduct}`}
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--color-border-labs)] bg-background px-4 py-3"
      >
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-[var(--color-border-labs)] bg-background text-[var(--color-labs)]">
            {agentType.icon ? (
              <img src={agentType.icon} alt="" className="size-4" />
            ) : (
              <Server className="size-4" aria-hidden="true" />
            )}
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-medium text-foreground">
                {displayName}
              </h3>
              <span
                className={
                  identityVerified
                    ? "text-xs font-medium text-[var(--color-success)]"
                    : "text-xs font-medium text-muted-foreground"
                }
              >
                {!connectedUuid
                  ? t("labs.memory.serviceSetup.notConnected")
                  : identityVerified
                    ? t("labs.memory.serviceSetup.connected")
                    : t("labs.memory.serviceSetup.identityCreated")}
              </span>
            </div>
            {connectedUuid ? (
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t("labs.memory.serviceSetup.agentUuid")}:{" "}
                <code className="text-[var(--color-text-secondary)]">
                  {connectedUuid}
                </code>
              </p>
            ) : (
              <p className="mt-0.5 max-w-2xl text-xs leading-5 text-muted-foreground">
                {t("labs.memory.serviceSetup.summary")}
              </p>
            )}
            {connectedUuid && supportsTrace ? (
              <div className="mt-1 flex items-center gap-1.5 text-xs leading-5">
                {traceQuery.isLoading ? (
                  <>
                    <Loader2
                      className="size-3.5 animate-spin text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span className="text-muted-foreground">
                      {t("labs.memory.serviceSetup.checkingFirstTrace")}
                    </span>
                  </>
                ) : traceQuery.isError ? (
                  <span role="alert" className="text-[var(--color-error)]">
                    {t("labs.memory.serviceSetup.firstTraceError")}
                  </span>
                ) : traceCount > 0 ? (
                  <>
                    <CheckCircle2
                      className="size-3.5 text-[var(--color-success)]"
                      aria-hidden="true"
                    />
                    <span className="text-[var(--color-success)]">
                      {t("labs.memory.serviceSetup.recentTraceActivity", {
                        count: traceCount,
                      })}
                    </span>
                  </>
                ) : (
                  <>
                    <CircleDashed
                      className="size-3.5 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span className="text-muted-foreground">
                      {identityVerified
                        ? t("labs.memory.serviceSetup.noRecentTrace")
                        : t("labs.memory.serviceSetup.awaitingFirstTrace")}
                    </span>
                  </>
                )}
              </div>
            ) : null}
            {createIdentity.isError &&
            createIdentity.variables?.spaceId === spaceId ? (
              <p
                role="alert"
                className="mt-1 text-xs text-[var(--color-error)]"
              >
                {createIdentity.error.message ||
                  t("labs.memory.serviceSetup.createFailed")}
              </p>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {connectedUuid ? (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setGuideOpen(true)}
              >
                {t("labs.memory.serviceSetup.viewGuide")}
              </Button>
              {supportsDashboard &&
              serviceViewHref &&
              inventoryHasConnectedUuid ? (
                <Button asChild size="sm">
                  <Link
                    to={serviceViewHref}
                    onClick={() => onOpenServiceView?.()}
                  >
                    {t("labs.memory.serviceSetup.openServiceView")}
                    <ArrowRight
                      className="ml-1.5 size-3.5"
                      aria-hidden="true"
                    />
                  </Link>
                </Button>
              ) : supportsDashboard && connectedUuid ? (
                <>
                  <Button
                    size="sm"
                    disabled
                    title={t("labs.memory.serviceSetup.openServiceViewPending")}
                  >
                    <Loader2
                      className="mr-1.5 size-3.5 animate-spin"
                      aria-hidden="true"
                    />
                    {t("labs.memory.serviceSetup.openServiceViewPending")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={inventoryRefreshPending}
                    onClick={() => void retryInventory()}
                  >
                    {inventoryRefreshPending ? (
                      <Loader2
                        className="mr-1.5 size-3.5 animate-spin"
                        aria-hidden="true"
                      />
                    ) : null}
                    {t("labs.memory.serviceSetup.retryInventory")}
                  </Button>
                </>
              ) : null}
            </>
          ) : canManage ? (
            <Button
              size="sm"
              disabled={createIdentity.isPending}
              onClick={() => createIdentity.mutate({ spaceId, agentProduct })}
            >
              {createIdentity.isPending ? (
                <Loader2
                  className="mr-1.5 size-3.5 animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <Plug className="mr-1.5 size-3.5" aria-hidden="true" />
              )}
              {t("labs.memory.serviceSetup.connect", { name: displayName })}
            </Button>
          ) : null}
        </div>
      </section>

      <Dialog open={guideOpen} onOpenChange={setGuideOpen}>
        <DialogContent
          size="detail"
          className="max-h-[80vh] overflow-x-hidden overflow-y-auto [&>*]:min-w-0"
        >
          <DialogHeader>
            <DialogTitle>
              {t("labs.memory.serviceSetup.guideTitle", { name: displayName })}
            </DialogTitle>
            <DialogDescription>
              {t("labs.memory.serviceSetup.guideDescription")}
            </DialogDescription>
          </DialogHeader>
          {connectedUuid ? (
            <ApplicationConnectionDetails
              spaceId={spaceId}
              agentUuid={connectedUuid}
              includeOtlpEndpoint
            />
          ) : null}
          {guide ? (
            <OnboardingGuideSections
              guide={guide}
              hasInstallationCommand={false}
              platform={platform}
              onPlatformChange={setPlatform}
              agentName={displayName}
              agentProduct={agentProduct}
              readOnly
            />
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setGuideOpen(false)}>
              {t("common.close")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
