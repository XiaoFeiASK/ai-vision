import { expect, test, type Page } from "@playwright/test"
import type { AgentQueryPayload } from "../../src/agents/types"
import {
  guideFixture,
  guideSpace,
  type FixtureState,
} from "./productGuide.fixtures"

async function openReceipt(
  page: Page,
  {
    claudeControl,
    retryGate,
    standalone = false,
    products = ["Codex", "ClaudeCode"],
    summary,
  }: {
    claudeControl?: { allowRetry: boolean }
    retryGate?: Promise<void>
    standalone?: boolean
    products?: string[]
    summary?: (
      product: string,
      attempt: number
    ) => Record<string, number | null> | null
  } = {}
) {
  const state: FixtureState = { runs: 0, unexpected: [] }
  const requests: Record<string, AgentQueryPayload[]> = Object.fromEntries(
    products.map((id) => [id, []])
  )
  await page.addInitScript(() => localStorage.setItem("language", "en-US"))
  await page.route("**/api/**", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const body = request.postData() ? request.postDataJSON() : null
    const ok = (data: unknown) =>
      route.fulfill({ json: { code: 0, message: "success", data } })
    if (url.pathname === `/api/v2/spaces/${guideSpace}/agents`) {
      return ok({
        agents: Object.keys(requests).map((product) => ({
          uuid: product,
          agent_product: product,
          agent_name: product,
          runtime_type: product === "Codex" ? "codex" : "claudecode",
          category: "agent",
        })),
        agent_types: [],
      })
    }
    const encoded = url.pathname.match(
      /agent-products\/([^/]+)\/signoz\/query$/
    )?.[1]
    const product = encoded && decodeURIComponent(encoded)
    if (product && body?.queryKey.endsWith(".dashboard.summary")) {
      requests[product].push(body)
      const attempt = requests[product].length
      const failClaude =
        product === "ClaudeCode" &&
        (claudeControl ? !claudeControl.allowRetry : attempt !== 2)
      const row = summary
        ? summary(product, attempt)
        : failClaude
          ? null
          : {
              input_tokens: product === "Codex" ? 100 : 20,
              output_tokens: 20,
              cache_read_tokens: 0,
              cache_creation_tokens: 0,
            }
      if (!row) {
        return route.fulfill({
          status: 503,
          json: { code: 503, message: "Unavailable" },
        })
      }
      if (product === "ClaudeCode") await retryGate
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
    standalone ? "/receipt-spa" : `/receipt?spaceId=${guideSpace}&range=3h`
  )
  return requests
}

async function downloadReceipt(page: Page) {
  // Inspect the actual SVG passed to the PNG rasterizer.
  await page.evaluate(() => {
    const serialize = XMLSerializer.prototype.serializeToString
    XMLSerializer.prototype.serializeToString = function (node) {
      if (
        node instanceof SVGSVGElement &&
        node.querySelector("foreignObject")
      ) {
        sessionStorage.setItem("receiptSvg", node.textContent ?? "")
      }
      return serialize.call(this, node)
    }
  })
  const download = page.waitForEvent("download")
  await page.getByRole("button", { name: "Save receipt" }).click()
  expect((await download).suggestedFilename()).toMatch(/\.png$/)
  return page.evaluate(() => sessionStorage.getItem("receiptSvg"))
}

test("partial receipt exports known usage and retries only the unavailable Agent at the original bounds", async ({
  page,
}) => {
  const requests = await openReceipt(page)
  await expect(page.getByText("100.0%", { exact: true })).toBeVisible()
  const coverage = "120 known tokens · 1 of 2 Agents loaded"
  await expect(page.getByText(coverage)).toBeVisible()
  await expect(page.getByText("Share of known usage")).toBeVisible()
  const retry = page.getByRole("button", { name: "Retry ClaudeCode" })
  await expect(retry.locator("..")).toHaveText("ClaudeCodeUnavailableRetry")

  const svg = await downloadReceipt(page)
  expect(svg).toContain(coverage)
  expect(svg).toContain("ClaudeCodeUnavailable")
  expect(svg).not.toContain("Retry")

  await retry.click()
  await expect(page.getByText("160", { exact: true })).toBeVisible()
  await expect(page.getByText("75.0%", { exact: true })).toBeVisible()
  await expect(page.getByText("25.0%", { exact: true })).toBeVisible()
  await expect(page.getByText(coverage)).toHaveCount(0)
  await expect(retry).toHaveCount(0)
  expect(requests.Codex).toHaveLength(1)
  expect(requests.ClaudeCode).toHaveLength(2)
  expect(requests.ClaudeCode[1]).toEqual(requests.ClaudeCode[0])
})

for (const change of ["selection", "time range"]) {
  test(`a late retry is ignored after a ${change} change`, async ({ page }) => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const requests = await openReceipt(page, { retryGate: gate })
    const retry = page.getByRole("button", { name: "Retry ClaudeCode" })
    await retry.click()
    await expect.poll(() => requests.ClaudeCode.length).toBe(2)
    await expect(retry).toBeDisabled()
    await expect(
      page.getByText("120 known tokens · 1 of 2 Agents loaded")
    ).toBeVisible()
    if (change === "selection") {
      await page.getByRole("checkbox", { name: "ClaudeCode" }).click()
      await expect(
        page.getByText("Total tokens", { exact: true })
      ).toBeVisible()
    } else {
      await page
        .locator("header")
        .getByRole("button", { name: "Last 3 hours" })
        .click()
      const picker = page.getByRole("dialog")
      await picker.getByRole("tab", { name: "Quick select" }).click()
      await picker.getByRole("button", { name: "Last 6 hours" }).click()
      await expect(retry).toBeEnabled()
      expect(requests.ClaudeCode).toHaveLength(3)
      expect(requests.ClaudeCode[2].timeRange).not.toEqual(
        requests.ClaudeCode[1].timeRange
      )
    }
    const finished = page.waitForEvent("requestfinished", (request) =>
      new URL(request.url()).pathname.endsWith("/ClaudeCode/signoz/query")
    )
    release()
    await finished
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        })
    )
    await expect(page.getByText("100.0%", { exact: true })).toBeVisible()
    if (change === "selection") {
      await expect(page.getByText("120", { exact: true })).toHaveCount(2)
      await expect(retry).toHaveCount(0)
    } else {
      await expect(retry).toBeEnabled()
      await expect(
        page.getByText("120 known tokens · 1 of 2 Agents loaded")
      ).toBeVisible()
    }
  })
}

test("the standalone receipt shows known coverage and retries only the failed Agent", async ({
  page,
}) => {
  const claudeControl = { allowRetry: false }
  const requests = await openReceipt(page, {
    claudeControl,
    standalone: true,
  })
  await expect(
    page.getByText("120 known tokens · 1 of 2 Agents loaded")
  ).toBeVisible()
  const codexRequests = requests.Codex.length
  const claudeRequests = requests.ClaudeCode.length
  const lastClaudeBounds = requests.ClaudeCode.at(-1)!.timeRange
  claudeControl.allowRetry = true
  await page.getByRole("button", { name: "Retry ClaudeCode" }).click()
  await expect(page.getByText("160", { exact: true })).toBeVisible()
  expect(requests.Codex).toHaveLength(codexRequests)
  expect(requests.ClaudeCode).toHaveLength(claudeRequests + 1)
  expect(requests.ClaudeCode.at(-1)!.timeRange).toEqual(lastClaudeBounds)
})

const missingUsage = {
  input_tokens: null,
  output_tokens: null,
  cache_read_tokens: null,
  request_count: 0,
  total_sessions: 0,
}
const measured = {
  input_tokens: 100,
  output_tokens: 20,
  cache_read_tokens: 0,
  cache_creation_tokens: 80,
}

test("unknown usage and a failed query cannot produce or export a zero receipt", async ({
  page,
}) => {
  await openReceipt(page, {
    summary: (product) => (product === "Codex" ? missingUsage : null),
  })
  await expect(page.getByText("Not reported", { exact: true })).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Retry ClaudeCode" })
  ).toBeVisible()
  await expect(page.getByText(/known tokens|0\.0%/)).toHaveCount(0)
  await expect(
    page.getByRole("button", { name: "Save receipt" })
  ).toBeDisabled()
})

test("unknown usage after retry preserves partial coverage in the receipt and export", async ({
  page,
}) => {
  await openReceipt(page, {
    summary: (product, attempt) => {
      if (product === "ClaudeCode") return measured
      return attempt === 1 ? null : missingUsage
    },
  })
  const coverage = "200 known tokens · 1 of 2 Agents loaded"
  await page.getByRole("button", { name: "Retry Codex" }).click()
  await expect(page.getByText("Not reported", { exact: true })).toBeVisible()
  await expect(page.getByText(coverage)).toBeVisible()
  await expect(page.getByText("0.0%", { exact: true })).toHaveCount(0)
  const svg = await downloadReceipt(page)
  expect(svg).toContain(coverage)
  expect(svg).toContain("CodexNot reported")
})

test("reported zero usage counts towards coverage", async ({ page }) => {
  await openReceipt(page, {
    summary: () => ({
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
    }),
  })
  await expect(
    page.getByText("Total tokens", { exact: true }).locator("+ p")
  ).toHaveText("0")
  await expect(page.getByRole("button", { name: "Save receipt" })).toBeEnabled()
})

test("colliding labels identify each product in the receipt, PNG and retry name", async ({
  page,
}) => {
  const failed = "Ant Claude Code"
  const success = "Claude Code"
  const requests = await openReceipt(page, {
    products: [failed, success],
    summary: (product, attempt) =>
      product === failed && attempt === 1 ? null : measured,
  })
  const retry = page.getByRole("button", {
    name: "Retry Claude Code (Ant Claude Code)",
    exact: true,
  })
  await expect(retry).toBeVisible()
  await expect(
    page
      .getByText("Claude Code", { exact: true })
      .locator("..")
      .filter({ hasText: "100.0%" })
  ).toBeVisible()
  const svg = await downloadReceipt(page)
  expect(svg).toContain("Claude Code (Ant Claude Code)Unavailable")
  expect(svg).toContain("Claude Code100.0%")
  expect(svg).not.toContain("Retry")
  await retry.click()
  await expect(page.getByText("400", { exact: true })).toBeVisible()
  expect(requests[failed]).toHaveLength(2)
  expect(requests[success]).toHaveLength(1)
})
