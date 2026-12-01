import { setAgentProductInSearch } from "@/agents/lib/agentDashboardRoute"

export interface ExecutionScope {
  spaceId: string
  agentUuid: string
  agentProduct: string
}

export function executionSearch(
  scope: ExecutionScope,
  params: Record<string, string>
) {
  const search = new URLSearchParams({ ...params, spaceId: scope.spaceId })
  return setAgentProductInSearch(search.toString(), scope.agentProduct, {
    agentUuid: scope.agentUuid,
  })
}

export function qualityResultsUrl(
  scope: ExecutionScope,
  job: string,
  task: string,
  detail?: string
) {
  return `/badcase?${executionSearch(scope, { view: "overview", job, task, ...(detail && { detail }) })}`
}
