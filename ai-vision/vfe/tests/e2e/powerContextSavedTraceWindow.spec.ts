import { expect, test, type Page, type Route } from "@playwright/test"
import { mcpPage, prepare, uiText } from "./traceLabs.fixtures"

const language = "en-US"
const text = (key: string) => uiText(language, key)
const ok = (data: unknown, route: Route) =>
  route.fulfill({ json: { code: 0, message: "success", data } })

const historicalStart =
  Math.floor((Date.now() - 12 * 60 * 60 * 1000 - 60_000) / 1000) * 1000
const historicalEnd = historicalStart + 60_000
const expectedFrom = new Date(historicalStart - 10 * 60 * 1000).toISOString()
const expectedTo = new Date(historicalEnd + 10 * 60 * 1000).toISOString()
const iso = (ms: number) => new Date(ms).toISOString()

type SavedRecord = {
  source_id: string
  trace_id: string
  objective: string
  summary: string
  status: "failed" | "unknown"
  observations: string[]
  window?: { start_ms: number; end_ms: number } | null
}

async function openSavedTraces(page: Page, records: SavedRecord[]) {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await prepare(page, language)
  await mcpPage(page, {
    navigate: false,
    spaceRole: 2,
    spacePermissions: [
      "telemetry.trace.read",
      "telemetry.trace.read_sensitive",
    ],
  })
  const base = "**/api/v1/spaces/space-a/integrations/powercontext"
  await page.route(base + "/bindings", (route) =>
    ok({ revision: 5, agent_scopes: { agent: { id: "scp_codex" } } }, route)
  )
  await page.route(/\/saved-traces\?revision=5$/, (route) =>
    ok({ items: records, next_cursor: null }, route)
  )
  await page.route("**/labs/memory/observations?*", (route) =>
    ok(
      {
        overview: { serverCount: 0, calls: 0, scanned: 0, errorRate: null },
        servers: [],
        entries: [],
      },
      route
    )
  )
  const detailRequests: URL[] = []
  await page.route(
    "**/api/v1/spaces/space-a/signoz/trace/historical-trace/detail?*",
    (route) => {
      const url = new URL(route.request().url())
      detailRequests.push(url)
      const from = Date.parse(url.searchParams.get("from") ?? "")
      const to = Date.parse(url.searchParams.get("to") ?? "")
      if (from <= historicalStart && to >= historicalEnd) {
        return ok(
          {
            traceId: "historical-trace",
            spans: [
              {
                trace_id: "historical-trace",
                span_id: "root",
                parent_span_id: undefined,
                name: "Historical release check",
                start_time_unix_nano: iso(historicalStart),
                end_time_unix_nano: iso(historicalEnd),
                attributes: {},
              },
            ],
            semantics: {
              rootObservationId: "root",
              rootSelectionReason: "trace_root:explicit",
              missingParentIds: [],
              input: "Check the release status",
              output: "The dependency service responded slowly.",
              outputState: "available",
            },
          },
          route
        )
      }
      return route.fulfill({
        status: 404,
        json: { code: 3019, message: "Telemetry record not found" },
      })
    }
  )
  await page.route("**/api/v1/spaces/space-a/signoz/traces/list*", (route) =>
    ok(
      {
        data: [],
        meta: { page: 1, limit: 20, totalItems: 0, totalPages: 0 },
      },
      route
    )
  )

  await page.goto("/labs/memory?spaceId=space-a&agent=Codex&agent_uuid=agent")
  await page
    .getByRole("button", { name: text("labs.memory.setup.open") })
    .click()
  const setup = page.getByRole("dialog")
  await setup
    .getByRole("link", {
      name: text("labs.memory.setup.browseDestination").replace(
        "{{name}}",
        "PowerContext"
      ),
    })
    .click()
  await page
    .getByRole("row")
    .filter({ hasText: "scp_codex" })
    .getByRole("button", { name: text("pcOutcome.viewSaved") })
    .click()
  return { detailRequests, dialog: page.getByRole("dialog") }
}

test("saved PowerContext trace opens with its recorded historical window", async ({
  page,
}) => {
  const { detailRequests, dialog } = await openSavedTraces(page, [
    {
      source_id: "saved-source",
      trace_id: "historical-trace",
      objective: "Why did last night's release check time out?",
      summary: "The dependency service responded slowly.",
      status: "unknown",
      observations: ["Waited more than 30 seconds for the dependency"],
      window: { start_ms: historicalStart, end_ms: historicalEnd },
    },
  ])
  const link = dialog.getByRole("link", {
    name: text("pcOutcome.originalTrace"),
  })
  const linked = new URL((await link.getAttribute("href"))!, "http://fixture")
  for (const [key, value] of Object.entries({
    traceId: "historical-trace",
    spaceId: "space-a",
    agent: "Codex",
    agent_uuid: "agent",
    trace_from: expectedFrom,
    trace_to: expectedTo,
  })) {
    expect(linked.searchParams.get(key)).toBe(value)
  }

  await link.click()
  await page.waitForURL(
    (url) =>
      url.pathname === "/trace" &&
      url.searchParams.get("traceId") === "historical-trace"
  )
  const query = new URL(page.url()).searchParams
  expect(query.get("trace_from")).toBe(expectedFrom)
  expect(query.get("trace_to")).toBe(expectedTo)
  expect(query.get("spaceId")).toBe("space-a")
  expect(query.get("agent")).toBe("Codex")
  expect(query.get("agent_uuid")).toBe("agent")

  await expect(page.getByTestId("native-trace-header")).toBeVisible()
  await expect(
    page.getByText(text("traceLabels.traceNotFoundInWindow"), { exact: true })
  ).toHaveCount(0)
  await expect.poll(() => detailRequests.length).toBeGreaterThan(0)
  const request = detailRequests.at(-1)!
  expect(request.searchParams.get("from")).toBe(expectedFrom)
  expect(request.searchParams.get("to")).toBe(expectedTo)
  expect(request.searchParams.get("agent_product")).toBe("Codex")
  expect(request.searchParams.get("agent_uuid")).toBe("agent")

  const requestCount = detailRequests.length
  await page.reload()
  await expect(page.getByTestId("native-trace-header")).toBeVisible()
  await expect.poll(() => detailRequests.length).toBeGreaterThan(requestCount)
  expect(detailRequests.at(-1)?.searchParams.get("from")).toBe(expectedFrom)
  expect(detailRequests.at(-1)?.searchParams.get("to")).toBe(expectedTo)
  expect(new URL(page.url()).searchParams.get("trace_from")).toBe(expectedFrom)
})

test("saved PowerContext trace without a valid window keeps legacy links", async ({
  page,
}) => {
  const { dialog } = await openSavedTraces(page, [
    {
      source_id: "legacy-source",
      trace_id: "legacy-trace",
      objective: "Legacy saved record",
      summary: "Saved before trace windows were recorded.",
      status: "unknown",
      observations: [],
      window: null,
    },
    {
      source_id: "reversed-source",
      trace_id: "reversed-trace",
      objective: "Malformed saved window",
      summary: "The stored bounds are reversed.",
      status: "unknown",
      observations: [],
      window: { start_ms: historicalEnd, end_ms: historicalStart },
    },
  ])
  const links = dialog.getByRole("link", {
    name: text("pcOutcome.originalTrace"),
  })
  await expect(links).toHaveCount(2)
  for (const [index, traceId] of ["legacy-trace", "reversed-trace"].entries()) {
    const href = new URL(
      (await links.nth(index).getAttribute("href"))!,
      "http://fixture"
    )
    expect(href.searchParams.get("traceId")).toBe(traceId)
    expect(href.searchParams.get("spaceId")).toBe("space-a")
    expect(href.searchParams.get("agent_uuid")).toBe("agent")
    expect(href.searchParams.get("trace_from")).toBeNull()
    expect(href.searchParams.get("trace_to")).toBeNull()
  }
})
