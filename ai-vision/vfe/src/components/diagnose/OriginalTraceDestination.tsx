import { useQuery } from "@tanstack/react-query"
import { Navigate, useSearchParams } from "react-router-dom"
import { useTranslation } from "react-i18next"
import { setAgentProductInSearch } from "@/agents/lib/agentDashboardRoute"
import { computeTraceDetailTimeWindow } from "@/agents/traces/sofaTraceTime"
import { Button } from "@/components/ui/button"
import { useAgent } from "@/contexts/AgentContext"
import { useSpace } from "@/contexts/SpaceContext"
import { useUser } from "@/contexts/UserContext"
import { api, ApiBusinessError } from "@/lib/api"

interface SourceWindow {
  trace_id: string
  window: { start_ms: number; end_ms: number } | null
}

/** Resolve only the clicked ID. The list filter and execution time are unrelated to source time. */
export function OriginalTraceDestination() {
  const { t } = useTranslation()
  const [params] = useSearchParams()
  const { currentSpace } = useSpace()
  const { currentAgent } = useAgent()
  const { user } = useUser()
  const traceId = params.get("traceId") ?? ""
  const task = params.get("diagnosis_task") ?? ""
  // Personal space URLs drop spaceId during normalization. The execution still owns its source.
  const routeSpace = params.get("spaceId")
  const space = params.get("diagnosis_space") ?? routeSpace
  const agent = params.get("agent_uuid")
  const inScope =
    !!space &&
    !!agent &&
    (!routeSpace || routeSpace === space) &&
    space === currentSpace?.id &&
    agent === currentAgent?.uuid &&
    !!traceId &&
    !!task &&
    !!user?.user_uuid
  const lookup = useQuery({
    queryKey: [
      "diagnosis-original-trace-window",
      user?.user_uuid,
      space,
      agent,
      task,
      traceId,
    ],
    queryFn: async () => {
      const query = new URLSearchParams({ agent_uuid: agent! })
      const result = await api.get<{ data: SourceWindow }>(
        `/spaces/${encodeURIComponent(space!)}/diagnose/tasks/${encodeURIComponent(task)}/traces/${encodeURIComponent(traceId)}/source-window?${query}`
      )
      const bounds = result.data.window
      if (
        result.data.trace_id !== traceId ||
        (bounds !== null &&
          (!Number.isFinite(bounds?.start_ms) ||
            !Number.isFinite(bounds?.end_ms) ||
            bounds.end_ms < bounds.start_ms))
      )
        throw new Error("Invalid original trace window")
      return bounds
    },
    enabled: inScope,
    retry: false,
    gcTime: 0,
  })
  if (inScope && lookup.isSuccess) {
    const next = new URLSearchParams(params)
    next.delete("diagnosis_task")
    next.delete("diagnosis_space")
    next.set("source_system", "signoz")
    if (lookup.data) {
      const { from, to } = computeTraceDetailTimeWindow(
        lookup.data.start_ms,
        lookup.data.end_ms
      )
      next.set("trace_from", from)
      next.set("trace_to", to)
    } else {
      // No source window is recorded. Let TraceEntry seed and persist the
      // current bounded filter so the detail still has a recoverable window.
      next.delete("trace_from")
      next.delete("trace_to")
    }
    const search = setAgentProductInSearch(
      next.toString(),
      currentAgent.agent_product,
      {
        agentUuid: currentAgent.uuid,
      }
    )
    return <Navigate replace to={`/trace?${search}`} />
  }
  const unavailable =
    !inScope ||
    (lookup.error instanceof ApiBusinessError &&
      [403, 404, 410].includes(lookup.error.statusCode ?? 0))
  return (
    <div className="space-y-2 py-16 text-center text-sm" role="status">
      <p className="font-mono break-all">{traceId}</p>
      <p className="text-muted-foreground">
        {unavailable
          ? t("diagnose.job.task.originalTraces.unavailable")
          : lookup.isError
            ? t("diagnose.job.task.originalTraces.loadError")
            : t("common.loading")}
      </p>
      {inScope && lookup.isError && !unavailable && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => void lookup.refetch()}
        >
          {t("common.retry")}
        </Button>
      )}
    </div>
  )
}
