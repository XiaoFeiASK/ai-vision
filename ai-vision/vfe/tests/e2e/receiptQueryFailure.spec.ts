import { expect, test } from "@playwright/test"
import type { AgentQueryPayload } from "../../src/agents/types"
import {
  guideAgent,
  guideFixture,
  guideSpace,
  type FixtureState,
} from "./productGuide.fixtures"

for (const [standalone, product] of [
  [false, "Codex"],
  [false, "__proto__"],
  [true, "__proto__"],
] as const) {
  test(`${standalone ? "standalone receipt" : "receipt"} with ${product} shows an error when every query fails, then retries the same selection and bounds, including zero usage`, async ({
    page,
  }) => {
    const state: FixtureState = { runs: 0, unexpected: [] }
    const summaries: AgentQueryPayload[] = []
    const spacePath = `/api/v2/spaces/${guideSpace}`
    let recovered = false
    await page.clock.setFixedTime(new Date("2026-10-28T12:00:00Z"))
    await page.addInitScript(() => localStorage.setItem("language", "en-US"))
    await page.route("**/api/**", async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const body = request.postData() ? request.postDataJSON() : null
      const ok = (data: unknown) =>
        route.fulfill({ json: { code: 0, message: "success", data } })
      if (url.pathname === `${spacePath}/agents`) {
        return ok({
          agents: [
            {
              uuid: guideAgent,
              agent_product: product,
              agent_name: product,
              runtime_type: "codex",
              category: "agent",
            },
            {
              uuid: "22222222-2222-4222-8222-222222222222",
              agent_product: "ClaudeCode",
              agent_name: "ClaudeCode",
              runtime_type: "claudecode",
              category: "agent",
            },
          ],
          agent_types: [],
        })
      }
      if (
        url.pathname.startsWith(`${spacePath}/agent-products/`) &&
        url.pathname.endsWith("/signoz/query") &&
        body?.queryKey?.endsWith(".dashboard.summary")
      ) {
        summaries.push(body)
        if (!recovered)
          return route.fulfill({
            status: 503,
            json: { code: 503, message: "Unavailable" },
          })
        const row = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 }
        return ok({
          queryKey: body.queryKey,
          columns: Object.keys(row).map((key) => ({ key, type: "number" })),
          rows: [row],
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
      standalone
        ? "/receipt-spa"
        : `/receipt?spaceId=${guideSpace}&agents=${product}&range=3h`
    )
    const save = page.getByRole("button", { name: "Save receipt" })
    const total = page.getByText("Total tokens", { exact: true })
    const retry = page.getByRole("button", { name: "Retry", exact: true })
    const selectedCount = standalone ? 2 : 1
    await expect(retry).toBeVisible()
    const initialCount = summaries.length
    expect(initialCount).toBeGreaterThanOrEqual(selectedCount)
    const initialBounds = summaries
      .slice(-selectedCount)
      .map((summary) => JSON.stringify(summary.timeRange))
      .sort()
    if (standalone) {
      await expect(save).toHaveCount(0)
    } else {
      await expect(save).toBeDisabled()
    }
    await expect(total).toHaveCount(0)
    const originalUrl = page.url()
    await page.clock.setFixedTime(new Date("2026-10-28T12:05:00Z"))
    recovered = true
    await retry.click()
    if (!standalone) await expect(save).toBeEnabled()
    await expect(retry).toHaveCount(0)
    await expect(total.locator("+ p")).toHaveText("0")
    await expect(page).toHaveURL(originalUrl)
    expect(summaries).toHaveLength(initialCount + selectedCount)
    expect(
      summaries
        .slice(initialCount)
        .map((summary) => JSON.stringify(summary.timeRange))
        .sort()
    ).toEqual(initialBounds)
    expect(state.unexpected).toEqual([])
    if (standalone) return
    const download = page.waitForEvent("download")
    await save.click()
    expect((await download).suggestedFilename()).toMatch(
      /^ai-vision-receipt-.*\.png$/
    )
  })
}
