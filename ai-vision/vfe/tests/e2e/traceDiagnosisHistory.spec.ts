import { expect, test } from "@playwright/test"
import { mcpPage, prepare, uiText } from "./traceLabs.fixtures"

const prefix = "traceDetail.diagnosisHistory"
const exampleRuns = [
  {
    job_uuid: "job-new",
    task_uuid: "task-new",
    scheduled_at: "2026-10-16T03:00:00Z",
    status: "succeeded",
    checks: [
      {
        diagnoser_uuid: "rule-b",
        name: "Tool execution",
        outcome: "bad",
        record_uuid: "record-b",
      },
    ],
  },
  {
    job_uuid: "job-old",
    task_uuid: "task-old",
    scheduled_at: "2026-10-15T03:00:00Z",
    status: "succeeded",
    checks: [
      {
        diagnoser_uuid: "rule-a",
        name: "Answer grounding",
        outcome: "skipped",
        record_uuid: null,
      },
    ],
  },
]

for (const locale of ["en-US", "zh-CN", "ja-JP"] as const) {
  test(`${locale} opens exact trace executions and records`, async ({
    page,
  }, testInfo) => {
    const runs = structuredClone(exampleRuns)
    await prepare(page, locale)
    await mcpPage(page, { traceDetail: true })
    const requests: string[] = []
    let indexing = true
    let denied = false
    await page.route("**/diagnose/runs/trace-history?*", (route) => {
      const url = new URL(route.request().url())
      expect(url.pathname).toBe(
        "/api/v1/spaces/space-a/diagnose/runs/trace-history"
      )
      expect(url.searchParams.get("agent_uuid")).toBe("agent")
      expect(url.searchParams.get("trace_id")).toBe("labs-trace")
      const before = url.searchParams.get("before") ?? ""
      requests.push(before)
      if (indexing)
        return route.fulfill({
          status: 503,
          json: { code: 5030, message: "QUICK_HISTORY_INDEXING" },
        })
      if (denied)
        return route.fulfill({
          status: 403,
          json: { code: 4030, message: "QUICK_PERMISSION_DENIED" },
        })
      return route.fulfill({
        json: {
          code: 0,
          message: "success",
          data: {
            items: before ? [] : runs,
            next_cursor: before ? null : "8",
          },
        },
      })
    })
    const drawer = page.getByTestId("native-trace-detail")
    const title = uiText(locale, `${prefix}.title`)
    const trigger = drawer.getByRole("button", { name: title, exact: true })
    await expect(trigger).toBeVisible()
    await expect(
      drawer.getByRole("heading", {
        name: "MCP decision workflow",
        exact: true,
      })
    ).toBeVisible()
    expect(requests).toEqual([])
    if (locale === "en-US")
      await page.screenshot({
        path: testInfo.outputPath("after-en-US.png"),
        animations: "disabled",
      })
    await trigger.click()
    const dialog = page.getByRole("dialog", { name: title, exact: true })
    const rows = dialog.getByRole("listitem")
    await expect(dialog.getByRole("status")).toHaveText(
      uiText(locale, `${prefix}.indexing`)
    )
    await expect(rows).toHaveCount(0)
    await page.screenshot({
      path: testInfo.outputPath(`indexing-${locale}.png`),
      animations: "disabled",
    })
    indexing = false
    await expect(rows).toHaveCount(2)
    await expect(rows.first()).toContainText("Tool execution")
    await expect(rows.first()).toContainText(
      uiText(locale, `${prefix}.outcomes.bad`)
    )
    await expect(rows.last()).toContainText(
      uiText(locale, `${prefix}.outcomes.skipped`)
    )
    const results = uiText(locale, "diagnose.quick.openQualityResults")
    const record = uiText(locale, `${prefix}.record`)
    for (const [index, run] of runs.entries()) {
      const link = rows.nth(index).getByRole("link", { name: results })
      const url = new URL((await link.getAttribute("href"))!, page.url())
      expect(url.pathname).toBe("/badcase")
      expect(Object.fromEntries(url.searchParams)).toEqual({
        agent: "Codex",
        agent_uuid: "agent",
        spaceId: "space-a",
        view: "overview",
        job: run.job_uuid,
        task: run.task_uuid,
      })
    }
    await expect(rows.last().getByRole("link", { name: record })).toHaveCount(0)
    await page.screenshot({
      path: testInfo.outputPath(`history-${locale}.png`),
      animations: "disabled",
    })
    await dialog
      .getByRole("button", { name: uiText(locale, `${prefix}.older`) })
      .click()
    await expect(dialog.getByRole("status")).toHaveText(
      uiText(locale, `${prefix}.emptyPage`)
    )
    await dialog
      .getByRole("button", { name: uiText(locale, `${prefix}.newer`) })
      .click()
    await expect(rows).toHaveCount(2)
    expect(requests).toEqual(["", "", "8", ""])
    await page.keyboard.press("Escape")
    await expect(trigger).toBeFocused()
    await drawer
      .getByRole("button", {
        name: uiText(locale, "common.close"),
        exact: true,
      })
      .click()
    await expect(drawer).toBeHidden()
    await page.goto("/trace?spaceId=space-a&agent=Codex&traceId=labs-trace")
    await trigger.click()
    await expect(rows).toHaveCount(2)
    // A reopened result must use current access, including when it was previously cached.
    await page.keyboard.press("Escape")
    denied = true
    await trigger.click()
    await expect(dialog.getByRole("alert")).toContainText(
      uiText(locale, "diagnose.quick.permissionLost")
    )
    await expect(rows).toHaveCount(0)
    denied = false
    await dialog
      .getByRole("button", { name: uiText(locale, "common.retry") })
      .click()
    await expect(rows).toHaveCount(2)
    const detail = rows.first().getByRole("link", { name: record })
    const dest = new URL((await detail.getAttribute("href"))!, page.url())
    expect(Object.fromEntries(dest.searchParams)).toEqual({
      agent: "Codex",
      agent_uuid: "agent",
      spaceId: "space-a",
      view: "overview",
      job: "job-new",
      task: "task-new",
      detail: "record-b",
    })
    let recordReads = 0
    let summary = "The tool call timed out."
    const retryResponse = Promise.withResolvers<void>()
    // Resolve the destination with scoped fixtures through its normal HTTP entry points.
    await page.route("**/diagnose/**", async (route) => {
      const url = new URL(route.request().url())
      const path = url.pathname.split("/diagnose/")[1]
      const ok = (data: unknown) =>
        route.fulfill({ json: { code: 0, message: "success", data } })
      if (path === "jobs")
        return ok({
          items: runs.map((run) => ({
            uuid: run.job_uuid,
            name: run.checks[0].name,
            agent_uuid: "agent",
            space_uuid: "space-a",
            status: "enabled",
            dataset_uuid: "dataset",
            trigger_type: "manual",
            diagnoser_uuids: [run.checks[0].diagnoser_uuid],
          })),
          total: runs.length,
        })
      if (path === "datasets/dataset") return ok({ uuid: "dataset", spec: {} })
      if (path.startsWith("tasks/")) {
        const run = runs.find((run) => path === "tasks/" + run.task_uuid)!
        return ok({
          uuid: run.task_uuid,
          job_uuid: run.job_uuid,
          status: run.status,
          scheduled_at: run.scheduled_at,
          finished_at: run.scheduled_at,
          quick_run: { agent_uuid: "agent", trace_ids: ["labs-trace"] },
          diagnoser_definitions: {},
        })
      }
      if (path === "stats") {
        const run = runs.find(
          (run) => run.task_uuid === url.searchParams.get("task_uuid")
        )
        if (run) expect(url.searchParams.get("job_uuid")).toBe(run.job_uuid)
        return ok({
          categories: [],
          tasks: run
            ? [
                {
                  task_uuid: run.task_uuid,
                  time: run.scheduled_at,
                  target_type: "trace",
                  target_count: 1,
                  definition_source: "task_snapshot",
                  global: { score: null, categories: [] },
                },
              ]
            : [],
        })
      }
      if (path === "records/record-b") {
        expect(route.request().method()).toBe("GET")
        recordReads++
        if (recordReads === 2) await retryResponse.promise
        return ok({
          uuid: "record-b",
          job_uuid: "job-new",
          task_uuid: "task-new",
          diagnoser_uuid: "rule-b",
          target_type: "trace",
          target_id: "labs-trace",
          verdict: runs[0].checks[0].outcome,
          review_status: "pending",
          summary,
          metrics: [],
          execution: { status: "succeeded" },
          trace_snapshot: {},
        })
      }
      await route.fallback()
    })
    await detail.click()
    await expect(page).toHaveURL(dest.href)
    const originalBody = page.getByText(summary, { exact: true })
    await expect(originalBody).toBeVisible()
    expect(recordReads).toBe(1)

    await page.goBack()
    runs[0].checks[0].outcome = "good"
    summary = "The retry completed successfully."
    await trigger.click()
    await expect(rows.first()).toContainText(
      uiText(locale, `${prefix}.outcomes.good`)
    )
    // Keep the second GET pending to catch a stale first paint from the same UUID.
    try {
      await detail.click()
      await expect.poll(() => recordReads).toBe(2)
      await expect(originalBody).toBeHidden()
    } finally {
      retryResponse.resolve()
    }
    await expect(page.getByText(summary, { exact: true })).toBeVisible()

    if (locale === "en-US")
      await page.screenshot({
        path: testInfo.outputPath("record-after-retry.png"),
        animations: "disabled",
      })
    await page.goBack()
    summary = "The retained record was updated again."
    await page.goForward()
    await expect(page.getByText(summary, { exact: true })).toBeVisible()
    expect(recordReads).toBe(3)
    summary = "The latest record after refresh."
    await page.reload()
    await expect(page.getByText(summary, { exact: true })).toBeVisible()
    expect(recordReads).toBe(4)

    await page.goBack()
    await trigger.click()
    const oldPoint = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return (
        url.pathname.endsWith("/diagnose/stats") &&
        url.searchParams.get("job_uuid") === "job-old" &&
        url.searchParams.get("task_uuid") === "task-old" &&
        response.ok()
      )
    })
    await rows.last().getByRole("link", { name: results }).click()
    await oldPoint
    await expect(
      page.locator('article[data-quality-guide="scores"]')
    ).toBeVisible()
  })
}

test("history resumes after a temporary schedule lookup failure", async ({
  page,
}) => {
  await prepare(page, "en-US")
  await mcpPage(page, { traceDetail: true })
  await page.clock.install()
  let reads = 0
  await page.route("**/diagnose/runs/trace-history?*", (route) => {
    reads++
    if (reads === 1)
      return route.fulfill({
        status: 503,
        json: { code: 5030, message: "QUICK_UPSTREAM_UNAVAILABLE" },
      })
    return route.fulfill({
      json: { code: 0, data: { items: exampleRuns, next_cursor: null } },
    })
  })
  const name = uiText("en-US", `${prefix}.title`)
  await page.getByRole("button", { name, exact: true }).click()
  const dialog = page.getByRole("dialog", { name, exact: true })
  await expect(dialog.getByRole("alert")).toContainText(
    uiText("en-US", `${prefix}.error`)
  )
  await expect(dialog.getByRole("listitem")).toHaveCount(0)
  await page.clock.fastForward(15_000)
  await expect(dialog.getByRole("listitem")).toHaveCount(2)
  expect(reads).toBe(2)
})
