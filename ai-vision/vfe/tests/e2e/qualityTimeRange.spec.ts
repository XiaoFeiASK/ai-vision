import { expect, test } from "@playwright/test"
import { uiText } from "./traceLabs.fixtures"
import { qualityPage } from "./qualityOverview.fixtures"

// Match the UTC fixtures when selecting calendar days and boundary times.
test.use({ timezoneId: "UTC" })

for (const language of ["zh-CN", "en-US", "ja-JP"]) {
  test(`${language}: quality range limit blocks Apply and recovers after shortening the range`, async ({
    page,
  }, testInfo) => {
    const fixture = await qualityPage(page, language)
    const hint = uiText(language, "timeFilter.maxRangeHint").replace(
      "{{days}}",
      "7"
    )
    await expect(page.locator("main").getByRole("status")).toContainText(hint)
    expect(fixture.statsRequests).toHaveLength(0)
    await fixture.trigger.click()
    const popover = page.getByRole("dialog")
    const apply = popover.getByRole("button", {
      name: uiText(language, "timeFilter.apply"),
      exact: true,
    })
    await expect(apply).toBeDisabled()
    const notice = popover.getByRole("status").filter({ hasText: hint })
    await expect(notice).toHaveText(hint)
    await expect(apply).toHaveAccessibleDescription(hint)
    await popover.screenshot({
      path: testInfo.outputPath(`quality-range-disabled-${language}.png`),
    })
    // Seven calendar dates, from midnight to 23:59, are within 168 hours.
    await popover
      .locator("button[data-day]")
      .filter({ hasText: /^19$/ })
      .click()
    await expect(apply).toBeEnabled()
    await expect(notice).toHaveCount(0)
    await apply.click()
    await expect(popover).toHaveCount(0)
    await expect.poll(() => fixture.statsRequests.length).toBeGreaterThan(0)
    for (const url of fixture.statsRequests) {
      const from = Date.parse(url.searchParams.get("start_time")!)
      const to = Date.parse(url.searchParams.get("end_time")!)
      expect(to - from).toBeLessThanOrEqual(7 * 24 * 60 * 60 * 1000)
    }
    expect(fixture.unexpected).toEqual([])
  })
}

test("the Bad Case list keeps unrestricted custom ranges", async ({ page }) => {
  const fixture = await qualityPage(page, "en-US", "list")
  await fixture.trigger.click()
  const popover = page.getByRole("dialog")
  await expect(
    popover.getByRole("button", { name: "Apply", exact: true })
  ).toBeEnabled()
  await expect(
    popover.getByRole("status").filter({ hasText: "Please shorten" })
  ).toHaveCount(0)
})

for (const [source, options] of [
  ["URL", { timeRange: { range: "month" } }],
  ["saved preference", { storedRange: "month" }],
] as const) {
  test(`Quality overview queries seven days when month comes from the ${source}`, async ({
    page,
  }) => {
    const fixture = await qualityPage(page, "en-US", "overview", {
      ...options,
      triggerName: "Last 7 days",
    })

    await expect.poll(() => fixture.statsRequests.length).toBeGreaterThan(0)
    for (const url of fixture.statsRequests) {
      expect(url.searchParams.get("start_time")).toBe("2026-10-22 00:00:00")
      expect(url.searchParams.get("end_time")).toBe("2026-10-28 23:59:59")
    }
    expect(fixture.unexpected).toEqual([])
  })
}

test("the Bad Case list queries the month to date", async ({ page }) => {
  const fixture = await qualityPage(page, "en-US", "list", {
    timeRange: { range: "month" },
    triggerName: "This month",
  })

  await expect.poll(() => fixture.recordsRequests.length).toBeGreaterThan(0)
  for (const url of fixture.recordsRequests) {
    expect(url.searchParams.get("start_time")).toBe("2026-10-01 00:00:00")
    expect(url.searchParams.get("end_time")).toBe("2026-10-28 12:00:00")
  }
  expect(fixture.unexpected).toEqual([])
})

test("the limit includes the selected time: exactly seven days is valid, one minute more is blocked", async ({
  page,
}) => {
  const fixture = await qualityPage(page, "en-US")
  await fixture.trigger.click()
  const popover = page.getByRole("dialog")
  const apply = popover.getByRole("button", { name: "Apply", exact: true })
  await popover.locator("button[data-day]").filter({ hasText: /^20$/ }).click()
  await expect(apply).toBeDisabled()
  await popover.getByRole("button", { name: "23:59", exact: true }).click()
  const timePopover = page.getByRole("dialog").last()
  await timePopover
    .getByRole("button", { name: "00", exact: true })
    .first()
    .click()
  await timePopover
    .getByRole("button", { name: "00", exact: true })
    .last()
    .click()
  await page.keyboard.press("Escape")
  await expect(apply).toBeEnabled()
  await popover
    .getByRole("button", { name: "00:00", exact: true })
    .last()
    .click()
  await timePopover
    .getByRole("button", { name: "01", exact: true })
    .last()
    .click()
  await page.keyboard.press("Escape")
  await expect(apply).toBeDisabled()
  expect(fixture.statsRequests).toHaveLength(0)
})

test.describe("New York daylight saving boundaries", () => {
  test.use({ timezoneId: "America/New_York" })

  const hint =
    "You can query up to 7 days of data. Please shorten the time range."

  test("the seven-calendar-day preset still queries across autumn fallback", async ({
    page,
  }, testInfo) => {
    const fixture = await qualityPage(page, "en-US", "overview", {
      now: "2026-11-03T12:00:00-05:00",
      timeRange: { range: "7d" },
      triggerName: "Last 7 days",
    })

    await expect.poll(() => fixture.statsRequests.length).toBeGreaterThan(0)
    for (const url of fixture.statsRequests) {
      expect(url.searchParams.get("start_time")).toBe("2026-10-28 00:00:00")
      expect(url.searchParams.get("end_time")).toBe("2026-11-03 23:59:59")
    }
    await expect(
      page.locator("main").getByRole("status").filter({ hasText: hint })
    ).toHaveCount(0)

    await fixture.trigger.click()
    const popover = page.getByRole("dialog")
    await popover.getByRole("tab", { name: "Custom", exact: true }).click()
    await expect(
      popover.getByRole("button", { name: "Apply", exact: true })
    ).toBeEnabled()
    await expect(
      popover.getByRole("status").filter({ hasText: hint })
    ).toHaveCount(0)
    await popover.screenshot({
      path: testInfo.outputPath("quality-range-ny-autumn-preset-valid.png"),
    })
    expect(fixture.unexpected).toEqual([])
  })

  test("an exact seven-day custom range remains applicable across autumn fallback", async ({
    page,
  }, testInfo) => {
    const fixture = await qualityPage(page, "en-US", "overview", {
      now: "2026-11-08T12:00:00-05:00",
      timeRange: {
        from: "2026-11-01T00:00:00-04:00",
        to: "2026-11-08T00:00:00-05:00",
      },
      triggerName: /2026-11-01/,
    })

    await expect.poll(() => fixture.statsRequests.length).toBeGreaterThan(0)
    for (const url of fixture.statsRequests) {
      expect(url.searchParams.get("start_time")).toBe("2026-11-01 00:00:00")
      expect(url.searchParams.get("end_time")).toBe("2026-11-08 00:00:00")
    }
    await expect(
      page.locator("main").getByRole("status").filter({ hasText: hint })
    ).toHaveCount(0)

    await fixture.trigger.click()
    const popover = page.getByRole("dialog")
    const apply = popover.getByRole("button", { name: "Apply", exact: true })
    await expect(apply).toBeEnabled()
    await expect(
      popover.getByRole("status").filter({ hasText: hint })
    ).toHaveCount(0)
    await popover.screenshot({
      path: testInfo.outputPath("quality-range-ny-autumn-exact-seven-days.png"),
    })
    const requestsBeforeApply = fixture.statsRequests.length
    await apply.click()
    await expect(popover).toHaveCount(0)
    await expect
      .poll(() => fixture.statsRequests.length)
      .toBeGreaterThan(requestsBeforeApply)
    expect(fixture.statsRequests.at(-1)?.searchParams.get("start_time")).toBe(
      "2026-11-01 00:00:00"
    )
    expect(fixture.statsRequests.at(-1)?.searchParams.get("end_time")).toBe(
      "2026-11-08 00:00:00"
    )
    expect(fixture.unexpected).toEqual([])
  })

  test("seven days plus one minute is blocked across spring forward", async ({
    page,
  }, testInfo) => {
    const fixture = await qualityPage(page, "en-US", "overview", {
      now: "2026-03-15T12:00:00-04:00",
      timeRange: {
        from: "2026-03-08T00:00:00-05:00",
        to: "2026-03-15T00:01:00-04:00",
      },
      triggerName: /2026-03-08/,
    })

    await expect(
      page.locator("main").getByRole("status").filter({ hasText: hint })
    ).toHaveText(hint)
    expect(fixture.statsRequests).toHaveLength(0)
    await fixture.trigger.click()
    const popover = page.getByRole("dialog")
    const apply = popover.getByRole("button", { name: "Apply", exact: true })
    await expect(apply).toBeDisabled()
    await expect(
      popover.getByRole("status").filter({ hasText: hint })
    ).toHaveText(hint)
    await expect(apply).toHaveAccessibleDescription(hint)
    await popover.screenshot({
      path: testInfo.outputPath("quality-range-ny-spring-over-limit.png"),
    })
    expect(fixture.statsRequests).toHaveLength(0)
    expect(fixture.unexpected).toEqual([])
  })
})
