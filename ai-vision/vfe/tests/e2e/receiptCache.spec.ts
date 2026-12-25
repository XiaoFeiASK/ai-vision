import { expect, test } from "@playwright/test"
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
    input_token_count: 50,
    output_token_count: 10,
    cached_token_count: 15,
  },
}

test.beforeEach(async ({ page }) => {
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
    const row = summaries[body?.queryKey]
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
})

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
    await page.goto(`/receipt?spaceId=${guideSpace}&agents=${selection}`)
    const expectMetric = async (label: string, value: number) => {
      const row = page.getByText(label, { exact: true }).locator("..")
      await expect(row.getByText(String(value), { exact: true })).toBeVisible()
    }
    await expectMetric("Total tokens", input + output + reads + writes)
    await expectMetric("Input tokens (excluding cache)", input)
    await expectMetric("Output tokens", output)
    await expectMetric("Cache write tokens", writes)
    await expectMetric("Cache read tokens", reads)
  })
}
