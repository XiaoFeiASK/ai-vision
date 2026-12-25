import { expect, test, type Page } from "@playwright/test"
import {
  guideFixture,
  guideSpace,
  type FixtureState,
} from "./productGuide.fixtures"

async function openReceipt(
  page: Page,
  agents?: string,
  products = ["Codex", "ClaudeCode"],
  language = "en-US"
) {
  const state: FixtureState = { runs: 0, unexpected: [] }
  const summaries: string[] = []
  await page.addInitScript(
    (locale) => localStorage.setItem("language", locale),
    language
  )
  await page.route("**/api/**", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const body = request.postData() ? request.postDataJSON() : null
    const ok = (data: unknown) =>
      route.fulfill({ json: { code: 0, message: "success", data } })
    if (url.pathname === `/api/v2/spaces/${guideSpace}/agents`) {
      return ok({
        agents: products.map((product) => ({
          uuid: `agent-${product}`,
          agent_product: product,
          agent_name: product,
          runtime_type: product === "ClaudeCode" ? "claudecode" : "codex",
          category: "agent",
        })),
        agent_types: [],
      })
    }
    const query = url.pathname.match(
      /\/agent-products\/([^/]+)\/signoz\/query$/
    )
    if (query && body?.queryKey?.endsWith(".dashboard.summary")) {
      summaries.push(query[1])
      const row = { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0 }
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
  const params = new URLSearchParams({ spaceId: guideSpace, range: "3h" })
  if (agents) params.set("agents", agents)
  await page.goto(`/receipt?${params}`)
  const toolbar = page
    .getByRole("complementary")
    .filter({ hasText: /Select all|全选/ })
  const save = toolbar.getByRole("button", { name: /Save receipt|保存小票/ })
  if (products.length) {
    await expect(save).toBeVisible()
  } else {
    await expect(page.getByText(/This space has no available/)).toBeVisible()
  }
  return {
    toolbar,
    save,
    summaries,
    async expectSelection(value: string | null, expected: string[]) {
      await expect(page).toHaveURL(
        (url) =>
          url.searchParams.get("agents") === value &&
          url.searchParams.get("range") === "3h"
      )
      expect([...summaries].sort()).toEqual([...expected].sort())
      expect(state.unexpected).toEqual([])
    },
  }
}

for (const { requested, notice, queried } of [
  {
    requested: "Old,Test,Codex",
    notice: "已跳过不可用的 Agent：Old、Test。",
    queried: ["Codex"],
  },
  {
    requested: "Old,Test",
    notice: "以下 Agent 不可用：Old、Test。请选择其他 Agent 生成小票。",
    queried: [],
  },
]) {
  test(`Chinese receipt separates missing Agent names for ${requested}`, async ({
    page,
  }) => {
    const { toolbar, save, expectSelection } = await openReceipt(
      page,
      requested,
      ["Codex"],
      "zh-CN"
    )
    await expect(toolbar.getByRole("status")).toHaveText(notice)
    await expect(save).toBeEnabled({ enabled: queried.length > 0 })
    await expectSelection(requested, queried)
  })
}

test("unavailable Agents wait for a replacement before the first summary", async ({
  page,
}) => {
  const requested = "RetiredAgent,OtherMissing"
  const { toolbar, save, expectSelection } = await openReceipt(page, requested)
  await expect(toolbar.getByRole("checkbox", { checked: true })).toHaveCount(0)
  await expect(save).toBeDisabled()
  await expect(toolbar.getByRole("status")).toContainText(
    "RetiredAgent, OtherMissing"
  )
  await expect(toolbar.getByRole("status")).toContainText(
    "Select another Agent"
  )
  await expectSelection(requested, [])
  await toolbar.getByRole("checkbox", { name: "Codex" }).click()
  await expect(save).toBeEnabled()
  await expect(toolbar.getByRole("status")).toHaveCount(0)
  await expectSelection("Codex", ["Codex"])
})

test("mixed links query only available requested Agents and keep skipped names until edited", async ({
  page,
}) => {
  const requested = " RetiredAgent, Codex "
  const { toolbar, save, expectSelection } = await openReceipt(page, requested)
  await expect(save).toBeEnabled()
  await expectSelection(requested, ["Codex"])
  await expect(toolbar.getByRole("status")).toContainText("RetiredAgent")
  await expect(toolbar.getByRole("checkbox", { name: "Codex" })).toBeChecked()
  await toolbar.getByRole("button", { name: "Clear" }).click()
  await expect(save).toBeDisabled()
  await expect(toolbar.getByRole("status")).toHaveCount(0)
  await expectSelection(null, ["Codex"])
})

test("a receipt without an Agent filter defaults to the first four", async ({
  page,
}) => {
  const products = ["Codex", "ClaudeCode", "Third", "Fourth", "Fifth"]
  const { toolbar, save, expectSelection } = await openReceipt(
    page,
    undefined,
    products
  )
  await expect(save).toBeEnabled()
  await expect(toolbar.getByRole("checkbox", { checked: true })).toHaveCount(4)
  await expect(toolbar.getByRole("status")).toHaveCount(0)
  await expectSelection(products.slice(0, 4).join(","), products.slice(0, 4))
})

test("valid-only links use the parsed Agent names in the URL", async ({
  page,
}) => {
  const { save, expectSelection } = await openReceipt(
    page,
    " Codex, , ClaudeCode "
  )
  await expect(save).toBeEnabled()
  await expectSelection("Codex,ClaudeCode", ["Codex", "ClaudeCode"])
})

test("an empty Space preserves the unavailable filter and sends no summaries", async ({
  page,
}) => {
  const { expectSelection } = await openReceipt(page, "RetiredAgent", [])
  await expect(
    page.getByRole("status").filter({ hasText: "RetiredAgent" })
  ).toBeVisible()
  await expectSelection("RetiredAgent", [])
})

test("an empty Space leaves an unfiltered receipt empty", async ({ page }) => {
  const { expectSelection } = await openReceipt(page, undefined, [])
  await expectSelection(null, [])
})

const commaProduct = "Codex,Team"
const catalog = [commaProduct, "Codex", "ClaudeCode"]

test("a checkbox selection queries a comma-containing ID intact, including after reload", async ({
  page,
}) => {
  const { toolbar, save, summaries } = await openReceipt(page, "Codex", catalog)
  await expect(save).toBeEnabled()
  await toolbar.getByRole("button", { name: "Clear" }).click()
  await expect(save).toBeDisabled()
  const checkbox = toolbar.getByRole("checkbox", { name: commaProduct })
  await checkbox.click()
  await expect(save).toBeEnabled()
  await expect(checkbox).toBeChecked()
  await expect(toolbar.getByRole("status")).toHaveCount(0)
  expect(summaries).toEqual(["Codex", "Codex%2CTeam"])
  await page.reload()
  await expect(save).toBeEnabled()
  await expect(checkbox).toBeChecked()
  expect(summaries.at(-1)).toBe("Codex%2CTeam")
  expect(summaries).toHaveLength(3)
})

test("default selection queries a comma-containing ID separately from its prefix", async ({
  page,
}) => {
  const { toolbar, save, summaries } = await openReceipt(
    page,
    undefined,
    catalog
  )
  await expect(save).toBeEnabled()
  await expect(toolbar.getByRole("checkbox", { checked: true })).toHaveCount(3)
  await expect(toolbar.getByRole("status")).toHaveCount(0)
  expect(summaries.sort()).toEqual(["ClaudeCode", "Codex", "Codex%2CTeam"])
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.getAll("receiptAgent").join("|") === catalog.join("|")
  )
})
