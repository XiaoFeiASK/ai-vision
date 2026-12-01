import { useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { useQuery } from "@tanstack/react-query"
import { Loader2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "@/components/ui/sheet"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { useUser } from "@/contexts/UserContext"
import { getCurrentLocale } from "@/i18n"
import { cn } from "@/lib/utils"

import { listTasks, toTaskRecord } from "../diagnoseApi"
import type { JobDTO, TaskRecord, TaskStats, TaskStatus } from "../types"
import { TaskDetailDialog } from "./TaskDetailDialog"
import { TaskOutcomeContent } from "./TaskOutcomeContent"

type TimeRange = "today" | "7d" | "30d"

const PAGE_SIZE = 50

const TIME_RANGE_OPTIONS: Array<{ value: TimeRange; label: string }> = [
  { value: "today", label: "timeFilter.presets.today" },
  { value: "7d", label: "timeFilter.presets.7d" },
  { value: "30d", label: "diagnose.job.history.last30Days" },
]

interface ExecutionHistoryDrawerProps {
  open: boolean
  spaceId: string
  job: JobDTO | null
  canView: boolean
  onOpenChange: (open: boolean) => void
}

export function ExecutionHistoryDrawer({
  open,
  spaceId,
  job,
  canView,
  onOpenChange,
}: ExecutionHistoryDrawerProps) {
  const { t } = useTranslation()
  const { user } = useUser()
  const scopeKey = JSON.stringify([
    open,
    canView,
    spaceId,
    job?.uuid,
    user?.user_uuid,
  ])
  const [history, setHistory] = useState(() => ({
    scopeKey,
    ...historyWindow("7d"),
    page: 1,
  }))
  const [selectedTaskUuid, setSelectedTaskUuid] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  if (history.scopeKey !== scopeKey) {
    setHistory({ scopeKey, ...historyWindow(history.timeRange), page: 1 })
    setSelectedTaskUuid(null)
  }

  const { timeRange, startTime, endTime, page } = history
  const canLoad =
    history.scopeKey === scopeKey &&
    open &&
    !!job &&
    canView &&
    !!user?.user_uuid
  const windowKey = [
    "diagnose-tasks",
    spaceId,
    job?.uuid,
    "history",
    user?.user_uuid,
    startTime,
    endTime,
  ]
  const tasksQuery = useQuery({
    queryKey: [...windowKey, page],
    queryFn: () =>
      listTasks(spaceId, {
        job_uuid: job!.uuid,
        start_time: startTime,
        end_time: endTime,
        sort_by: "scheduled_at",
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
      }),
    enabled: canLoad,
    retry: false,
    staleTime: 0,
    placeholderData: (previousData, previousQuery) =>
      windowKey.every(
        (value, index) => previousQuery?.queryKey[index] === value
      )
        ? previousData
        : undefined,
    refetchInterval: (q) => {
      if (q.state.error) return false
      const items = q.state.data?.items ?? []
      return items.some((task) => isUnfinished(task.status)) ? 10_000 : false
    },
  })

  // A revisited page can still contain rows and totals from before a deletion.
  const isRevalidatingCachedPage =
    tasksQuery.fetchStatus !== "idle" &&
    !tasksQuery.isPlaceholderData &&
    !tasksQuery.isFetchedAfterMount
  const total =
    tasksQuery.isError || isRevalidatingCachedPage
      ? undefined
      : tasksQuery.data?.total
  const totalPages = Math.max(1, Math.ceil((total ?? 0) / PAGE_SIZE))
  if (
    canLoad &&
    tasksQuery.isSuccess &&
    !tasksQuery.isPlaceholderData &&
    tasksQuery.fetchStatus === "idle" &&
    page > 1 &&
    (page > totalPages || tasksQuery.data.items.length === 0)
  ) {
    setHistory({ ...history, page: Math.min(page - 1, totalPages) })
  }

  const isLoading =
    tasksQuery.isPending ||
    tasksQuery.isPlaceholderData ||
    isRevalidatingCachedPage
  const tasks = (tasksQuery.data?.items ?? []).map(toTaskRecord)

  function changePage(nextPage: number) {
    setHistory({ ...history, page: nextPage })
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }

  function changeRange(range: TimeRange) {
    const next = historyWindow(range)
    setHistory({ scopeKey, ...next, page: 1 })
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    if (
      page === 1 &&
      next.startTime === startTime &&
      next.endTime === endTime
    ) {
      void tasksQuery.refetch()
    }
  }

  const thCls =
    "whitespace-nowrap border-b border-border bg-[var(--color-bg-subtle)] px-3 py-2 text-left text-[length:var(--font-size-base)] leading-[var(--line-height-base)] font-medium text-[var(--color-text-secondary)]"

  return (
    <>
      <Sheet open={open && canView} onOpenChange={onOpenChange}>
        <SheetContent
          showCloseButton={false}
          className="flex flex-col gap-0 overflow-hidden p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-[max(640px,50vw)]"
        >
          <div className="shrink-0 border-b px-4 py-4 sm:px-6">
            <div className="flex items-start justify-between gap-2">
              <SheetTitle className="text-xl font-medium">
                {t("diagnose.job.executionHistory")}
              </SheetTitle>
              <Button
                variant="ghost"
                size="sm"
                className="shrink-0"
                onClick={() => onOpenChange(false)}
              >
                {t("common.close")}
              </Button>
            </div>
            <SheetDescription className="mt-1 font-mono text-xs text-[var(--color-text-secondary)]">
              {job?.name}
            </SheetDescription>
          </div>
          <div
            ref={scrollRef}
            aria-busy={isLoading}
            className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6"
          >
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center gap-2">
                {TIME_RANGE_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={timeRange === option.value}
                    onClick={() => {
                      if (timeRange !== option.value) changeRange(option.value)
                    }}
                    className={cn(
                      "inline-flex h-7 items-center rounded-[var(--ai-radius-md)] px-2 text-xs font-medium transition-all",
                      timeRange === option.value
                        ? "bg-primary text-primary-foreground"
                        : "border border-border/80 bg-background text-muted-foreground hover:border-border hover:text-foreground"
                    )}
                  >
                    {t(option.label)}
                  </button>
                ))}
                <span
                  role="status"
                  className="ml-2 text-xs text-[var(--color-text-secondary)]"
                >
                  {total !== undefined
                    ? t("common.total", { count: total })
                    : null}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  className="ml-auto"
                  onClick={() => changeRange(timeRange)}
                >
                  {t("common.refresh")}
                </Button>
              </div>
              {isLoading ? (
                <div
                  role="status"
                  className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground"
                >
                  <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                  {t("common.loading")}
                </div>
              ) : tasksQuery.isError ? (
                <div className="flex flex-col items-center gap-3 py-12 text-sm text-muted-foreground">
                  <p role="alert">{t("diagnose.job.history.loadFailed")}</p>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={tasksQuery.isFetching}
                    onClick={() => void tasksQuery.refetch()}
                  >
                    {t("common.retry")}
                  </Button>
                </div>
              ) : tasks.length === 0 ? (
                <div className="flex items-center justify-center py-12 text-sm text-muted-foreground">
                  {t("diagnose.job.history.empty")}
                </div>
              ) : (
                <div className="overflow-x-auto rounded-lg border border-border">
                  <table className="w-full border-collapse text-sm">
                    <thead>
                      <tr>
                        <th className={cn(thCls, "w-[120px]")}>
                          {t("diagnose.job.history.taskId")}
                        </th>
                        <th
                          aria-sort="descending"
                          className={cn(thCls, "w-[150px]")}
                        >
                          {t("diagnose.job.task.scheduledAt")}
                        </th>
                        <th className={cn(thCls, "w-[150px]")}>
                          {t("diagnose.job.task.startedAt")}
                        </th>
                        <th className={cn(thCls, "w-[80px]")}>
                          {t("diagnose.job.task.duration")}
                        </th>
                        <th className={cn(thCls, "w-[90px]")}>
                          {t("diagnose.job.task.status")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {tasks.map((task) => (
                        <tr
                          key={task.uuid}
                          className="cursor-pointer border-b border-border transition-colors hover:bg-accent"
                          onClick={() => setSelectedTaskUuid(task.uuid)}
                        >
                          <td className="px-3 py-2 font-mono text-xs whitespace-nowrap text-[var(--color-text-secondary)]">
                            <button
                              type="button"
                              aria-label={t(
                                "diagnose.job.history.openExecution",
                                { id: task.uuid }
                              )}
                              className="rounded-xs underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                              onClick={(event) => {
                                event.stopPropagation()
                                setSelectedTaskUuid(task.uuid)
                              }}
                            >
                              {task.uuid.slice(0, 12)}
                            </button>
                          </td>
                          <td className="px-3 py-2 text-xs whitespace-nowrap text-[var(--color-text-secondary)] tabular-nums">
                            {formatAbsoluteTime(task.scheduledAt)}
                          </td>
                          <td className="px-3 py-2 text-xs whitespace-nowrap text-[var(--color-text-secondary)] tabular-nums">
                            {task.startedAt
                              ? formatAbsoluteTime(task.startedAt)
                              : "-"}
                          </td>
                          <td className="px-3 py-2 text-xs whitespace-nowrap text-[var(--color-text-secondary)]">
                            {task.startedAt && task.finishedAt
                              ? formatDuration(task.startedAt, task.finishedAt)
                              : "-"}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            <TaskStatusText
                              status={task.status}
                              message={task.msg}
                              stats={task.stats}
                              metadata={task.definitionMetadata}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
          {page > 1 || totalPages > 1 ? (
            <nav
              aria-label={t("diagnose.job.executionHistory")}
              className="flex shrink-0 flex-wrap items-center justify-end gap-3 border-t px-4 py-3 sm:px-6"
            >
              <span role="status" className="text-xs text-muted-foreground">
                {total === undefined
                  ? t("common.page", { page })
                  : t("diagnose.job.history.page", { page, pages: totalPages })}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={page === 1}
                onClick={() => changePage(page - 1)}
              >
                {t("common.prev")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={isLoading || page >= totalPages}
                onClick={() => changePage(page + 1)}
              >
                {t("common.next")}
              </Button>
            </nav>
          ) : null}
        </SheetContent>
      </Sheet>

      <TaskDetailDialog
        spaceId={spaceId}
        job={job}
        taskUuid={canView ? selectedTaskUuid : null}
        onClose={() => setSelectedTaskUuid(null)}
      />
    </>
  )
}

export function TaskStatusText({
  status,
  message,
  stats,
  metadata,
}: {
  status: TaskStatus
  message?: string | null
  stats?: TaskStats | null
  metadata?: TaskRecord["definitionMetadata"]
}) {
  const { t } = useTranslation()
  const config = {
    pending: {
      label: t("diagnose.job.taskStatus.pending"),
      cls: "bg-[var(--color-bg-warning)] text-[var(--color-warning)]",
    },
    dispatched: {
      label: t("diagnose.job.taskStatus.dispatched"),
      cls: "bg-[var(--color-bg-warning)] text-[var(--color-warning)]",
    },
    running: {
      label: t("diagnose.job.taskStatus.running"),
      cls: "bg-[var(--color-bg-info)] text-[var(--color-text-secondary)]",
    },
    succeeded: {
      label: t("diagnose.scope.executionEnded"),
      cls: "bg-[var(--color-bg-success)] text-[var(--color-success)]",
    },
    failed: {
      label: t("diagnose.scope.executionFailed"),
      cls: "bg-[var(--color-bg-error)] text-[var(--color-error)]",
    },
    canceled: {
      label: t("diagnose.job.taskStatus.canceled"),
      cls: "bg-muted text-muted-foreground",
    },
  }[status]

  const content = (
    <span
      className={cn(
        "inline-flex h-5 items-center rounded-full px-2 text-xs font-medium",
        config.cls
      )}
    >
      {config.label}
    </span>
  )

  const hasTooltipContent =
    (status === "failed" && !!message?.trim()) ||
    ((status === "succeeded" || status === "failed") &&
      (!!stats || metadata?.definition_source === "unsupported_snapshot"))

  if (!hasTooltipContent) return content

  return (
    <Tooltip>
      <TooltipTrigger asChild>{content}</TooltipTrigger>
      <TooltipContent className="max-w-[480px] text-xs break-words whitespace-pre-wrap">
        <TaskOutcomeContent
          status={status}
          message={message}
          stats={stats}
          metadata={metadata}
        />
      </TooltipContent>
    </Tooltip>
  )
}

function historyWindow(timeRange: TimeRange) {
  const now = new Date()
  const start =
    timeRange === "today"
      ? new Date(now.getFullYear(), now.getMonth(), now.getDate())
      : new Date(now.getTime() - (timeRange === "7d" ? 7 : 30) * 86_400_000)
  return {
    timeRange,
    startTime: start.toISOString(),
    endTime: now.toISOString(),
  }
}

function isUnfinished(status: TaskStatus): boolean {
  return status === "pending" || status === "dispatched" || status === "running"
}

function formatAbsoluteTime(iso: string): string {
  return new Date(iso).toLocaleString(getCurrentLocale(), {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })
}

function formatDuration(startIso: string, endIso: string): string {
  const ms = new Date(endIso).getTime() - new Date(startIso).getTime()
  if (ms <= 0) return "0ms"
  if (ms < 1000) return `${ms}ms`
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m${seconds % 60}s`
}
