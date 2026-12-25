import { expect, test, type Page } from "@playwright/test"
import type { AgentQueryPayload } from "../../src/agents/types"
import {
  guideAgent,
  guideFixture,
  guideSpace,
  type FixtureState,
} from "./productGuide.fixtures"

test.use({ timezoneId: "UTC" })

const now = "2026-10-28T12:00:00.000Z"
const monthStart = "2026-10-01T00:00:00.000Z"
const monthEnd = "2026-10-31T23:59:59.000Z"
const presetStart = "2026-10-28T09:00:00.000Z"
const monthLabel = "2026-10-01 00:00 ~ 2026-10-31 23:59"
const presetLabel = "Last 3 hours"
const summaryKey = "codex.dashboard.summary"
const summaryPath = `/api/v2/spaces/${guideSpace}/agent-products/Codex/signoz/query`
const claudePath = `/api/v2/spaces/${guideSpace}/agent-products/ClaudeCode/signoz/query`
const claudeAgent = {
  uuid: "22222222-2222-4222-8222-222222222222",
  agent_product: "ClaudeCode",
  agent_name: "ClaudeCode",
  runtime_type: "claudecode",
  category: "agent",
}
const summaryRow = {
  input_tokens: 100,
  output_tokens: 20,
  cache_read_tokens: 0,
  total_sessions: 1,
  request_count: 1,
  active_time_ms: 1000,
}

async function openReceipt(
  page: Page,
  params: Record<string, string> = {},
  fixedNow = now,
  extraAgents: (typeof claudeAgent)[] = []
) {
  const state: FixtureState = { runs: 0, unexpected: [] }
  const summaries: AgentQueryPayload[] = []
  await page.clock.setFixedTime(new Date(fixedNow))
  await page.addInitScript(() => localStorage.setItem("language", "en-US"))
  await page.route("**/api/**", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const body = request.postData() ? request.postDataJSON() : null
    const ok = (data: unknown) =>
      route.fulfill({ json: { code: 0, message: "success", data } })
    if (url.pathname === `/api/v2/spaces/${guideSpace}/agents`) {
      return ok({
        agents: [
          {
            uuid: guideAgent,
            agent_product: "Codex",
            agent_name: "Codex",
            runtime_type: "codex",
            category: "agent",
          },
          ...extraAgents,
        ],
        agent_types: [],
      })
    }
    if (
      (url.pathname === summaryPath && body?.queryKey === summaryKey) ||
      (url.pathname === claudePath &&
        body?.queryKey === "claude_code.dashboard.summary")
    ) {
      summaries.push(body)
      return ok({
        queryKey: body.queryKey,
        columns: Object.keys(summaryRow).map((key) => ({
          key,
          type: "number",
        })),
        rows: [summaryRow],
        meta: { encrypted: false, query_time_ms: 1 },
      })
    }
    const result = guideFixture(
      url.pathname,
      request.method(),
      body,
      state,
      url.searchParams
    )
    await route.fulfill({ status: result.status, json: result.body })
  })

  await page.goto(
    `/receipt?${new URLSearchParams({ spaceId: guideSpace, ...params })}`
  )

  const header = page.locator("header")
  return {
    header,
    summaries,
    async expectRange(
      label: string,
      params: Record<string, string>,
      printedPeriod: string
    ) {
      await expect(page).toHaveURL(
        (url) =>
          url.pathname === "/receipt" &&
          url.searchParams.get("agents") === "Codex" &&
          ["range", "from", "to"].every(
            (key) => url.searchParams.get(key) === (params[key] ?? null)
          )
      )
      await expect(header.getByRole("button", { name: label })).toBeVisible()
      await expect(page.getByText(printedPeriod, { exact: true })).toBeVisible()
      await expect(
        page.getByRole("button", { name: "Save receipt" })
      ).toBeEnabled()
      expect(state.unexpected).toEqual([])
    },
    async expectSummaries(...bounds: [from: string, to: string][]) {
      await expect
        .poll(() => summaries)
        .toEqual(
          bounds.map(([from, to]) =>
            expect.objectContaining({
              queryKey: summaryKey,
              scope: "personal",
              timeRange: {
                type: "absolute",
                from: Date.parse(from),
                to: Date.parse(to),
              },
            })
          )
        )
    },
  }
}

async function chooseShortPreset(
  page: Page,
  header: ReturnType<Page["locator"]>,
  label: string
) {
  await header.getByRole("button", { name: label }).click()
  const picker = page.getByRole("dialog")
  await picker.getByRole("tab", { name: "Quick select" }).click()
  await picker.getByRole("button", { name: presetLabel }).click()
}

test("duplicate receipt agents count Codex once", async ({ page }) => {
  const receipt = await openReceipt(
    page,
    { agents: "Codex,Codex", range: "3h" },
    now,
    [claudeAgent]
  )
  await expect(page.getByText("100.0%", { exact: true })).toBeVisible()
  await receipt.expectSummaries([presetStart, now])
  await receipt.expectRange(
    presetLabel,
    { range: "3h" },
    "2026-10-28 ~ 2026-10-28"
  )
  await expect(page.getByText("1 / 2", { exact: true })).toBeVisible()
  await expect(page.locator("p").filter({ hasText: /^120$/ })).toBeVisible()
})

test("duplicate receipt agents preserve first-seen order after trimming", async ({
  page,
}) => {
  const receipt = await openReceipt(
    page,
    { agents: " ClaudeCode ,Codex,, ClaudeCode,Codex ", range: "3h" },
    now,
    [claudeAgent]
  )
  await expect(page.getByText("50.0%", { exact: true })).toHaveCount(2)
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("agents") === "ClaudeCode,Codex"
  )
  expect(receipt.summaries.map((summary) => summary.queryKey).sort()).toEqual([
    "claude_code.dashboard.summary",
    summaryKey,
  ])
  await expect(page.locator("p").filter({ hasText: /^240$/ })).toBeVisible()
})

test("a receipt without URL time defaults to the month and keeps a selected preset", async ({
  page,
}) => {
  const receipt = await openReceipt(page)
  await receipt.expectRange(
    monthLabel,
    { from: monthStart, to: monthEnd },
    "2026-10-01 ~ 2026-10-31"
  )

  await receipt.expectSummaries([monthStart, monthEnd])

  await chooseShortPreset(page, receipt.header, monthLabel)
  await receipt.expectRange(
    presetLabel,
    { range: "3h" },
    "2026-10-28 ~ 2026-10-28"
  )
  await receipt.expectSummaries([monthStart, monthEnd], [presetStart, now])
})

test("a receipt keeps a custom range applied from the picker", async ({
  page,
}) => {
  const receipt = await openReceipt(page)
  await receipt.expectSummaries([monthStart, monthEnd])
  await receipt.header.getByRole("button", { name: monthLabel }).click()
  const picker = page.getByRole("dialog")
  await picker.getByRole("button", { name: /October 19th, 2026/ }).click()
  await picker.getByRole("button", { name: "Apply", exact: true }).click()

  const from = "2026-10-01T00:00:00.000+00:00"
  const to = "2026-10-19T23:59:00.000+00:00"
  await receipt.expectRange(
    "2026-10-01 00:00 ~ 2026-10-19 23:59",
    { from, to },
    "2026-10-01 ~ 2026-10-19"
  )
  await receipt.expectSummaries([monthStart, monthEnd], [from, to])
})

test("an explicit preset survives opening a receipt and returning via browser history", async ({
  page,
}) => {
  const params = { range: "3h" }
  const receipt = await openReceipt(page, params)
  await receipt.expectRange(presetLabel, params, "2026-10-28 ~ 2026-10-28")
  await receipt.expectSummaries([presetStart, now])

  await page.getByRole("link", { name: "Settings", exact: true }).click()
  await expect(page).toHaveURL((url) => url.pathname === "/settings")
  await page.goBack()
  await receipt.expectRange(presetLabel, params, "2026-10-28 ~ 2026-10-28")
  await receipt.expectSummaries([presetStart, now])

  await page.getByRole("link", { name: "Settings", exact: true }).click()
  await page.getByRole("button", { name: "Help", exact: true }).click()
  await page.getByRole("menuitem", { name: "Monthly AI Review" }).click()
  await receipt.expectRange(
    monthLabel,
    { from: monthStart, to: monthEnd },
    "2026-10-01 ~ 2026-10-31"
  )
  await receipt.expectSummaries([presetStart, now], [monthStart, monthEnd])
})

test("a custom deep link keeps both epoch bounds", async ({ page }) => {
  const from = "2026-10-02T10:00:00.000Z"
  const to = "2026-10-03T11:00:00.000Z"
  const params = { from: String(Date.parse(from)), to: String(Date.parse(to)) }
  const receipt = await openReceipt(page, params)
  await receipt.expectRange(
    "2026-10-02 10:00 ~ 2026-10-03 11:00",
    params,
    "2026-10-02 ~ 2026-10-03"
  )
  await receipt.expectSummaries([from, to])
})

test.describe("near a local calendar month boundary", () => {
  test.use({ timezoneId: "Asia/Shanghai" })

  test("Monthly AI Review changes the open receipt to the full local month and Back restores the preset", async ({
    page,
  }) => {
    // November 1, 01:00 in Shanghai is still October 31 in UTC.
    const localNow = "2026-10-31T17:00:00.000Z"
    const localMonthStart = "2026-10-31T16:00:00.000Z"
    const localMonthEnd = "2026-11-30T15:59:59.000Z"
    const localPresetStart = "2026-10-31T14:00:00.000Z"
    const localMonthLabel = "2026-11-01 00:00 ~ 2026-11-30 23:59"
    const localMonthParams = { from: localMonthStart, to: localMonthEnd }

    const receipt = await openReceipt(page, {}, localNow)
    await receipt.expectRange(
      localMonthLabel,
      localMonthParams,
      "2026-11-01 ~ 2026-11-30"
    )
    await receipt.expectSummaries([localMonthStart, localMonthEnd])

    await chooseShortPreset(page, receipt.header, localMonthLabel)
    await receipt.expectRange(
      presetLabel,
      { range: "3h" },
      "2026-10-31 ~ 2026-11-01"
    )
    await receipt.expectSummaries(
      [localMonthStart, localMonthEnd],
      [localPresetStart, localNow]
    )
    const shortReceiptUrl = page.url()

    await page.getByRole("button", { name: "Help", exact: true }).click()
    await page.getByRole("menuitem", { name: "Monthly AI Review" }).click()
    await receipt.expectRange(
      localMonthLabel,
      localMonthParams,
      "2026-11-01 ~ 2026-11-30"
    )
    await receipt.expectSummaries(
      [localMonthStart, localMonthEnd],
      [localPresetStart, localNow],
      [localMonthStart, localMonthEnd]
    )

    await page.goBack()
    await expect(page).toHaveURL(shortReceiptUrl)
    await receipt.expectRange(
      presetLabel,
      { range: "3h" },
      "2026-10-31 ~ 2026-11-01"
    )
    // The fixed clock keeps the short result within the query cache TTL.
    await receipt.expectSummaries(
      [localMonthStart, localMonthEnd],
      [localPresetStart, localNow],
      [localMonthStart, localMonthEnd]
    )
  })
})
