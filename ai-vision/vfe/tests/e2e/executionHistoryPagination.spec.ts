import { expect, test, type Page } from "@playwright/test"
import { mcpPage, prepare } from "./traceLabs.fixtures"

const now = "2026-12-01T01:00:00.000Z"
const hour = 3_600_000
const beforeNow = (hours: number) =>
  new Date(Date.parse(now) - hours * hour).toISOString()

test.use({ timezoneId: "America/Los_Angeles" })

const jobFields = {
  space_uuid: "space-a",
  agent_uuid: "agent",
  trigger_type: "manual",
  schedule_cron: null,
  status: "disabled",
  dataset_uuid: "dataset-a",
  diagnoser_uuids: [],
  spec: {},
  gmt_create: now,
  gmt_modified: now,
  creator: "reviewer",
  modifier: "reviewer",
}

const jobs = [
  { ...jobFields, uuid: "job-weekly", name: "Weekly trace review" },
  { ...jobFields, uuid: "job-backfill", name: "Backfill review" },
]

function run(job: (typeof jobs)[number], uuid: string, scheduledAt: string) {
  return {
    uuid,
    job_uuid: job.uuid,
    status: "succeeded",
    scheduled_at: scheduledAt,
    started_at: scheduledAt,
    finished_at: new Date(Date.parse(scheduledAt) + 1200).toISOString(),
    attempt: 1,
    msg: "",
    gmt_create: scheduledAt,
    gmt_modified: scheduledAt,
  }
}

async function setup(page: Page, weeklyCount = 51) {
  await page.clock.setFixedTime(new Date(now))
  await prepare(page)
  await mcpPage(page, {
    navigate: false,
    spacePermissions: ["diagnosis.read", "diagnosis.job.manage"],
  })
  const weekly = Array.from({ length: weeklyCount }, (_, index) =>
    run(
      jobs[0],
      "weekly-" + String(index + 1).padStart(3, "0"),
      beforeNow(index + 1)
    )
  )
  const recent = run(jobs[1], "backfill-new", beforeNow(2))
  const backlog = Array.from({ length: 50 }, (_, index) => ({
    ...run(
      jobs[1],
      "old-" + String(index + 1).padStart(3, "0"),
      beforeNow(192 + index)
    ),
    gmt_modified: now,
  }))
  const tasks = [...weekly, recent, ...backlog]
  const requests: URLSearchParams[] = []
  let failNextHistory = false
  await page.route("**/spaces/space-a/members", (route) =>
    route.fulfill({ json: { code: 0, data: { items: [] } } })
  )
  await page.route("**/spaces/space-a/diagnose/**", async (route) => {
    const { pathname, searchParams } = new URL(route.request().url())
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data } })
    if (pathname.endsWith("/jobs")) {
      return ok({ items: jobs, total: jobs.length })
    }
    if (pathname.endsWith("/tasks")) {
      const jobUuid = searchParams.get("job_uuid")
      const limit = Number(searchParams.get("limit") ?? 20)
      const offset = Number(searchParams.get("offset") ?? 0)
      const start = searchParams.get("start_time")
      const end = searchParams.get("end_time")
      const sort =
        searchParams.get("sort_by") === "scheduled_at"
          ? "scheduled_at"
          : "gmt_modified"
      if (limit === 50 || start) {
        requests.push(searchParams)
        if (failNextHistory) {
          failNextHistory = false
          return route.fulfill({
            status: 503,
            json: { code: 5000, message: "Fixture unavailable" },
          })
        }
      }
      const matching = tasks
        .filter((task) => task.job_uuid === jobUuid)
        .filter(
          (task) => !start || Date.parse(task.scheduled_at) >= Date.parse(start)
        )
        .filter(
          (task) => !end || Date.parse(task.scheduled_at) <= Date.parse(end)
        )
        .sort((a, b) => Date.parse(b[sort]) - Date.parse(a[sort]))
      return ok({
        items: matching.slice(offset, offset + limit),
        total: matching.length,
      })
    }
    const taskIndex = tasks.findIndex((task) =>
      pathname.endsWith("/tasks/" + task.uuid)
    )
    if (taskIndex >= 0) {
      if (route.request().method() === "DELETE") {
        tasks.splice(taskIndex, 1)
        return ok(null)
      }
      return ok(tasks[taskIndex])
    }
    return ok({ items: [], total: 0 })
  })
  await page.goto("/diagnose-jobs?spaceId=space-a&agent=Codex&agent_uuid=agent")
  return {
    addTask: (task: ReturnType<typeof run>) => tasks.push(task),
    history: page.getByRole("dialog", {
      name: "Execution History",
      exact: true,
    }),
    open: (job: (typeof jobs)[number]) =>
      page
        .getByRole("row")
        .filter({ hasText: job.name })
        .locator("button")
        .filter({ has: page.locator(".lucide-history") })
        .click(),
    requests,
    failOneRequest: () => {
      failNextHistory = true
    },
    weekly,
    recent,
  }
}

test("all 51 scheduled runs are reachable in order and the last page recovers after deletion", async ({
  page,
}, info) => {
  const { history, open, requests, weekly } = await setup(page)
  await open(jobs[0])
  await expect(history.getByText("weekly-001", { exact: true })).toBeVisible()
  await page.screenshot({
    path: info.outputPath("weekly-history.png"),
    animations: "disabled",
  })
  await expect(history.getByText("51 total", { exact: true })).toBeVisible()
  const rows = history.locator("tbody tr")
  await expect(rows.locator("td:first-child")).toHaveText(
    weekly.slice(0, 50).map((task) => task.uuid)
  )
  const next = history.getByRole("button", { name: "Next", exact: true })
  const previous = history.getByRole("button", {
    name: "Previous",
    exact: true,
  })
  await expect(previous).toBeDisabled()
  await next.click()
  await expect(rows.locator("td:first-child")).toHaveText(["weekly-051"])
  await expect(next).toBeDisabled()
  await expect(previous).toBeEnabled()
  await expect(history.getByText("51 total", { exact: true })).toBeVisible()
  expect(
    requests.map((query) => ({
      job: query.get("job_uuid"),
      sort: query.get("sort_by"),
      offset: Number(query.get("offset") ?? 0),
      start: query.get("start_time"),
      end: query.get("end_time"),
    }))
  ).toEqual(
    [0, 50].map((offset) => ({
      job: jobs[0].uuid,
      sort: "scheduled_at",
      offset,
      start: beforeNow(7 * 24),
      end: now,
    }))
  )
  await page.screenshot({
    path: info.outputPath("weekly-history-page-2.png"),
    animations: "disabled",
  })

  await rows.first().click()
  const detail = page.getByRole("dialog", { name: "Task Detail", exact: true })
  await expect(detail.getByText(jobs[0].uuid, { exact: true })).toBeVisible()
  await detail.getByRole("button", { name: "Delete Task" }).click()
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Delete", exact: true })
    .click()
  await expect(detail).toHaveCount(0)
  await expect(history.getByText("50 total", { exact: true })).toBeVisible()
  await expect(rows).toHaveCount(50)
})

test("range and job switches reset the page and filter before paginating", async ({
  page,
}, info) => {
  const { history, open, recent, requests } = await setup(page)
  await open(jobs[1])
  await expect(history.getByText(/^\d+ total$/)).toBeVisible()
  await expect.poll(() => requests.length).toBeGreaterThan(0)
  await expect(history.getByText(/Loading/)).toHaveCount(0)
  await page.screenshot({
    path: info.outputPath("backfill-history.png"),
    animations: "disabled",
  })
  await expect(history.getByText("1 total", { exact: true })).toBeVisible()
  await expect(history.getByText(recent.uuid, { exact: true })).toBeVisible()

  await history
    .getByRole("button", { name: "Last 30 days", exact: true })
    .click()
  await expect(history.getByText("51 total", { exact: true })).toBeVisible()
  await history.getByRole("button", { name: "Next", exact: true }).click()
  await expect(history.getByText("old-050", { exact: true })).toBeVisible()
  await history.getByRole("button", { name: "Today", exact: true }).click()
  await expect(history.getByText("1 total", { exact: true })).toBeVisible()
  await expect(history.getByText(recent.uuid, { exact: true })).toBeVisible()
  const today = requests.at(-1)
  expect(today?.get("start_time")).toBe("2026-11-30T08:00:00.000Z")
  expect(today?.get("end_time")).toBe(now)
  expect(Number(today?.get("offset") ?? 0)).toBe(0)

  await history
    .getByRole("button", { name: "Last 30 days", exact: true })
    .click()
  await history.getByRole("button", { name: "Next", exact: true }).click()
  await expect(history.getByText("old-050", { exact: true })).toBeVisible()
  await history.getByRole("button", { name: "Close", exact: true }).click()
  await expect(history).toHaveCount(0)
  await open(jobs[0])
  await expect(history.getByText("weekly-001", { exact: true })).toBeVisible()
  await expect(
    history.getByRole("button", { name: "Next", exact: true })
  ).toBeEnabled()
  await expect(
    history.getByRole("button", { name: "Last 30 days", exact: true })
  ).toHaveAttribute("aria-pressed", "true")
  expect(requests.at(-1)?.get("job_uuid")).toBe(jobs[0].uuid)
  expect(requests.at(-1)?.get("start_time")).toBe(beforeNow(30 * 24))
  expect(Number(requests.at(-1)?.get("offset") ?? 0)).toBe(0)
})

test("a history request can be retried without displaying an empty count", async ({
  page,
}) => {
  const { history, open, failOneRequest } = await setup(page)
  failOneRequest()
  await open(jobs[0])
  const retry = history.getByRole("button", { name: "Retry", exact: true })
  await expect(retry).toBeVisible()
  await expect(history.getByText("0 total", { exact: true })).toHaveCount(0)
  await retry.click()
  await expect(history.getByText("51 total", { exact: true })).toBeVisible()
})

test("refresh includes runs scheduled after the history was opened", async ({
  page,
}) => {
  const { addTask, history, open } = await setup(page)
  await open(jobs[0])
  await expect(history.getByText("51 total", { exact: true })).toBeVisible()
  const oneMinuteLater = new Date(Date.parse(now) + 60_000)
  addTask(run(jobs[0], "new-exec", oneMinuteLater.toISOString()))
  await page.clock.setFixedTime(oneMinuteLater)
  await history.getByRole("button", { name: "Next", exact: true }).click()
  await expect(history.getByText("weekly-051", { exact: true })).toBeVisible()
  await expect(history.getByText("51 total", { exact: true })).toBeVisible()
  await history.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect(history.getByText("52 total", { exact: true })).toBeVisible()
  await expect(
    history.locator("tbody tr").first().locator("td").first()
  ).toHaveText("new-exec")
})

test("returning to a cached page after deletion waits for current rows and total", async ({
  page,
}) => {
  const { history, open } = await setup(page, 101)
  await open(jobs[0])
  const next = history.getByRole("button", { name: "Next", exact: true })
  await expect(history.getByText("101 total", { exact: true })).toBeVisible()
  await next.click()
  await expect(history.getByText("weekly-051", { exact: true })).toBeVisible()
  await history.getByRole("button", { name: "Previous", exact: true }).click()
  await history
    .getByRole("button", { name: "Open execution weekly-001", exact: true })
    .click()
  const detail = page.getByRole("dialog", { name: "Task Detail", exact: true })
  await detail.getByRole("button", { name: "Delete Task", exact: true }).click()
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Delete", exact: true })
    .click()
  await expect(detail).toHaveCount(0)
  await expect(history.getByText("100 total", { exact: true })).toBeVisible()
  await expect(history.getByText("weekly-051", { exact: true })).toBeVisible()

  const matchesPageTwo = (url: URL) =>
    url.pathname.endsWith("/diagnose/tasks") &&
    url.searchParams.get("job_uuid") === jobs[0].uuid &&
    url.searchParams.get("offset") === "50"
  const expectWaitingForPage = async () => {
    await expect(next).toBeDisabled()
    await expect(history.getByText("101 total", { exact: true })).toHaveCount(0)
    await expect(history.getByText("weekly-051", { exact: true })).toHaveCount(
      0
    )
  }
  const release = Promise.withResolvers<void>()
  await page.route(
    matchesPageTwo,
    async (route) => {
      await release.promise
      await route.fallback()
    },
    { times: 1 }
  )
  try {
    await page.context().setOffline(true)
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false)
    await next.click()
    await expectWaitingForPage()

    const request = page.waitForRequest((request) =>
      matchesPageTwo(new URL(request.url()))
    )
    await page.context().setOffline(false)
    await request
    await expectWaitingForPage()
  } finally {
    release.resolve()
    await page.context().setOffline(false)
  }
  await expect(history.getByText("100 total", { exact: true })).toBeVisible()
  await expect(history.getByText("weekly-052", { exact: true })).toBeVisible()
  await expect(next).toBeDisabled()
})
