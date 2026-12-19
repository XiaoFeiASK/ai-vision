import { expect, test, type Page } from "@playwright/test"
import { mcpPage, prepare, uiText } from "./traceLabs.fixtures"

const from = "2026-10-16T00:00:00Z"
const to = "2026-10-16T01:00:00Z"
const start = Date.parse(from)
const end = Date.parse(to)
const environment = { field: "environment", op: "=", value: "production" }
const model = "vendor/reasoning-long-model-identifier-2026-10-16"

function metrics(current: boolean, filtered: boolean) {
  const traceCount = current ? 120 : 80
  const errorCount = current ? 30 : 8
  const knownTokens = current ? 14400 : 9600
  return {
    traceCount,
    errorCount,
    errorRate: errorCount / traceCount,
    costsIncluded: false,
    latencyMs: { count: traceCount, p95: current ? 1600 : 800 },
    coverage: {
      billableCalls: traceCount,
      knownUsageCalls: current ? 90 : traceCount,
      knownTokens,
    },
    groups: [
      { dimension: "model", value: "small", callCount: current ? 24 : 30 },
      { dimension: "model", value: model, callCount: current ? 96 : 50 },
    ],
    meta: {
      complete: true,
      timeBoundary: "fromInclusiveToExclusive",
      from: current ? start : start - (end - start),
      to: current ? end : start,
      agent_product: "Codex",
      agent_uuid: "agent",
      filters: filtered ? [environment] : [],
    },
  }
}

async function openAssistant(
  page: Page,
  {
    filtered = false,
    language = "en-US",
    multipleScopes,
    reply = (data) => ({ code: 0, data }),
  }: {
    filtered?: boolean
    language?: string
    multipleScopes?: boolean
    reply?: (data: ReturnType<typeof metrics>) => unknown
  } = {}
) {
  await prepare(page, language)
  const fixture = await mcpPage(page, {
    traceDetail: true,
    navigate: false,
    spacePermissions: ["telemetry.trace.read"],
    multipleScopes,
  })
  const lists: Record<string, unknown>[] = []
  const queries: URLSearchParams[] = []
  await page.route("**/spaces/space-a/signoz/traces/list", (route) => {
    lists.push(route.request().postDataJSON())
    const data = Array.from({ length: 20 }, (_, index) => ({
      trace_id: `current-${index}`,
      name: "Page trace",
      status_code: 1,
      start_time_unix_nano: new Date(start + index * 1000).toISOString(),
      end_time_unix_nano: new Date(
        start + index * 1000 + index + 1
      ).toISOString(),
      ioPreview: {
        input: "private-page-input",
        output: null,
        inputTruncated: false,
        outputTruncated: false,
        rootObservationId: "root",
        complete: true,
        version: "native-trace-preview-v2",
        inputSource: null,
        outputSource: null,
      },
    }))
    const meta = { page: 1, limit: 20, totalItems: 120, totalPages: 6 }
    return route.fulfill({ json: { code: 0, data: { data, meta } } })
  })
  await page.route(
    "**/spaces/space-a/signoz/traces/metrics?*",
    async (route) => {
      const params = new URL(route.request().url()).searchParams
      queries.push(params)
      const data = metrics(Number(params.get("from")) === start, filtered)
      await route.fulfill({ json: await reply(data) })
    }
  )
  const url = `/trace?spaceId=space-a&agent=Codex&from=${from}&to=${to}`
  await page.goto(url + (filtered ? "&env=production" : ""))
  await page.getByTestId("trace-assistant-open").click()
  const panel = page.getByTestId("trace-assistant")
  const open = panel.getByTestId("ask-period")
  await expect(open).toBeVisible()
  expect(queries).toHaveLength(0)
  expect(lists).toHaveLength(1)
  const reports = () =>
    fixture.writes.filter((w) => w.path.endsWith("/project/traces"))
  function checkRequests() {
    expect(lists).toHaveLength(1)
    expect(fixture.writes).toEqual(reports())
    expect(fixture.unexpected).toEqual([])
  }
  return { panel, open, queries, lists, reports, checkRequests }
}

test("filtered full windows share two metrics reads across questions and preserve the list", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { open, panel, queries, lists, reports, checkRequests } =
    await openAssistant(page, { filtered: true, language: "zh-CN" })
  expect(lists[0].filters).toEqual([environment])
  await open.click()
  const result = panel.getByTestId("window-result")
  const chart = result.getByTestId("window-chart")
  const values = chart.locator("dd")
  await expect(chart).toBeVisible()
  await expect(result.getByTestId("window-question-errors")).toHaveAttribute(
    "aria-pressed",
    "true"
  )
  expect(queries).toHaveLength(2)
  expect(
    queries.map((q) => [Number(q.get("from")), Number(q.get("to"))])
  ).toEqual(
    expect.arrayContaining([
      [start - (end - start), start],
      [start, end],
    ])
  )
  for (const q of queries) {
    expect(Object.fromEntries(q)).toMatchObject({
      agent_product: "Codex",
      agent_uuid: "agent",
      bucket: "hour",
      groupBy: "model",
      include_cost: "false",
    })
    expect(JSON.parse(q.get("filters")!)).toEqual([environment])
    expect(q.has("page") || q.has("limit")).toBe(false)
  }
  await result.getByTestId("window-question-volume").click()
  await expect(values).toHaveText(["80", "120"])
  await result.getByTestId("window-question-errors").click()
  await expect(values).toHaveText(["10%", "25%"])
  await result.getByTestId("window-question-latency").click()
  await expect(values).toHaveText(["800", "1,600"])
  await result.getByTestId("window-question-tokens").click()
  await expect(values).toHaveText(["100%", "75%"])
  await expect(result).toContainText("14,400")
  await expect(result).toContainText("9,600")
  await result.getByTestId("window-question-models").click()
  // The model with the largest change was the second group in the response.
  await expect(chart).toContainText(`1. ${model}`)
  await expect(chart).toContainText("2. small")
  await expect(values).toHaveText(["50", "96", "30", "24"])
  const waterfall = panel.getByTestId("ava-plot-waterfall")
  await expect(waterfall.locator("canvas")).toBeVisible()
  const slider = waterfall.getByRole("slider")
  await expect(slider).toHaveAttribute("aria-valuetext", /vendor.*\+46/)
  await slider.press("ArrowRight")
  await expect(slider).toHaveAttribute("aria-valuetext", /small.*-6/)
  await expect(panel.getByTestId("window-question-trend")).toHaveCount(0)
  expect(
    await result.evaluate((node) =>
      [node, ...node.querySelectorAll("dt,dd,button")].every(
        (el) => el.scrollWidth <= el.clientWidth + 1
      )
    )
  ).toBe(true)
  await chart.scrollIntoViewIfNeeded()
  await page.screenshot({
    path: info.outputPath("window-models.png"),
    animations: "disabled",
  })
  await expect
    .poll(() => reports()[0]?.body)
    .toMatchObject({
      state: "answered",
      total_rows: 120,
      sample_rows: null,
    })
  expect(JSON.stringify(reports())).not.toMatch(
    /private-page-input|Page trace|2026-10|production|vendor\/reasoning/
  )
  await panel.getByTestId("page-scope").click()
  await expect(result).toHaveCount(0)
  await expect(panel.getByTestId("ask-latency")).toBeVisible()
  expect(queries).toHaveLength(2)
  checkRequests()
})

test("a failed or mismatched window requires explicit retry and never falls back to page data", async ({
  page,
}) => {
  let fault = "unavailable"
  const { panel, open, queries, checkRequests } = await openAssistant(page, {
    reply(data) {
      if (data.meta.from !== start) {
        if (fault === "unavailable")
          return { code: 3012, message: "Unavailable" }
        if (fault === "scope") data.meta.agent_uuid = "other-agent"
      }
      return { code: 0, data }
    },
  })
  const retry = panel.getByTestId("window-retry")
  await open.click()
  await expect(retry).toBeVisible()
  await expect(panel.getByTestId("window-chart")).toHaveCount(0)
  expect(queries).toHaveLength(2)
  fault = "scope"
  await retry.click()
  await expect.poll(() => queries.length).toBe(4)
  await expect(retry).toBeVisible()
  await expect(panel.getByTestId("window-chart")).toHaveCount(0)
  fault = ""
  await retry.click()
  await expect(panel.getByTestId("window-chart")).toBeVisible()
  expect(queries).toHaveLength(6)
  checkRequests()
})

test("returning to the page stops analysis before both late metrics responses drain", async ({
  page,
}) => {
  const gate = Promise.withResolvers<void>()
  const { open, panel, queries, reports, checkRequests } = await openAssistant(
    page,
    {
      async reply(data) {
        await gate.promise
        return { code: 0, data }
      },
    }
  )
  // Native query slots remain occupied until admitted responses finish.
  let drained = 0
  page.on("requestfinished", (request) => {
    if (request.url().includes("/traces/metrics?")) drained++
  })
  try {
    await open.click()
    await expect.poll(() => queries.length).toBe(2)
    await panel.getByTestId("page-scope").click()
    await expect
      .poll(() => reports()[0]?.body)
      .toMatchObject({ state: "stopped" })
    await expect(panel.getByTestId("ask-latency")).toBeVisible()
  } finally {
    gate.resolve()
  }
  await expect.poll(() => drained).toBe(2)
  await expect(panel.getByTestId("ask-latency")).toBeVisible()
  await expect(panel.getByTestId("window-result")).toHaveCount(0)
  await expect(panel.getByTestId("window-retry")).toHaveCount(0)
  expect(reports()).toHaveLength(1)
  checkRequests()
})

test("overlapping model calls show coverage without a duplicated token total", async ({
  page,
}) => {
  const { open, panel, checkRequests } = await openAssistant(page, {
    reply(data) {
      return {
        code: 0,
        data: {
          ...data,
          usage: { total: null, unknownReason: "ambiguous_nested_generations" },
        },
      }
    },
  })
  await open.click()
  await panel.getByTestId("window-question-tokens").click()
  const result = panel.getByTestId("window-result")
  await expect(result).toContainText("90/120 reported")
  await expect(result).toContainText("Possible overlap")
  await expect(result).not.toContainText("14,400")
  await expect(result).not.toContainText("9,600")
  checkRequests()
})

test("typed full-window questions retain the metric and the model across turns", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { panel, queries, reports, checkRequests } = await openAssistant(page, {
    filtered: true,
    language: "zh-CN",
  })
  const direct = "完整时段的错误率是多少？"
  await panel.locator("textarea").fill(direct)
  await panel.locator("textarea").press("Enter")
  const field = panel.getByTestId("aggregate-input")
  const turns = panel.getByTestId("aggregate-turn")
  const latest = turns.last()
  const answer = latest.getByTestId("aggregate-answer")
  await expect(latest).toContainText(direct)
  await expect(answer).toContainText("25%")
  await expect(answer).toContainText("120")
  const ask = async (q: string) => {
    await field.fill(q)
    await field.press("Enter")
    await expect(latest).toContainText(q)
  }
  await ask("上个时段呢？")
  await expect(answer).toContainText("10%")
  await expect(answer).toContainText("80")
  await ask("那 P99 呢？")
  await expect(answer).toContainText("P99")
  await expect(answer).not.toContainText("800 ms")
  await panel.getByTestId("assistant-options").getByRole("button").click()
  await expect(answer).toContainText("800 ms")
  await expect(answer).toContainText("80 条")
  await ask("当前时段的 P95 呢？")
  await expect(answer).toContainText(/1,?600/)
  await expect(latest.locator("canvas")).toBeVisible()
  await ask("哪个模型调用最多？")
  await expect(answer).toContainText(model)
  await ask("它增加了多少？")
  await expect(answer).toContainText("46")
  await expect(latest.getByRole("slider")).toBeVisible()
  await expect(field).toBeInViewport({ ratio: 0.99 })
  expect(await latest.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(
    true
  )
  await page.screenshot({
    path: info.outputPath("range-follow-up.png"),
    animations: "disabled",
  })
  await ask("2025年错误率是多少？")
  await expect(answer).toContainText(
    uiText("zh-CN", "traceAssistant.rangeQA.scope")
  )
  await expect(latest.locator("canvas")).toHaveCount(0)
  await expect.poll(() => reports().length).toBe(8)
  expect(reports().at(-1)?.body).toMatchObject({
    state: "insufficient",
    mode: "local",
    sample_rows: null,
    attached: false,
  })
  expect(JSON.stringify(reports())).not.toMatch(
    /完整时段|production|vendor|2025年/
  )
  await panel.getByTestId("page-scope").click()
  await expect(turns).toHaveCount(0)
  await expect(panel.locator("textarea")).toHaveValue("")
  expect(queries).toHaveLength(2)
  checkRequests()
})

test("initial and repeated refusals agree and a new conversation restarts the execution session", async ({
  page,
}) => {
  const { panel, reports, queries, checkRequests } = await openAssistant(page)
  const initial = "Which trace was slowest in the full time range?"
  const composer = panel.locator("textarea")
  await composer.fill(initial)
  await composer.press("Enter")
  const field = panel.getByTestId("aggregate-input")
  await expect(panel.getByTestId("aggregate-turn")).toHaveCount(1)
  await field.fill(initial)
  await field.press("Enter")
  await expect(panel.getByTestId("aggregate-turn")).toHaveCount(2)
  await expect(panel.locator("canvas")).toHaveCount(0)
  await panel
    .getByRole("button", {
      name: uiText("en-US", "traceAssistant.clear"),
      exact: true,
    })
    .click()
  await expect(panel.getByTestId("aggregate-turn")).toHaveCount(0)
  await field.fill("What was the error rate?")
  await field.press("Enter")
  await expect(panel.getByTestId("aggregate-answer")).toContainText("25%")
  await expect.poll(() => reports().length).toBe(3)
  const [first, second, fresh] = reports().map(
    (r) => r.body as { session_id: string }
  )
  expect(first).toMatchObject({
    turn: 1,
    mode: "period",
    state: "insufficient",
  })
  expect(second).toMatchObject({
    turn: 2,
    session_id: first.session_id,
    state: "insufficient",
  })
  expect(fresh).toMatchObject({ turn: 1, state: "answered" })
  expect(fresh.session_id).not.toBe(first.session_id)
  expect(queries).toHaveLength(2)
  checkRequests()
})

function emptyMetrics(data: ReturnType<typeof metrics>) {
  return {
    ...data,
    traceCount: 0,
    errorCount: 0,
    errorRate: null,
    latencyMs: { count: 0, p95: null },
    coverage: { billableCalls: 0, knownUsageCalls: 0, knownTokens: 0 },
    groups: [],
  }
}

test("empty windows do not offer unrecorded follow-ups", async ({ page }) => {
  const { panel, open, reports, checkRequests } = await openAssistant(page, {
    reply: (data) => ({ code: 0, data: emptyMetrics(data) }),
  })
  await open.click()
  await expect(panel).toContainText(
    uiText("en-US", "traceAssistant.window.empty")
  )
  await expect(panel.getByTestId("aggregate-input")).toBeDisabled()
  await expect(panel.getByTestId("aggregate-prompts")).toHaveCount(0)
  await expect.poll(() => reports().length).toBe(1)
  expect(reports()[0].body).toMatchObject({
    total_rows: 0,
    state: "insufficient",
  })
  checkRequests()
})

async function openRefreshingAssistant(page: Page) {
  await page.clock.install({ time: new Date("2026-10-16T02:00:00Z") })
  await page.addInitScript(() =>
    localStorage.setItem("autoRefreshInterval", "30000")
  )
  const assistant = await openAssistant(page)
  await page.route("**/trace-assistant/project/traces/*", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          ...(assistant.reports()[0].body as object),
          created_at: new Date().toISOString(),
          version: "ava-v1",
          server_state: null,
          spans: [],
        },
      },
    })
  )
  return assistant
}

test("reusing a page question supersedes the range draft across a background refresh", async ({
  page,
}) => {
  const { panel, lists, reports, queries } = await openRefreshingAssistant(page)
  const pageField = panel.locator("textarea:visible")
  const initial = "What was the P95 latency?"
  const edit = "What was the 99th percentile latency?"
  const log = panel.getByRole("log")
  await pageField.fill(initial)
  await pageField.press("Enter")
  await expect(log).toContainText("P95 was 19ms")
  await expect(panel.getByTestId("trace-evidence").first()).toBeVisible()
  await panel.getByTestId("ask-period").click()
  await panel.getByTestId("aggregate-input").fill("Draft for the full range")
  const history = panel.getByTestId("question-history-open")
  await history.click()
  const item = panel.getByTestId("question-run").first()
  await item.locator("summary").click()
  await item.getByText(uiText("en-US", "traceAssistant.journal.reuse")).click()
  await expect(pageField).toHaveValue(initial)
  await pageField.fill(edit)
  await panel.getByTestId("assistant-view-trace").click()
  await expect(panel.getByTestId("assistant-trace-detail")).toBeVisible()
  await page.clock.fastForward(30000)
  await expect.poll(() => lists.length).toBeGreaterThan(1)
  await history.click()
  await expect(panel.getByTestId("page-scope")).toHaveAttribute(
    "aria-pressed",
    "true"
  )
  await expect(pageField).toHaveValue(edit)
  await expect(panel.getByTestId("trace-evidence")).toHaveCount(0)
  await expect(panel.getByTestId("assistant-view-trace")).toHaveCount(0)
  await pageField.press("Enter")
  await expect(log).toContainText(
    uiText("en-US", "traceAssistant.unsupportedPercentile")
  )
  await expect(log.locator("canvas")).toHaveCount(0)
  await expect(log.getByTestId("trace-evidence")).toHaveCount(0)
  await expect
    .poll(() => reports().at(-1)?.body)
    .toMatchObject({ state: "insufficient" })
  expect(queries).toHaveLength(2)
})

test("background refresh during execution inspection retains only the unsent aggregate draft", async ({
  page,
}) => {
  const { panel, lists, reports, queries } = await openRefreshingAssistant(page)
  const original = page.url()
  const field = panel.getByTestId("aggregate-input")
  const draft = "What was the P95 latency?"
  await panel
    .locator("textarea")
    .fill("Which model had the most calls in the full time range?")
  await panel.locator("textarea").press("Enter")
  await expect(panel.getByTestId("aggregate-answer")).toContainText(model)
  await field.fill(draft)
  await panel.getByTestId("assistant-view-trace").click()
  await expect(panel.getByTestId("assistant-trace-detail")).toBeVisible()
  await page.clock.fastForward(30000)
  await expect.poll(() => lists.length).toBeGreaterThan(1)
  await panel.getByTestId("question-history-open").click()
  await expect(field).toHaveValue(draft)
  await expect(panel.getByTestId("aggregate-turn")).toHaveCount(0)
  await expect(panel.getByTestId("assistant-view-trace")).toHaveCount(0)
  expect(reports()).toHaveLength(1)
  expect(queries).toHaveLength(2)
  expect(page.url()).toBe(original)
  await field.press("Enter")
  await expect(panel.getByTestId("aggregate-answer")).toContainText("1,600 ms")
  await expect.poll(() => reports().length).toBe(2)
  expect(queries).toHaveLength(4)
  expect(JSON.stringify(reports())).not.toContain(draft)
})

test("calendar confirmation preserves the list filters and resumes the question only once", async ({
  page,
}) => {
  const { panel, queries, lists } = await openAssistant(page, {
    filtered: true,
  })
  const startURL = page.url()
  const field = panel.locator("textarea")
  const preview = panel.getByTestId("assistant-range")
  const ask = async () => {
    await field.fill("Error rate in November 2026?")
    await field.press("Enter")
    await expect(preview).toContainText("2026")
  }
  await ask()
  await preview.getByRole("button", { name: "Cancel" }).click()
  await expect(preview).toHaveCount(0)
  expect(page.url()).toBe(startURL)
  await ask()
  expect(queries).toHaveLength(0)
  await page.route("**/spaces/space-a/signoz/traces/metrics?*", (route) => {
    const params = new URL(route.request().url()).searchParams
    queries.push(params)
    const data = metrics(true, true)
    data.meta.from = Number(params.get("from"))
    data.meta.to = Number(params.get("to"))
    return route.fulfill({ json: { code: 0, data } })
  })
  await preview.getByRole("button", { name: "Apply and query" }).click()
  await expect(panel.getByTestId("aggregate-answer")).toContainText("25%")
  const url = new URL(page.url())
  expect(url.searchParams.get("env")).toBe("production")
  const fromMs = await page.evaluate(() => new Date(2026, 10, 1).getTime())
  const toMs = await page.evaluate(() => new Date(2026, 11, 1).getTime())
  expect(Date.parse(url.searchParams.get("from")!)).toBe(fromMs)
  expect(Date.parse(url.searchParams.get("to")!)).toBe(toMs)
  expect(queries).toHaveLength(2)
  expect(queries.map((p) => Number(p.get("from")))).toContain(fromMs)
  for (const p of queries) {
    expect(JSON.parse(p.get("filters")!)).toEqual([environment])
    expect(p.get("agent_uuid")).toBe("agent")
  }
  expect(lists.at(-1)?.filters).toEqual([environment])
})

for (const totalItems of [0, 120]) {
  test(`confirmed empty page keeps the question with ${totalItems} matching traces`, async ({
    page,
  }) => {
    const { panel, queries, lists } = await openAssistant(page, {
      filtered: true,
    })
    await expect(panel.getByTestId("page-scope")).toContainText("20")
    const question = "Error rate in November 2026?"
    const field = panel.locator("textarea")
    await field.fill(question)
    await field.press("Enter")
    const preview = panel.getByTestId("assistant-range")
    await expect(preview).toBeVisible()
    const november = await page.evaluate(() => new Date(2026, 10, 1).getTime())
    await page.route("**/spaces/space-a/signoz/traces/list", (route) => {
      lists.push(route.request().postDataJSON())
      const meta = {
        page: 1,
        limit: 20,
        totalItems,
        totalPages: totalItems / 20,
        complete: true,
      }
      return route.fulfill({ json: { code: 0, data: { data: [], meta } } })
    })
    await page.route("**/spaces/space-a/signoz/traces/metrics?*", (route) => {
      const params = new URL(route.request().url()).searchParams
      queries.push(params)
      const current = Number(params.get("from")) === november
      const data = metrics(current, true)
      data.meta.from = Number(params.get("from"))
      data.meta.to = Number(params.get("to"))
      // The previous period always has traces. It must not supply the answer.
      return route.fulfill({
        json: {
          code: 0,
          data: current && !totalItems ? emptyMetrics(data) : data,
        },
      })
    })
    await preview.getByRole("button", { name: "Apply and query" }).click()
    await expect(preview).toHaveCount(0)
    const turn = panel.getByTestId("aggregate-turn")
    await expect(panel.getByTestId("page-scope")).toContainText("This page · 0")
    await expect(turn).toContainText(question)
    const answer = turn.getByTestId("aggregate-answer")
    if (totalItems) {
      await expect(answer).toContainText("25%")
    } else {
      await expect(answer).toContainText("No matching traces")
      await expect(answer).not.toContainText("%")
    }
    const url = new URL(page.url())
    expect(Date.parse(url.searchParams.get("from")!)).toBe(november)
    expect(lists.at(-1)?.filters).toEqual([environment])
    expect(queries).toHaveLength(2)
    for (const query of queries) {
      expect(JSON.parse(query.get("filters")!)).toEqual([environment])
      expect(query.get("agent_uuid")).toBe("agent")
    }
  })
}

async function calendarAssistant(
  page: Page,
  previousCount: number,
  multipleScopes?: boolean
) {
  await page.clock.setFixedTime(new Date("2026-12-18T12:00:00Z"))
  const { panel, queries, lists } = await openAssistant(page, {
    filtered: true,
    multipleScopes,
  })
  const [august, september, november] = await page.evaluate(() =>
    [7, 8, 10].map((month) => new Date(2026, month, 1).getTime())
  )
  const preview = panel.getByTestId("assistant-range")
  const turn = panel.getByTestId("aggregate-turn")
  const answer = turn.getByTestId("aggregate-answer")
  const input = panel.locator("textarea")
  const pageScope = panel.getByTestId("page-scope")
  await expect(pageScope).toContainText("20")
  let target = september
  await page.route("**/spaces/*/signoz/traces/list", (route) => {
    if (target === november) return route.fallback()
    lists.push(route.request().postDataJSON())
    const meta = {
      page: 1,
      limit: 20,
      totalItems: 0,
      totalPages: 0,
      complete: true,
    }
    return route.fulfill({ json: { code: 0, data: { data: [], meta } } })
  })
  await page.route("**/spaces/*/signoz/traces/metrics?*", (route) => {
    const params = new URL(route.request().url()).searchParams
    queries.push(params)
    const from = Number(params.get("from"))
    const to = Number(params.get("to"))
    const data = metrics(from === november, true)
    Object.assign(data.meta, {
      from,
      to,
      filters: JSON.parse(params.get("filters") ?? "[]"),
      agent_product:
        params.get("agent_uuid") === "claude" ? "ClaudeCode" : "Codex",
      agent_uuid: params.get("agent_uuid"),
    })
    const empty =
      from === september ||
      from === august ||
      (!previousCount && to === september)
    return route.fulfill({
      json: { code: 0, data: empty ? emptyMetrics(data) : data },
    })
  })
  async function confirm(question: string, month: number) {
    const before = page.url()
    const calls = queries.length
    const reads = lists.length
    await expect(input).toBeEnabled()
    await input.fill(question)
    await input.press("Enter")
    await expect(preview).toContainText(question)
    expect(page.url()).toBe(before)
    expect(queries).toHaveLength(calls)
    expect(lists).toHaveLength(reads)
    target = month
    await preview.getByRole("button", { name: "Apply and query" }).click()
    await expect(preview).toHaveCount(0)
    await expect(turn).toContainText(question)
    const url = new URL(page.url())
    expect(Date.parse(url.searchParams.get("from")!)).toBe(month)
    expect(url.searchParams.get("env")).toBe("production")
    expect(lists.at(-1)?.filters).toEqual([environment])
    expect(queries).toHaveLength(calls + 2)
    for (const params of queries.slice(calls)) {
      expect(params.get("agent_uuid")).toBe("agent")
      expect(JSON.parse(params.get("filters")!)).toEqual([environment])
    }
  }

  return {
    panel,
    queries,
    lists,
    confirm,
    answer,
    input,
    pageScope,
    preview,
    turn,
    august,
    september,
    november,
  }
}

for (const previousCount of [80, 0]) {
  test(`month-only follow-up preserves error rate after empty September with ${previousCount} prior traces`, async ({
    page,
  }) => {
    const {
      panel,
      queries,
      confirm,
      answer,
      input,
      pageScope,
      preview,
      turn,
      september,
      november,
    } = await calendarAssistant(page, previousCount)
    async function compare(question: string) {
      await confirm("What was the error rate in September?", september)
      await expect(answer).toContainText("No matching traces")
      await expect(pageScope).toContainText("This page · 0")
      // An unrelated question and a cancelled preview must not consume the intent.
      if (!previousCount && question === "What about November?") {
        const calls = queries.length
        const atSeptember = page.url()
        await input.fill("Show me the slowest trace")
        await input.press("Enter")
        await expect(panel).toContainText(
          "Please specify a different time range"
        )
        await input.fill("What about October?")
        await input.press("Enter")
        await preview.getByRole("button", { name: "Cancel" }).click()
        await expect(preview).toHaveCount(0)
        expect(page.url()).toBe(atSeptember)
        expect(queries).toHaveLength(calls)
      }
      await confirm(question, november)
      await expect(answer).toContainText("Root error rate 25%")
      await expect(answer).toContainText("30 of 120")
      const chart = turn.locator("figure")
      await expect(chart).toContainText("Root error rate")
      await expect(chart).toContainText("25%")
      return [await answer.innerText(), await chart.innerText()]
    }
    const short = await compare("What about November?")
    expect(short).toEqual(await compare("What was the error rate in November?"))
  })
}

for (const previous of [0, 80]) {
  test(`confirmed question survives tab changes with ${previous} previous traces`, async ({
    page,
  }) => {
    const {
      panel,
      queries,
      confirm,
      answer,
      input,
      pageScope,
      preview,
      turn,
      august,
      september,
      november,
    } = await calendarAssistant(page, previous)
    const question = "What was the error rate in September?"
    await confirm(question, september)
    await expect(answer).toContainText("No matching traces")
    await input.fill("What about October?")
    await input.press("Enter")
    await expect(preview).toBeVisible()
    for (let i = 0; i < 2; i++) {
      const before = queries.length
      await pageScope.click()
      await expect(preview).toHaveCount(0)
      await expect(input).toBeDisabled()
      await panel.getByTestId("ask-period").click()
      await expect(answer).toContainText("No matching traces")
      await expect(turn).toContainText(question)
      await expect(input).toBeEnabled()
      expect(queries).toHaveLength(before + 2)
    }
    const calls = queries.length
    await input.fill("What about error rate and P95 latency in August?")
    await input.press("Enter")
    await expect(panel).toContainText("Which metric would you like to see?")
    await expect(preview).toHaveCount(0)
    expect(queries).toHaveLength(calls)
    await confirm("And August?", august)
    await expect(answer).toContainText("No matching traces")
    await confirm("那 11 月份呢？", november)
    await expect(answer).toContainText("Root error rate 25%")
    const chart = turn.locator("figure")
    const result = [await answer.innerText(), await chart.innerText()]
    await confirm(question, september)
    await confirm("What was the error rate in November?", november)
    expect([await answer.innerText(), await chart.innerText()]).toEqual(result)
  })
}
test("confirmed question revalidates on refresh and clears on new conversation", async ({
  page,
}) => {
  const {
    panel,
    confirm,
    answer,
    input,
    queries,
    lists,
    pageScope,
    september,
  } = await calendarAssistant(page, 0)
  await confirm("What was the P95 latency in September?", september)
  await page.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect.poll(() => lists.length).toBe(3)
  await expect.poll(() => queries.length).toBe(4)
  await expect(answer).toContainText("No matching traces")
  await expect(input).toBeEnabled()
  await panel
    .getByRole("button", {
      name: uiText("en-US", "traceAssistant.clear"),
      exact: true,
    })
    .click()
  await expect(answer).toHaveCount(0)
  await pageScope.click()
  await panel.getByTestId("ask-period").click()
  await expect(panel.getByTestId("aggregate-input")).toBeDisabled()
  await expect(answer).toHaveCount(0)
})
for (const question of [
  "那11月份呢？",
  "换成11月呢？",
  "And November?",
  "11月はどうですか？",
]) {
  test(`time-only follow-up: ${question}`, async ({ page }) => {
    const { confirm, answer, september, november } = await calendarAssistant(
      page,
      0
    )
    await confirm("What was the error rate in September?", september)
    await confirm(question, november)
    await expect(answer).toContainText("Root error rate 25%")
  })
}

for (const [metric, value] of [
  ["P95 latency", "1,600"],
  ["trace volume", "120"],
  ["token coverage", "75%"],
]) {
  test(`a new ${metric} supersedes an empty error-rate request`, async ({
    page,
  }) => {
    const { confirm, answer, turn, september, november, august } =
      await calendarAssistant(page, 80)
    await confirm("What was the error rate in September?", september)
    await confirm(`What was the ${metric} in August?`, august)
    await confirm("And November?", november)
    await expect(answer).toContainText(value)
    const chart = turn.locator("figure")
    const result = [await answer.innerText(), await chart.innerText()]
    await confirm("What was the error rate in September?", september)
    await confirm(`What was the ${metric} in November?`, november)
    expect([await answer.innerText(), await chart.innerText()]).toEqual(result)
  })
}

test("an empty request revalidates on retry and ignores late responses after leaving the tab", async ({
  page,
}) => {
  const { panel, pageScope, confirm, answer, september, november } =
    await calendarAssistant(page, 0)
  await confirm("What was the error rate in September?", september)
  const gate = Promise.withResolvers<void>()
  let attempts = 0
  await page.route("**/signoz/traces/metrics?*", async (route) => {
    const from = Number(new URL(route.request().url()).searchParams.get("from"))
    if (from === september) {
      attempts++
      if (attempts === 1) await gate.promise
      if (attempts === 2)
        return route.fulfill({ json: { code: 3012, message: "Unavailable" } })
    }
    return route.fallback()
  })
  const tab = panel.getByTestId("ask-period")
  await pageScope.click()
  await tab.click()
  try {
    await expect.poll(() => attempts).toBe(1)
    await pageScope.click()
  } finally {
    gate.resolve()
  }
  await tab.click()
  await panel.getByTestId("window-retry").click()
  await expect(answer).toContainText("No matching traces")
  await confirm("And November?", november)
  await expect(answer).toContainText("Root error rate 25%")
})

test("fresh data resolves an empty request without replaying it again", async ({
  page,
}) => {
  const { panel, confirm, answer, pageScope, september } =
    await calendarAssistant(page, 0)
  await confirm("What was the error rate in September?", september)
  await page.route("**/signoz/traces/metrics?*", (route) => {
    const params = new URL(route.request().url()).searchParams
    const from = Number(params.get("from")),
      to = Number(params.get("to"))
    const data = metrics(true, true)
    Object.assign(data.meta, { from, to })
    return route.fulfill({
      json: { code: 0, data: from === september ? data : emptyMetrics(data) },
    })
  })
  await page.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect(answer).toContainText("Root error rate 25%")
  await expect(answer).toContainText("lacks comparable data")
  await expect(
    panel.getByTestId("aggregate-turn").locator("figure")
  ).toHaveCount(0)
  await pageScope.click()
  await panel.getByTestId("ask-period").click()
  await expect(panel.getByTestId("aggregate-input")).toBeEnabled()
  await expect(answer).toHaveCount(0)
})

for (const change of ["filter", "agent", "space", "close"]) {
  test(`scope change clears a confirmed question: ${change}`, async ({
    page,
  }) => {
    const { panel, confirm, answer, september, lists } =
      await calendarAssistant(page, 0, true)
    await confirm("What was the error rate in September?", september)
    if (change === "close") {
      await panel.getByRole("button", { name: "Close", exact: true }).click()
      await expect(panel).toHaveCount(0)
    } else {
      if (change === "filter")
        await page
          .getByRole("button", { name: "Clear Deployment environment filter" })
          .click()
      else {
        const agent = change === "agent"
        await page
          .getByRole("button", {
            name: agent ? "Select Agent: Codex" : "Review space",
            exact: true,
          })
          .click()
        await page
          .getByRole("menuitem", { name: agent ? /ClaudeCode/ : "Other space" })
          .click()
        await expect(page).toHaveURL(
          agent ? /agent_uuid=claude/ : /spaceId=space-b/
        )
      }
      await expect.poll(() => lists.length).toBeGreaterThan(2)
    }
    if (!(await panel.isVisible()))
      await page.getByTestId("trace-assistant-open").click()
    await panel.getByTestId("ask-period").click()
    await expect(panel.getByTestId("aggregate-input")).toBeDisabled()
    await expect(answer).toHaveCount(0)
  })
}
