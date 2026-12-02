import { api, ensureCsrfToken, throwOnApiError } from "@/lib/api"

export interface CreatedMemoryServiceIdentity {
  code: number
  message?: string
  data: { agent_uuid: string; status?: number }
}

export async function createMemoryServiceIdentity(
  spaceId: string,
  agentProduct: string
): Promise<CreatedMemoryServiceIdentity> {
  await ensureCsrfToken()
  return throwOnApiError(
    await api.post<CreatedMemoryServiceIdentity>(
      `/spaces/${spaceId}/agents/create`,
      { agent_product: agentProduct }
    )
  )
}
