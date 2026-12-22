import { api, ensureCsrfToken, throwOnApiError } from "@/lib/api"

export type Scope = { id: string; title: string; automatic?: boolean }
export type Binding = {
  servers: string[]
  allow_public_https: boolean
  server: string
  has_token: boolean
  scope: Scope | null
  revision: number
}
export type Preview = {
  revision: number
  scope: Scope | null
  server: string
  agent: string
  trace_id: string
  source_id: string
  outcome: {
    objective: string
    status: string
    summary: string
    observations: { text: string }[]
  }
}
type Response<T> = { code: number; data: T; message: string }
export function spaceIntegrationPath(space: string) {
  return `/spaces/${encodeURIComponent(space)}/integrations/powercontext`
}
export function integrationPath(space: string, agent: string) {
  return `${spaceIntegrationPath(space)}/agents/${encodeURIComponent(agent)}`
}
export type SpaceConnectionSettings = Binding & {
  agent_scopes: Record<string, Scope>
}

export type TraceBindings = {
  revision: number
  agent_scopes: Record<string, Pick<Scope, "id">>
}

export async function loadTraceBindings(path: string, signal: AbortSignal) {
  return throwOnApiError(
    await api.get<Response<TraceBindings>>(path, { signal })
  ).data
}

export async function loadConnection(path: string) {
  return throwOnApiError(await api.get<Response<SpaceConnectionSettings>>(path))
    .data
}

export async function createAgentScope(path: string, revision: number) {
  await ensureCsrfToken()
  throwOnApiError(await api.post<Response<unknown>>(path, { revision }))
}

export async function testConnection(path: string, revision: number) {
  await ensureCsrfToken()
  const { data } = throwOnApiError(
    await api.post<Response<{ connected: boolean }>>(path + "/test", {
      revision,
    })
  )
  if (data?.connected !== true)
    throw new Error("PowerContext connection not confirmed")
}

export async function saveBinding(
  path: string,
  data: {
    server: string
    token?: string
    scope_id?: string
    confirm_server_switch?: boolean
    revision: number
  }
) {
  await ensureCsrfToken()
  throwOnApiError(await api.put<Response<unknown>>(path, data))
}
export async function outcomeAction<T>(
  path: string,
  action: "preview" | "submit",
  data: object
) {
  await ensureCsrfToken()
  return throwOnApiError(await api.post<Response<T>>(path + "/" + action, data))
    .data
}

export type SavedTrace = {
  source_id: string
  trace_id: string
  objective: string
  summary: string
  status: "failed" | "unknown"
  observations: string[]
  window?: { start_ms: number; end_ms: number } | null
}
type SavedTracePage = { items: SavedTrace[]; next_cursor: string | null }

export async function loadSavedTraces(
  space: string,
  agent: string,
  revision: number,
  cursor: string | null,
  signal: AbortSignal
) {
  const params = new URLSearchParams({ revision: String(revision) })
  if (cursor) params.set("cursor", cursor)
  return throwOnApiError(
    await api.get<Response<SavedTracePage>>(
      integrationPath(space, agent) + "/saved-traces?" + params,
      { signal }
    )
  ).data
}
