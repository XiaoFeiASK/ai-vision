import { expect, test, type Locator, type Page } from "@playwright/test"
import type { NativeTraceListItem } from "../../src/components/traces-otel/types"
import { mcpPage, prepare, uiText } from "./traceLabs.fixtures"

const from = "2026-10-16T00:00:00.000Z"
const to = "2026-10-16T01:00:00.000Z"
const trace: NativeTraceListItem = {
  trace_id: "native-summary-fixture",
  name: "Canonical usage fixture",
  start_time_unix_nano: from,
  end_time_unix_nano: "2026-10-16T00:00:01.000Z",
  environment: "local",
  environmentSource: "attributes.langfuse.environment",
  "resource.attributes.ant.agent.env": "prod",
  "attributes.gen_ai.usage.total_tokens": 999,
  usage: {
    input: null,
    output: null,
    total: null,
    observationCount: 11,
    unknownReason: "usage_missing",
  },
  reportedUsage: {
    input: { value: null, reportedCalls: 0 },
    output: { value: null, reportedCalls: 0 },
    total: { value: 120, reportedCalls: 10 },
  },
  costCoverage: {
    billableCalls: 11,
    knownCostCalls: 10,
    reportedCalls: 10,
    manualCalls: 0,
    aliasCalls: 0,
    catalogCalls: 0,
    referenceCalls: 0,
    subscriptionCalls: 0,
    listPriceEquivalentCalls: 0,
    unknownCalls: 1,
    knownSubtotal: "1.23",
    referenceSubtotal: null,
    listPriceEquivalentSubtotal: null,
    currency: "USD",
    unknownReasons: { usage_missing: 1 },
    additive: true,
  },
  coverage: {
    billableCalls: 11,
    knownUsageCalls: 10,
    knownTokens: 120,
    knownCostCalls: 0,
  },
}

// Synthetic API responses test the actual authenticated trace route. The shared
// fixture supplies auth/Space/Agent state; no product services are contacted.
async function tracePage(
  page: Page,
  {
    complete = false,
    failFacets = false,
    rolling = false,
    language = "en-US",
    theme = "light",
  } = {}
) {
  await page.setViewportSize({
    width: theme === "dark" ? 1100 : 1440,
    height: 1000,
  })
  await prepare(page, language)
  await page.addInitScript(
    (theme) => localStorage.setItem("theme", theme),
    theme
  )
  const fixture = await mcpPage(page)
  const lists: Record<string, unknown>[] = []
  const facets: Record<string, unknown>[] = []
  let failing = failFacets
  await page.route("**/api/v1/spaces/space-a/signoz/traces/list", (route) => {
    lists.push(route.request().postDataJSON())
    return route.fulfill({
      json: {
        code: 0,
        data: {
          data: [trace],
          facets: {
            env: complete ? [{ value: "local", count: 1 }] : [],
            scene: [{ value: "review", count: 1 }],
            username: [{ value: "reviewer", count: 1 }],
            tags: [],
          },
          meta: {
            page: 1,
            limit: 20,
            totalItems: 1,
            totalPages: 1,
            complete: true,
            environmentFacetsComplete: complete,
          },
        },
      },
    })
  })
  await page.route("**/api/v1/spaces/space-a/signoz/traces/io", (route) =>
    route.fulfill({ json: { code: 0, data: { data: [] } } })
  )
  await page.route("**/api/v1/spaces/space-a/signoz/traces/facets", (route) => {
    const count = facets.push(route.request().postDataJSON())
    return failing
      ? route.fulfill({
          status: 503,
          json: { code: 3035, message: "Fixture facet scan unavailable" },
        })
      : route.fulfill({
          json: {
            code: 0,
            data: {
              data: {
                env: [{ value: "local", count }],
                scene: [{ value: "review", count }],
                username: [{ value: "reviewer", count }],
                tags: [],
              },
              meta: { complete: true, environmentFacetsComplete: true },
            },
          },
        })
  })
  const query = new URLSearchParams({
    spaceId: "space-a",
    agent: "Codex",
    agent_uuid: "agent",
    ...(rolling ? { range: "3h" } : { from, to }),
    scene: "review",
    username: "reviewer",
    query_traceid: trace.trace_id,
  })
  await page.goto(`/trace?${query}`)
  const row = page.getByRole("row").filter({ hasText: trace.name! })
  await expect(row).toBeVisible()
  return {
    ...fixture,
    row,
    lists,
    facets,
    recoverFacets: () => {
      failing = false
    },
  }
}

function expectScopedFacetRequest(
  facet: Record<string, unknown>,
  list: Record<string, unknown>
) {
  expect(facet.from).toBe(from)
  expect(facet.to).toBe(to)
  expect(facet.agent_product).toBe("Codex")
  expect(facet.agent_uuid).toBe("agent")
  expect(facet.searchType).toBe("traceId")
  expect(facet.keyword).toBe(trace.trace_id)
  expect(facet.filters).toEqual(list.filters)
  expect(facet.filters).toEqual(
    expect.arrayContaining([
      { field: "userId", op: "=", value: "reviewer" },
      {
        field: "resource.attributes.ant.agent.scene",
        op: "=",
        value: "review",
      },
    ])
  )
  expect(facet.filters).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        field: "resource.attributes.aivision.agent.id",
      }),
    ])
  )
  expect(facet).not.toHaveProperty("fields")
  expect(facet).not.toHaveProperty("page")
  expect(facet).not.toHaveProperty("limit")
}

async function openFacet(
  page: Page,
  dimension: "environment" | "username",
  language = "en-US"
) {
  const more = page.getByRole("button", {
    name: uiText(language, "traceFilters.more"),
    exact: true,
  })
  const picker = page.getByRole("button", {
    name: uiText(language, `traceFilters.${dimension}`),
    exact: true,
  })
  // Closing Radix content remains visible during its exit animation. The
  // trigger state identifies whether its facet picker can be opened.
  if ((await more.getAttribute("aria-expanded")) !== "true") await more.click()
  await expect(more).toHaveAttribute("aria-expanded", "true")
  await picker.click()
  return picker
}

async function closeFacet(page: Page, picker: Locator) {
  // Radix restores focus after the closing layer unmounts. Until then it still
  // handles Escape, even though its trigger already reports aria-expanded=false.
  await page.keyboard.press("Escape")
  await expect(picker).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(
    page.getByRole("button", {
      name: uiText("en-US", "traceFilters.more"),
      exact: true,
    })
  ).toBeFocused()
}

for (const language of ["zh-CN", "en-US", "ja-JP"] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`${language} ${theme}: native list canonical usage and scoped environment lifecycle`, async ({
      page,
    }, testInfo) => {
      const errors: string[] = []
      page.on("pageerror", (error) => errors.push(error.message))
      const fixture = await tracePage(page, { language, theme })
      const clearLabel = (dimension: string) =>
        uiText(language, "traceFilters.clear").replace(
          "{{label}}",
          uiText(language, `traceFilters.${dimension}`)
        )
      const subtotal = uiText(
        language,
        "metrics.framework.knownSubtotal_other"
      ).replace("{{tokens}}", "120")
      const coverage = uiText(language, "nativeSpanUsage.reportedCalls_other")
        .replace("{{reported}}", "10")
        .replace("{{total}}", "11")
      const partial = uiText(language, "nativeSpanUsage.partialCoverage")
        .replace("{{reported}}", "10")
        .replace("{{total}}", "11")
      if (theme === "dark")
        await expect(page.locator("html")).toHaveClass(/dark/)
      else await expect(page.locator("html")).not.toHaveClass(/dark/)
      await expect(
        fixture.row.getByRole("cell", { name: "local", exact: true })
      ).toBeVisible()
      await expect(fixture.row).toContainText(partial)
      await expect(fixture.row).not.toContainText(coverage)
      await expect(fixture.row).not.toContainText(subtotal)
      await expect(fixture.row).not.toContainText("prod")
      await expect(fixture.row).not.toContainText("999")
      await expect(fixture.row.locator("[data-cost-summary]")).toHaveCount(0)
      // A narrow viewport must not squeeze the summary into one word per line.
      expect(
        await fixture.row
          .getByRole("cell")
          .filter({ hasText: partial })
          .evaluate((element) => element.clientWidth)
      ).toBeGreaterThanOrEqual(128)
      expect(
        await fixture.row.evaluate(
          (element) => element.getBoundingClientRect().height
        )
      ).toBeLessThan(200)
      await fixture.row
        .getByRole("button", {
          name: uiText(language, "nativeSpanUsage.breakdown"),
        })
        .focus()
      const usageDetails = page.locator('[data-slot="tooltip-content"]')
      await expect(usageDetails).toContainText(subtotal)
      await expect(usageDetails).toContainText(coverage)
      await page.keyboard.press("Escape")
      await expect(usageDetails).toBeHidden()
      expect(fixture.facets).toHaveLength(0)
      const initialList = fixture.lists.at(-1)!
      expect(initialList.fields).not.toContain("costCoverage")
      for (const field of ["environment", "usage", "reportedUsage", "coverage"])
        expect(initialList.fields).toContain(field)

      await openFacet(page, "environment", language)
      const option = page.getByRole("option", { name: /^local/ })
      await expect(option).toBeVisible()
      await expect(page.getByRole("option", { name: /^prod/ })).toHaveCount(0)
      expect(fixture.facets).toHaveLength(1)
      expectScopedFacetRequest(fixture.facets[0], initialList)
      await page.screenshot({
        animations: "disabled",
        path: testInfo.outputPath(`native-list-${language}-${theme}.png`),
      })

      await page.keyboard.press("Escape")
      await openFacet(page, "environment", language)
      await expect(option).toBeVisible()
      expect(fixture.facets).toHaveLength(1)
      await option.click()
      await page.keyboard.press("Escape")
      await expect
        .poll(() => fixture.lists.at(-1)?.filters)
        .toEqual(
          expect.arrayContaining([
            { field: "environment", op: "=", value: "local" },
          ])
        )
      await expect(
        fixture.row.getByRole("cell", { name: "local", exact: true })
      ).toBeVisible()
      expect(fixture.facets).toHaveLength(1)

      // Returning from a selected environment must not leave a hidden popover
      // enabled. Change another predicate so this scope has no cached options.
      await page
        .getByRole("button", { name: clearLabel("scene"), exact: true })
        .click()
      await page
        .getByRole("button", { name: clearLabel("environment"), exact: true })
        .click()
      await expect
        .poll(() => fixture.lists.at(-1)?.filters)
        .toEqual([{ field: "userId", op: "=", value: "reviewer" }])
      expect(fixture.facets).toHaveLength(1)
      await openFacet(page, "environment", language)
      await expect(option).toBeVisible()
      expect(fixture.facets).toHaveLength(2)
      expect(fixture.facets[1].filters).toEqual(fixture.lists.at(-1)?.filters)
      expect(fixture.facets[1].from).toBe(from)
      expect(fixture.facets[1].to).toBe(to)
      expect(fixture.unexpected).toEqual([])
      expect(errors).toEqual([])
    })
  }
}

test("lazy environment failures remain visible and retry within the same scope", async ({
  page,
}, testInfo) => {
  const fixture = await tracePage(page, { failFacets: true })
  expect(fixture.facets).toHaveLength(0)
  await openFacet(page, "environment")
  await expect(page.getByRole("alert")).toContainText(
    uiText("en-US", "traceFilters.loadValuesError").replace(
      "{{label}}",
      uiText("en-US", "traceFilters.environment")
    )
  )
  expect(fixture.facets).toHaveLength(1)
  expectScopedFacetRequest(fixture.facets[0], fixture.lists.at(-1)!)
  await expect(fixture.row).toContainText(
    /120 tokens.*Known subtotal.*10\/11 reported/
  )
  await page.screenshot({
    animations: "disabled",
    path: testInfo.outputPath("native-environment-error.png"),
  })
  fixture.recoverFacets()
  await page.getByRole("button", { name: "Retry", exact: true }).click()
  await expect(page.getByRole("option", { name: /^local/ })).toBeVisible()
  await expect(page.getByRole("alert")).toHaveCount(0)
  expect(fixture.facets).toHaveLength(2)
  expect(fixture.facets[1]).toEqual(fixture.facets[0])
  expect(fixture.unexpected).toEqual([])
})

test("complete canonical environment facets remain immediately usable without an extra scan", async ({
  page,
}) => {
  const fixture = await tracePage(page, { complete: true })
  await openFacet(page, "environment")
  await expect(page.getByRole("option", { name: /^local/ })).toBeVisible()
  expect(fixture.facets).toHaveLength(0)
  expect(fixture.unexpected).toEqual([])
})

test("a lazy option limit keeps other canonical values without retrying the window", async ({
  page,
}) => {
  const fixture = await tracePage(page)
  let reads = 0
  await page.route("**/signoz/traces/facets", (route) => {
    reads++
    return route.fulfill({
      json: {
        code: 0,
        data: {
          data: {
            env: [],
            scene: [],
            tags: [],
            username: [{ value: "available-user", count: 1 }],
          },
          meta: {
            complete: true,
            environmentFacetsComplete: false,
            unavailableFacets: ["env"],
          },
        },
      },
    })
  })
  await openFacet(page, "environment")
  await expect(
    page.getByText(uiText("en-US", "traceFilters.tooManyValues"))
  ).toBeVisible()
  await expect(page.getByRole("alert")).toHaveCount(0)
  await openFacet(page, "username")
  await expect(
    page.getByRole("option", { name: /available-user/ })
  ).toBeVisible()
  expect(reads).toBe(1)
  await expect(fixture.row).toBeVisible()
})

for (const [dimension, value] of [
  ["environment", "local"],
  ["username", "reviewer"],
] as const) {
  test(`returning to a range reloads interrupted SigNoz ${dimension} options`, async ({
    page,
  }) => {
    const fixture = await tracePage(page)
    const option = page.getByRole("option", { name: new RegExp(`^${value}`) })
    const picker = await openFacet(page, dimension)
    await expect(option).toContainText("(1)")
    await closeFacet(page, picker)
    const listCount = fixture.lists.length
    await page
      .getByRole("button", {
        name: uiText("en-US", "common.refresh"),
        exact: true,
      })
      .click()
    await expect.poll(() => fixture.lists.length).toBeGreaterThan(listCount)

    const facetsUrl = "**/signoz/traces/facets"
    const release = Promise.withResolvers<void>()
    await page.route(
      facetsUrl,
      async (route) => {
        await release.promise
        await route.fallback()
      },
      { times: 1 }
    )
    try {
      const started = page.waitForRequest(facetsUrl)
      await openFacet(page, dimension)
      await started
      await closeFacet(page, picker)
      // The preset picker replaces its history entry. Keep the fixed range for Back.
      await page.evaluate(() =>
        history.pushState(history.state, "", location.href)
      )
      await page.getByRole("button", { name: /2026-10-.*~/ }).click()
      await page
        .getByRole("tab", { name: uiText("en-US", "timeFilter.quickSelect") })
        .click()
      await page
        .getByRole("button", {
          name: uiText("en-US", "timeFilter.presets.3h"),
          exact: true,
        })
        .click()
      await expect.poll(() => fixture.lists.at(-1)?.from).not.toBe(from)
      // SigNoz drains the HTTP response after the query has been cancelled.
      const drained = page.waitForResponse(facetsUrl)
      release.resolve()
      await (await drained).finished()
      await page.goBack()
      await expect(page).toHaveURL(
        (url) => url.searchParams.get("from") === from
      )
      await openFacet(page, dimension)
      await expect(option).toContainText("(3)")
      expect(fixture.facets).toHaveLength(3)
      expect(fixture.facets[2]).toEqual(fixture.facets[1])
    } finally {
      release.resolve()
    }
  })

  for (const range of ["fixed", "rolling"]) {
    test(`${range} auto-refresh keeps the SigNoz ${dimension} picker open`, async ({
      page,
    }) => {
      await page.clock.install()
      await page.addInitScript(() =>
        localStorage.setItem("autoRefreshInterval", "30000")
      )
      const fixture = await tracePage(page, { rolling: range === "rolling" })
      const label = uiText("en-US", `traceFilters.${dimension}`)
      const picker = await openFacet(page, dimension)
      const option = page.getByRole("option", { name: new RegExp(`^${value}`) })
      await expect(option).toBeVisible()
      const search = page.getByRole("combobox", {
        name: uiText("en-US", "traceFilters.search").replace(
          "{{label}}",
          label
        ),
      })
      await search.fill(value.slice(0, 2))
      const initialLists = fixture.lists.length
      const listsUrl = "**/api/v1/spaces/space-a/signoz/traces/list"
      const releaseList = Promise.withResolvers<void>()
      await page.route(
        listsUrl,
        async (route) => {
          await releaseList.promise
          await route.fallback()
        },
        { times: 1 }
      )
      try {
        const refreshingList = page.waitForRequest(listsUrl)
        await page.clock.fastForward(30_000)
        await refreshingList
        await expect(picker).toHaveAttribute("aria-expanded", "true")
        await expect(option).toHaveCount(0)
        await expect(search).toHaveValue(value.slice(0, 2))
        await expect(search).toBeFocused()
        expect(fixture.facets).toHaveLength(1)
      } finally {
        releaseList.resolve()
      }
      await expect
        .poll(() => fixture.lists.length)
        .toBeGreaterThan(initialLists)
      await expect(picker).toHaveAttribute("aria-expanded", "true")
      await expect.poll(() => fixture.facets.length).toBe(2)
      await expect(option).toContainText("(2)")
      expect(fixture.facets[1].to).toBe(fixture.lists.at(-1)?.to)
      if (range === "rolling")
        expect(fixture.facets[1].to).not.toBe(fixture.facets[0].to)
      await expect(search).toHaveValue(value.slice(0, 2))
      await expect(search).toBeFocused()
    })
  }
}
