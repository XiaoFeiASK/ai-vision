import { expect, test } from "@playwright/test"
import type { DiagnosisStatsResponse } from "../../src/components/diagnose/types"
import { qualityPage } from "./qualityOverview.fixtures"
import { uiText } from "./traceLabs.fixtures"

const historicalTaskUuid = "historical-batch"
const currentTaskUuid = "current-batch"
const refreshInterval = 30_000

function statsFixture(
  taskUuid: string,
  time: string,
  score: number
): DiagnosisStatsResponse {
  const categories = ["outcome", "process", "safety", "system"].map((id) => ({
    id,
    name: id,
    score: id === "outcome" ? score : null,
    diagnosers:
      id === "outcome"
        ? [
            {
              uuid: `${taskUuid}-delivery`,
              name: "Delivery quality",
              weight: 1,
              score,
              score_role: "quality" as const,
              metrics: [],
            },
          ]
        : [],
  }))
  return {
    categories: categories.map(({ id, name }) => ({ id, name })),
    tasks: [
      {
        task_uuid: taskUuid,
        time,
        target_type: "trace",
        target_count: 3,
        schema_version: 3,
        score_policy_version: "lightweight-v1",
        source_complete: true,
        definition_source: "task_snapshot",
        global: { score, categories },
      },
    ],
  }
}

const historicalStats = statsFixture(
  historicalTaskUuid,
  "2026-10-20T10:00:00",
  76
)
const currentStats = statsFixture(currentTaskUuid, "2026-10-28T11:40:00", 41)
const pointStats: DiagnosisStatsResponse = {
  categories: historicalStats.categories,
  tasks: [...historicalStats.tasks, ...currentStats.tasks],
}

test.use({ timezoneId: "Asia/Shanghai" })

for (const mode of ["manual", "auto", "visibility"] as const) {
  test(`a historical Task outside the range survives ${mode} refresh`, async ({
    page,
  }) => {
    const fixture = await qualityPage(page, "zh-CN", "overview", {
      now: "2026-10-28T12:00:00Z",
      timeRange: { range: "1h" },
      triggerName: uiText("zh-CN", "timeFilter.presets.1h"),
      refreshIntervalMs: mode === "manual" ? undefined : refreshInterval,
      taskUuid: historicalTaskUuid,
      stats: currentStats,
      pointStats,
    })
    const historicalNotice = page.getByText(
      uiText("zh-CN", "diagnose.overview.historicalBatch"),
      { exact: true }
    )
    const score = page.locator("article[data-quality-guide=scores] strong")
    const historicalPointReads = () =>
      fixture.statsRequests.filter(
        (url) => url.searchParams.get("task_uuid") === historicalTaskUuid
      ).length

    await expect(historicalNotice).toBeVisible()
    await expect(score).toHaveText("76.0")
    expect(new URL(page.url()).searchParams.get("task")).toBe(
      historicalTaskUuid
    )
    expect(fixture.taskRequests.length).toBeGreaterThan(0)
    expect(historicalPointReads()).toBeGreaterThan(0)
    const taskReadsBeforeRefresh = fixture.taskRequests.length
    const pointReadsBeforeRefresh = historicalPointReads()

    if (mode === "manual") {
      await page
        .getByRole("button", {
          name: uiText("zh-CN", "common.refresh"),
          exact: true,
        })
        .click()
    } else if (mode === "auto") {
      await page.clock.fastForward(refreshInterval)
    } else {
      await page.clock.fastForward(refreshInterval / 2)
      await page.clock.setSystemTime(new Date("2026-10-28T12:00:31Z").getTime())
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange"))
      )
    }

    await expect
      .poll(() => fixture.taskRequests.length)
      .toBeGreaterThan(taskReadsBeforeRefresh)
    await expect
      .poll(historicalPointReads)
      .toBeGreaterThan(pointReadsBeforeRefresh)
    await expect(historicalNotice).toBeVisible()
    await expect(score).toHaveText("76.0")
    expect(new URL(page.url()).searchParams.get("task")).toBe(
      historicalTaskUuid
    )

    if (mode === "manual") {
      await fixture.trigger.click()
      await page
        .getByRole("button", {
          name: uiText("zh-CN", "timeFilter.presets.3h"),
          exact: true,
        })
        .click()
      await expect
        .poll(() => new URL(page.url()).searchParams.get("task"))
        .toBe(null)
      await expect(historicalNotice).toBeHidden()
      await expect(score).toHaveText("41.0")
    }

    expect(fixture.unexpected).toEqual([])
  })
}
