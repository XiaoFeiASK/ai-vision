import { expect, test, type Page } from "@playwright/test"
import { guideAgent, guideFixture, guideTraceId } from "./productGuide.fixtures"
import { mcpPage, prepare, trace, uiText } from "./traceLabs.fixtures"

const startTime = new Date("2026-10-16T02:00:00.000Z")
const refreshInterval = 30_000
const threeHours = 3 * 60 * 60 * 1000
const fixedWindow = {
  from: "2026-10-16T00:00:00.000Z",
  to: "2026-10-16T01:00:00.000Z",
}
const drawerWindow = {
  from: "2026-10-15T23:50:00.000Z",
  to: "2026-10-16T00:10:00.000Z",
}

type Source = "signoz" | "langfuse"
type ListRequest = { page: number; from: string; to: string }

const text = (key: string) => uiText("en-US", key)

async function prepareRefreshPage(page: Page, autoRefresh: boolean) {
  await prepare(page)
  await page.clock.install({ time: startTime })
  await page.addInitScript(
    (interval) => {
      localStorage.setItem("autoRefreshInterval", String(interval))
    },
    autoRefresh ? refreshInterval : 0
  )
  await mcpPage(page, { navigate: false })

  await page.route("**/datasource-config", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: { traceSources: ["signoz", "langfuse"], defaultSource: "signoz" },
      },
    })
  )
}

async function openTraceList(
  page: Page,
  source: Source,
  params: Record<string, string> = {},
  autoRefresh = false,
  delayForRequest?: (ordinal: number) => number,
  previewFixture?: {
    recurringId: string
    beforeReply: (ordinal: number) => Promise<void>
  }
) {
  await prepareRefreshPage(page, autoRefresh)

  const prefix = source === "signoz" ? "signoz" : "lf"
  const endpoint = `**/api/v1/spaces/space-a/${prefix}`
  const listRequests: ListRequest[] = []
  const scheduledReplies = new Set<number>()
  const finishedReplies = new Set<number>()
  const delayedReplies = new Map<number, () => void>()
  let activeRequests = 0
  let maxActiveRequests = 0
  if (delayForRequest) {
    await page.exposeFunction("releaseTraceListReply", (ordinal: number) => {
      delayedReplies.get(ordinal)?.()
    })
  }
  const detailRequests: URLSearchParams[] = []
  const previewRequests: { ids: string[]; from: string; to: string }[] = []
  const langfuseRow = (id: string) => ({
    id,
    name: id,
    timestamp: fixedWindow.from,
    environment: "fixture",
    tags: [],
    latency: 0,
    observations: [],
    scores: [],
  })
  const listKind = params.view === "session" ? "sessions" : "traces"
  function listRow(id: string) {
    if (listKind === "sessions") {
      if (source === "signoz") {
        return {
          session_id: id,
          matched_trace_ids: [trace.traceId],
          created_at: fixedWindow.from,
          last_activity: fixedWindow.to,
          trace_count: 1,
        }
      }
      return {
        id,
        createdAt: fixedWindow.from,
        lastActivity: fixedWindow.to,
        traceCount: 1,
        totalTokens: 10,
      }
    }
    if (source === "langfuse") return langfuseRow(id)
    return {
      trace_id: id,
      name: id,
      start_time_unix_nano: fixedWindow.from,
      end_time_unix_nano: fixedWindow.from,
      span_count: 1,
    }
  }
  await page.route(`${endpoint}/${listKind}/list`, async (route) => {
    const request = route.request().postDataJSON() as ListRequest
    const ordinal = listRequests.push(request)
    const id = `list-result-${ordinal}`
    activeRequests += 1
    maxActiveRequests = Math.max(maxActiveRequests, activeRequests)

    const delay = delayForRequest?.(ordinal) ?? 0
    if (delay) {
      const reply = Promise.withResolvers<void>()
      delayedReplies.set(ordinal, reply.resolve)
      await page.evaluate(
        ({ ordinal, delay }) => {
          const fixture = window as Window & {
            releaseTraceListReply: (ordinal: number) => Promise<void>
          }
          window.setTimeout(
            () => void fixture.releaseTraceListReply(ordinal),
            delay
          )
        },
        { ordinal, delay }
      )
      scheduledReplies.add(ordinal)
      await reply.promise
      delayedReplies.delete(ordinal)
    }

    const row = listRow(id)
    try {
      await route.fulfill({
        json: {
          code: 0,
          data: {
            data: previewFixture
              ? [row, listRow(previewFixture.recurringId)]
              : [row],
            io_deferred: source === "langfuse" && listKind === "traces",
            facets: { env: [], scene: [], username: [], tags: [] },
            meta: {
              page: request.page,
              limit: 20,
              totalItems: 40,
              totalPages: 2,
              environmentFacetsComplete: true,
              userIdentityFacetsComplete: true,
            },
          },
        },
      })
    } finally {
      activeRequests -= 1
      finishedReplies.add(ordinal)
    }
  })
  await page.route(`${endpoint}/${listKind}/io`, async (route) => {
    const body = route.request().postDataJSON()
    const ids: string[] =
      listKind === "sessions" ? body.sessionIds : body.traceIds
    const ordinal = previewRequests.push({ ids, from: body.from, to: body.to })
    await previewFixture?.beforeReply(ordinal)
    return route.fulfill({
      json: {
        code: 0,
        data: {
          data: ids.map((id) => ({
            id,
            input: `Hydrated input for ${id}`,
            output: previewFixture
              ? `Preview batch ${ordinal} for ${id}`
              : null,
          })),
        },
      },
    })
  })
  await page.route(`${endpoint}/trace/${trace.traceId}/detail?**`, (route) => {
    detailRequests.push(new URL(route.request().url()).searchParams)
    return route.fulfill({
      json: {
        code: 0,
        data: source === "signoz" ? trace : langfuseRow(trace.traceId),
      },
    })
  })
  await page.route(
    `${endpoint}/trace/${trace.traceId}/span/mcp/detail?**`,
    (route) => route.fulfill({ json: { code: 0, data: trace.spans[3] } })
  )

  const filters = new URLSearchParams({
    spaceId: "space-a",
    agent: "Codex",
    agent_uuid: "agent",
    source_system: source,
    env: "fixture",
    ...params,
  })
  await page.goto(`/trace?${filters}`)
  return {
    listRequests,
    detailRequests,
    previewRequests,
    scheduledReplies,
    finishedReplies,
    maxActiveRequests: () => maxActiveRequests,
  }
}

function resultRow(page: Page, request: number, includeHidden = false) {
  return page
    .getByRole("row", { includeHidden })
    .filter({ hasText: `list-result-${request}` })
}

test("Langfuse Trace previews honor the saved mask and request IO only when shown", async ({
  page,
}) => {
  await page.addInitScript(() => {
    if (localStorage.getItem("trace-desensitized") === null)
      localStorage.setItem("trace-desensitized", "1")
  })
  const includeIO: boolean[] = []
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.endsWith("/lf/traces/io"))
      includeIO.push(request.postDataJSON().include_io)
  })
  await openTraceList(page, "langfuse", fixedWindow)
  const toggle = page.getByRole("switch", {
    name: text("traceLabels.showIOPreview"),
  })
  await expect(toggle).not.toBeChecked()
  await expect(
    resultRow(page, 1).getByText("***", { exact: true })
  ).toHaveCount(2)
  await expect.poll(() => includeIO).toEqual([false])

  await toggle.press("Space")
  await expect(toggle).toBeChecked()
  await expect(resultRow(page, 1)).toContainText(
    "Hydrated input for list-result-1"
  )
  expect(includeIO).toEqual([false, true])
  await page.reload()
  await expect(toggle).toBeChecked()
  await expect(resultRow(page, 2)).toContainText(
    "Hydrated input for list-result-2"
  )
})

test("Langfuse Session turns respect the preview switch when expanded or collapsed", async ({
  page,
}) => {
  await openTraceList(page, "langfuse", { view: "session", ...fixedWindow })
  const input = "Review the order"
  const output = "The order is ready"
  await page.route("**/lf/session/list-result-1/detail?**", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          id: "list-result-1",
          traces: [
            {
              id: "order-turn",
              name: "Order status",
              timestamp: fixedWindow.from,
              input,
              output,
            },
          ],
        },
      },
    })
  )
  const toggle = page.getByRole("switch", {
    name: text("traceLabels.showIOPreview"),
  })
  const drawer = page.getByRole("dialog")
  for (const shown of [true, false]) {
    if (!shown) await toggle.click()
    await expect(toggle).toBeChecked({ checked: shown })
    await resultRow(page, 1).click()
    const turn = drawer.locator("#turn-1")
    await expect(turn).toBeVisible()
    if (shown) {
      await expect(turn.getByText(input, { exact: true })).toBeVisible()
      await expect(turn.getByText(output, { exact: true })).toBeVisible()
    } else {
      await expect(turn.getByText("***", { exact: true })).toHaveCount(2)
    }
    await drawer
      .getByRole("button", {
        name: text("traceLabels.collapseAll"),
        exact: true,
      })
      .click()
    await expect(
      drawer.getByRole("button", {
        name: text("traceLabels.expandAll"),
        exact: true,
      })
    ).toBeVisible()
    await expect(turn.getByText(input, { exact: true })).toHaveCount(
      shown ? 1 : 0
    )
    await expect(turn.getByText(output, { exact: true })).toHaveCount(0)
    await drawer
      .getByRole("button", { name: text("common.close"), exact: true })
      .click()
    await expect(drawer).toBeHidden()
  }
})

// The application replaces the current detail URL. Seed two history entries
// so native back/forward navigation can restore another version of the drawer.
async function goBackToDetail(page: Page, params: Record<string, string>) {
  await page.evaluate((params) => {
    const current = location.href
    const previous = new URL(current)
    for (const [key, value] of Object.entries(params))
      previous.searchParams.set(key, value)
    const entry = history.state
    history.pushState(
      { ...entry, idx: entry.idx + 1, key: "previous-detail" },
      "",
      previous
    )
    history.pushState(
      { ...entry, idx: entry.idx + 2, key: "current-detail" },
      "",
      current
    )
  }, params)
  await page.goBack()
}

async function enableRefresh(page: Page) {
  const control = page.getByRole("combobox", {
    name: text("autoRefresh.label"),
  })
  await control.click()
  await page
    .getByRole("option", { name: text("autoRefresh.thirtySeconds") })
    .click()
  await expect(control).toHaveText(text("autoRefresh.thirtySeconds"))
  await expect(control).toBeFocused()
}

function expectListScope(source: Source, requests: ListRequest[]) {
  for (const request of requests) {
    expect(request).toMatchObject({
      agent_product: "Codex",
      agent_uuid: "agent",
      ...(source === "signoz"
        ? { filters: [{ field: "environment", op: "=", value: "fixture" }] }
        : { env: "fixture" }),
    })
  }
}

for (const source of ["signoz", "langfuse"] as const) {
  test(`${source} auto and manual refresh advance rolling trace bounds`, async ({
    page,
  }) => {
    const { listRequests, scheduledReplies } = await openTraceList(
      page,
      source,
      source === "signoz" ? {} : { range: "3h" },
      false,
      (ordinal) => (ordinal === 3 ? 2_000 : 0)
    )
    await expect(resultRow(page, 1)).toBeVisible()
    await expect(
      page.getByRole("button", { name: text("timeFilter.presets.3h") })
    ).toBeVisible()

    await page.getByRole("link", { name: text("common.next") }).click()
    await expect(resultRow(page, 2)).toBeVisible()
    expect(listRequests[1].page).toBe(2)
    await enableRefresh(page)
    const search = page.getByPlaceholder(
      text("traceSearch.placeholders.traceId")
    )
    await search.focus()
    await expect(search).toBeFocused()

    await page.clock.fastForward(refreshInterval)
    await expect.poll(() => scheduledReplies.has(3)).toBe(true)
    await expect(resultRow(page, 2)).toHaveCount(0)
    await page.clock.fastForward(2_000)
    await expect(resultRow(page, 3)).toBeVisible()
    const auto = listRequests[2]
    expect(auto.page).toBe(1)
    expect(
      Date.parse(auto.to) - Date.parse(listRequests[1].to)
    ).toBeGreaterThanOrEqual(refreshInterval)
    expect(Date.parse(auto.to) - Date.parse(auto.from)).toBe(threeHours)
    await expect(search).toBeFocused()

    await page.clock.fastForward(5000)
    await page
      .getByRole("button", { name: text("common.refresh"), exact: true })
      .click()
    await expect(resultRow(page, 4)).toBeVisible()
    const manual = listRequests[3]
    expect(manual.page).toBe(1)
    expect(Date.parse(manual.to) - Date.parse(auto.to)).toBeGreaterThanOrEqual(
      5000
    )
    expect(Date.parse(manual.to) - Date.parse(manual.from)).toBe(threeHours)
    expectListScope(source, listRequests)

    const { searchParams } = new URL(page.url())
    expect(searchParams.has("from")).toBe(false)
    expect(searchParams.has("to")).toBe(false)
    expect(searchParams.get("range")).toBe(source === "signoz" ? null : "3h")
  })

  test(`${source} auto and manual refresh keep fixed bounds and page`, async ({
    page,
  }) => {
    const { listRequests } = await openTraceList(page, source, fixedWindow)
    await expect(resultRow(page, 1)).toBeVisible()
    await page.getByRole("link", { name: text("common.next") }).click()
    await expect(resultRow(page, 2)).toBeVisible()
    await enableRefresh(page)

    await page.clock.fastForward(refreshInterval)
    await expect(resultRow(page, 3)).toBeVisible()
    await page
      .getByRole("button", { name: text("common.refresh"), exact: true })
      .click()
    await expect(resultRow(page, 4)).toBeVisible()
    expect(listRequests).toMatchObject([
      { ...fixedWindow, page: 1 },
      { ...fixedWindow, page: 2 },
      { ...fixedWindow, page: 2 },
      { ...fixedWindow, page: 2 },
    ])
    expectListScope(source, listRequests)
  })

  for (const view of ["trace", "session"] as const) {
    test(`${source} ${view} keeps the latest list after leaving and returning`, async ({
      page,
    }) => {
      const { listRequests } = await openTraceList(page, source, {
        ...fixedWindow,
        view,
      })
      const refresh = page.getByRole("button", {
        name: text("common.refresh"),
        exact: true,
      })
      await expect(resultRow(page, 1)).toBeVisible()
      await refresh.click()
      await expect(resultRow(page, 2)).toBeVisible()

      await page
        .getByRole("link", { name: text("nav.dashboard"), exact: true })
        .click()
      await expect(resultRow(page, 2)).toHaveCount(0)
      await page.goBack()
      await expect(resultRow(page, 2)).toBeVisible()
      expect(listRequests).toHaveLength(2)

      await refresh.click()
      await expect(resultRow(page, 3)).toBeVisible()
      expect(listRequests).toHaveLength(3)
    })

    test(`${source} ${view} polling lets 35-second list requests finish`, async ({
      page,
    }) => {
      const fixture = await openTraceList(
        page,
        source,
        { range: "3h", view },
        true,
        () => 35_000
      )
      const { listRequests, scheduledReplies } = fixture
      await expect.poll(() => scheduledReplies.has(1)).toBe(true)

      await page.clock.fastForward(refreshInterval)
      expect(fixture.finishedReplies.size).toBe(0)
      await page.clock.fastForward(5_000)
      await expect(resultRow(page, 1)).toBeVisible()
      expect(listRequests).toHaveLength(1)
      const firstPreview = resultRow(page, 1).getByText(
        "Hydrated input for list-result-1",
        { exact: true }
      )
      if (view === "trace") await expect(firstPreview).toBeVisible()

      await page.clock.fastForward(25_000)
      await expect.poll(() => scheduledReplies.has(2)).toBe(true)
      await expect(resultRow(page, 1)).toBeVisible()
      if (view === "trace") {
        await expect(firstPreview).toBeVisible()
        expect(fixture.previewRequests).toMatchObject([
          {
            ids: ["list-result-1"],
            from: listRequests[0].from,
            to: listRequests[0].to,
          },
        ])
      }
      expect(
        Date.parse(listRequests[1].to) - Date.parse(listRequests[0].to)
      ).toBeGreaterThanOrEqual(2 * refreshInterval)
      await page.clock.fastForward(refreshInterval)
      await expect(resultRow(page, 1)).toBeVisible()
      await page.clock.fastForward(5_000)
      await expect(resultRow(page, 2)).toBeVisible()
      await expect(resultRow(page, 1)).toHaveCount(0)
      expect(listRequests).toHaveLength(2)
      expect(fixture.maxActiveRequests()).toBe(1)
    })
  }

  test(`${source} opens the displayed session window during a rolling refresh`, async ({
    page,
  }) => {
    const fixture = await openTraceList(
      page,
      source,
      { range: "3h", view: "session" },
      true,
      (ordinal) => (ordinal === 2 ? 10_000 : 0)
    )
    const reads: URLSearchParams[] = []
    await page.route("**/session/list-result-1/detail?**", (route) => {
      reads.push(new URL(route.request().url()).searchParams)
      return route.fulfill({
        json: { code: 0, data: { id: "list-result-1", traces: [] } },
      })
    })
    await expect(resultRow(page, 1)).toBeVisible()
    await page.clock.fastForward(refreshInterval)
    await expect.poll(() => fixture.scheduledReplies.has(2)).toBe(true)
    const { from, to } = fixture.listRequests[0]
    await resultRow(page, 1).click()
    await expect
      .poll(() => reads.map((p) => [p.get("from"), p.get("to")]))
      .toEqual([[from, to]])
    const params = new URL(page.url()).searchParams
    expect(params.get("session_from")).toBe(from)
    expect(params.get("session_to")).toBe(to)
    expect(params.get("range")).toBe("3h")
    await page.clock.fastForward(10_000)
    await expect(resultRow(page, 2, true)).toBeAttached()
    expect(reads).toHaveLength(1)
    expect(fixture.listRequests).toHaveLength(2)
  })

  test(`${source} opens an early session turn after it leaves the rolling list`, async ({
    page,
  }) => {
    const { listRequests, detailRequests } = await openTraceList(
      page,
      source,
      { view: "session", range: "3h" },
      true
    )
    await expect(resultRow(page, 1)).toBeVisible()
    const first = listRequests[0]
    const timestamp = new Date(Date.parse(first.from) + 5000).toISOString()
    const sessionId = "list-result-1"
    await page.route("**/session/list-result-1/detail?**", (route) =>
      route.fulfill({
        json: {
          code: 0,
          data:
            source === "signoz"
              ? {
                  sessionId,
                  traceCount: 1,
                  traceIds: [trace.traceId],
                  timeRange: { from: first.from, to: first.to },
                }
              : {
                  id: sessionId,
                  traces: [
                    {
                      id: trace.traceId,
                      name: "Early turn",
                      timestamp,
                      latency: 1,
                    },
                  ],
                },
        },
      })
    )
    const traceListReply = Promise.withResolvers<void>()
    if (source === "langfuse") {
      await page.route("**/lf/traces/list", async (route) => {
        await traceListReply.promise
        const row = {
          id: trace.traceId,
          name: "Returned list trace",
          timestamp,
          latency: 1,
          tags: [],
          observations: [],
          scores: [],
        }
        return route.fulfill({
          json: {
            code: 0,
            data: {
              data: [row],
              meta: { page: 1, limit: 20, totalItems: 1, totalPages: 1 },
            },
          },
        })
      })
    }
    if (source === "signoz") {
      await page.route("**/signoz/traces/io", (route) =>
        route.fulfill({
          json: {
            code: 0,
            data: {
              data: [{ id: trace.traceId, input: "early turn", output: "ok" }],
            },
          },
        })
      )
      await page.route("**/signoz/traces/list", (route) => {
        const request = route.request().postDataJSON()
        const rows =
          Date.parse(request.from) <= Date.parse(timestamp)
            ? [
                {
                  trace_id: trace.traceId,
                  name: "Early turn",
                  start_time_unix_nano: timestamp,
                  end_time_unix_nano: timestamp,
                  span_count: 1,
                },
              ]
            : []
        return route.fulfill({
          json: {
            code: 0,
            data: {
              data: rows,
              meta: {
                page: 1,
                limit: request.limit,
                totalPages: 1,
                totalItems: rows.length,
              },
            },
          },
        })
      })
    }
    await resultRow(page, 1).click()
    const turn = page.getByTitle(text("traceLabels.traceDetail"), {
      exact: true,
    })
    await expect(turn).toBeVisible()
    await page.clock.fastForward(refreshInterval)
    await expect(resultRow(page, 2, true)).toBeAttached()
    await expect(resultRow(page, 1, true)).toHaveCount(0)
    expect(Date.parse(listRequests[1].from)).toBeGreaterThan(
      Date.parse(timestamp)
    )
    const marker = page
      .getByRole("dialog")
      .getByText("Matched trace", { exact: true })
    const summary = page
      .getByRole("dialog")
      .getByText("1 of 1 traces matched. All turns remain visible.", {
        exact: true,
      })
    if (source === "signoz") {
      await expect(marker).toBeVisible()
      await expect(summary).toBeVisible()
    }
    await turn.click()
    await expect.poll(() => detailRequests.length).toBeGreaterThan(0)
    if (source === "langfuse") {
      const heading = page
        .getByRole("dialog")
        .getByRole("heading", { name: trace.traceId })
      await expect(heading).toBeVisible()
      traceListReply.resolve()
      await expect(
        page
          .getByRole("row", { includeHidden: true })
          .filter({ hasText: "Returned list trace" })
      ).toBeAttached()
      await expect(heading).toBeVisible()
      expect(detailRequests).toHaveLength(1)
    }
    const params = new URL(page.url()).searchParams
    for (const request of detailRequests) {
      expect(request.get("from")).toBe(params.get("trace_from"))
      expect(request.get("to")).toBe(params.get("trace_to"))
      expect(Date.parse(request.get("from")!)).toBeLessThanOrEqual(
        Date.parse(timestamp)
      )
      expect(Date.parse(request.get("to")!)).toBeGreaterThanOrEqual(
        Date.parse(timestamp)
      )
    }
    await goBackToDetail(page, {
      trace_from: drawerWindow.from,
      trace_to: drawerWindow.to,
    })
    await expect
      .poll(() => detailRequests.at(-1)?.get("from"))
      .toBe(drawerWindow.from)
    expect(detailRequests.at(-1)?.get("to")).toBe(drawerWindow.to)
    await page.goForward()
    await expect(page).toHaveURL(
      (url) => url.searchParams.get("trace_from") === params.get("trace_from")
    )
    await page.keyboard.press("Escape")
    await expect(turn).toBeVisible()
    if (source === "signoz") await expect(marker).toBeVisible()
  })

  test(`${source} reuses fresh previews on a return to the previous page`, async ({
    page,
  }) => {
    const fixture = await openTraceList(page, source, fixedWindow)
    const preview = (n: number) =>
      resultRow(page, n).getByText(`Hydrated input for list-result-${n}`, {
        exact: true,
      })
    await expect(preview(1)).toBeVisible()
    await page.getByRole("link", { name: text("common.next") }).click()
    await expect(preview(2)).toBeVisible()
    await page.getByRole("link", { name: text("common.prev") }).click()
    await expect(preview(1)).toBeVisible()

    // An explicit refresh is a new batch, even within the cache lifetime.
    await page
      .getByRole("button", { name: text("common.refresh"), exact: true })
      .click()
    await expect(preview(3)).toBeVisible()
    expect(fixture.listRequests.map((request) => request.page)).toEqual([
      1, 2, 1,
    ])
    expect(fixture.previewRequests.map((request) => request.ids)).toEqual([
      ["list-result-1"],
      ["list-result-2"],
      ["list-result-3"],
    ])
  })

  test(`${source} queues one manual refresh behind a pending list`, async ({
    page,
  }) => {
    const fixture = await openTraceList(
      page,
      source,
      fixedWindow,
      false,
      () => 35_000
    )
    await expect.poll(() => fixture.scheduledReplies.has(1)).toBe(true)
    const refresh = page.getByRole("button", {
      name: text("common.refresh"),
      exact: true,
    })
    await refresh.click()
    await refresh.click()
    await page.clock.fastForward(30_000)
    expect(fixture.listRequests).toHaveLength(1)

    await page.clock.fastForward(5_000)
    await expect.poll(() => fixture.scheduledReplies.has(2)).toBe(true)
    await expect(resultRow(page, 1)).toBeVisible()
    await page.clock.fastForward(35_000)
    await expect(resultRow(page, 2)).toBeVisible()
    expect(fixture.listRequests).toHaveLength(2)
    expect(fixture.maxActiveRequests()).toBe(1)
  })

  test(`${source} switches pages while a fixed-window refresh is pending`, async ({
    page,
  }) => {
    const fixture = await openTraceList(
      page,
      source,
      fixedWindow,
      true,
      (ordinal) => {
        if (ordinal === 2) return 35_000
        return ordinal === 3 ? 2_000 : 0
      }
    )
    await expect(resultRow(page, 1)).toBeVisible()

    await page.clock.fastForward(refreshInterval)
    await expect.poll(() => fixture.scheduledReplies.has(2)).toBe(true)
    await expect(resultRow(page, 1)).toBeVisible()

    await page.getByRole("link", { name: text("common.next") }).click()
    await expect.poll(() => fixture.scheduledReplies.has(3)).toBe(true)
    await expect(resultRow(page, 1)).toHaveCount(0)
    await page.clock.fastForward(2_000)
    await expect(resultRow(page, 3)).toBeVisible()
    expect(fixture.finishedReplies.has(2)).toBe(false)
    expect(fixture.listRequests).toMatchObject([
      { ...fixedWindow, page: 1 },
      { ...fixedWindow, page: 1 },
      { ...fixedWindow, page: 2 },
    ])

    const control = page.getByRole("combobox", {
      name: text("autoRefresh.label"),
    })
    await control.click()
    await page.getByRole("option", { name: text("autoRefresh.off") }).click()
    await page.clock.fastForward(33_000)
    await expect.poll(() => fixture.finishedReplies.has(2)).toBe(true)
    await expect(resultRow(page, 3)).toBeVisible()
    await expect(resultRow(page, 2)).toHaveCount(0)
  })

  test(`${source} switches explicit URL time bounds while a list is pending`, async ({
    page,
  }) => {
    const fixture = await openTraceList(
      page,
      source,
      fixedWindow,
      false,
      (ordinal) => (ordinal === 1 ? 35_000 : 0)
    )
    await expect.poll(() => fixture.scheduledReplies.has(1)).toBe(true)
    await page.evaluate(({ from, to }) => {
      const url = new URL(window.location.href)
      url.searchParams.set("from", from)
      url.searchParams.set("to", to)
      window.history.replaceState(window.history.state, "", url)
      window.dispatchEvent(new PopStateEvent("popstate"))
    }, drawerWindow)
    await expect(resultRow(page, 2)).toBeVisible()
    expect(fixture.listRequests).toMatchObject([
      { ...fixedWindow, page: 1 },
      { ...drawerWindow, page: 1 },
    ])

    await page.clock.fastForward(35_000)
    await expect.poll(() => fixture.finishedReplies.has(1)).toBe(true)
    await expect(resultRow(page, 2)).toBeVisible()
    await expect(resultRow(page, 1)).toHaveCount(0)
  })

  test(`${source} rolling refresh preserves an open trace and its separate window`, async ({
    page,
  }) => {
    const { listRequests, detailRequests } = await openTraceList(
      page,
      source,
      {
        range: "3h",
        traceId: trace.traceId,
        trace_from: drawerWindow.from,
        trace_to: drawerWindow.to,
        ...(source === "signoz" ? { focus_span: "mcp" } : {}),
      },
      true
    )
    const detail = page.getByRole("dialog", {
      name: text("traceLabels.traceDetail"),
    })
    const expectOpenTrace = async () => {
      if (source === "signoz") {
        await expect(detail).toHaveAttribute("data-guide-trace", trace.traceId)
        await expect(detail).toHaveAttribute("data-guide-state", "ready")
        await expect(detail).toHaveAttribute("data-guide-selected", "mcp")
      } else {
        await expect(
          detail.getByRole("heading", { name: trace.traceId })
        ).toBeVisible()
      }
    }
    await expectOpenTrace()
    await expect.poll(() => listRequests.length).toBe(1)
    await expect.poll(() => detailRequests.length).toBe(1)

    await page.clock.fastForward(refreshInterval)
    await expect.poll(() => listRequests.length).toBe(2)
    expect(Date.parse(listRequests[1].to)).toBeGreaterThan(
      Date.parse(listRequests[0].to)
    )
    await expect(resultRow(page, 2, true)).toBeAttached()
    await expectOpenTrace()

    const { searchParams } = new URL(page.url())
    expect(searchParams.get("traceId")).toBe(trace.traceId)
    expect(searchParams.get("trace_from")).toBe(drawerWindow.from)
    expect(searchParams.get("trace_to")).toBe(drawerWindow.to)
    expect(detailRequests).toHaveLength(1)
    expect(detailRequests[0].get("from")).toBe(drawerWindow.from)
    expect(detailRequests[0].get("to")).toBe(drawerWindow.to)
  })
}

for (const [source, view] of [
  ["signoz", "trace"],
  ["langfuse", "trace"],
  ["signoz", "session"],
] as const) {
  test(`${source} ${view} displays slow previews across rolling list refreshes`, async ({
    page,
  }) => {
    const recurringId = "recurring-id"
    const idsField = view === "trace" ? "traceIds" : "sessionIds"
    const first = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    try {
      const fixture = await openTraceList(
        page,
        source,
        { range: "3h", view },
        true,
        undefined,
        {
          recurringId,
          beforeReply: async (ordinal) => {
            if (ordinal === 1) await first.promise
            if (ordinal === 2) await second.promise
          },
        }
      )
      const row = page.getByRole("row").filter({ hasText: recurringId })
      const preview = (batch: number) =>
        row.getByText(`Preview batch ${batch} for ${recurringId}`, {
          exact: true,
        })
      await expect.poll(() => fixture.previewRequests.length).toBe(1)
      await page.clock.fastForward(refreshInterval)
      await expect(resultRow(page, 2)).toBeVisible()
      await page.clock.fastForward(5_000)
      first.resolve()
      await expect(preview(1)).toBeVisible()
      await expect(
        row.getByText(`Hydrated input for ${recurringId}`, { exact: true })
      ).toBeVisible()
      await expect.poll(() => fixture.previewRequests.length).toBe(2)
      expect(fixture.previewRequests[1]).toMatchObject({
        from: fixture.listRequests[1].from,
        to: fixture.listRequests[1].to,
        ids: expect.arrayContaining([recurringId, "list-result-2"]),
      })

      // A new page can contain the same trace. Its own preview must win even
      // if the previous page's background request completes afterwards.
      await page.getByRole("link", { name: text("common.next") }).click()
      await expect(resultRow(page, 3)).toBeVisible()
      await expect(preview(3)).toBeVisible()
      const lateReply = page.waitForResponse(
        (response) =>
          response.url().endsWith(`/${view}s/io`) &&
          response.request().postDataJSON()[idsField].includes("list-result-2")
      )
      second.resolve()
      await (await lateReply).finished()
      await expect(preview(3)).toBeVisible()
      await expect(preview(2)).toHaveCount(0)
    } finally {
      first.resolve()
      second.resolve()
    }
  })
}

test("SigNoz restores match markers for the same session with different history filters", async ({
  page,
}) => {
  await prepareRefreshPage(page, false)
  const ids = ["first-turn", "second-turn"]
  const sessionId = "filtered-session"
  await page.route("**/signoz/sessions/list", (route) => {
    const env = route.request().postDataJSON().env
    const row = {
      session_id: sessionId,
      created_at: fixedWindow.from,
      last_activity: fixedWindow.to,
      trace_count: 2,
      matched_trace_ids: [ids[env === "alpha" ? 0 : 1]],
    }
    return route.fulfill({
      json: {
        code: 0,
        data: {
          data: [row],
          meta: { page: 1, limit: 20, totalItems: 1, totalPages: 1 },
        },
      },
    })
  })
  await page.route("**/signoz/session/filtered-session/detail?**", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          sessionId,
          traceCount: 2,
          traceIds: ids,
          timeRange: fixedWindow,
        },
      },
    })
  )
  await page.route("**/signoz/traces/list", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          data: ids.map((id) => ({
            trace_id: id,
            name: id,
            start_time_unix_nano: fixedWindow.from,
            end_time_unix_nano: fixedWindow.to,
            span_count: 1,
          })),
          meta: { page: 1, limit: 200, totalItems: 2, totalPages: 1 },
        },
      },
    })
  )
  await page.route("**/signoz/**/io", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: { data: ids.map((id) => ({ id, input: id, output: "ok" })) },
      },
    })
  )
  const params = new URLSearchParams({
    spaceId: "space-a",
    agent: "Codex",
    agent_uuid: "agent",
    source_system: "signoz",
    sessionId,
    view: "session",
    env: "alpha",
    ...fixedWindow,
  })
  await page.goto(`/trace?${params}`)
  const marker = (index: number) =>
    page
      .getByTestId("native-session-turn")
      .nth(index)
      .getByText("Matched trace", { exact: true })
  await expect(marker(0)).toBeVisible()
  await goBackToDetail(page, { env: "beta" })
  await expect(marker(1)).toBeVisible()
  await expect(marker(0)).toHaveCount(0)
  await page.goForward()
  await expect(marker(0)).toBeVisible()
  await expect(marker(1)).toHaveCount(0)
})

test("SigNoz content search finishes its watched list request across a timer tick", async ({
  page,
}) => {
  const fixture = await openTraceList(
    page,
    "signoz",
    { range: "3h" },
    true,
    (ordinal) => (ordinal === 2 ? 35_000 : 0)
  )
  await expect(resultRow(page, 1)).toBeVisible()
  await page
    .getByRole("button", { name: text("traceSearch.openContentAria") })
    .click()
  const dialog = page.getByRole("dialog", {
    name: text("traceSearch.modalTitle"),
  })
  const keyword = dialog.getByRole("textbox", {
    name: text("traceSearch.contentKeywordAria"),
  })
  await keyword.fill("fixture input")
  await keyword.press("Enter")
  await expect.poll(() => fixture.scheduledReplies.has(2)).toBe(true)
  expect(fixture.listRequests[1]).toMatchObject({
    searchType: "input",
    keyword: "fixture input",
    page: 1,
  })
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("query_search_keyword") === "fixture input"
  )
  const refreshNavigations: string[] = []
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) refreshNavigations.push(frame.url())
  })

  await page.clock.fastForward(refreshInterval)
  await expect(dialog).toBeVisible()
  await page.clock.fastForward(5_000)
  await expect(dialog).toBeHidden()
  await expect(resultRow(page, 2)).toBeVisible()
  expect(fixture.listRequests).toHaveLength(2)

  await page.clock.fastForward(25_000)
  await expect(resultRow(page, 3)).toBeVisible()
  expect(fixture.listRequests[2]).toMatchObject({
    searchType: "input",
    keyword: "fixture input",
    page: 1,
  })
  expect(refreshNavigations).toEqual([])
})

test("SigNoz rolling refresh preserves diagnosis choices until the time range changes", async ({
  page,
}) => {
  await prepare(page)
  await page.clock.install({ time: startTime })
  await page.route("**/api/**", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const response = guideFixture(
      url.pathname,
      request.method(),
      request.postData() ? request.postDataJSON() : null,
      { runs: 0, unexpected: [], diagnoseModes: ["rule", "llm"] },
      url.searchParams
    )
    await route.fulfill({ status: response.status, json: response.body })
  })
  const listResponse = () =>
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/signoz/traces/list") && response.ok()
    )
  await page.goto(
    `/trace?spaceId=space-a&agent=langfuse&agent_uuid=${guideAgent}&source_system=signoz&range=1h`
  )
  const checkbox = page.getByLabel(
    text("diagnose.quick.selectTrace").replace("{{id}}", guideTraceId),
    { exact: true }
  )
  await expect(checkbox).toBeVisible()
  // The preset picker replaces the current URL. Keep the 1h entry so Back
  // can change the range without dismissing the modal or reloading the page.
  await page.evaluate(() => history.pushState(history.state, "", location.href))
  await page
    .getByRole("button", { name: text("timeFilter.presets.1h") })
    .click()
  const initial = listResponse()
  await page
    .getByRole("button", { name: text("timeFilter.presets.3h") })
    .click()
  const firstWindow = (await initial).request().postDataJSON() as ListRequest
  expect(Date.parse(firstWindow.to) - Date.parse(firstWindow.from)).toBe(
    threeHours
  )
  await enableRefresh(page)
  await checkbox.click()
  const run = page.getByRole("button", { name: text("diagnose.quick.open") })
  await run.click()
  const dialog = page.getByRole("dialog", {
    name: text("diagnose.quick.title"),
  })
  const diagnoser = dialog.getByRole("combobox")
  await diagnoser.selectOption("llm-a")

  const refreshed = listResponse()
  await page.clock.fastForward(refreshInterval)
  const response = await refreshed
  await response.finished()
  const nextWindow = response.request().postDataJSON() as ListRequest
  expect(Date.parse(nextWindow.to)).toBeGreaterThan(Date.parse(firstWindow.to))
  await expect(dialog).toBeVisible()
  await expect(diagnoser).toHaveValue("llm-a")
  await expect(checkbox).toBeChecked()

  await page.goBack()
  await expect(page).toHaveURL((url) => url.searchParams.get("range") === "1h")
  await expect(dialog).toBeHidden()
  await expect(checkbox).toBeVisible()
  await expect(checkbox).not.toBeChecked()
  await expect(run).toBeHidden()
  await checkbox.click()
  await run.click()
  await expect(diagnoser).toHaveValue("")
})

async function openSessionUsagePages(
  page: Page,
  timeParams: Record<string, string>
) {
  await prepareRefreshPage(page, false)
  const endpoint = "**/api/v1/spaces/space-a/lf"
  const listPages: number[] = []
  const reads = new Map<string, number>()
  await page.route(`${endpoint}/sessions/list`, (route) => {
    const { page: pageNumber } = route.request().postDataJSON() as ListRequest
    listPages.push(pageNumber)
    return route.fulfill({
      json: {
        code: 0,
        data: {
          data: Array.from({ length: 20 }, (_, index) => ({
            id: `page-${pageNumber}-session-${index}`,
            createdAt: fixedWindow.from,
            lastActivity: fixedWindow.to,
            traceCount: 1,
          })),
          meta: { page: pageNumber, limit: 20, totalItems: 40, totalPages: 2 },
        },
      },
    })
  })
  await page.route(`${endpoint}/session/*/detail?**`, (route) => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2)!
    const count = (reads.get(id) ?? 0) + 1
    reads.set(id, count)
    return route.fulfill({
      json: { code: 0, data: { id, totalTokens: 100 + count, traces: [] } },
    })
  })
  const tokenCells = (pageNumber: number, total: number) =>
    page
      .getByRole("row")
      .filter({ hasText: `page-${pageNumber}-session-` })
      .getByText(`${text("nativeSpanUsage.total")} ${total}`, { exact: true })
  const next = page.getByRole("link", { name: text("common.next") })
  const previous = page.getByRole("link", { name: text("common.prev") })
  const params = new URLSearchParams({
    spaceId: "space-a",
    agent: "Codex",
    agent_uuid: "agent",
    source_system: "langfuse",
    view: "session",
    ...timeParams,
  })
  await page.goto(`/trace?${params}`)
  return { listPages, reads, tokenCells, next, previous }
}

test("Langfuse opening a session keeps the fresh rolling page and its usage", async ({
  page,
}) => {
  const { listPages, reads, tokenCells, next } = await openSessionUsagePages(
    page,
    { range: "3h" }
  )
  await expect(tokenCells(1, 101)).toHaveCount(20)
  await next.click()
  await expect(tokenCells(2, 101)).toHaveCount(20)
  const id = "page-2-session-0"
  await page.getByText(id, { exact: true }).click()
  await expect(page.getByRole("dialog")).toBeVisible()
  await expect.poll(() => reads.get(id)).toBe(2)
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toBeHidden()
  await expect(page).toHaveURL((url) =>
    ["sessionId", "session_from", "session_to"].every(
      (key) => !url.searchParams.has(key)
    )
  )
  await expect(tokenCells(2, 101)).toHaveCount(20)
  expect(new URL(page.url()).searchParams.get("range")).toBe("3h")
  expect(listPages).toEqual([1, 2])
  for (const [session, count] of reads)
    expect(count, session).toBe(session === id ? 2 : 1)
})

test("Langfuse keeps a session closed when Escape follows its URL update", async ({
  page,
}) => {
  const { listPages, tokenCells, next } = await openSessionUsagePages(page, {
    range: "3h",
  })
  await expect(tokenCells(1, 101)).toHaveCount(20)
  await next.click()
  await expect(tokenCells(2, 101)).toHaveCount(20)

  const id = "page-2-session-0"
  await page.evaluate((sessionId) => {
    const replaceState = history.replaceState
    history.replaceState = function (data, unused, url) {
      replaceState.call(this, data, unused, url)
      if (new URLSearchParams(location.search).get("sessionId") !== sessionId)
        return
      history.replaceState = replaceState
      // Close before React Router commits the location written by this call.
      queueMicrotask(() => {
        const dismissed = !document.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          })
        )
        if (dismissed)
          document.documentElement.dataset.sessionEscapeHandled = "true"
      })
    }
  }, id)
  await page.getByText(id, { exact: true }).click()
  await expect(page.locator("html")).toHaveAttribute(
    "data-session-escape-handled",
    "true"
  )
  await expect(page.getByRole("dialog")).toBeHidden()
  await expect(page).toHaveURL(
    (url) =>
      !url.searchParams.has("sessionId") &&
      !url.searchParams.has("session_from") &&
      !url.searchParams.has("session_to") &&
      url.searchParams.get("range") === "3h"
  )
  await expect(tokenCells(2, 101)).toHaveCount(20)
  expect(listPages).toEqual([1, 2])
})

test("Langfuse Session pagination reuses fresh token totals and refreshes them on demand", async ({
  page,
}) => {
  const { listPages, reads, tokenCells, next, previous } =
    await openSessionUsagePages(page, fixedWindow)
  await expect(tokenCells(1, 101)).toHaveCount(20)
  await next.click()
  await expect(tokenCells(2, 101)).toHaveCount(20)
  await previous.click()
  await expect(tokenCells(1, 101)).toHaveCount(20)
  expect(listPages).toEqual([1, 2])
  expect([...reads.values()]).toEqual(Array(40).fill(1))

  // Return to a stale page without changing the refresh generation.
  await next.click()
  await expect(tokenCells(2, 101)).toHaveCount(20)
  await page.clock.fastForward(61_000)
  await previous.click()
  await expect(tokenCells(1, 102)).toHaveCount(20)

  // The fixed time bounds stay the same. An explicit refresh gets new totals.
  await page
    .getByRole("button", { name: text("common.refresh"), exact: true })
    .click()
  await expect(tokenCells(1, 103)).toHaveCount(20)
  expect(listPages).toEqual([1, 2, 1, 1])
  for (const [id, count] of reads) {
    expect(count, id).toBe(id.startsWith("page-1-") ? 3 : 1)
  }
})

test("Langfuse Session usage recovers from an old failure and stops retrying a failed current window", async ({
  page,
}) => {
  await prepareRefreshPage(page, false)
  const endpoint = "**/api/v1/spaces/space-a/lf"
  const windows: string[] = []
  const reads: string[] = []
  const first = Promise.withResolvers<void>()
  await page.route(`${endpoint}/sessions/list`, (route) => {
    windows.push(route.request().postDataJSON().to)
    return route.fulfill({
      json: {
        code: 0,
        data: {
          data: [
            { id: "session" },
            { id: `list-result-${windows.length}`, totalTokens: 1 },
          ],
          meta: { page: 1, limit: 20, totalPages: 1, totalItems: 2 },
        },
      },
    })
  })
  await page.route(`${endpoint}/session/session/detail?**`, async (route) => {
    const to = new URL(route.request().url()).searchParams.get("to")!
    reads.push(to)
    if (reads.length === 1) await first.promise
    const window = windows.indexOf(to) + 1
    return route.fulfill({
      json:
        window % 2 === 1
          ? { code: 1, message: "Usage unavailable" }
          : { code: 0, data: { id: "session", totalTokens: 100 + window } },
    })
  })
  await page.goto(
    "/trace?spaceId=space-a&agent=Codex&agent_uuid=agent&source_system=langfuse&range=3h&view=session"
  )
  const refresh = page.getByRole("button", {
    name: text("common.refresh"),
    exact: true,
  })
  const refreshTo = async (n: number) => {
    await page.clock.fastForward(5_000)
    await refresh.click()
    await expect(resultRow(page, n)).toBeVisible()
  }
  const total = (n: number) =>
    page.getByText(`${text("nativeSpanUsage.total")} ${n}`, { exact: true })
  try {
    await expect.poll(() => reads.length).toBe(1)
    await refreshTo(2)
    first.resolve()
    await expect(total(102)).toBeVisible()
    await refreshTo(3)
    await expect
      .poll(() => reads.filter((to) => to === windows[2]).length)
      .toBe(2)
    await expect(total(102)).toBeVisible()
    await page.clock.fastForward(60_000)
    await refreshTo(4)
    await expect(total(104)).toBeVisible()
    expect(reads.filter((to) => to === windows[2])).toHaveLength(2)
  } finally {
    first.resolve()
  }
})

for (const [view, refresh] of [
  ["trace", "poll"],
  ["session", "poll"],
  ["session", "manual"],
] as const) {
  test(`Langfuse ${view} catches up slow token usage after a ${refresh} refresh`, async ({
    page,
  }) => {
    await prepareRefreshPage(page, refresh === "poll")
    const endpoint = "**/api/v1/spaces/space-a/lf"
    const id = "recurring-id"
    let listCount = 0
    await page.route(`${endpoint}/${view}s/list`, async (route) => {
      const ordinal = ++listCount
      const row = (id: string, totalTokens: number) => ({
        id,
        name: id,
        timestamp: fixedWindow.from,
        createdAt: fixedWindow.from,
        lastActivity: fixedWindow.to,
        tags: [],
        totalTokens,
      })
      await route.fulfill({
        json: {
          code: 0,
          data: {
            data: [row(id, 0), row(`list-result-${ordinal}`, 10)],
            meta: { page: 1, limit: 20, totalItems: 2, totalPages: 1 },
          },
        },
      })
    })

    const releases: (() => void)[] = []
    let active = 0
    let peak = 0
    const usageEndpoint =
      view === "trace" ? "traces/usage" : `session/${id}/detail?**`
    await page.route(`${endpoint}/${usageEndpoint}`, async (route) => {
      const gate = Promise.withResolvers<void>()
      const ordinal = releases.push(gate.resolve)
      peak = Math.max(peak, ++active)
      await gate.promise
      const totalTokens = 876 + ordinal
      const value = {
        id,
        inputTokens: totalTokens - 1,
        outputTokens: 1,
        totalTokens,
      }
      await route.fulfill({
        json: { code: 0, data: view === "trace" ? { data: [value] } : value },
      })
      active--
    })
    await page.goto(
      `/trace?spaceId=space-a&agent=Codex&agent_uuid=agent&source_system=langfuse&range=3h&view=${view}`
    )
    const row = page.getByRole("row").filter({ hasText: id })
    const total = (n: number) =>
      row.getByText(`${text("nativeSpanUsage.total")} ${n}`, { exact: true })
    await expect.poll(() => releases.length).toBe(1)
    await page.clock.fastForward(refreshInterval)
    if (refresh === "manual") {
      await page
        .getByRole("button", { name: text("common.refresh"), exact: true })
        .click()
    }
    await expect(resultRow(page, 2)).toBeVisible()
    await page.clock.fastForward(5_000)
    releases[0]()
    await expect(total(877)).toBeVisible()
    await expect.poll(() => releases.length).toBe(2)
    expect(peak).toBe(1)
    if (refresh === "manual") {
      releases[1]()
      await expect(total(878)).toBeVisible()
      expect(listCount).toBe(2)
      return
    }

    await page.clock.fastForward(25_000)
    await expect(resultRow(page, 3)).toBeVisible()
    await expect.poll(() => releases.length).toBe(2)
    await expect(total(877)).toBeVisible()
    expect(peak).toBe(1)

    // Change scope with the old usage read still in flight and reuse the ID.
    await page
      .getByRole("button", { name: text("timeFilter.presets.3h") })
      .click()
    await page
      .getByRole("button", { name: text("timeFilter.presets.1h") })
      .click()
    await expect(resultRow(page, 4)).toBeVisible()
    await expect.poll(() => releases.length).toBe(3)
    await expect(total(877)).toBeHidden()
    releases[2]()
    await expect(total(879)).toBeVisible()
    releases[1]()
    await expect.poll(() => active).toBe(0)
    await expect(total(879)).toBeVisible()
  })
}
