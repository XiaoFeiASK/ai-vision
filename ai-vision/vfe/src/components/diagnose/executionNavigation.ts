import { executionSearch, type ExecutionScope } from "./qualityResultsUrl"

export function originalTraceUrl(
  scope: ExecutionScope,
  task: string,
  traceId: string
) {
  return `/trace?${executionSearch(scope, { diagnosis_task: task, diagnosis_space: scope.spaceId, traceId, source_system: "signoz" })}`
}
