import { api, throwOnApiError } from "@/lib/api"
import type {
  DiagnosisRunOptions,
  TaskStatus,
  DiagnosisVerdict,
  DiagnosisRunInput,
  QuickRunResponse,
} from "./types"

type Envelope<T> = { code: number; message: string; data: T }
const base = (spaceId: string, agentUuid: string) =>
  `/spaces/${spaceId}/diagnose/runs?agent_uuid=${encodeURIComponent(agentUuid)}`

export async function getDiagnosisRunOptions(
  spaceId: string,
  agentUuid: string
): Promise<DiagnosisRunOptions> {
  return throwOnApiError(
    await api.get<Envelope<DiagnosisRunOptions>>(
      base(spaceId, agentUuid).replace("runs?", "runs/options?")
    )
  ).data
}

export async function createDiagnosisRun(
  spaceId: string,
  agentUuid: string,
  body: DiagnosisRunInput
): Promise<QuickRunResponse> {
  const data = throwOnApiError(
    await api.post<Envelope<QuickRunResponse>>(base(spaceId, agentUuid), body)
  ).data
  if (
    data.request_id !== body.request_id ||
    (data.state === "accepted"
      ? !data.dataset_uuid || !data.job_uuid || !data.task_uuid
      : data.state !== "provisioning" || data.retry_after_seconds !== 2)
  )
    throw new Error("QUICK_UPSTREAM_UNAVAILABLE")
  return data
}

export interface TraceHistoryPage {
  items: {
    job_uuid: string
    task_uuid: string
    scheduled_at: string
    status: TaskStatus
    checks: {
      diagnoser_uuid: string
      name: string | null
      outcome: DiagnosisVerdict | "skipped" | "unknown"
      record_uuid: string | null
    }[]
  }[]
  next_cursor: string | null
}

export async function getTraceHistory(
  spaceId: string,
  agentUuid: string,
  traceId: string,
  before?: string
) {
  const query = new URLSearchParams({
    agent_uuid: agentUuid,
    trace_id: traceId,
  })
  if (before) query.set("before", before)
  return throwOnApiError(
    await api.get<Envelope<TraceHistoryPage>>(
      `/spaces/${spaceId}/diagnose/runs/trace-history?${query}`
    )
  ).data
}
