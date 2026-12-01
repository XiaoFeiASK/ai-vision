import { Link } from "react-router-dom"
import { useTranslation } from "react-i18next"
import { originalTraceUrl } from "./executionNavigation"
import type { ExecutionScope } from "./qualityResultsUrl"
import type { TaskDTO } from "./types"

export function ExecutionTraceLinks({
  task,
  scope,
}: {
  task: TaskDTO
  scope: ExecutionScope
}) {
  const { t } = useTranslation()
  const key = "diagnose.job.task.originalTraces"
  const selected = task.quick_run
  if (!selected?.trace_ids.length)
    return (
      <p className="text-xs text-muted-foreground">{t(`${key}.countsOnly`)}</p>
    )
  if (selected.agent_uuid !== scope.agentUuid) return null

  const links = (
    <ul className="space-y-1">
      {selected.trace_ids.map((id) => (
        <li key={id}>
          <Link
            className="inline-flex flex-wrap items-baseline gap-x-2 rounded-sm text-xs text-primary underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring"
            to={originalTraceUrl(scope, task.uuid, id)}
          >
            {t(`${key}.open`)} <code className="break-all">{id}</code>
          </Link>
        </li>
      ))}
    </ul>
  )
  return selected.trace_ids.length === 1 ? (
    links
  ) : (
    <details className="space-y-2 text-xs">
      <summary className="w-fit cursor-pointer rounded-sm font-medium focus-visible:ring-2 focus-visible:ring-ring">
        {t(`${key}.list`, { count: selected.trace_ids.length })}
      </summary>
      {links}
    </details>
  )
}
