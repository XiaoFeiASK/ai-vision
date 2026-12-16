import { changedSpecFields } from "./diagnoser/management"
import { api } from "@/lib/api"
import type { DiagnoserDTO } from "./types"

interface Envelope<T> {
  code: number
  message: string
  data: T
}

const base = (spaceId: string) => `/spaces/${spaceId}/diagnose`

export async function listDiagnosers(
  spaceId: string,
  agentUuid?: string
): Promise<{ items: DiagnoserDTO[]; total: number }> {
  const qs = new URLSearchParams()
  if (agentUuid) qs.set("agent_uuid", agentUuid)
  const qstr = qs.toString()
  const res = await api.get<Envelope<{ items: DiagnoserDTO[]; total: number }>>(
    `${base(spaceId)}/diagnosers${qstr ? `?${qstr}` : ""}`
  )
  return res.data
}

export interface CreateDiagnoserPayload {
  name: string
  description?: string
  type: "custom" | "builtin"
  mode: "rule" | "llm"
  spec: Record<string, unknown>
  version?: string
}

export async function createDiagnoser(
  spaceId: string,
  agentUuid: string,
  payload: CreateDiagnoserPayload
): Promise<DiagnoserDTO> {
  const res = await api.post<Envelope<DiagnoserDTO>>(
    `${base(spaceId)}/diagnosers?agent_uuid=${encodeURIComponent(agentUuid)}`,
    payload
  )
  return res.data
}

export async function getDiagnoser(
  spaceId: string,
  uuid: string
): Promise<DiagnoserDTO> {
  const res = await api.get<Envelope<DiagnoserDTO>>(
    `${base(spaceId)}/diagnosers/${uuid}`
  )
  return res.data
}

export async function updateDiagnoser(
  spaceId: string,
  uuid: string,
  fields: {
    name?: string
    description?: string
    spec?: Record<string, unknown>
    spec_patch?: Record<string, unknown>
    version?: string
  },
  agentUuid?: string,
  initial?: { description?: string; spec: Record<string, unknown> }
): Promise<DiagnoserDTO> {
  const scope = agentUuid ? `?agent_uuid=${encodeURIComponent(agentUuid)}` : ""
  let body: Record<string, unknown> = fields
  if (initial && fields.spec) {
    const specPatch = changedSpecFields(initial.spec, fields.spec)
    body = {
      ...(fields.name !== undefined ? { name: fields.name } : {}),
      ...(fields.description !== (initial.description ?? "").trim()
        ? { description: fields.description }
        : {}),
      ...(Object.keys(specPatch).length ? { spec_patch: specPatch } : {}),
    }
  }
  const res = await api.patch<Envelope<DiagnoserDTO>>(
    `${base(spaceId)}/diagnosers/${uuid}${scope}`,
    body
  )
  return res.data
}

export async function deleteDiagnoser(
  spaceId: string,
  uuid: string,
  agentUuid?: string,
  confirmedJobs: Record<string, "unbind" | "disable"> = {}
): Promise<void> {
  const params = new URLSearchParams()
  if (agentUuid) params.set("agent_uuid", agentUuid)
  const unbindJobs = Object.keys(confirmedJobs).length > 0
  if (unbindJobs) params.set("unbind_jobs", "true")
  const query = params.toString()
  await api.delete(
    `${base(spaceId)}/diagnosers/${uuid}${query ? `?${query}` : ""}`,
    unbindJobs
      ? { body: JSON.stringify({ confirmed_jobs: confirmedJobs }) }
      : undefined
  )
}
