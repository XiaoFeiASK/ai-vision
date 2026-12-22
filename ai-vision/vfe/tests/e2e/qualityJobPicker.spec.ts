import { expect, test } from "@playwright/test"
import type { JobDTO } from "../../src/components/diagnose/types"
import { qualityPage } from "./qualityOverview.fixtures"
import { uiText } from "./traceLabs.fixtures"

test.use({ timezoneId: "Asia/Shanghai" })

const firstStart = "2026-12-01T14:32:08+08:00"
const secondStart = "2026-12-01T14:32:57+08:00"
const legacyStart = "2026-12-01T13:00:00+08:00"

function job(uuid: string, trace_run?: JobDTO["trace_run"]): JobDTO {
  return {
    uuid,
    name: trace_run ? `diagnosis-${uuid}` : "Nightly review",
    trace_run,
    space_uuid: "space-a",
    agent_uuid: "agent",
    description: "",
    status: "enabled",
    trigger_type: "manual",
    schedule_cron: null,
    dataset_uuid: "dataset",
    diagnoser_uuids: [],
    spec: trace_run ? { managed_by: "aivision.quick_diagnosis" } : {},
    gmt_create: legacyStart,
    gmt_modified: legacyStart,
    creator: null,
    modifier: null,
  }
}

for (const [locale, first, second, legacy] of [
  ["en-US", "Dec 1, 2:32:08 PM", "Dec 1, 2:32:57 PM", "Dec 1, 1:00:00 PM"],
  ["zh-CN", "12月1日 14:32:08", "12月1日 14:32:57", "12月1日 13:00:00"],
  ["ja-JP", "12月1日 14:32:08", "12月1日 14:32:57", "12月1日 13:00:00"],
] as const) {
  test(`${locale} labels trace jobs and loads the selected job UUID`, async ({
    page,
  }, testInfo) => {
    const { statsRequests } = await qualityPage(page, locale, "overview", {
      now: "2026-12-01T08:00:00Z",
      jobs: [
        job("response-1", {
          check_name: "Response Check",
          started_at: firstStart,
        }),
        job("response-2", {
          check_name: "Response Check",
          started_at: secondStart,
        }),
        job("specialist", {
          check_name: "Protected Content Check",
          started_at: firstStart,
        }),
        job("legacy", { check_name: null, started_at: legacyStart }),
        job("pending", { check_name: null, started_at: null }),
        job("job"),
      ],
      timeRange: {
        from: "2026-12-01T00:00:00+08:00",
        to: "2026-12-01T23:59:00+08:00",
      },
      triggerName: /2026-12-01/,
    })
    const prefix = "diagnose.jobSelector"
    const fallback = uiText(locale, `${prefix}.traceDiagnosis`)
    const picker = page.getByRole("combobox").filter({
      hasText: uiText(locale, `${prefix}.label`),
    })
    await expect(picker).toContainText("Nightly review")
    await expect(
      page.getByRole("article").filter({
        hasText: uiText(locale, "diagnose.overview.totalScoreTitle"),
      })
    ).toBeVisible()
    await picker.click()
    const options = page.getByRole("option")
    await expect(options).toHaveCount(6)
    await page.screenshot({
      path: testInfo.outputPath("quality-board-picker.png"),
      animations: "disabled",
    })
    await expect(options.filter({ hasText: "Response Check" })).toHaveCount(2)
    await expect(
      options.filter({ hasText: "Response Check" }).first()
    ).toContainText(first)
    const selected = options
      .filter({ hasText: "Response Check" })
      .filter({ hasText: second })
    await expect(selected).toBeVisible()
    await expect(
      options.filter({ hasText: "Protected Content Check" })
    ).toHaveText("Protected Content Check")
    await expect(options.filter({ hasText: fallback }).first()).toContainText(
      legacy
    )
    await expect(options.filter({ hasText: fallback }).last()).toHaveText(
      fallback
    )
    await expect(options.filter({ hasText: "diagnosis-" })).toHaveCount(0)
    await selected.click()
    await expect(picker).toHaveAccessibleName(
      `${uiText(locale, `${prefix}.label`)}：Response Check · ${second}`
    )
    await expect(picker).toContainText(second)
    await expect
      .poll(() =>
        statsRequests.some((url) =>
          url.searchParams.getAll("job_uuid").includes("response-2")
        )
      )
      .toBe(true)
    await expect
      .poll(() =>
        page.evaluate(() =>
          localStorage.getItem("ai-vision:diagnose:last-job:space-a:agent")
        )
      )
      .toBe("response-2")
    await expect(picker).toBeFocused()
  })
}

test("a trace run with a configured job's name still shows its start time", async ({
  page,
}) => {
  await qualityPage(page, "en-US", "overview", {
    jobs: [
      { ...job("job"), name: "Response Check" },
      job("trace", { check_name: "Response Check", started_at: firstStart }),
    ],
  })
  await page.getByRole("combobox", { name: /Diagnosis Job/ }).click()
  const options = page.getByRole("option")
  await expect(options).toHaveCount(2)
  await expect(options.first()).toHaveText("Response Check")
  await expect(options.last()).toContainText("Dec 1, 2:32:08 PM")
})

function fixedBatch() {
  const category = { id: "outcome", name: "Outcome" }
  const stats = {
    categories: [category],
    tasks: [
      {
        task_uuid: "batch",
        time: "2026-11-01T13:55:00+08:00",
        target_type: "trace" as const,
        target_count: 4,
        definition_source: "task_snapshot" as const,
        global: {
          score: 75,
          categories: [
            {
              ...category,
              score: 75,
              diagnosers: [
                {
                  uuid: "delivery",
                  name: "Delivery",
                  weight: 1,
                  score: 75,
                  score_role: "quality" as const,
                  metrics: [
                    {
                      id: "delivery",
                      name: "Delivery",
                      good: 3,
                      bad: 1,
                      total: 4,
                      failed: 0,
                      score: 75,
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  }
  return {
    jobs: [
      job("job", {
        check_name: "Delivery",
        started_at: stats.tasks[0].time,
        task_uuid: "batch",
      }),
      job("ordinary"),
    ],
    stats,
  }
}

test("a fixed score survives a trend error and both charts recover on range change", async ({
  page,
}, info) => {
  const { jobs, stats } = fixedBatch()
  const from = "2026-11-01T13:50:00+08:00"
  const fixture = await qualityPage(page, "en-US", "overview", {
    jobs,
    now: "2026-11-01T14:20:00+08:00",
    timeRange: { from, to: "2026-11-01T14:10:00+08:00" },
    triggerName: /2026-11-01/,
    invalidTrendStart: from,
    stats,
    pointStats: { ...stats },
  })
  const score = page.locator("article[data-quality-guide=scores] strong")
  const errors = page
    .getByRole("alert")
    .filter({ hasText: uiText("en-US", "diagnose.overview.invalidTrendRange") })
  const empty = page.getByText(uiText("en-US", "diagnose.overview.trendNoTask"))
  await expect(score).toHaveText("75.0")
  await expect(errors).toHaveCount(2)
  await expect(empty).toHaveCount(0)
  await page.screenshot({
    path: info.outputPath("trend-error.png"),
    animations: "disabled",
  })
  await fixture.trigger.click()
  await page
    .getByRole("tab", { name: uiText("en-US", "timeFilter.quickSelect") })
    .click()
  await page
    .getByRole("button", {
      name: uiText("en-US", "timeFilter.presets.1h"),
      exact: true,
    })
    .click()
  await expect(page.locator("main .recharts-wrapper")).toHaveCount(2)
  await expect(errors).toHaveCount(0)
  await expect(score).toHaveText("75.0")
  await page.screenshot({
    path: info.outputPath("trend-recovered.png"),
    animations: "disabled",
  })
  stats.tasks = []
  await page
    .getByRole("button", {
      name: uiText("en-US", "common.refresh"),
      exact: true,
    })
    .click()
  await expect(empty).toHaveCount(2)
  await expect(score).toHaveText("75.0")
  expect(fixture.unexpected).toEqual([])
})

test("a one-shot list explains the fixed scope without locking the job picker", async ({
  page,
}, info) => {
  const { jobs, stats } = fixedBatch()
  const fixture = await qualityPage(page, "en-US", "list", {
    jobs,
    pointStats: stats,
    timeRange: { range: "7d" },
    triggerName: "Last 7 days",
  })
  const hint = page.getByText(
    uiText("en-US", "diagnose.badcase.fixedTaskScope")
  )
  await expect(hint).toBeVisible()
  const picker = page.getByRole("combobox", { name: /Diagnosis Job/ })
  await expect(picker).toBeEnabled()
  await page.screenshot({
    path: info.outputPath("fixed-list.png"),
    animations: "disabled",
  })
  await picker.click()
  await page.getByRole("option", { name: "Nightly review" }).click()
  await expect(hint).toBeHidden()
  await expect
    .poll(() => fixture.recordsRequests.at(-1)?.searchParams.has("start_time"))
    .toBe(true)
  expect(fixture.unexpected).toEqual([])
})

for (const failure of ["point", "metadata"] as const) {
  test(`a loaded trend survives a fixed ${failure} failure after switching jobs`, async ({
    page,
  }, info) => {
    const { jobs, stats } = fixedBatch()
    const { statsRequests, unexpected } = await qualityPage(
      page,
      "en-US",
      "overview",
      {
        jobs,
        stats,
        statsByJob: {
          job: stats,
          ordinary: { ...stats, tasks: [] },
        },
        pointStats: stats,
        now: "2026-11-01T14:20:00+08:00",
        timeRange: { range: "1h" },
        triggerName: "Last hour",
      }
    )
    const score = page.locator("main article strong").first()
    const charts = page.locator("main .recharts-wrapper")
    const picker = page.getByRole("combobox", { name: /Diagnosis Job/ })
    await expect(score).toHaveText("75.0")
    await picker.click()
    await page.getByRole("option", { name: "Nightly review" }).click()
    await expect(picker).toContainText("Nightly review")
    let attempts = 0
    let finishRetry!: () => void
    const pendingRetry = new Promise<void>((resolve) => {
      finishRetry = resolve
    })
    await page.route("**/diagnose/**", async (route) => {
      const url = new URL(route.request().url())
      const matches =
        failure === "metadata"
          ? url.pathname.endsWith("/tasks/batch")
          : url.pathname.endsWith("/stats") &&
            url.searchParams.get("task_uuid") === "batch"
      if (matches) attempts++
      if (matches && attempts === 1)
        return route.fulfill({
          status: 503,
          json: { code: 5001, message: "Batch unavailable" },
        })
      if (matches) await pendingRetry
      return route.fallback()
    })
    const start = statsRequests.length
    const windowReads = () =>
      statsRequests
        .slice(start)
        .filter(
          (url) =>
            url.searchParams.get("job_uuid") === "job" &&
            !url.searchParams.has("task_uuid")
        )
    await picker.click()
    await page.getByRole("option", { name: /Delivery/ }).click()
    const retry = page.getByRole("button", { name: "Retry", exact: true })
    await expect(retry).toBeVisible()
    await expect(
      page.getByText(uiText("en-US", "diagnose.overview.batchLoadError"))
    ).toBeVisible()
    expect(new URL(page.url()).searchParams.has("task")).toBe(false)
    await expect.poll(() => windowReads().length).toBe(1)
    await expect(score).toHaveText("—")
    await expect(charts).toHaveCount(2)
    await expect(
      page.getByText(uiText("en-US", "diagnose.overview.trendNoTask"))
    ).toHaveCount(0)
    await page.screenshot({
      path: info.outputPath(`batch-${failure}-error.png`),
      animations: "disabled",
    })
    await retry.click()
    try {
      await expect.poll(() => attempts).toBe(2)
      await expect(
        page.getByText(uiText("en-US", "common.loading"), { exact: true })
      ).toBeVisible()
      await expect(charts).toHaveCount(2)
      await expect(score).toHaveText("—")
    } finally {
      finishRetry()
    }
    await expect(score).toHaveText("75.0")
    await expect(retry).toBeHidden()
    await expect(charts).toHaveCount(2)
    expect(attempts).toBe(2)
    expect(windowReads()).toHaveLength(1)
    expect(unexpected).toEqual([])
    await page.screenshot({
      path: info.outputPath(`batch-${failure}-recovered.png`),
      animations: "disabled",
    })
  })
}
