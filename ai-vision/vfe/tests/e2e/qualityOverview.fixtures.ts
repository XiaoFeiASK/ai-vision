import { expect, type Page } from "@playwright/test"
import { prepare } from "./traceLabs.fixtures"
import type {
  DiagnosisRunOptions,
  DiagnosisStatsResponse,
  JobDTO,
  TaskDTO,
} from "../../src/components/diagnose/types"
import { localVersionObservation } from "./version.fixtures"

type QualityPageOptions = {
  jobs?: JobDTO[]
  jobsUnavailable?: () => boolean
  taskUuid?: string
  stats?: DiagnosisStatsResponse
  statsByJob?: Record<string, DiagnosisStatsResponse>
  pointStats?: DiagnosisStatsResponse
  refreshIntervalMs?: number
  invalidTrendStart?: string
  now?: string
  timeRange?: { from: string; to: string } | { range: string }
  storedRange?: string
  triggerName?: string | RegExp
}

// Synthetic HTTP fixtures exercise the real shell, time picker, and quality view.
export async function qualityPage(
  page: Page,
  language: string,
  view = "overview",
  options: QualityPageOptions = {}
) {
  await prepare(page, language)
  if (language === "ja-JP") {
    await page.addInitScript(() => localStorage.setItem("theme", "dark"))
  }
  if (options.storedRange) {
    await page.addInitScript(
      (range) => localStorage.setItem("timeFilterRange", range),
      options.storedRange
    )
  }
  const now = new Date(options.now ?? "2026-10-28T12:00:00Z")
  if (options.refreshIntervalMs === undefined) {
    await page.clock.setFixedTime(now)
  } else {
    await page.clock.install({ time: now })
    await page.addInitScript(
      (interval) =>
        localStorage.setItem("autoRefreshInterval", String(interval)),
      options.refreshIntervalMs
    )
  }
  await page.addInitScript(() => {
    localStorage.setItem(
      "ai-vision:onboarding:quality-overview:v2:reviewer",
      "done"
    )
  })
  const statsRequests: URL[] = []
  const recordsRequests: URL[] = []
  const taskRequests: URL[] = []
  const unexpected: string[] = []
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url())
    const path = url.pathname
    const ok = (data: unknown) =>
      route.fulfill({ json: { code: 0, message: "success", data } })
    if (path === "/api/v1/version" && route.request().method() === "GET")
      return ok(localVersionObservation)
    if (path === "/api/v1/user/me" || path === "/api/v1/auth/me")
      return ok({
        user_uuid: "reviewer",
        name: "Reviewer",
        email: "review@example.invalid",
      })
    if (path === "/api/v1/platform/notify") return ok({})
    if (path.endsWith("/model-pricing/exchange-rates"))
      return ok({
        baseCurrency: "USD",
        supportedCurrencies: ["USD"],
        rates: { USD: "1" },
        status: "empty",
      })
    if (path.endsWith("/diagnose/runs/options"))
      return ok({
        can_execute: false,
        denial_reason: "QUICK_PERMISSION_DENIED",
        diagnosers: [],
        limits: { max_traces: 10, max_diagnosers: 1 },
      } satisfies DiagnosisRunOptions)
    if (path === "/api/v1/spaces")
      return ok({
        items: [
          {
            space_id: "space-a",
            name: "Review space",
            type: 2,
            scope: 1,
            description: null,
            creator_name: "Reviewer",
            owner_uuid: "reviewer",
            is_owner: true,
            can_manage_admins: true,
            can_transfer_ownership: true,
            member_count: 1,
            agent_count: 1,
            status: 1,
            gmt_create: "2026-10-01T00:00:00Z",
            role: 1,
            permissions: ["diagnosis.read"],
            collaboration_enabled: true,
          },
        ],
      })
    if (path === "/api/v2/spaces/space-a/agents")
      return ok({
        agents: [
          {
            uuid: "agent",
            agent_product: "Codex",
            agent_name: "Codex",
            runtime_type: "codex",
            category: "agent",
          },
        ],
        agent_types: [],
      })
    if (path.endsWith("/datasource-config"))
      return ok({ traceSources: ["signoz"], defaultSource: "signoz" })
    if (path.endsWith("/diagnose/datasets/dataset"))
      return ok({ uuid: "dataset", spec: {} })
    if (path.endsWith("/diagnose/jobs")) {
      if (options.jobsUnavailable?.())
        return route.fulfill({
          status: 503,
          json: { code: 503, message: "Diagnosis jobs unavailable" },
        })
      const items = options.jobs ?? [
        {
          uuid: "job",
          name: "Delivery review",
          status: "enabled",
          trigger_type: "manual",
          agent_uuid: "agent",
          space_uuid: "space-a",
          diagnoser_uuids: [],
          spec: {},
        },
      ]
      return ok({ items, total: items.length })
    }
    if (path.endsWith("/diagnose/stats")) {
      statsRequests.push(url)
      const taskId = url.searchParams.get("task_uuid")
      const jobId = url.searchParams.get("job_uuid") ?? ""
      const jobStats = options.statsByJob?.[jobId] ?? options.stats
      if (taskId && options.pointStats) {
        return ok({
          ...options.pointStats,
          tasks: options.pointStats.tasks.filter(
            (point) => point.task_uuid === taskId
          ),
        })
      }
      if (
        options.invalidTrendStart &&
        url.searchParams.get("start_time") === options.invalidTrendStart
      ) {
        return route.fulfill({
          status: 400,
          json: {
            code: 4000,
            message: "Invalid range",
            data: { agentlens_code: "invalid_time_range" },
          },
        })
      }
      return ok(jobStats ?? { categories: [], tasks: [] })
    }
    const task = [
      ...(options.stats?.tasks ?? []),
      ...Object.values(options.statsByJob ?? {}).flatMap(
        (stats) => stats.tasks
      ),
      ...(options.pointStats?.tasks ?? []),
    ].find(
      ({ task_uuid }) =>
        path === `/api/v1/spaces/space-a/diagnose/tasks/${task_uuid}`
    )
    if (task && route.request().method() === "GET" && !url.search) {
      taskRequests.push(url)
      return ok({
        uuid: task.task_uuid,
        job_uuid: "job",
        status: "succeeded",
        worker: null,
        scheduled_at: task.time,
        started_at: task.time,
        finished_at: task.time,
        attempt: 1,
        msg: "",
        stats: null,
        definition_source: task.definition_source,
        gmt_create: task.time,
        gmt_modified: task.time,
      } satisfies TaskDTO)
    }
    if (view === "list" && path.endsWith("/diagnose/tasks"))
      return ok({ items: [], total: 0 })
    if (path.endsWith("/diagnose/records")) {
      recordsRequests.push(url)
      return ok({ items: [], total: 0 })
    }
    unexpected.push(path)
    return route.fulfill({
      status: 500,
      json: { code: 500, message: `Unexpected API: ${path}` },
    })
  })
  const params = new URLSearchParams({
    spaceId: "space-a",
    agent: "Codex",
    job: "job",
    view,
    ...(options.taskUuid && { task: options.taskUuid }),
    ...(options.timeRange ??
      (options.storedRange
        ? {}
        : { from: "2026-10-13T00:00:00Z", to: "2026-10-28T23:59:00Z" })),
  })
  await page.goto(`/badcase?${params}`)
  const trigger = page
    .locator("header")
    .getByRole("button", { name: options.triggerName ?? /2026-10-13/ })
  await expect(trigger).toBeVisible()
  return { statsRequests, recordsRequests, taskRequests, unexpected, trigger }
}
