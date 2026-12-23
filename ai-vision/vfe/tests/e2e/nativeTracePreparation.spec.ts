import { readFileSync } from "node:fs"
import { expect, test, type Page } from "@playwright/test"
import {
  mcpPage,
  prepare,
  projectCurrentTraceListPreview,
  trace,
  uiText,
} from "./traceLabs.fixtures"

// Protocol fixtures exercise UI states; this is not a live database run.
const sample = projectCurrentTraceListPreview(
  JSON.parse(
    readFileSync(
      new URL(
        "../../../../docs/testing/evidence/trace-summary-pagination-20261212/recovered-page-20.json",
        import.meta.url
      ),
      "utf8"
    )
  )
)

async function preparationPage(
  page: Page,
  language = "en-US",
  options: { query?: Record<string, string>; navigate?: boolean } = {}
) {
  await page.clock.install()
  await prepare(page, language)
  await mcpPage(page, { navigate: false })
  await page.route("**/api/v2/spaces/space-a/agents", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          agents: [
            {
              uuid: "agent",
              agent_product: "OpenCode",
              agent_name: "OpenCode",
              runtime_type: "opencode",
              category: "agent",
            },
          ],
          agent_types: [],
        },
      },
    })
  )
  const requests: Record<string, unknown>[] = []
  const ioRequests: string[] = []
  const detailRequests: string[] = []
  const state = {
    code: 3039,
    failureReason: "",
    filteredReady: false,
    retryAfter: "2",
    indexed: false,
  }
  await page.route("**/signoz/traces/list", (route) => {
    const params = route.request().postDataJSON()
    requests.push(params)
    const filtered = state.filteredReady && !!params.keyword
    const code = filtered ? 0 : state.code
    if (code === 3041) {
      return route.fulfill({
        status: 400,
        json: {
          code,
          message: "Injected range limit",
          data: { reason: "preparation_range_limit" },
        },
      })
    }
    if (code === 3037) {
      return route.fulfill({
        status: 429,
        headers: { "Retry-After": "1" },
        json: { code, message: "Injected busy state" },
      })
    }
    if (code) {
      return route.fulfill({
        status: code === 3039 ? 503 : code === 3036 ? 413 : 409,
        headers: code === 3039 ? { "Retry-After": state.retryAfter } : {},
        json: {
          code,
          message: "Injected preparation state",
          data: state.failureReason ? { reason: state.failureReason } : null,
        },
      })
    }
    const result = structuredClone(sample)
    result.meta.page = params.page
    result.meta.queryMode = state.indexed ? "read_model" : "prepared_summary"
    result.meta.queryContract = state.indexed
      ? "native-trace-read-model-v1"
      : "native-trace-list-prepared-v1"
    if (filtered) {
      result.data = result.data.slice(0, 1)
      result.meta.totalItems = 1
      result.meta.totalPages = 1
    }
    return route.fulfill({ json: { code: 0, data: result } })
  })
  await page.route("**/signoz/traces/io", (route) => {
    ioRequests.push(route.request().url())
    return route.fulfill({ json: { code: 0, data: { data: [] } } })
  })
  await page.route("**/signoz/trace/*/detail*", (route) => {
    detailRequests.push(route.request().url())
    const id = sample.data[0].trace_id
    return route.fulfill({
      json: {
        code: 0,
        data: {
          ...trace,
          traceId: id,
          spans: trace.spans.map((span) => ({ ...span, trace_id: id })),
        },
      },
    })
  })
  const query = new URLSearchParams({
    spaceId: "space-a",
    agent: "OpenCode",
    agent_uuid: "agent",
    ...(!options.query?.range && {
      from: "2026-12-11T00:00:00.000Z",
      to: "2026-12-11T00:01:00.000Z",
    }),
    ...options.query,
  })
  const label = (key: string) => uiText(language, key)
  const rows = page.getByRole("row").filter({ hasText: "fixture" })
  const url = `/trace?${query}`
  if (options.navigate !== false) await page.goto(url)
  return { state, requests, ioRequests, detailRequests, rows, label, url }
}

async function partialListPage(page: Page, language: string) {
  const fixture = await preparationPage(page, language, { navigate: false })
  const ioBatches: string[][] = []
  const facetRequests: string[] = []
  await page.route("**/signoz/traces/facets", (route) => {
    facetRequests.push(route.request().url())
    return route.fulfill({ status: 413 })
  })
  await page.route("**/signoz/traces/io", (route) => {
    const ids = route.request().postDataJSON().traceIds
    ioBatches.push(ids)
    return route.fulfill({
      json: {
        code: 0,
        data: {
          data: [{ id: sample.data[2].trace_id, output: "legacy output" }],
        },
      },
    })
  })
  await page.route("**/signoz/traces/list", (route) => {
    const { page: current, keyword } = route.request().postDataJSON()
    const result = structuredClone(sample)
    const { trace_id, start_time_unix_nano, end_time_unix_nano, span_count } =
      result.data[0]
    result.data[0] = {
      trace_id,
      start_time_unix_nano,
      end_time_unix_nano,
      span_count,
      name: "Large workflow with a long name that needs truncation",
      usage: null,
      status_code: 2,
      "attributes.gen_ai.usage.total_tokens": null,
      "attributes.gen_ai.usage.input_tokens": null,
      "attributes.gen_ai.usage.output_tokens": null,
      summaryPartial: true,
      summaryReason: "source_trace_payload_limit",
    }
    // A mixed deployment can still return a legacy row without a preview.
    delete result.data[2].ioPreview
    if (keyword) {
      result.data = keyword === "done" ? [result.data[1]] : []
    } else if (current === 2) {
      result.data = [{ ...result.data[1], name: "Second page" }]
    }
    const knownCount = keyword ? result.data.length : 20
    result.facets.env = knownCount ? [{ value: "prod", count: knownCount }] : []
    result.facets.username = knownCount
      ? [{ value: "tester", count: knownCount }]
      : []
    Object.assign(result.meta, {
      page: current,
      windowTotalItems: 21,
      totalPages: keyword ? 1 : 2,
      totalItems: keyword ? result.data.length : 21,
      partialItems: 1,
      incompleteItems: keyword ? 1 : 0,
      complete: !keyword,
      environmentFacetsComplete: false,
      userIdentityFacetsComplete: false,
      ioPreviewComplete: false,
    })
    return route.fulfill({ json: { code: 0, data: result } })
  })
  return { ...fixture, ioBatches, facetRequests }
}

for (const language of ["en-US", "zh-CN", "ja-JP"]) {
  test(`partial summaries preserve other previews and open details (${language})`, async ({
    page,
  }, testInfo) => {
    const { url, label, ioBatches, detailRequests } = await partialListPage(
      page,
      language
    )
    await page.goto(url)
    const partial = page.getByRole("row").filter({ hasText: "Large workflow" })
    // Input, output, usage, environment and tags are unknown, never zero.
    await expect(
      partial.getByRole("cell", {
        name: label("traceLabels.unknown"),
        exact: true,
      })
    ).toHaveCount(5)
    await expect(partial).toContainText(String(sample.data[0].span_count))
    await expect(page.getByText("legacy output")).toBeVisible()
    await expect(
      page.getByRole("row").filter({ hasText: "done" }).first()
    ).toBeVisible()
    expect(ioBatches).toEqual([[sample.data[2].trace_id]])
    expect(detailRequests).toEqual([])
    await page.screenshot({
      path: testInfo.outputPath(`partial-summary-${language}.png`),
      animations: "disabled",
    })
    const badge = partial.getByRole("button", {
      name: label("traceLabels.partialSummary"),
    })
    const name = partial.getByText("Large workflow")
    const notice = page.getByRole("status").filter({
      hasText: label("traceLabels.partialWindow_one").replace("{{count}}", "1"),
    })
    await expect(notice).toBeVisible()
    for (const width of [1440, 820]) {
      await page.setViewportSize({ width, height: 1000 })
      const lines = await notice.evaluate(
        (element) =>
          element.getBoundingClientRect().height /
          parseFloat(getComputedStyle(element).lineHeight)
      )
      expect(lines).toBeLessThanOrEqual(2)
      const [text, tag, cell] = await Promise.all([
        name.boundingBox(),
        badge.boundingBox(),
        partial
          .getByRole("cell")
          .filter({ hasText: "Large workflow" })
          .boundingBox(),
      ])
      // Both Error and Partial summary must still leave a readable name.
      expect(text!.width).toBeGreaterThan(80)
      expect(tag!.x).toBeGreaterThanOrEqual(text!.x + text!.width)
      expect(tag!.x + tag!.width).toBeLessThanOrEqual(cell!.x + cell!.width)
      expect(
        Math.abs(text!.y + text!.height / 2 - tag!.y - tag!.height / 2)
      ).toBeLessThan(2)
    }
    await page.setViewportSize({ width: 1440, height: 1000 })
    await badge.hover()
    await expect(page.getByRole("tooltip")).toContainText(
      label("traceLabels.partialSummaryHint")
    )
    await badge.press("Enter")
    await expect(page.getByTestId("native-trace-detail")).toBeVisible()
    expect(detailRequests[0]).toContain(
      `/trace/${sample.data[0].trace_id}/detail`
    )
  })
}

for (const [language, healthy, selected] of [
  ["en-US", "username", "env"],
  ["zh-CN", "env", "username"],
  ["ja-JP", "tags", "env"],
] as const) {
  test(`too many filter values only affects those options (${language})`, async ({
    page,
  }, testInfo) => {
    await page.addInitScript(() => localStorage.setItem("theme", "dark"))
    const { url, label, rows } = await preparationPage(page, language, {
      navigate: false,
      query: { [selected]: "previous" },
    })
    const facetLabels = {
      env: label("traceFilters.environment"),
      username: label("traceFilters.username"),
      tags: label("traceFilters.tags"),
    }
    const unavailable = (
      Object.keys(facetLabels) as (keyof typeof facetLabels)[]
    ).filter((key) => key !== healthy)
    const requests: { filters: { value: string }[]; tags?: string[] }[] = []
    let facetReads = 0
    await page.route("**/signoz/traces/facets", (route) => {
      facetReads++
      return route.fulfill({ status: 413 })
    })
    await page.route("**/signoz/traces/list", (route) => {
      requests.push(route.request().postDataJSON())
      const result = structuredClone(sample)
      result.facets = { env: [], username: [], tags: [], scene: [] }
      result.facets[healthy] = [{ value: "usable", count: 501 }]
      Object.assign(result.meta, {
        totalItems: 501,
        windowTotalItems: 501,
        totalPages: 26,
        unavailableFacets: [...unavailable, "scene"],
        environmentFacetsComplete: healthy === "env",
        userIdentityFacetsComplete: healthy === "username",
      })
      return route.fulfill({ json: { code: 0, data: result } })
    })
    await page.goto(url)
    await expect(rows).toHaveCount(20)
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true })
    const more = button(label("traceFilters.more"))
    await more.click()
    const notice = page.getByRole("status").filter({
      hasText: label("traceFilters.tooManyValues"),
    })
    for (const key of unavailable) {
      await expect(notice).toContainText(facetLabels[key])
      await expect(button(facetLabels[key])).toHaveCount(0)
    }
    await expect(notice).not.toContainText(facetLabels[healthy])
    await expect(button(label("common.retry"))).toHaveCount(0)
    await page.screenshot({
      path: testInfo.outputPath(`limited-options-${language}.png`),
      animations: "disabled",
    })
    await button(facetLabels[healthy]).click()
    await page.getByRole("option", { name: /usable/ }).click()
    await expect(rows).toHaveCount(20)
    if (healthy === "tags") await page.keyboard.press("Escape")
    await expect(button(facetLabels[healthy])).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(more).toBeFocused()
    const clear = (key: keyof typeof facetLabels) =>
      button(label("traceFilters.clear").replace("{{label}}", facetLabels[key]))
    await clear(selected).click()
    await expect(clear(healthy)).toBeVisible()
    await expect(clear(selected)).toHaveCount(0)
    await expect(rows).toHaveCount(20)
    await expect(
      page
        .getByText(label("common.total").replace("{{count}}", "501"), {
          exact: true,
        })
        .first()
    ).toBeVisible()
    expect(requests.at(-1)?.filters ?? []).toEqual(
      healthy === "tags" ? [] : [expect.objectContaining({ value: "usable" })]
    )
    if (healthy === "tags") expect(requests.at(-1)?.tags).toEqual(["usable"])
    expect(facetReads).toBe(0)
  })
}

test("partial summaries keep available facets and distinguish uncertain matches from zero results", async ({
  page,
}, testInfo) => {
  const { url, label, facetRequests } = await partialListPage(page, "zh-CN")
  await page.goto(url)
  await page
    .getByRole("button", { name: label("traceFilters.more"), exact: true })
    .click()
  await page
    .getByRole("button", { name: label("traceFilters.username"), exact: true })
    .click()
  await expect(page.getByText("tester", { exact: true })).toBeVisible()
  expect(facetRequests).toEqual([])
  await page.keyboard.press("Escape")
  await expect(
    page.getByRole("button", {
      name: label("traceFilters.username"),
      exact: true,
    })
  ).toBeFocused()
  await page.keyboard.press("Escape")
  await page.getByRole("link", { name: label("common.next") }).click()
  await expect(page.getByText("Second page")).toBeVisible()

  const warning = label("traceLabels.incompleteMatches_other").replace(
    "{{count}}",
    "1"
  )
  const search = url + "&query_search_type=input&query_search_keyword="
  await page.goto(search + "done")
  await expect(page.getByText(warning)).toBeVisible()
  await expect(
    page.getByText(
      label("traceSearch.incompleteTotal").replace("{{count}}", "1")
    )
  ).toHaveCount(2)
  await page.goto(search + "missing")
  await expect(
    page.getByText(label("traceLabels.noConfirmedMatches"))
  ).toBeVisible()
  await expect(page.getByText(warning)).toBeVisible()
  await expect(
    page.getByText(label("common.total").replace("{{count}}", "0"), {
      exact: true,
    })
  ).toHaveCount(0)
  await page.screenshot({
    path: testInfo.outputPath("incomplete-filter.png"),
    animations: "disabled",
  })
  await page
    .getByRole("button", { name: label("traceSearch.clearAll"), exact: true })
    .last()
    .click()
  await expect(page.getByText("Large workflow")).toBeVisible()
  await expect(page.getByText(warning)).toHaveCount(0)
})

async function openSecondSessionPage(page: Page) {
  const { state, url, label, rows } = await preparationPage(page, "en-US", {
    navigate: false,
  })
  state.code = 0
  const pages: number[] = []
  const result = { totalItems: 21 }
  const sessions = Array.from({ length: result.totalItems }, (_, index) => ({
    session_id: `fixture-${index + 1}`,
    trace_count: 1,
    last_activity: "2026-12-11T00:00:30Z",
  }))
  await page.route("**/signoz/sessions/list", (route) => {
    const { page: current, limit } = route.request().postDataJSON()
    pages.push(current)
    const { totalItems } = result
    const totalPages = Math.ceil(totalItems / limit)
    return route.fulfill({
      json: {
        code: 0,
        data: {
          data: sessions.slice((current - 1) * limit, current * limit),
          meta: { page: current, limit, totalItems, totalPages },
        },
      },
    })
  })
  await page.route("**/signoz/sessions/io", (route) =>
    route.fulfill({ json: { code: 0, data: { data: [] } } })
  )
  await page.goto(url)
  await page
    .getByRole("button", { name: label("traceLabels.session"), exact: true })
    .click()
  await expect(rows).toHaveCount(20)
  await page
    .getByRole("link", { name: label("common.next"), exact: true })
    .click()
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText("fixture-21")

  const refresh = page.getByRole("button", {
    name: label("common.refresh"),
    exact: true,
  })
  sessions.pop()
  return { result, pages, refresh, rows, label }
}

test("refreshing sessions after page two disappears reloads page one once", async ({
  page,
}) => {
  const { result, pages, refresh, rows } = await openSecondSessionPage(page)
  result.totalItems = 20
  await refresh.click()
  await expect(rows).toHaveCount(20)
  expect(pages).toEqual([1, 2, 2, 1])
})

test("an empty session page within range keeps the previous page accessible", async ({
  page,
}) => {
  const { pages, refresh, rows, label } = await openSecondSessionPage(page)
  await refresh.click()
  await expect(page.getByText(label("sessionFilters.emptyTitle"))).toBeVisible()
  expect(pages).toEqual([1, 2, 2])
  await page
    .getByRole("link", { name: label("common.prev"), exact: true })
    .click()
  await expect(rows).toHaveCount(20)
  expect(pages).toEqual([1, 2, 2, 1])
})

test("refreshing past the last confirmed page keeps the filters and recovers once", async ({
  page,
}, testInfo) => {
  const { url, label, rows, requests } = await preparationPage(page, "zh-CN", {
    navigate: false,
    query: {
      env: "prod",
      query_search_type: "input",
      query_search_keyword: "fixture",
    },
  })
  let totalItems = 47
  let incompleteItems = 2
  await page.route("**/signoz/traces/list", (route) => {
    const params = route.request().postDataJSON()
    requests.push(params)
    const { page: current, limit } = params
    const result = structuredClone(sample)
    const remaining = Math.max(0, totalItems - (current - 1) * limit)
    result.data = result.data.slice(0, Math.min(limit, remaining))
    Object.assign(result.meta, {
      page: current,
      limit,
      totalItems,
      totalPages: Math.ceil(totalItems / limit),
      windowTotalItems: totalItems + incompleteItems,
      incompleteItems,
      partialItems: incompleteItems,
      complete: incompleteItems === 0,
    })
    return route.fulfill({ json: { code: 0, data: result } })
  })
  const pageLink = (n: number) =>
    page.getByRole("link", {
      name: label("common.page").replace("{{page}}", String(n)),
      exact: true,
    })
  const refresh = page.getByRole("button", {
    name: label("common.refresh"),
    exact: true,
  })
  const noMatches = page.getByText(label("traceLabels.noConfirmedMatches"))
  await page.goto(url)
  await page
    .getByRole("combobox", { name: label("dashboard.selectPageSize") })
    .click()
  await page
    .getByRole("option", {
      name: label("common.perPage").replace("{{count}}", "10"),
    })
    .click()
  await pageLink(5).click()
  await expect(rows).toHaveCount(7)
  const fifth = requests.at(-1)
  expect(fifth).toMatchObject({
    page: 5,
    limit: 10,
    keyword: "fixture",
    filters: expect.arrayContaining([
      { field: "environment", op: "=", value: "prod" },
    ]),
  })
  const start = requests.length
  totalItems = 35
  await refresh.click()
  await expect(rows).toHaveCount(5)
  await expect(pageLink(4)).toHaveAttribute("aria-current", "page")
  await expect(noMatches).toHaveCount(0)
  await expect(
    page.getByText(
      label("traceSearch.incompleteTotal").replace("{{count}}", "35")
    )
  ).toHaveCount(2)
  await page.screenshot({
    path: testInfo.outputPath("recovered-last-page.png"),
    animations: "disabled",
  })

  totalItems = 0
  await refresh.click()
  await expect(noMatches).toBeVisible()
  incompleteItems = 0
  await refresh.click()
  await expect(
    page.getByText(label("traceSearch.combinedNoResultsTitle"))
  ).toBeVisible()
  await expect(noMatches).toHaveCount(0)
  await page.clock.fastForward(10_000)
  const fourth = { ...fifth, page: 4 }
  expect(requests.slice(start)).toEqual([fifth, fourth, fourth, fourth])
})

const pollSeconds = [2, 2, 4, 6, 8, ...Array<number>(10).fill(10)]
type RetryClock = Window & { nextPollScheduled?: boolean }

// A request reaching the route does not mean the browser has consumed its
// response. Observe the next retry being scheduled on Playwright's clock
// before advancing again. The last 3039 ends in the stopped state instead.
async function advancePreparation(
  page: Page,
  seconds: number,
  nextSeconds?: number,
  status = 503
) {
  if (nextSeconds !== undefined) {
    await page.evaluate((expectedDelay) => {
      const clock = window as RetryClock
      const schedule = clock.setTimeout
      clock.nextPollScheduled = false
      clock.setTimeout = (handler, delay, ...args) => {
        const timer = schedule.call(clock, handler, delay, ...args)
        if (delay === expectedDelay) {
          clock.nextPollScheduled = true
          clock.setTimeout = schedule
        }
        return timer
      }
    }, nextSeconds * 1_000)
  }
  const response = page.waitForResponse("**/signoz/traces/list", {
    timeout: 5_000,
  })
  await page.clock.fastForward(seconds * 1_000)
  const reply = await response
  expect(reply.status()).toBe(status)
  await reply.finished()
  if (nextSeconds !== undefined) {
    await expect
      .poll(() => page.evaluate(() => (window as RetryClock).nextPollScheduled))
      .toBe(true)
  }
}

for (const language of ["en-US", "zh-CN", "ja-JP"] as const) {
  test(`preparing list becomes a bounded preview page; details load on demand (${language})`, async ({
    page,
  }, testInfo) => {
    const { state, requests, ioRequests, detailRequests, rows, label } =
      await preparationPage(page, language)
    const preparing = page.getByRole("status").filter({
      hasText: label("traceLabels.listPreparing"),
    })
    await expect(preparing).toBeVisible()
    await expect(rows).toHaveCount(0)
    await expect(
      page.getByText(label("traceSearch.emptyRangeTitle"), { exact: true })
    ).toHaveCount(0)
    expect(ioRequests).toEqual([])
    expect(detailRequests).toEqual([])
    await page.screenshot({
      path: testInfo.outputPath(`summary-preparing-${language}.png`),
      animations: "disabled",
    })
    state.code = 0
    await page.clock.fastForward(2_000)
    await expect(rows).toHaveCount(20)
    await expect(preparing).toHaveCount(0)
    await expect(rows.first()).toContainText("360")
    await expect(rows.first()).toContainText("done")
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual(requests[0])
    expect(ioRequests).toEqual([])
    expect(detailRequests).toEqual([])
    await rows.first().click()
    await expect.poll(() => detailRequests.length).toBe(1)
    expect(detailRequests[0]).toContain(
      `/trace/${sample.data[0].trace_id}/detail`
    )
    await expect(
      page
        .getByRole("dialog")
        .getByText("MCP decision workflow", { exact: true })
        .first()
    ).toBeVisible()
    expect(ioRequests).toEqual([])
  })
}

test("a content search releases the dialog and recovers on the same rolling window after a minute", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() =>
    localStorage.setItem("autoRefreshInterval", "30000")
  )
  const { state, requests, rows, label, url, ioRequests, detailRequests } =
    await preparationPage(page, "zh-CN", {
      navigate: false,
      query: { range: "3h", env: "prod" },
    })
  state.code = 0
  await page.goto(url)
  await expect(rows).toHaveCount(20)
  await page
    .getByRole("button", { name: label("traceSearch.openContentAria") })
    .click()
  const dialog = page.getByRole("dialog")
  const keyword = dialog.getByRole("textbox", {
    name: label("traceSearch.contentKeywordAria"),
  })
  await keyword.fill("fixture")
  state.code = 3039
  await keyword.press("Enter")
  await expect(dialog).toBeHidden()
  await expect(page.getByText(label("traceLabels.listPreparing"))).toBeVisible()
  await expect(rows).toHaveCount(0)
  const search = requests[1]
  expect(search).toMatchObject({
    keyword: "fixture",
    searchType: "input",
    page: 1,
    filters: [{ field: "environment", op: "=", value: "prod" }],
    from: expect.any(String),
    to: expect.any(String),
  })
  for (const [index, delay] of pollSeconds.slice(0, 8).entries()) {
    await advancePreparation(page, delay, pollSeconds[index + 1])
    expect(requests).toHaveLength(index + 3)
  }
  await expect(
    page.getByRole("status").filter({
      hasText: label("traceLabels.listPreparingLong"),
    })
  ).toBeVisible()
  await expect(
    page.getByText(label("traceSearch.combinedNoResultsTitle"))
  ).toHaveCount(0)
  await page.screenshot({
    path: testInfo.outputPath("summary-long-search-zh-CN.png"),
    animations: "disabled",
  })
  state.code = 0
  // An extra refresh tick at 60s must not replace the pending 3h window.
  await page.clock.fastForward(8_000)
  expect(requests).toHaveLength(10)
  await page.clock.fastForward(2_000)
  await expect(rows).toHaveCount(20)
  expect(requests.slice(1)).toEqual(Array(10).fill(search))
  expect(ioRequests).toEqual([])
  expect(detailRequests).toEqual([])
})

test("busy after preparation retries once and resets on a new read", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem("autoRefreshInterval", "30000")
  )
  const { state, requests, rows, label } = await preparationPage(
    page,
    "en-US",
    {
      query: { range: "3h" },
    }
  )
  const preparing = page.getByText(label("traceLabels.listPreparing"), {
    exact: true,
  })
  await expect(preparing).toBeVisible()
  state.code = 3037
  await advancePreparation(page, 2, 1, 429)
  await advancePreparation(page, 1, undefined, 429)
  await expect(
    page.getByRole("alert").filter({ hasText: label("traceLabels.listBusy") })
  ).toBeVisible()
  await page.clock.fastForward(30_000)
  expect(requests).toHaveLength(3)

  state.code = 3039
  await page
    .getByRole("button", { name: label("common.retry"), exact: true })
    .click()
  await expect(preparing).toBeVisible()
  state.code = 3037
  await advancePreparation(page, 2, 1, 429)
  state.code = 0
  await page.clock.fastForward(1_000)
  await expect(rows).toHaveCount(20)
  expect(requests).toEqual(Array(6).fill(requests[0]))
})

test("one busy retry neither consumes nor resets the 15 preparation polls", async ({
  page,
}) => {
  const { state, requests, label } = await preparationPage(page)
  await expect(
    page.getByText(label("traceLabels.listPreparing"), { exact: true })
  ).toBeVisible()
  await advancePreparation(page, 2, 2)
  state.code = 3037
  await advancePreparation(page, 2, 1, 429)
  state.code = 3039
  await advancePreparation(page, 1, 4)
  for (let index = 2; index < pollSeconds.length; index++) {
    await advancePreparation(page, pollSeconds[index], pollSeconds[index + 1])
  }
  await expect(
    page.getByText(label("traceLabels.listPreparationDelayed"))
  ).toBeVisible()
  await page.clock.fastForward(30_000)
  expect(requests).toEqual(Array(17).fill(requests[0]))
})

for (const language of ["en-US", "zh-CN", "ja-JP"] as const) {
  test(`a 32-day indexed list remains available after a preparation range error (${language})`, async ({
    page,
  }, testInfo) => {
    if (language === "ja-JP") {
      await page.addInitScript(() => localStorage.setItem("theme", "dark"))
    }
    const timeRange = {
      from: "2026-11-09T00:00:00.000Z",
      to: "2026-12-11T00:00:00.000Z",
    }
    const { state, requests, rows, label, url } = await preparationPage(
      page,
      language,
      {
        navigate: false,
        query: timeRange,
      }
    )
    state.code = 0
    state.indexed = true
    await page.goto(url)
    await expect(rows).toHaveCount(20)
    await page
      .getByRole("button", { name: label("traceSearch.openContentAria") })
      .click()
    const dialog = page.getByRole("dialog")
    const keyword = dialog.getByRole("textbox", {
      name: label("traceSearch.contentKeywordAria"),
    })
    await keyword.fill("fixture")
    state.code = 3041
    await keyword.press("Enter")
    await expect(dialog).toBeHidden()
    const guidance = page
      .getByRole("alert")
      .filter({ hasText: label("traceLabels.listPreparationRange") })
    await expect(guidance).toBeVisible()
    await expect(guidance).toContainText("31")
    await expect(
      page.getByRole("button", { name: label("common.retry"), exact: true })
    ).toHaveCount(0)
    await page.context().setOffline(true)
    await page.context().setOffline(false)
    await page.clock.fastForward(60_000)
    await expect(guidance).toBeVisible()
    expect(requests).toHaveLength(2)
    expect(requests[0]).toMatchObject(timeRange)
    expect(requests[1]).toMatchObject({
      ...timeRange,
      keyword: "fixture",
      searchType: "input",
    })
    await page.screenshot({
      path: testInfo.outputPath(`summary-range-${language}.png`),
      animations: "disabled",
    })
    state.code = 0
    await page
      .getByRole("button", { name: label("traceSearch.clearContentAria") })
      .click()
    await expect(rows).toHaveCount(20)
    await expect(guidance).toHaveCount(0)
    expect(requests[2]).toEqual(requests[0])
  })
}

for (const language of ["en-US", "zh-CN", "ja-JP"] as const) {
  test(`content inspection stops without partial matches and preserves unrelated filters on recovery (${language})`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 1050 })
    const { state, requests, rows, label, url, ioRequests, detailRequests } =
      await preparationPage(page, language, {
        navigate: false,
        query: {
          content_types: "pdf,mcp",
          content_direction: "output",
          content_mode: "any",
          env: "prod",
          query_search_type: "input",
          query_search_keyword: "fixture",
        },
      })
    state.code = 3040
    state.failureReason = "capability_unavailable"
    await page.goto(url)
    const retry = page.getByRole("button", {
      name: label("common.retry"),
      exact: true,
    })
    const clearContent = page.getByRole("button", {
      name: label("traceContentFilter.clear"),
      exact: true,
    })
    const alert = page.getByRole("alert")
    await expect(alert).toHaveText(label("traceLabels.listPreparationFailed"))
    await expect(clearContent).toHaveCount(0)
    state.failureReason = "content_inspection_limit"
    await retry.click()
    await expect(alert).toContainText("4,194,304")
    await expect(alert).toHaveText(
      label("traceLabels.listContentInspectionLimit")
    )
    await expect(alert).toContainText("20,000")
    await expect(alert).toContainText("64")
    await expect(retry).toHaveCount(0)
    await expect(rows).toHaveCount(0)
    await page.clock.fastForward(60_000)
    expect(requests).toHaveLength(2)
    expect(requests[0]).toMatchObject({
      content_types: "pdf,mcp",
      content_direction: "output",
      content_mode: "any",
    })
    expect(requests[1]).toEqual(requests[0])
    await clearContent.scrollIntoViewIfNeeded()
    for (const control of [alert, clearContent]) {
      await expect(control).toBeInViewport({ ratio: 1 })
      expect(
        await control.evaluate((node) => node.scrollWidth <= node.clientWidth)
      ).toBe(true)
    }
    await page.screenshot({
      path: testInfo.outputPath(`content-inspection-limit-${language}.png`),
      animations: "disabled",
    })
    state.code = 0
    await clearContent.click()
    await expect(rows).toHaveCount(20)
    await expect(alert).toHaveCount(0)
    const kept = { ...requests[0] }
    for (const key of ["content_types", "content_mode", "content_direction"]) {
      delete kept[key]
      expect(new URL(page.url()).searchParams.has(key)).toBe(false)
    }
    expect(requests[2]).toEqual(kept)
    expect(kept).toMatchObject({
      filters: [{ field: "environment", op: "=", value: "prod" }],
      keyword: "fixture",
      searchType: "input",
      page: 1,
    })
    expect(ioRequests).toEqual([])
    expect(detailRequests).toEqual([])
    await page.screenshot({
      path: testInfo.outputPath(`content-inspection-recovered-${language}.png`),
      animations: "disabled",
    })
  })
}

test("an exact Trace ID can recover from a direction-only inspection limit", async ({
  page,
}) => {
  const id = sample.data[0].trace_id
  const { state, requests, rows, label, url, ioRequests, detailRequests } =
    await preparationPage(page, "en-US", {
      navigate: false,
      query: { content_direction: "input", query_traceid: id },
    })
  state.code = 3036
  state.failureReason = "query_byte_limit"
  await page.goto(url)
  const capacity = page.getByText(label("traceFilters.queryCapacity"))
  const clearContent = page.getByRole("button", {
    name: label("traceContentFilter.clear"),
    exact: true,
  })
  await expect(capacity).toBeVisible()
  await expect(clearContent).toHaveCount(0)
  state.failureReason = "content_inspection_limit"
  await page.reload()
  await expect(page.getByRole("alert")).toHaveText(
    label("traceLabels.listContentInspectionLimit")
  )
  await expect(capacity).toHaveCount(0)
  await expect(rows).toHaveCount(0)
  expect(requests[1]).toMatchObject({
    content_direction: "input",
    keyword: id,
    searchType: "traceId",
  })
  expect(requests[1]).not.toHaveProperty("content_types")
  state.filteredReady = true
  state.code = 0
  await clearContent.click()
  await expect(rows).toHaveCount(1)
  expect(requests).toHaveLength(3)
  const kept = { ...requests[1] }
  delete kept.content_direction
  expect(requests[2]).toEqual(kept)
  const params = new URL(page.url()).searchParams
  expect(params.has("content_direction")).toBe(false)
  expect(params.get("query_traceid")).toBe(id)
  expect(ioRequests).toEqual([])
  expect(detailRequests).toEqual([])
})

test("preparation retries stop, terminal failures do not auto-retry, and manual retry succeeds", async ({
  page,
}, testInfo) => {
  const { state, requests, rows, label } = await preparationPage(page)
  await expect(
    page.getByText(label("traceLabels.listPreparing"), { exact: true })
  ).toBeVisible()
  for (let attempt = 1; attempt <= 15; attempt++) {
    await advancePreparation(
      page,
      pollSeconds[attempt - 1],
      pollSeconds[attempt]
    )
    expect(requests).toHaveLength(attempt + 1)
  }
  await expect(
    page.getByText(label("traceLabels.listPreparationDelayed"))
  ).toBeVisible()
  await page.clock.fastForward(10_000)
  expect(requests).toHaveLength(16)
  await expect(rows).toHaveCount(0)
  const retry = page.getByRole("button", {
    name: label("common.retry"),
    exact: true,
  })
  state.code = 3040
  await retry.click()
  await expect(
    page.getByText(label("traceLabels.listPreparationFailed"))
  ).toBeVisible()
  await page.clock.fastForward(10_000)
  expect(requests).toHaveLength(17)
  await page.screenshot({
    path: testInfo.outputPath("summary-terminal-en-US.png"),
    animations: "disabled",
  })
  state.code = 0
  await retry.click()
  await expect(rows).toHaveCount(20)
  expect(requests).toHaveLength(18)
  expect(requests).toEqual(Array(18).fill(requests[0]))
})

for (const language of ["en-US", "zh-CN", "ja-JP"] as const) {
  test(`stop waiting keeps the query for retry across refresh and reconnect (${language}, narrow dark)`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.addInitScript(() => {
      localStorage.setItem("theme", "dark")
      localStorage.setItem("autoRefreshInterval", "30000")
    })
    const { state, requests, rows, label, url } = await preparationPage(
      page,
      language,
      {
        navigate: false,
        query: { range: "3h", status: "error" },
      }
    )
    state.retryAfter = "5"
    await page.goto(url)
    await expect(page.locator("html")).toHaveClass(/\bdark\b/)
    const stop = page.getByRole("button", {
      name: label("traceLabels.stopWaiting"),
    })
    await expect(stop).toBeVisible()
    await page.clock.fastForward(3_000)
    expect(requests).toHaveLength(1)
    const delays = [2, 5, 5, 6, 8]
    for (const [index, delay] of delays.slice(0, 4).entries()) {
      await advancePreparation(page, delay, delays[index + 1])
      expect(requests).toHaveLength(index + 2)
    }
    const status = page
      .getByRole("status")
      .filter({ hasText: label("traceLabels.listPreparingLong") })
    for (const element of [status, stop]) {
      await expect(element).toBeInViewport({ ratio: 1 })
      expect(
        await element.evaluate((node) => node.scrollWidth <= node.clientWidth)
      ).toBe(true)
    }
    await page.screenshot({
      path: testInfo.outputPath(`summary-waiting-dark-${language}.png`),
      animations: "disabled",
    })
    // A queued refresh from before Stop must not silently restart polling.
    await page
      .getByRole("button", { name: label("common.refresh"), exact: true })
      .click()
    await stop.press("Enter")
    const stopped = page.getByText(label("traceLabels.listPreparationDelayed"))
    await expect(stopped).toBeVisible()
    await page.context().setOffline(true)
    await page.context().setOffline(false)
    await page.clock.fastForward(60_000)
    await expect(stopped).toBeVisible()
    await expect(rows).toHaveCount(0)
    expect(requests).toHaveLength(5)
    state.code = 0
    await page
      .getByRole("button", { name: label("common.retry"), exact: true })
      .click()
    await expect(rows).toHaveCount(20)
    expect(requests).toEqual(Array(6).fill(requests[0]))
  })
}

test("paging during preparation stops retries for the previous page", async ({
  page,
}) => {
  const { state, requests, rows, label, url } = await preparationPage(
    page,
    "en-US",
    { navigate: false }
  )
  state.code = 0
  await page.goto(url)
  await expect(rows).toHaveCount(20)
  state.code = 3039
  await page
    .getByRole("button", { name: label("common.refresh"), exact: true })
    .click()
  await expect(page.getByText(label("traceLabels.listPreparing"))).toBeVisible()
  await expect(rows).toHaveCount(0)
  state.code = 0
  await page
    .getByRole("link", { name: label("common.next"), exact: true })
    .click()
  await expect(rows).toHaveCount(20)
  await page.clock.fastForward(30_000)
  expect(requests).toEqual([
    requests[0],
    requests[0],
    { ...requests[0], page: 2 },
  ])
})

test("removing one content condition during preparation retires only the old selection", async ({
  page,
}) => {
  const query = {
    content_types: "pdf,mcp",
    content_mode: "any",
    content_direction: "output",
  }
  const { requests, state, label, rows, ioRequests, detailRequests } =
    await preparationPage(page, "en-US", { query })
  const preparing = page.getByText(label("traceLabels.listPreparing"), {
    exact: true,
  })
  await expect(preparing).toBeVisible()
  expect(requests[0]).toMatchObject(query)
  const selected = page.getByRole("group", {
    name: label("traceContentFilter.selected"),
  })
  await selected
    .getByRole("button", {
      name: label("traceFilters.clear").replace("{{label}}", "PDF"),
      exact: true,
    })
    .click()
  await expect.poll(() => requests.at(-1)?.content_types).toBe("mcp")
  await expect(preparing).toBeVisible()
  await expect(rows).toHaveCount(0)
  await expect(selected.getByText("MCP", { exact: true })).toBeVisible()
  await expect(selected.getByText("Output", { exact: true })).toBeVisible()
  state.code = 0
  await page.clock.fastForward(2_000)
  await expect(rows).toHaveCount(20)
  await page.clock.fastForward(10_000)
  expect(requests).toEqual([
    requests[0],
    { ...requests[0], content_types: "mcp" },
    { ...requests[0], content_types: "mcp" },
  ])
  expect(ioRequests).toEqual([])
  expect(detailRequests).toEqual([])
})

test("switching to Sessions stops preparation even when the filters stay the same", async ({
  page,
}) => {
  const { requests, label } = await preparationPage(page)
  await expect(page.getByText(label("traceLabels.listPreparing"))).toBeVisible()
  const sessions = page.getByRole("button", {
    name: label("traceLabels.session"),
    exact: true,
  })
  await sessions.click()
  await expect(sessions).toHaveAttribute("aria-pressed", "true")
  await page.clock.fastForward(30_000)
  await expect(page.getByText(label("traceLabels.listPreparing"))).toHaveCount(
    0
  )
  expect(requests).toHaveLength(1)
})

test("switching to Traces prevents a late Session failure from retrying in the background", async ({
  page,
}) => {
  const { state, requests, rows, label, url } = await preparationPage(
    page,
    "en-US",
    {
      navigate: false,
      query: { view: "session", env: "prod" },
    }
  )
  state.code = 0
  const release = Promise.withResolvers<void>()
  let sessionReads = 0
  await page.route("**/signoz/sessions/list", async (route) => {
    sessionReads++
    await release.promise
    await route.fulfill({
      status: 503,
      json: { code: 3012, message: "Session list temporarily unavailable" },
    })
  })
  try {
    await page.goto(url)
    await expect.poll(() => sessionReads).toBe(1)
    await page
      .getByRole("button", { name: label("traceLabels.trace"), exact: true })
      .click()
    await expect(rows).toHaveCount(20)
    const drained = page.waitForResponse("**/signoz/sessions/list")
    release.resolve()
    await (await drained).finished()
    await page.clock.fastForward(30_000)
    await expect(rows).toHaveCount(20)
    expect(sessionReads).toBe(1)
    expect(requests).toHaveLength(1)
  } finally {
    release.resolve()
  }
})

test("changing the Trace filter cancels pending preparation retries", async ({
  page,
}) => {
  const { state, requests, rows, label } = await preparationPage(page)
  await expect(
    page.getByText(label("traceLabels.listPreparing"), { exact: true })
  ).toBeVisible()
  state.filteredReady = true
  const input = page.getByRole("textbox", {
    name: label("traceSearch.types.traceId"),
    exact: true,
  })
  await input.fill(sample.data[0].trace_id)
  await input.press("Enter")
  await expect(rows).toHaveCount(1)
  await page.clock.fastForward(10_000)
  expect(requests.filter((request) => !request.keyword)).toHaveLength(1)
  expect(requests.filter((request) => !!request.keyword)).toHaveLength(1)
  await expect(
    page.getByText(label("traceLabels.listPreparing"), { exact: true })
  ).toHaveCount(0)
})

for (const view of ["trace", "session"] as const) {
  test(`an offline ${view} read waits for the network and resumes once without showing an empty list`, async ({
    page,
  }, testInfo) => {
    const { state, rows, requests, label, url } = await preparationPage(
      page,
      "en-US",
      {
        navigate: false,
      }
    )
    const sessionRequests: Record<string, unknown>[] = []
    await page.route("**/signoz/sessions/list", (route) => {
      sessionRequests.push(route.request().postDataJSON())
      return route.fulfill({
        json: {
          code: 0,
          data: {
            data: [
              {
                session_id: "session-fixture",
                trace_count: 1,
                last_activity: "2026-12-11T00:00:30Z",
              },
            ],
            meta: { totalItems: 1, totalPages: 1, page: 1, limit: 20 },
          },
        },
      })
    })
    await page.route("**/signoz/sessions/io", (route) =>
      route.fulfill({ json: { code: 0, data: { data: [] } } })
    )
    const stop = page.getByRole("button", {
      name: label("traceLabels.stopWaiting"),
    })
    const retry = page.getByRole("button", {
      name: label("common.retry"),
      exact: true,
    })
    if (view === "session") state.code = 0
    await page.goto(url)
    if (view === "trace") {
      await stop.click()
      await expect(retry).toBeVisible()
    } else {
      await expect(rows).toHaveCount(20)
    }
    await page.context().setOffline(true)
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false)
    if (view === "trace") {
      await retry.click()
      await expect(retry).toHaveCount(0)
    } else {
      await page
        .getByRole("button", {
          name: label("traceLabels.session"),
          exact: true,
        })
        .click()
    }
    await expect(
      page.getByText(
        label(
          view === "trace"
            ? "traceSearch.emptyRangeTitle"
            : "sessionFilters.emptyTitle"
        )
      )
    ).toHaveCount(0)
    const offline = page
      .getByRole("status")
      .filter({ hasText: label("traceLabels.listOffline") })
    await expect(offline).toBeVisible()
    await page.screenshot({
      path: testInfo.outputPath(`${view}-offline-en-US.png`),
      animations: "disabled",
    })
    await stop.click()
    await retry.click()
    await expect(offline).toBeVisible()
    await page.clock.fastForward(30_000)
    expect(requests).toHaveLength(1)
    expect(sessionRequests).toHaveLength(0)
    state.code = 0
    await page.context().setOffline(false)
    await expect(rows).toHaveCount(view === "trace" ? 20 : 1)
    await expect(offline).toHaveCount(0)
    await page.clock.fastForward(30_000)
    if (view === "trace") {
      expect(requests).toEqual([requests[0], requests[0]])
    } else {
      expect(requests).toHaveLength(1)
      expect(sessionRequests).toHaveLength(1)
      expect(sessionRequests[0]).toMatchObject({
        from: requests[0].from,
        to: requests[0].to,
        page: 1,
      })
    }
  })
}

test("prepared pagination and filter changes retain scope and discard an in-flight older list", async ({
  page,
}) => {
  const { ioRequests, detailRequests, rows, label, url } =
    await preparationPage(page, "en-US", {
      navigate: false,
      query: { env: "prod", min_duration_ms: "1000" },
    })
  const requests: Record<string, unknown>[] = []
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let delayPageTwo = false
  const target = sample.data[0].trace_id
  const endpoint = "**/signoz/traces/list"
  // Reuse captured bounded summaries, with distinct names to identify which
  // fixture response the real list displays. This is an interaction test.
  await page.route(endpoint, async (route) => {
    const params = route.request().postDataJSON()
    requests.push(params)
    const filtered = params.keyword === target
    const delayed = delayPageTwo && params.page === 2 && !filtered
    const result = structuredClone(sample)
    result.meta.page = params.page
    if (filtered) {
      result.data = result.data.slice(0, 1)
      result.meta.totalItems = 1
      result.meta.totalPages = 1
    }
    const name = filtered
      ? "filtered fixture"
      : delayed
        ? "stale fixture"
        : `page ${params.page} fixture`
    for (const row of result.data) row.name = name
    if (delayed) {
      started.resolve()
      await release.promise
    }
    await route.fulfill({ json: { code: 0, data: result } })
  })
  const noDetailReads = () => {
    expect(ioRequests).toEqual([])
    expect(detailRequests).toEqual([])
  }
  try {
    await page.goto(url)
    await expect(rows).toHaveCount(20)
    await expect(rows.first()).toContainText("page 1 fixture")
    const first = requests[0]
    expect(first).toMatchObject({
      page: 1,
      limit: 20,
      agent_uuid: "agent",
      from: "2026-12-11T00:00:00.000Z",
      to: "2026-12-11T00:01:00.000Z",
      filters: expect.arrayContaining([
        { field: "environment", op: "=", value: "prod" },
        { field: "duration_ms", op: ">=", value: 1000 },
      ]),
    })
    noDetailReads()
    const pagination = page.getByRole("navigation", {
      name: label("dashboard.selectPage"),
    })
    await pagination
      .getByRole("link", { name: label("common.next"), exact: true })
      .click()
    await expect(rows.first()).toContainText("page 2 fixture")
    expect(requests[1]).toEqual({ ...first, page: 2 })
    noDetailReads()

    delayPageTwo = true
    await page
      .getByRole("button", { name: label("common.refresh"), exact: true })
      .click()
    await started.promise
    expect(requests[2]).toEqual(requests[1])
    const search = page.getByRole("textbox", {
      name: label("traceSearch.types.traceId"),
      exact: true,
    })
    await search.fill(target)
    await search.press("Enter")
    await expect(rows).toHaveCount(1)
    await expect(rows.first()).toContainText("filtered fixture")
    expect(requests[3]).toEqual({ ...first, keyword: target, page: 1 })
    await expect(
      pagination.getByRole("link", {
        name: label("common.page").replace("{{page}}", "1"),
        exact: true,
      })
    ).toHaveAttribute("aria-current", "page")
    noDetailReads()

    // Logical cancellation must discard the old result even though its HTTP
    // response still drains to release the shared native-query slot.
    const drained = page.waitForResponse(
      (response) =>
        response.url().endsWith("/signoz/traces/list") &&
        response.request().postDataJSON().page === 2
    )
    release.resolve()
    await (await drained).finished()
    await page.clock.fastForward(10_000)
    await expect(rows).toHaveCount(1)
    await expect(rows.first()).toContainText("filtered fixture")
    await expect(page.getByText("stale fixture", { exact: true })).toHaveCount(
      0
    )
    expect(requests).toHaveLength(4)
    noDetailReads()
  } finally {
    release.resolve()
  }
})
