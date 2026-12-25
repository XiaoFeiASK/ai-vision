import { expect, test, type Page } from "@playwright/test"
import {
  guideAgent,
  guideFixture,
  guideSpace,
  type FixtureState,
} from "./productGuide.fixtures"

const agents = [
  {
    uuid: guideAgent,
    agent_product: "ClaudeCode",
    agent_name: "ClaudeCode",
    runtime_type: "claudecode",
    category: "agent",
  },
  {
    uuid: "22222222-2222-4222-8222-222222222222",
    agent_product: "Codex",
    agent_name: "Codex",
    runtime_type: "codex",
    category: "agent",
  },
]

const summaries: Record<string, Record<string, number>> = {
  "claude_code.dashboard.summary": {
    input_tokens: 100,
    output_tokens: 20,
    cache_read_tokens: 0,
    cache_creation_tokens: 80,
  },
  "codex.dashboard.summary": {
    input_tokens: 50,
    output_tokens: 10,
    cache_read_tokens: 15,
  },
}

async function downloadReceipt(page: Page) {
  // Inspect the text passed to the PNG rasterizer and wait for the download.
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

async function openReceipt(page: Page, selection: string, writes = 80) {
  const state: FixtureState = { runs: 0, unexpected: [] }
  await page.addInitScript(() => localStorage.setItem("language", "en-US"))
  await page.route("**/api/**", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const body = request.postData() ? request.postDataJSON() : null
    const ok = (data: unknown) =>
      route.fulfill({ json: { code: 0, message: "success", data } })
    if (url.pathname === `/api/v2/spaces/${guideSpace}/agents`) {
      return ok({ agents, agent_types: [] })
    }
    const summary = summaries[body?.queryKey]
    const row =
      summary && "cache_creation_tokens" in summary
        ? { ...summary, cache_creation_tokens: writes }
        : summary
    if (url.pathname.endsWith("/signoz/query") && row) {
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
  await page.goto(`/receipt?spaceId=${guideSpace}&agents=${selection}`)
}

for (const { selection, input, output, reads, writes } of [
  { selection: "ClaudeCode", input: 100, output: 20, reads: 0, writes: 80 },
  {
    selection: "ClaudeCode,Codex",
    input: 135,
    output: 30,
    reads: 15,
    writes: 80,
  },
]) {
  test(`${selection} receipt accounts for cache reads and writes separately`, async ({
    page,
  }) => {
    await openReceipt(page, selection)
    const expectMetric = async (label: string, value: number) => {
      const row = page.getByText(label, { exact: true }).locator("..")
      await expect(row.getByText(String(value), { exact: true })).toBeVisible()
    }
    await expectMetric("Total tokens", input + output + reads + writes)
    await expectMetric("Input tokens (excluding cache)", input)
    await expectMetric("Output tokens", output)
    await expectMetric("Cache write tokens", writes)
    await expectMetric("Cache read tokens", reads)
    if (selection.includes("Codex")) {
      const scope = "Cache writes reported by ClaudeCode"
      await expect(page.getByText(scope, { exact: true })).toBeVisible()
      expect(await downloadReceipt(page)).toContain(scope)
    }
  })
}

test("Codex-only receipts omit unreported cache writes on screen and in the PNG", async ({
  page,
}) => {
  await openReceipt(page, "Codex")
  const total = page.getByText("Total tokens", { exact: true }).locator("+ p")
  await expect(total).toHaveText("60")
  await expect(page.getByText("Cache write tokens")).toHaveCount(0)
  const svg = await downloadReceipt(page)
  expect(svg).toContain("Cache read tokens15")
  expect(svg).not.toContain("Cache write tokens")
})

test("explicitly reported zero cache writes remain visible", async ({
  page,
}) => {
  await openReceipt(page, "ClaudeCode", 0)
  await expect(
    page.getByText("Cache write tokens").locator("+ span")
  ).toHaveText("0")
  expect(await downloadReceipt(page)).toContain("Cache write tokens0")
})
