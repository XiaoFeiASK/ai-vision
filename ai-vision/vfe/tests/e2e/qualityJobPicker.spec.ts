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
