import { expect, test } from "@playwright/test"
import { qualityPage } from "./qualityOverview.fixtures"
import { uiText } from "./traceLabs.fixtures"

import type { DiagnosisStatsResponse } from "../../src/components/diagnose/types"

const skippedTrace = "a1111111111111111111111111111111"
const scoredTrace = "b2222222222222222222222222222222"
const statsFixture = (mixed = false): DiagnosisStatsResponse => {
  const good = Number(mixed)
  const categories = ["outcome", "process", "safety", "system"].map((id) => ({
    id,
    name: id,
    score: null,
    diagnosers:
      id === "outcome"
        ? [
            {
              uuid: "delivery",
              name: "Actual Delivery Check",
              weight: 1,
              score: null,
              score_role: "quality" as const,
              metrics: [
                {
                  id: "task_completion",
                  name: "Delivery",
                  total: good,
                  good,
                  bad: 0,
                  failed: 0,
                  skipped: 1,
                  score: null,
                },
              ],
            },
          ]
        : [],
  }))
  return {
    categories: categories.map(({ id, name }) => ({ id, name })),
    tasks: [
      {
        task_uuid: "batch",
        time: "2026-10-28T10:00:00",
        target_type: "trace",
        target_count: 1 + good,
        schema_version: 3,
        score_policy_version: "lightweight-v1",
        source_complete: true,
        definition_source: "task_snapshot",
        skip_reasons: { delivery: { missing_required_evidence: 1 } },
        check_examples: {
          skipped: [
            {
              trace_id: skippedTrace,
              diagnoser_uuid: "delivery",
              reason: "missing_required_evidence",
              phase: "applicability",
              evidence: ["executed_artifact"],
            },
          ],
          evaluated: mixed
            ? [
                {
                  trace_id: scoredTrace,
                  diagnoser_uuid: "delivery",
                  good: 1,
                  bad: 0,
                },
              ]
            : [],
        },
        global: { score: null, categories },
      },
    ],
  }
}

test.use({
  timezoneId: "UTC",
  permissions: ["clipboard-read", "clipboard-write"],
})

for (const [scenario, language] of [
  ["all-skipped", "en-US"],
  ["mixed", "en-US"],
  ["historical", "en-US"],
  ["all-skipped", "zh-CN"],
  ["all-skipped", "ja-JP"],
]) {
  test(`${scenario} · ${language}`, async ({ page }, testInfo) => {
    const stats = statsFixture(scenario === "mixed")
    const historical = scenario === "historical" ? statsFixture() : undefined
    if (historical) {
      delete historical.tasks[0].check_examples
      stats.tasks[0].task_uuid = "recent"
      stats.tasks[0].time = "2026-10-28T15:00:00"
    }
    const fixture = await qualityPage(page, language, "overview", {
      stats,
      pointStats: historical,
      taskUuid: historical?.tasks[0].task_uuid,
      timeRange: { range: "7d" },
      triggerName: uiText(language, "timeFilter.presets.7d"),
    })
    const section = page.getByRole("region", {
      name: uiText(language, "diagnose.skippedChecks.title"),
    })
    await expect(section).toBeVisible()
    const scoreCard = page.locator("article[data-quality-guide=scores]")
    await expect(scoreCard.locator("strong")).toHaveText("—")
    expect((await section.boundingBox())!.y).toBeLessThan(
      (await scoreCard.boundingBox())!.y
    )
    if (scenario === "historical") {
      expect(
        fixture.statsRequests.some(
          (url) =>
            url.searchParams.get("job_uuid") === "job" &&
            url.searchParams.get("task_uuid") === historical!.tasks[0].task_uuid
        )
      ).toBe(true)
      await expect(section).toContainText(
        uiText(language, "diagnose.skippedChecks.historical")
      )
      await expect(section).toContainText("Actual Delivery Check")
      await expect(section).not.toContainText(skippedTrace)
      await expect(section).not.toContainText("Text Response Check")
    } else {
      await expect(section).toContainText(
        uiText(language, "diagnose.skippedChecks.help.executed_artifact")
      )
      const skipped = section
        .getByRole("listitem")
        .filter({ hasText: skippedTrace })
      await expect(skipped).toContainText("Actual Delivery Check")
      await skipped.getByRole("button").click()
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        skippedTrace
      )
      if (scenario === "mixed") {
        const judged = section
          .getByRole("listitem")
          .filter({ hasText: scoredTrace })
        await expect(judged).toContainText("100.0 / 100")
        await expect(judged).not.toContainText("Delivery evidence is missing")
      } else await expect(section).not.toContainText(scoredTrace)
    }
    await page.screenshot({
      path: testInfo.outputPath(`after-${scenario}-${language}.png`),
      animations: "disabled",
    })
    expect(fixture.unexpected).toEqual([])
  })
}

test("a skipped signal and a scored quality check share one trace", async ({
  page,
}, testInfo) => {
  const stats = statsFixture()
  const task = stats.tasks[0]
  const outcome = task.global.categories[0]
  const process = task.global.categories[1]
  const quality = outcome.diagnosers[0]
  process.diagnosers = [
    {
      uuid: "tool",
      name: "Tool Success Check",
      score_role: "signal",
      weight: 1,
      score: null,
      metrics: [
        {
          id: "tool_success",
          name: "Tool success",
          total: 0,
          good: 0,
          bad: 0,
          failed: 0,
          skipped: 1,
          score: null,
        },
      ],
    },
  ]
  quality.uuid = "text"
  quality.name = "Text Response Check"
  quality.score = 100
  quality.metrics = [
    {
      id: "task_completion",
      name: "Text response",
      total: 1,
      good: 1,
      bad: 0,
      failed: 0,
      skipped: 0,
      score: 100,
    },
  ]
  outcome.score = 100
  task.global.score = 100
  task.skip_reasons = { tool: { not_applicable: 1 } }
  task.check_examples = {
    skipped: [
      {
        trace_id: skippedTrace,
        diagnoser_uuid: "tool",
        phase: "applicability",
        reason: "not_applicable",
        evidence: [],
      },
    ],
    evaluated: [
      { trace_id: skippedTrace, diagnoser_uuid: "text", good: 1, bad: 0 },
    ],
  }
  const fixture = await qualityPage(page, "en-US", "overview", {
    stats,
    timeRange: { range: "7d" },
    triggerName: "Last 7 days",
  })
  const section = page.getByRole("region", {
    name: uiText("en-US", "diagnose.skippedChecks.title"),
  })
  const skip = section
    .getByRole("listitem")
    .filter({ hasText: "Tool Success Check" })
  const scored = section
    .getByRole("listitem")
    .filter({ hasText: "Text Response Check" })
  await expect(skip).toContainText(skippedTrace)
  await expect(skip).not.toContainText("100.0 / 100")
  await expect(scored).toContainText(skippedTrace)
  await expect(scored).toContainText("100.0 / 100")
  await expect(
    page.locator("article[data-quality-guide=scores] strong")
  ).toHaveText("100.0")
  await page.screenshot({
    path: testInfo.outputPath("after-mixed-checks-en-US.png"),
    animations: "disabled",
  })
  expect(fixture.unexpected).toEqual([])
})

test("expands retained examples and distinguishes omitted checks", async ({
  page,
}) => {
  const stats = statsFixture()
  const task = stats.tasks[0]
  task.target_count = 25
  task.skip_reasons!.delivery.missing_required_evidence = 25
  task.global.categories[0].diagnosers[0].metrics[0].skipped = 25
  const examples = task.check_examples!
  const example = examples.skipped[0]
  examples.skipped = Array.from({ length: 20 }, (_, i) => ({
    ...example,
    trace_id: `trace-${i + 1}`,
  }))
  await qualityPage(page, "en-US", "overview", {
    stats,
    timeRange: { range: "7d" },
    triggerName: "Last 7 days",
  })
  const section = page.getByRole("region", { name: "Skipped checks" })
  await expect(section).toContainText("20 of 25")
  const more = section.getByText("Show 17 more")
  const last = section.getByText("Trace trace-20", { exact: true })
  await expect(last).toBeHidden()
  await more.focus()
  await page.keyboard.press("Enter")
  await expect(last).toBeVisible()
  await page.keyboard.press("Enter")
  await expect(last).toBeHidden()
})

for (const language of ["en-US", "zh-CN", "ja-JP"]) {
  test(`window history without a trace ID · ${language}`, async ({
    page,
  }, testInfo) => {
    const stats = statsFixture()
    const task = stats.tasks[0]
    const check = task.global.categories[0].diagnosers.pop()!
    check.uuid = "followup"
    check.name = "Follow-up Reasonableness"
    check.metrics[0].id = "followup_reasonableness"
    check.metrics[0].name = "Follow-up reasonableness"
    task.global.categories[1].diagnosers = [check]
    task.skip_reasons = { followup: { missing_required_evidence: 1 } }
    task.check_examples!.skipped = [
      {
        trace_id: null,
        diagnoser_uuid: check.uuid,
        phase: "applicability",
        reason: "missing_required_evidence",
        evidence: ["conversation_history"],
      },
    ]
    const fixture = await qualityPage(page, language, "overview", {
      stats,
      timeRange: { range: "7d" },
      triggerName: uiText(language, "timeFilter.presets.7d"),
    })
    const section = page.getByRole("region", {
      name: uiText(language, "diagnose.skippedChecks.title"),
    })
    await expect(section).toContainText(check.name)
    await expect(section).toContainText(
      uiText(language, "diagnose.skippedChecks.help.conversation_history")
    )
    await expect(section).not.toContainText(
      uiText(language, "diagnose.skippedChecks.help.provided_context")
    )
    await expect(section).not.toContainText(
      uiText(language, "diagnose.skippedChecks.historical")
    )
    await expect(section.getByRole("button")).toHaveCount(0)
    await expect(section).not.toContainText("Trace")
    await expect(
      page.locator("article[data-quality-guide=scores] strong")
    ).toHaveText("—")
    await page.screenshot({
      path: testInfo.outputPath(`after-window-history-${language}.png`),
      animations: "disabled",
    })
    expect(fixture.unexpected).toEqual([])
  })
}
