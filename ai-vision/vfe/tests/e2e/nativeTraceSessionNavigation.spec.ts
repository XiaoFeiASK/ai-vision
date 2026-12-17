import { expect, test, type Page } from "@playwright/test"
import {
  dismissSessionOnUrlUpdate,
  mcpPage,
  prepare,
  publicTrace,
  trace,
  uiText,
} from "./traceLabs.fixtures"

const sessionId = "conversation-2026-10-16-multi-turn-checkout-investigation"
const from = "2026-10-15T23:00:00.000Z"
const to = "2026-10-16T01:00:00.000Z"
const listUrl = `/trace?spaceId=space-a&agent=Codex&from=${from}&to=${to}`
const globalFrom = "2026-12-16T08:00:00.000Z"
const globalTo = "2026-12-16T20:00:00.000Z"
const historicalFrom = "2026-10-16T00:00:00.000Z"
const historicalTo = "2026-10-16T00:00:06.000Z"
const secondTurnTraceId = "labs-trace-second-turn"
const ordinaryTraceFrom = "2026-10-15T23:50:00.000Z"
const ordinaryTraceTo = "2026-10-16T00:10:06.000Z"
const skillSessionAId = "skill-session-a"
const skillSessionBId = "skill-session-b"
const skillTraceAId = "skill-session-trace-a"
const skillTraceBId = "skill-session-trace-b"
const skillSessionAFrom = "2026-10-15T23:50:00.000Z"
const skillSessionATo = "2026-10-16T00:10:00.000Z"
const skillName = "deployment-helper"
const label = (key: string) => uiText("en-US", key)

async function traceListFixture(page: Page) {
  await prepare(page)
  const fixture = await mcpPage(page, { traceDetail: true, navigate: false })
  const traceRequests: URL[] = []
  const sessionRequests: URL[] = []
  const listFields: string[][] = []
  const linkedTrace = {
    ...trace.spans[0],
    trace_id: trace.traceId,
    name: "chat",
    session_id: sessionId,
  }
  const list = (rows: unknown[]) => ({
    data: rows,
    meta: { page: 1, limit: 20, totalItems: rows.length, totalPages: 1 },
  })
  await page.route("**/spaces/space-a/signoz/**", (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data } })
    if (url.pathname.endsWith("/traces/list")) {
      const { fields, filters } = request.postDataJSON()
      listFields.push(fields)
      return ok(
        list(
          filters?.some(
            (filter: { field: string; op: string }) =>
              filter.field === "trace_id" && filter.op === "in"
          )
            ? [linkedTrace]
            : [
                linkedTrace,
                {
                  ...linkedTrace,
                  trace_id: "other-trace",
                  name: "isolated-call",
                  session_id: null,
                },
              ]
        )
      )
    }
    if (url.pathname.endsWith("/traces/io"))
      return ok({
        data: [{ id: trace.traceId, input: "Review checkout", output: "Done" }],
      })
    if (url.pathname.endsWith(`/trace/${trace.traceId}/detail`)) {
      traceRequests.push(url)
      return ok({
        ...trace,
        spans: trace.spans.map((span) =>
          span.span_id === "root"
            ? {
                ...span,
                attributes: {
                  ...span.attributes,
                  "gen_ai.conversation.id": sessionId,
                },
              }
            : span
        ),
      })
    }
    if (url.pathname.endsWith("/trace/other-trace/detail")) {
      traceRequests.push(url)
      return ok({ ...trace, traceId: "other-trace" })
    }
    if (url.pathname.endsWith(`/session/${sessionId}/detail`)) {
      sessionRequests.push(url)
      return ok({ sessionId, traceCount: 1, traceIds: [trace.traceId] })
    }
    if (url.pathname.endsWith("/sessions/list")) return ok(list([]))
    if (url.pathname.endsWith("/sessions/usage")) return ok({ data: [] })
    return route.fallback()
  })
  return { ...fixture, traceRequests, sessionRequests, listFields }
}

async function traceSessionWindowFixture(page: Page) {
  const fixture = await traceListFixture(page)
  const sessionDetailRequests: URL[] = []
  const sessionListReads: Array<{ from?: string; to?: string }> = []
  const sessionTraceReads: Array<{
    path: string
    from?: string
    to?: string
  }> = []
  let sessionWindowAccepted = false

  await page.route("**/spaces/space-a/signoz/**", (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.pathname.endsWith(`/session/${sessionId}/detail`)) {
      sessionDetailRequests.push(url)
      if (
        url.searchParams.get("from") !== historicalFrom ||
        url.searchParams.get("to") !== historicalTo
      ) {
        return route.fulfill({
          status: 404,
          json: {
            code: 3019,
            message:
              `Session not found in ${url.searchParams.get("from") ?? "unknown"}` +
              ` to ${url.searchParams.get("to") ?? "unknown"}`,
          },
        })
      }
      sessionWindowAccepted = true
      return route.fallback()
    }
    if (url.pathname.endsWith("/sessions/list")) {
      const body = request.postDataJSON() as { from?: string; to?: string }
      sessionListReads.push({ from: body.from, to: body.to })
      return route.fallback()
    }
    if (
      sessionWindowAccepted &&
      (url.pathname.endsWith("/traces/list") ||
        url.pathname.endsWith("/traces/io"))
    ) {
      const body = request.postDataJSON() as { from?: string; to?: string }
      sessionTraceReads.push({
        path: url.pathname,
        from: body.from,
        to: body.to,
      })
    }
    return route.fallback()
  })

  return {
    ...fixture,
    sessionDetailRequests,
    sessionListReads,
    sessionTraceReads,
  }
}

async function ordinaryTraceSessionFixture(page: Page) {
  const fixture = await traceListFixture(page)
  const firstTurn = {
    ...trace.spans[0],
    trace_id: trace.traceId,
    name: "chat",
    session_id: sessionId,
  }
  const secondTurn = {
    ...trace.spans[0],
    trace_id: secondTurnTraceId,
    name: "follow-up-chat",
    session_id: sessionId,
    start_time_unix_nano: "2026-10-16T00:30:00.000Z",
    end_time_unix_nano: "2026-10-16T00:30:06.000Z",
  }
  const matchesListWindow = (
    requestFrom: string | null | undefined,
    requestTo: string | null | undefined
  ) => requestFrom === from && requestTo === to
  const sessionDetailRequests: URL[] = []
  const sessionTraceReads: Array<{
    path: string
    from?: string
    to?: string
  }> = []
  const sessionIoReads: Array<{
    path: string
    from?: string
    to?: string
  }> = []
  const sessionUsageReads: Array<{ from?: string; to?: string }> = []

  await page.route("**/spaces/space-a/signoz/**", (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data } })
    if (url.pathname.endsWith(`/session/${sessionId}/detail`)) {
      sessionDetailRequests.push(url)
      const traceIds = matchesListWindow(
        url.searchParams.get("from"),
        url.searchParams.get("to")
      )
        ? [firstTurn.trace_id, secondTurn.trace_id]
        : [firstTurn.trace_id]
      return ok({
        sessionId,
        traceCount: traceIds.length,
        traceIds,
      })
    }
    if (url.pathname.endsWith("/traces/list")) {
      const body = request.postDataJSON() as {
        purpose?: string
        from?: string
        to?: string
      }
      if (body.purpose !== "session_members") return route.fallback()
      sessionTraceReads.push({
        path: url.pathname,
        from: body.from,
        to: body.to,
      })
      const rows = matchesListWindow(body.from, body.to)
        ? [firstTurn, secondTurn]
        : [firstTurn]
      return ok({
        data: rows,
        meta: {
          page: 1,
          limit: 20,
          totalItems: rows.length,
          totalPages: 1,
        },
      })
    }
    if (url.pathname.endsWith("/traces/io")) {
      const body = request.postDataJSON() as {
        traceIds?: string[]
        preview_only?: string
        from?: string
        to?: string
      }
      if (body.preview_only || !body.traceIds) return route.fallback()
      sessionIoReads.push({
        path: url.pathname,
        from: body.from,
        to: body.to,
      })
      return ok({
        data: body.traceIds.map((id) => ({
          id,
          input:
            id === firstTurn.trace_id ? "Review checkout" : "Review follow-up",
          output: "Done",
        })),
      })
    }
    if (url.pathname.endsWith("/sessions/usage")) {
      const body = request.postDataJSON() as { from?: string; to?: string }
      sessionUsageReads.push({ from: body.from, to: body.to })
      return ok({ data: [] })
    }
    return route.fallback()
  })

  return {
    ...fixture,
    sessionDetailRequests,
    sessionTraceReads,
    sessionIoReads,
    sessionUsageReads,
  }
}

async function crossTraceSessionFixture(page: Page, source: "skill" | "mcp") {
  const fixture = await traceListFixture(page)
  const sourceLabel = source === "skill" ? "Skill" : "MCP"
  const traceForSession = (
    traceId: string,
    title: string,
    sessionId: string,
    offsetMs: number,
    withSkill: boolean
  ) => ({
    ...trace,
    traceId,
    spans: trace.spans.map((span) => ({
      ...span,
      trace_id: traceId,
      start_time_unix_nano: new Date(
        Date.parse(span.start_time_unix_nano) + offsetMs
      ).toISOString(),
      end_time_unix_nano: new Date(
        Date.parse(span.end_time_unix_nano) + offsetMs
      ).toISOString(),
      ...(span.span_id === "root"
        ? {
            name: title,
            attributes: {
              ...span.attributes,
              "gen_ai.conversation.id": sessionId,
            },
          }
        : {}),
      ...(withSkill && span.span_id === "plain"
        ? {
            attributes: {
              ...span.attributes,
              "agentic.skill.name": skillName,
            },
          }
        : {}),
    })),
  })
  const traceA = traceForSession(
    skillTraceAId,
    `${sourceLabel} Trace A`,
    skillSessionAId,
    0,
    source === "skill"
  )
  const traceB = traceForSession(
    skillTraceBId,
    `${sourceLabel} Trace B`,
    skillSessionBId,
    30 * 60 * 1000,
    false
  )
  const traceRows = [
    {
      ...traceA.spans[0],
      trace_id: skillTraceAId,
      id: skillTraceAId,
      session_id: skillSessionAId,
    },
    {
      ...traceB.spans[0],
      trace_id: skillTraceBId,
      id: skillTraceBId,
      session_id: skillSessionBId,
    },
  ]
  const sessionBDetailRequests: URL[] = []
  const traceBDetailRequests: URL[] = []

  await page.route("**/spaces/space-a/signoz/**", (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data } })
    const covers = (
      row: (typeof traceRows)[number],
      requestFrom: string | null,
      requestTo: string | null
    ) =>
      !!requestFrom &&
      !!requestTo &&
      Date.parse(row.start_time_unix_nano) >= Date.parse(requestFrom) &&
      Date.parse(row.end_time_unix_nano) <= Date.parse(requestTo)

    if (url.pathname.endsWith(`/session/${skillSessionAId}/detail`)) {
      if (
        url.searchParams.get("from") !== skillSessionAFrom ||
        url.searchParams.get("to") !== skillSessionATo
      ) {
        return route.fulfill({
          status: 404,
          json: { code: 3019, message: "Session not found" },
        })
      }
      return ok({
        sessionId: skillSessionAId,
        traceCount: 1,
        traceIds: [skillTraceAId],
      })
    }
    if (url.pathname.endsWith(`/session/${skillSessionBId}/detail`)) {
      sessionBDetailRequests.push(url)
      if (
        url.searchParams.get("from") !== from ||
        url.searchParams.get("to") !== to
      ) {
        return route.fulfill({
          status: 404,
          json: { code: 3019, message: "Session not found" },
        })
      }
      return ok({
        sessionId: skillSessionBId,
        traceCount: 1,
        traceIds: [skillTraceBId],
      })
    }
    if (url.pathname.endsWith("/traces/list")) {
      const body = request.postDataJSON() as {
        purpose?: string
        from?: string
        to?: string
        filters?: { field: string; op: string; value: unknown }[]
      }
      if (body.purpose !== "session_members") return route.fallback()
      const traceIds = body.filters?.find(
        (filter) => filter.field === "trace_id" && filter.op === "in"
      )?.value as string[] | undefined
      const rows = traceRows.filter(
        (row) =>
          traceIds?.includes(row.trace_id) &&
          covers(row, body.from ?? null, body.to ?? null)
      )
      return ok({
        data: rows,
        meta: {
          page: 1,
          limit: 200,
          totalItems: rows.length,
          totalPages: 1,
        },
      })
    }
    if (url.pathname.endsWith(`/trace/${skillTraceAId}/detail`))
      return ok(traceA)
    if (url.pathname.endsWith(`/trace/${skillTraceBId}/detail`)) {
      traceBDetailRequests.push(url)
      return ok(traceB)
    }
    return route.fallback()
  })
  await page.route("**/labs/skill/observations?*", (route) => {
    const query = new URL(route.request().url()).searchParams
    if (query.get("history_versions") !== "true") {
      return route.fulfill({
        json: {
          code: 0,
          data: {
            overview: {
              skillCount: 1,
              calls: 2,
              errorRate: 0,
              p50Ms: 100,
              p95Ms: 100,
              scanned: 2,
            },
            skills: [],
          },
        },
      })
    }
    return route.fulfill({
      json: {
        code: 0,
        data: {
          calls: [
            {
              version: "1.4.0",
              traceId: skillTraceAId,
              spanId: "plain",
              timestamp: "2026-10-16T00:00:02.500Z",
            },
            {
              version: "1.3.0",
              traceId: skillTraceBId,
              spanId: "plain",
              timestamp: "2026-10-16T00:30:02.500Z",
            },
          ],
          totalPages: 1,
        },
      },
    })
  })
  if (source === "mcp") {
    await page.route("**/labs/mcp/observations?*", (route) =>
      route.fulfill({
        json: {
          code: 0,
          data: {
            overview: {
              serverCount: 1,
              calledToolCount: 1,
              calls: 1,
              errorRate: 0,
              p50Ms: 100,
              p95Ms: 100,
              scanned: 2,
              availableTraces: 2,
              truncated: false,
            },
            servers: [
              {
                serverId: "github",
                sourceAgents: ["Codex"],
                stats: {
                  calls: 1,
                  errorRate: 0,
                  errors: 0,
                  p50Ms: 100,
                  p95Ms: 100,
                },
                tools: [],
                recentCalls: [
                  {
                    traceId: skillTraceBId,
                    spanId: "plain",
                    toolName: "search",
                    status: "ok",
                    durationMs: 100,
                    timestamp: "2026-10-16T00:30:02.500Z",
                    agentProduct: "Codex",
                  },
                ],
              },
            ],
          },
        },
      })
    )
  }
  return { ...fixture, sessionBDetailRequests, traceBDetailRequests }
}

const sessionDrawer = (page: Page) =>
  page.getByRole("dialog", { name: label("traceLabels.sessionDetail") })

for (const entry of ["header", "preview"] as const) {
  test(`Trace to Session from the ${entry} keeps the trace detail window`, async ({
    page,
  }) => {
    const fixture = await traceSessionWindowFixture(page)
    const historicalUrl =
      `/trace?spaceId=space-a&agent=Codex&from=${globalFrom}&to=${globalTo}` +
      `&traceId=${trace.traceId}&trace_from=${historicalFrom}&trace_to=${historicalTo}`
    await page.goto(historicalUrl)
    const traceDrawer = page.getByTestId("native-trace-detail")
    await expect(
      traceDrawer.getByRole("heading", {
        name: "MCP decision workflow",
        exact: true,
      })
    ).toBeVisible()
    expect(fixture.traceRequests).toHaveLength(1)
    expect(fixture.traceRequests[0].searchParams.get("from")).toBe(
      historicalFrom
    )
    expect(fixture.traceRequests[0].searchParams.get("to")).toBe(historicalTo)

    const sessionListsBefore = fixture.sessionListReads.length
    const sessionResponse = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return (
        url.pathname.endsWith(`/session/${sessionId}/detail`) &&
        url.searchParams.has("from")
      )
    })
    if (entry === "header") {
      await traceDrawer
        .getByTestId("native-trace-header")
        .getByRole("button", {
          name: label("traceLabels.viewSession"),
          exact: true,
        })
        .click()
    } else {
      await traceDrawer
        .locator('[data-trace-panel="preview"]')
        .getByRole("button", { name: new RegExp(sessionId) })
        .click()
    }
    await sessionResponse
    const session = sessionDrawer(page)
    await expect(session.getByTestId("native-session-turn")).toContainText(
      "Review checkout"
    )

    expect(fixture.sessionDetailRequests).toHaveLength(1)
    expect(fixture.sessionDetailRequests[0].searchParams.get("from")).toBe(
      historicalFrom
    )
    expect(fixture.sessionDetailRequests[0].searchParams.get("to")).toBe(
      historicalTo
    )
    expect(fixture.sessionTraceReads.length).toBeGreaterThan(0)
    for (const read of fixture.sessionTraceReads) {
      expect(read.from, read.path).toBe(historicalFrom)
      expect(read.to, read.path).toBe(historicalTo)
    }
    await expect
      .poll(() => fixture.sessionListReads.length)
      .toBeGreaterThan(sessionListsBefore)
    expect(fixture.sessionListReads.at(-1)).toEqual({
      from: globalFrom,
      to: globalTo,
    })
    await expect(page).toHaveURL((url) => {
      const params = url.searchParams
      return (
        params.get("from") === globalFrom &&
        params.get("to") === globalTo &&
        params.get("session_from") === historicalFrom &&
        params.get("session_to") === historicalTo
      )
    })
    expect(fixture.unexpected).toEqual([])
  })
}

test("opening Session from an ordinary Trace row keeps the full list window", async ({
  page,
}) => {
  const fixture = await ordinaryTraceSessionFixture(page)
  await page.goto(listUrl)
  await page
    .getByRole("row")
    .filter({ hasText: "Review checkout" })
    .getByText("chat", { exact: true })
    .click()
  const traceDrawer = page.getByTestId("native-trace-detail")
  await expect(
    traceDrawer.getByRole("heading", {
      name: "MCP decision workflow",
      exact: true,
    })
  ).toBeVisible()
  expect(fixture.traceRequests).toHaveLength(1)
  expect(fixture.traceRequests[0].searchParams.get("from")).toBe(
    ordinaryTraceFrom
  )
  expect(fixture.traceRequests[0].searchParams.get("to")).toBe(ordinaryTraceTo)

  await traceDrawer
    .getByTestId("native-trace-header")
    .getByRole("button", {
      name: label("traceLabels.viewSession"),
      exact: true,
    })
    .click()
  const session = sessionDrawer(page)
  await expect(session.getByTestId("native-session-turn")).toHaveCount(2)
  await expect(session.getByText("Turns: 2", { exact: true })).toBeVisible()
  await expect(
    session.getByText("Time span: 30m 6s", { exact: true })
  ).toBeVisible()
  await expect(
    session.getByTestId("native-session-turn").nth(1)
  ).toHaveAttribute("data-trace-id", secondTurnTraceId)

  expect(fixture.sessionDetailRequests).toHaveLength(1)
  expect(fixture.sessionDetailRequests[0].searchParams.get("from")).toBe(from)
  expect(fixture.sessionDetailRequests[0].searchParams.get("to")).toBe(to)
  expect(fixture.sessionTraceReads.length).toBeGreaterThan(0)
  for (const read of fixture.sessionTraceReads) {
    expect(read.from, read.path).toBe(from)
    expect(read.to, read.path).toBe(to)
  }
  await expect.poll(() => fixture.sessionIoReads.length).toBeGreaterThan(0)
  for (const read of fixture.sessionIoReads) {
    expect(read.from, read.path).toBe(from)
    expect(read.to, read.path).toBe(to)
  }
  await expect.poll(() => fixture.sessionUsageReads.length).toBeGreaterThan(0)
  for (const read of fixture.sessionUsageReads) {
    expect(read.from).toBe(from)
    expect(read.to).toBe(to)
  }
  await expect(page).toHaveURL((url) => {
    const params = url.searchParams
    return (
      params.get("from") === from &&
      params.get("to") === to &&
      params.get("session_from") === from &&
      params.get("session_to") === to
    )
  })
  expect(fixture.unexpected).toEqual([])
})

for (const entry of ["header", "preview"] as const) {
  test(`reloading an ordinary Trace keeps the full list window for Session from the ${entry}`, async ({
    page,
  }) => {
    const fixture = await ordinaryTraceSessionFixture(page)
    await page.goto(listUrl)
    await page
      .getByRole("row")
      .filter({ hasText: "Review checkout" })
      .getByText("chat", { exact: true })
      .click()
    await page.waitForURL((url) => {
      const params = url.searchParams
      return (
        params.get("traceId") === trace.traceId &&
        params.has("trace_from") &&
        params.has("trace_to")
      )
    })
    const openedParams = new URL(page.url()).searchParams
    expect(openedParams.get("trace_from")).toBe(ordinaryTraceFrom)
    expect(openedParams.get("trace_to")).toBe(ordinaryTraceTo)
    expect(openedParams.get("trace_session_from")).toBe(from)
    expect(openedParams.get("trace_session_to")).toBe(to)

    const traceDrawer = page.getByTestId("native-trace-detail")
    await expect(
      traceDrawer.getByRole("heading", {
        name: "MCP decision workflow",
        exact: true,
      })
    ).toBeVisible()
    await page.reload()
    await expect(
      traceDrawer.getByRole("heading", {
        name: "MCP decision workflow",
        exact: true,
      })
    ).toBeVisible()
    expect(fixture.traceRequests.at(-1)?.searchParams.get("from")).toBe(
      ordinaryTraceFrom
    )
    expect(fixture.traceRequests.at(-1)?.searchParams.get("to")).toBe(
      ordinaryTraceTo
    )

    const sessionResponse = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return (
        url.pathname.endsWith(`/session/${sessionId}/detail`) &&
        url.searchParams.has("from")
      )
    })
    if (entry === "header") {
      await traceDrawer
        .getByTestId("native-trace-header")
        .getByRole("button", {
          name: label("traceLabels.viewSession"),
          exact: true,
        })
        .click()
    } else {
      await traceDrawer
        .locator('[data-trace-panel="preview"]')
        .getByRole("button", { name: new RegExp(sessionId) })
        .click()
    }
    await sessionResponse
    const session = sessionDrawer(page)
    await expect(session.getByTestId("native-session-turn")).toHaveCount(2)
    await expect(session.getByText("Turns: 2", { exact: true })).toBeVisible()
    await expect(
      session.getByText("Time span: 30m 6s", { exact: true })
    ).toBeVisible()
    await expect(
      session.getByTestId("native-session-turn").nth(1)
    ).toHaveAttribute("data-trace-id", secondTurnTraceId)

    expect(fixture.sessionDetailRequests.at(-1)?.searchParams.get("from")).toBe(
      from
    )
    expect(fixture.sessionDetailRequests.at(-1)?.searchParams.get("to")).toBe(
      to
    )
    expect(fixture.sessionTraceReads.length).toBeGreaterThan(0)
    for (const read of fixture.sessionTraceReads) {
      expect(read.from, read.path).toBe(from)
      expect(read.to, read.path).toBe(to)
    }
    await expect.poll(() => fixture.sessionIoReads.length).toBeGreaterThan(0)
    for (const read of fixture.sessionIoReads) {
      expect(read.from, read.path).toBe(from)
      expect(read.to, read.path).toBe(to)
    }
    await expect.poll(() => fixture.sessionUsageReads.length).toBeGreaterThan(0)
    for (const read of fixture.sessionUsageReads) {
      expect(read.from).toBe(from)
      expect(read.to).toBe(to)
    }
    await expect(page).toHaveURL((url) => {
      const params = url.searchParams
      return (
        params.get("from") === from &&
        params.get("to") === to &&
        params.get("session_from") === from &&
        params.get("session_to") === to
      )
    })
    expect(fixture.unexpected).toEqual([])
  })
}

test("closing and reopening a recovered Trace drops its prior adjustment", async ({
  page,
}) => {
  const fixture = await ordinaryTraceSessionFixture(page)
  const adjustedFrom = "2026-10-15T23:35:00.000Z"
  const adjustedTo = "2026-10-16T00:20:00.000Z"
  let traceReads = 0
  await page.route(
    `**/spaces/space-a/signoz/trace/${trace.traceId}/detail?*`,
    (route) => {
      traceReads += 1
      if (traceReads === 1) {
        return route.fulfill({
          status: 404,
          json: { code: 3019, message: "Trace not found" },
        })
      }
      return route.fallback()
    }
  )
  await page.goto(listUrl)
  const rowName = page
    .getByRole("row")
    .filter({ hasText: "Review checkout" })
    .getByText("chat", { exact: true })
  await rowName.click()
  await page.waitForURL((url) => {
    const params = url.searchParams
    return (
      params.get("traceId") === trace.traceId &&
      params.has("trace_from") &&
      params.has("trace_to")
    )
  })
  const openedParams = new URL(page.url()).searchParams
  expect(openedParams.get("trace_from")).toBe(ordinaryTraceFrom)
  expect(openedParams.get("trace_to")).toBe(ordinaryTraceTo)
  expect(openedParams.get("trace_session_from")).toBe(from)
  expect(openedParams.get("trace_session_to")).toBe(to)

  const { drawer, retry } = traceRecoveryControls(page)
  await expect(drawer.getByTestId("trace-adjust-range")).toBeVisible()
  expect(traceReads).toBe(1)

  const localInput = (ms: number) =>
    page.evaluate((value) => {
      const date = new Date(value)
      const pad = (part: number) => String(part).padStart(2, "0")
      const milliseconds = String(date.getMilliseconds()).padStart(3, "0")
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${milliseconds}`
    }, ms)
  const setDateTime = async (testId: string, value: string) => {
    await page.getByTestId(testId).evaluate((element, next) => {
      const input = element as HTMLInputElement
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set
      setter?.call(input, next)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    }, value)
  }

  await drawer.getByTestId("trace-adjust-range").click()
  await setDateTime(
    "trace-adjust-from",
    await localInput(Date.parse(adjustedFrom))
  )
  await setDateTime("trace-adjust-to", await localInput(Date.parse(adjustedTo)))
  await retry.click()
  await expect(drawer).toHaveAttribute("data-guide-state", "ready")
  await expect
    .poll(() => fixture.traceRequests.at(-1)?.searchParams.get("from"))
    .toBe(adjustedFrom)
  await expect
    .poll(() => fixture.traceRequests.at(-1)?.searchParams.get("to"))
    .toBe(adjustedTo)
  await expect(page).toHaveURL((url) => {
    const params = url.searchParams
    return (
      params.get("trace_from") === adjustedFrom &&
      params.get("trace_to") === adjustedTo &&
      !params.has("trace_session_from") &&
      !params.has("trace_session_to")
    )
  })

  const adjustedSessionResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      url.pathname.endsWith(`/session/${sessionId}/detail`) &&
      url.searchParams.has("from")
    )
  })
  await drawer
    .getByTestId("native-trace-header")
    .getByRole("button", {
      name: label("traceLabels.viewSession"),
      exact: true,
    })
    .click()
  await adjustedSessionResponse
  const adjustedSession = sessionDrawer(page)
  await expect(adjustedSession.getByTestId("native-session-turn")).toHaveCount(
    1
  )
  expect(fixture.sessionDetailRequests.at(-1)?.searchParams.get("from")).toBe(
    adjustedFrom
  )
  expect(fixture.sessionDetailRequests.at(-1)?.searchParams.get("to")).toBe(
    adjustedTo
  )
  await adjustedSession
    .getByRole("button", { name: label("common.close"), exact: true })
    .click()
  await expect(adjustedSession).toBeHidden()
  await expect(drawer).toBeVisible()

  await page.keyboard.press("Escape")
  await expect(drawer).toBeHidden()
  await expect(page).toHaveURL((url) => {
    const params = url.searchParams
    return (
      !params.has("traceId") &&
      !params.has("trace_from") &&
      !params.has("trace_to") &&
      !params.has("trace_session_from") &&
      !params.has("trace_session_to")
    )
  })

  await rowName.click()
  await page.waitForURL((url) => {
    const params = url.searchParams
    return (
      params.get("traceId") === trace.traceId &&
      params.has("trace_from") &&
      params.has("trace_to")
    )
  })
  const reopenedParams = new URL(page.url()).searchParams
  expect(reopenedParams.get("trace_from")).toBe(ordinaryTraceFrom)
  expect(reopenedParams.get("trace_to")).toBe(ordinaryTraceTo)
  expect(reopenedParams.get("trace_session_from")).toBe(from)
  expect(reopenedParams.get("trace_session_to")).toBe(to)
  await expect(drawer).toHaveAttribute("data-guide-state", "ready")
  await expect
    .poll(() => fixture.traceRequests.at(-1)?.searchParams.get("from"))
    .toBe(ordinaryTraceFrom)
  await expect
    .poll(() => fixture.traceRequests.at(-1)?.searchParams.get("to"))
    .toBe(ordinaryTraceTo)

  const sessionTraceCount = fixture.sessionTraceReads.length
  const sessionIoCount = fixture.sessionIoReads.length
  const sessionUsageCount = fixture.sessionUsageReads.length
  const reopenedSessionResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      url.pathname.endsWith(`/session/${sessionId}/detail`) &&
      url.searchParams.has("from")
    )
  })
  await drawer
    .getByTestId("native-trace-header")
    .getByRole("button", {
      name: label("traceLabels.viewSession"),
      exact: true,
    })
    .click()
  await reopenedSessionResponse
  const session = sessionDrawer(page)
  await expect(session.getByTestId("native-session-turn")).toHaveCount(2)
  await expect(session.getByText("Turns: 2", { exact: true })).toBeVisible()
  await expect(
    session.getByText("Time span: 30m 6s", { exact: true })
  ).toBeVisible()
  await expect(
    session.getByTestId("native-session-turn").nth(1)
  ).toHaveAttribute("data-trace-id", secondTurnTraceId)

  expect(fixture.sessionDetailRequests.at(-1)?.searchParams.get("from")).toBe(
    from
  )
  expect(fixture.sessionDetailRequests.at(-1)?.searchParams.get("to")).toBe(to)
  await expect
    .poll(() => fixture.sessionTraceReads.length)
    .toBeGreaterThan(sessionTraceCount)
  for (const read of fixture.sessionTraceReads.slice(sessionTraceCount)) {
    expect(read.from, read.path).toBe(from)
    expect(read.to, read.path).toBe(to)
  }
  await expect
    .poll(() => fixture.sessionIoReads.length)
    .toBeGreaterThan(sessionIoCount)
  for (const read of fixture.sessionIoReads.slice(sessionIoCount)) {
    expect(read.from, read.path).toBe(from)
    expect(read.to, read.path).toBe(to)
  }
  await expect
    .poll(() => fixture.sessionUsageReads.length)
    .toBeGreaterThan(sessionUsageCount)
  for (const read of fixture.sessionUsageReads.slice(sessionUsageCount)) {
    expect(read.from).toBe(from)
    expect(read.to).toBe(to)
  }
  expect(fixture.unexpected).toEqual([])
})

test("Skill history navigation to another Trace keeps its Session window", async ({
  page,
}) => {
  const fixture = await crossTraceSessionFixture(page, "skill")
  const sessionAUrl =
    `/trace?spaceId=space-a&agent=Codex&from=${from}&to=${to}` +
    `&view=session&sessionId=${skillSessionAId}` +
    `&session_from=${skillSessionAFrom}&session_to=${skillSessionATo}`
  await page.goto(sessionAUrl)
  const sessionA = sessionDrawer(page)
  await expect(sessionA.getByTestId("native-session-turn")).toContainText(
    "Skill Trace A"
  )
  await sessionA
    .getByTestId("native-session-turn")
    .getByRole("button", { name: "Skill Trace A", exact: true })
    .click()

  const traceDrawer = page.getByTestId("native-trace-detail")
  await expect(
    traceDrawer.getByRole("heading", { name: "Skill Trace A", exact: true })
  ).toBeVisible()
  await traceDrawer
    .locator('[data-testid="native-chain-span"][data-span-id="plain"]')
    .click()
  const historyVersion = traceDrawer
    .getByTestId("native-span-detail")
    .getByRole("button", { name: /^1\.3\.0 · / })
  await expect(historyVersion).toBeVisible()

  const traceBResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return url.pathname.endsWith(`/trace/${skillTraceBId}/detail`)
  })
  await historyVersion.click()
  const traceBRequest = new URL((await traceBResponse).url())
  expect(traceBRequest.searchParams.get("from")).toBe(from)
  expect(traceBRequest.searchParams.get("to")).toBe(to)
  await expect(
    traceDrawer.getByRole("heading", { name: "Skill Trace B", exact: true })
  ).toBeVisible()

  const sessionBResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return url.pathname.endsWith(`/session/${skillSessionBId}/detail`)
  })
  await traceDrawer
    .getByTestId("native-trace-header")
    .getByRole("button", {
      name: label("traceLabels.viewSession"),
      exact: true,
    })
    .click()
  await sessionBResponse
  expect(fixture.sessionBDetailRequests).toHaveLength(1)
  expect(fixture.sessionBDetailRequests[0].searchParams.get("from")).toBe(from)
  expect(fixture.sessionBDetailRequests[0].searchParams.get("to")).toBe(to)

  const sessionB = sessionDrawer(page)
  await expect(sessionB.getByTestId("native-session-turn")).toContainText(
    "Skill Trace B"
  )
  expect(fixture.traceBDetailRequests).toHaveLength(1)
  expect(fixture.unexpected).toEqual([])
})

for (const entry of ["header", "preview"] as const) {
  test(`MCP recent calls to another Trace keep its Session window from the ${entry} after reload`, async ({
    page,
  }) => {
    const fixture = await crossTraceSessionFixture(page, "mcp")
    const sessionAUrl =
      `/trace?spaceId=space-a&agent=Codex&from=${from}&to=${to}` +
      `&view=session&sessionId=${skillSessionAId}` +
      `&session_from=${skillSessionAFrom}&session_to=${skillSessionATo}`
    await page.goto(sessionAUrl)
    const sessionA = sessionDrawer(page)
    await expect(sessionA.getByTestId("native-session-turn")).toContainText(
      "MCP Trace A"
    )
    await sessionA
      .getByTestId("native-session-turn")
      .getByRole("button", { name: "MCP Trace A", exact: true })
      .click()

    const traceDrawer = page.getByTestId("native-trace-detail")
    await expect(
      traceDrawer.getByRole("heading", { name: "MCP Trace A", exact: true })
    ).toBeVisible()
    await traceDrawer
      .locator('[data-testid="native-chain-span"][data-span-id="mcp"]')
      .click()
    await traceDrawer
      .getByTestId("native-span-detail")
      .getByRole("button", { name: "View config", exact: true })
      .click()

    const mcpDrawer = page.getByRole("dialog", {
      name: "github",
      exact: true,
    })
    await mcpDrawer
      .getByRole("tab", { name: "Recent calls", exact: true })
      .click()
    await expect(mcpDrawer.getByText("search", { exact: true })).toBeVisible()

    const traceBResponse = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname.endsWith(`/trace/${skillTraceBId}/detail`)
    })
    await mcpDrawer
      .getByRole("button", { name: "View trace", exact: true })
      .click()
    const traceBRequest = new URL((await traceBResponse).url())
    expect(traceBRequest.searchParams.get("from")).toBe(from)
    expect(traceBRequest.searchParams.get("to")).toBe(to)
    await expect(
      traceDrawer.getByRole("heading", { name: "MCP Trace B", exact: true })
    ).toBeVisible()
    await expect(page).toHaveURL((url) => {
      const params = url.searchParams
      return (
        params.get("from") === from &&
        params.get("to") === to &&
        params.get("trace_from") === from &&
        params.get("trace_to") === to &&
        !params.has("trace_session_from") &&
        !params.has("trace_session_to")
      )
    })

    await page.reload()
    await expect(
      traceDrawer.getByRole("heading", { name: "MCP Trace B", exact: true })
    ).toBeVisible()
    expect(fixture.traceBDetailRequests.at(-1)?.searchParams.get("from")).toBe(
      from
    )
    expect(fixture.traceBDetailRequests.at(-1)?.searchParams.get("to")).toBe(to)

    const sessionBResponse = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname.endsWith(`/session/${skillSessionBId}/detail`)
    })
    if (entry === "header") {
      await traceDrawer
        .getByTestId("native-trace-header")
        .getByRole("button", {
          name: label("traceLabels.viewSession"),
          exact: true,
        })
        .click()
    } else {
      await traceDrawer
        .getByRole("button", {
          name: label("labs.common.backToTrace"),
          exact: true,
        })
        .click()
      await traceDrawer
        .locator('[data-trace-panel="preview"]')
        .getByRole("button", { name: new RegExp(skillSessionBId) })
        .click()
    }
    await sessionBResponse
    expect(
      fixture.sessionBDetailRequests.at(-1)?.searchParams.get("from")
    ).toBe(from)
    expect(fixture.sessionBDetailRequests.at(-1)?.searchParams.get("to")).toBe(
      to
    )

    const sessionB = sessionDrawer(page)
    await expect(sessionB.getByTestId("native-session-turn")).toContainText(
      "MCP Trace B"
    )
    await expect(page).toHaveURL((url) => {
      const params = url.searchParams
      return (
        params.get("from") === from &&
        params.get("to") === to &&
        params.get("session_from") === from &&
        params.get("session_to") === to
      )
    })
    expect(fixture.unexpected).toEqual([])
  })
}

function traceRecoveryControls(page: Page) {
  const drawer = page.getByTestId("native-trace-detail")
  return {
    drawer,
    retry: drawer.getByRole("button", {
      name: label("common.retry"),
      exact: true,
    }),
    close: drawer.getByRole("button", {
      name: label("common.close"),
      exact: true,
    }),
  }
}

test("a trace that returned 503 retries in place and can close while loading", async ({
  page,
}, info) => {
  await traceListFixture(page)
  const reads: string[] = []
  const { promise, resolve } = Promise.withResolvers<void>()
  await page.route(
    `**/signoz/trace/${trace.traceId}/detail?*`,
    async (route) => {
      reads.push(route.request().url())
      if (reads.length === 1) {
        return route.fulfill({
          status: 503,
          json: { code: 5030, message: "Upstream unavailable" },
        })
      }
      await promise
      return route.fallback()
    }
  )
  await page.goto(listUrl)
  await page
    .getByRole("row")
    .filter({ hasText: "Review checkout" })
    .getByText("chat", { exact: true })
    .click()
  const { drawer, retry, close } = traceRecoveryControls(page)
  await expect(
    drawer.getByText(label("traceLabels.traceLoadFailed"))
  ).toBeVisible()
  await page.screenshot({
    path: info.outputPath("trace-load-failed.png"),
    animations: "disabled",
  })
  await expect(close).toBeVisible()
  await expect(retry).toBeEnabled()
  await expect(drawer.getByTestId("trace-adjust-range")).toHaveCount(0)
  expect(reads).toHaveLength(1)
  const selection = page.url()
  try {
    await retry.press("Enter")
    await expect(drawer).toHaveAttribute("data-guide-state", "loading")
    await expect(close).toBeVisible()
    await expect(retry).toHaveCount(0)
  } finally {
    resolve()
  }
  await expect(
    drawer.getByRole("heading", { name: "MCP decision workflow" })
  ).toBeVisible()
  expect(reads).toEqual([reads[0], reads[0]])
  expect(page.url()).toBe(selection)
  await page.screenshot({
    path: info.outputPath("trace-recovered.png"),
    animations: "disabled",
  })
})

test("one Escape closes the trace while the first read is pending", async ({
  page,
}) => {
  await traceListFixture(page)
  const pending = Promise.withResolvers<void>()
  await page.route(
    `**/signoz/trace/${trace.traceId}/detail?*`,
    async (route) => {
      await pending.promise
      return route.fallback()
    }
  )
  const { drawer, close } = traceRecoveryControls(page)
  try {
    await page.goto(`${listUrl}&traceId=${trace.traceId}`)
    await expect(drawer).toHaveAttribute("data-guide-state", "loading")
    await expect(close).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(drawer).toBeHidden()
    await expect(page).toHaveURL((url) => !url.searchParams.has("traceId"))
  } finally {
    pending.resolve()
  }
})

test("retrying on a narrow screen keeps the requested span in view", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 360, height: 640 })
  await traceListFixture(page)
  await page.route(
    `**/signoz/trace/${trace.traceId}/detail?*`,
    (route) => route.fulfill({ status: 500, body: "Upstream unavailable" }),
    { times: 1 }
  )
  await page.goto(`${listUrl}&traceId=${trace.traceId}&focus_span=model`)
  const { drawer, retry } = traceRecoveryControls(page)
  await retry.click()
  await expect(drawer.getByTestId("native-span-detail")).toHaveAttribute(
    "data-span-id",
    "model"
  )
  await page.screenshot({
    path: info.outputPath("focused-span.png"),
    animations: "disabled",
  })
  await expect(drawer.getByTestId("trace-call-list-toggle")).toHaveAttribute(
    "aria-expanded",
    "false"
  )
  await expect(
    drawer.getByRole("heading", { name: "chat-model" })
  ).toBeInViewport()
})

test("reconnecting checks access again before keeping an open trace", async ({
  page,
  context,
}) => {
  await traceListFixture(page)
  await page.goto(`${listUrl}&traceId=${trace.traceId}`)
  const drawer = page.getByTestId("native-trace-detail")
  await expect(drawer).toHaveAttribute("data-guide-state", "ready")
  await context.setOffline(true)
  await page.waitForFunction(() => !navigator.onLine)
  await page.route(`**/signoz/trace/${trace.traceId}/detail?*`, (route) =>
    route.fulfill({
      status: 403,
      json: { code: 3002, message: "Access denied" },
    })
  )
  const denied = page.waitForResponse(
    (response) =>
      response.url().includes(`/trace/${trace.traceId}/detail?`) &&
      response.status() === 403
  )
  await context.setOffline(false)
  await denied
  await expect(drawer).toBeHidden()
  await expect(page).toHaveURL((url) => !url.searchParams.has("traceId"))
})

test("a failed trace retry can close back to the list without another read", async ({
  page,
}) => {
  await traceListFixture(page)
  let reads = 0
  await page.route(`**/signoz/trace/${trace.traceId}/detail?*`, (route) => {
    if (++reads === 1) return route.abort("connectionfailed")
    return route.fulfill({
      status: 429,
      json: { code: 3037, message: "Busy" },
    })
  })
  await page.goto(`${listUrl}&traceId=${trace.traceId}`)
  const { drawer, retry, close } = traceRecoveryControls(page)
  await retry.click()
  await expect.poll(() => reads).toBe(2)
  await expect(retry).toBeEnabled()
  await close.click()
  await expect(drawer).toBeHidden()
  await expect(
    page.getByRole("cell", { name: "Review checkout" })
  ).toBeVisible()
  expect(new URL(page.url()).searchParams.has("traceId")).toBe(false)
  expect(reads).toBe(2)
})

test("a trace upstream failure can retry but an oversized response cannot", async ({
  page,
}) => {
  await traceListFixture(page)
  const endpoint = `**/signoz/trace/${trace.traceId}/detail?*`
  await page.route(endpoint, (route) =>
    route.fulfill({ status: 413, json: { code: 3036, message: "Too large" } })
  )
  await page.route(
    endpoint,
    (route) =>
      route.fulfill({
        status: 400,
        json: { code: 3012, message: "Failed to query trace" },
      }),
    { times: 1 }
  )
  await page.goto(`${listUrl}&traceId=${trace.traceId}`)
  const { drawer, retry, close } = traceRecoveryControls(page)
  await expect(retry).toBeVisible()
  const rejected = page.waitForResponse(
    (response) =>
      response.url().includes(`/trace/${trace.traceId}/detail?`) &&
      response.status() === 413
  )
  await retry.click()
  await rejected
  await expect(drawer).toHaveAttribute("data-guide-state", "error")
  await expect(retry).toHaveCount(0)
  await expect(close).toBeVisible()
})

test("reopening native Trace detail verifies the source before showing old evidence", async ({
  page,
}) => {
  await traceListFixture(page)
  await page.goto(listUrl)
  const rowName = page
    .getByRole("row")
    .filter({ hasText: "Review checkout" })
    .getByText("chat", { exact: true })
  const drawer = page.getByTestId("native-trace-detail")
  const evidence = drawer.getByRole("heading", {
    name: "MCP decision workflow",
    exact: true,
  })
  await rowName.click()
  await expect(evidence).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(drawer).toBeHidden()

  const { promise: verification, resolve: respondNotFound } =
    Promise.withResolvers<void>()
  let verified = false
  await page.route(
    `**/signoz/trace/${trace.traceId}/detail?*`,
    async (route) => {
      verified = true
      await verification
      return route.fulfill({
        status: 404,
        json: { code: 3019, message: "Trace not found" },
      })
    }
  )
  try {
    await rowName.click()
    await expect.poll(() => verified).toBe(true)
    await expect(evidence).toHaveCount(0)
  } finally {
    respondNotFound()
  }
  await expect(evidence).toHaveCount(0)
  await expect(drawer.getByTestId("trace-tree-pane")).toHaveCount(0)
})

test("Session ID column toggles and opens the Session without opening Trace detail", async ({
  page,
}, info) => {
  const fixture = await traceListFixture(page)
  await page.goto(listUrl)
  const columnName = label("traceLabels.sessionId")
  const toggle = page.getByRole("switch", {
    name: label("traceLabels.showSessionIdColumn"),
  })
  const column = page.getByRole("columnheader", {
    name: columnName,
    exact: true,
  })
  await expect(
    page.getByRole("cell", { name: "Review checkout" })
  ).toBeVisible()
  await expect(toggle).not.toBeChecked()
  await expect(column).toHaveCount(0)

  const listRequestsBeforeToggle = fixture.listFields.length
  await toggle.press("Space")
  await expect(toggle).toBeChecked()
  await expect(column).toBeVisible()
  expect(fixture.listFields).toHaveLength(listRequestsBeforeToggle)
  expect(fixture.listFields[0]).toContain("session_id")
  const sessionLink = page.getByRole("button", { name: sessionId, exact: true })
  await expect(sessionLink).toHaveAttribute("title", sessionId)
  await expect(sessionLink).toHaveCSS("text-overflow", "ellipsis")
  expect(
    await sessionLink.evaluate((link) => link.scrollWidth > link.clientWidth)
  ).toBe(true)
  const missingRow = page.getByRole("row").filter({ hasText: "isolated-call" })
  const columnIndex = await column.evaluate(
    (header: HTMLTableCellElement) => header.cellIndex
  )
  await expect(missingRow.getByRole("cell").nth(columnIndex)).toHaveText("-")
  await page.screenshot({
    path: info.outputPath("after-trace-list.png"),
    animations: "disabled",
  })

  await sessionLink.click()
  const session = sessionDrawer(page)
  await expect(session.getByTestId("native-session-turn")).toContainText(
    "Review checkout"
  )
  await expect(session.getByText(sessionId, { exact: true })).toBeVisible()
  await expect(page.getByTestId("native-trace-detail")).toHaveCount(0)
  expect(fixture.traceRequests).toEqual([])
  const query = fixture.sessionRequests[0].searchParams
  expect(query.get("from")).toBe(from)
  expect(query.get("to")).toBe(to)
  expect(query.get("agent_uuid")).toBe("agent")
  await expect(page).toHaveURL((url) => {
    const params = url.searchParams
    return (
      params.get("view") === "trace" &&
      params.get("sessionId") === sessionId &&
      params.get("session_from") === from &&
      params.get("session_to") === to
    )
  })
  const copiedSessionUrl = page.url()

  // Reloading restores the Session drawer and its window while keeping the originating Trace list behind it.
  await page.reload()
  await expect(session.getByTestId("native-session-turn")).toContainText(
    "Review checkout"
  )
  await expect(session.getByText(sessionId, { exact: true })).toBeVisible()
  expect(fixture.sessionRequests).toHaveLength(2)
  const reloadQuery = fixture.sessionRequests[1].searchParams
  expect(reloadQuery.get("from")).toBe(from)
  expect(reloadQuery.get("to")).toBe(to)

  // Closing the reloaded drawer returns to the originating Trace list and clears session URL params.
  await page.keyboard.press("Escape")
  await expect(session).toBeHidden()
  await expect(
    page.getByRole("cell", { name: "Review checkout" })
  ).toBeVisible()
  await expect(page).toHaveURL((url) => {
    const params = url.searchParams
    return (
      !params.has("view") &&
      !params.has("sessionId") &&
      !params.has("session_from") &&
      !params.has("session_to")
    )
  })

  // Opening the copied URL directly restores the Session drawer and returns to the Trace list on close.
  await page.goto(copiedSessionUrl)
  await expect(session.getByTestId("native-session-turn")).toContainText(
    "Review checkout"
  )
  await expect(session.getByText(sessionId, { exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(session).toBeHidden()
  await expect(
    page.getByRole("cell", { name: "Review checkout" })
  ).toBeVisible()
  await expect(toggle).toBeChecked()
  await expect(sessionLink).toBeVisible()
  await dismissSessionOnUrlUpdate(page, sessionId)
  await sessionLink.press("Enter")
  await expect(page.locator("html")).toHaveAttribute(
    "data-session-escape-handled",
    "true"
  )
  await expect(session).toBeHidden()
  await expect(page).toHaveURL((url) => !url.searchParams.has("sessionId"))
  await expect(sessionLink).toBeVisible()

  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await expect(column).toHaveCount(0)
  await expect(sessionLink).toHaveCount(0)
  await page.reload()
  await expect(toggle).not.toBeChecked()
  await expect(column).toHaveCount(0)

  await missingRow.getByText("isolated-call", { exact: true }).click()
  const header = page.getByTestId("native-trace-header")
  await expect(header).toBeVisible()
  await expect(
    header.getByRole("button", {
      name: label("traceLabels.viewSession"),
      exact: true,
    })
  ).toHaveCount(0)
  expect(fixture.unexpected).toEqual([])
})

test("Enter opens the Session drawer and keeps the loaded Session visible", async ({
  page,
}) => {
  const fixture = await traceListFixture(page)
  await page.goto(listUrl)
  await page
    .getByRole("switch", { name: label("traceLabels.showSessionIdColumn") })
    .press("Space")
  const sessionLink = page.getByRole("button", { name: sessionId, exact: true })
  const session = sessionDrawer(page)
  await expect(session).toBeHidden()
  await sessionLink.press("Enter")

  await expect(page).toHaveURL(
    (url) => url.searchParams.get("sessionId") === sessionId
  )
  const turn = session.getByTestId("native-session-turn")
  await expect(turn).toContainText("Review checkout")
  await expect(session.getByText(sessionId, { exact: true })).toBeVisible()
  await expect(turn).toBeVisible()
  await expect(page.getByTestId("native-trace-detail")).toHaveCount(0)
  expect(fixture.unexpected).toEqual([])
})

test("the preview switch respects a saved hidden preference independently of the Session column", async ({
  page,
}) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem("trace-desensitized"))
      localStorage.setItem("trace-desensitized", "1")
  })
  await traceListFixture(page)
  const ioRequests: string[] = []
  page.on("request", (req) => {
    if (new URL(req.url()).pathname.endsWith("/traces/io"))
      ioRequests.push(req.url())
  })
  await page.goto(listUrl)
  const previews = page.getByRole("switch", {
    name: label("traceLabels.showIOPreview"),
  })
  const sessionColumn = page.getByRole("switch", {
    name: label("traceLabels.showSessionIdColumn"),
  })
  const row = page
    .getByRole("row")
    .filter({ has: page.getByRole("cell", { name: "chat", exact: true }) })
  await expect(previews).not.toBeChecked()
  await expect(row.getByRole("cell", { name: "***", exact: true })).toHaveCount(
    2
  )
  await sessionColumn.click()
  await expect(row.getByRole("button", { name: sessionId })).toBeVisible()
  expect(ioRequests).toHaveLength(0)
  await previews.press("Space")
  await expect(previews).toBeChecked()
  await expect(
    row.getByRole("cell", { name: "Review checkout", exact: true })
  ).toBeVisible()
  await expect(
    row.getByRole("cell", { name: "Done", exact: true })
  ).toBeVisible()
  await page.reload()
  await expect(previews).toBeChecked()
  await expect(sessionColumn).toBeChecked()
  await previews.click()
  await page.goto("about:blank")
  await page.goto(listUrl)
  await expect(previews).not.toBeChecked()
  await expect(sessionColumn).toBeChecked()
  await expect(row.getByRole("cell", { name: "***", exact: true })).toHaveCount(
    2
  )
  await expect(row.getByRole("button", { name: sessionId })).toBeVisible()
})

test("enabling the Session column on a small screen brings it into view", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 })
  await traceListFixture(page)
  await page.goto(listUrl)
  await expect(
    page.getByRole("cell", { name: "Review checkout" })
  ).toBeVisible()
  const toggle = page.getByRole("switch", {
    name: label("traceLabels.showSessionIdColumn"),
  })
  await toggle.focus()
  const pageY = await page.evaluate(() => window.scrollY)
  await toggle.press("Space")
  await expect(toggle).toBeFocused()
  await expect(
    page.getByRole("columnheader", {
      name: label("traceLabels.sessionId"),
      exact: true,
    })
  ).toBeInViewport({ ratio: 1 })
  await expect(
    page.getByRole("button", { name: sessionId, exact: true })
  ).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => window.scrollY)).toBe(pageY)
})

for (const colorScheme of ["light", "dark"] as const) {
  test(`Trace header action fits and opens the Session at 360px in ${colorScheme} mode`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 360, height: 800 })
    await page.emulateMedia({ colorScheme })
    const fixture = await traceListFixture(page)
    await page.goto(`${listUrl}&traceId=${trace.traceId}`)
    const header = page.getByTestId("native-trace-header")
    const viewSession = header.getByRole("button", {
      name: label("traceLabels.viewSession"),
      exact: true,
    })
    await expect(page.locator("html")).toHaveClass(
      new RegExp(`\\b${colorScheme}\\b`)
    )
    await expect(viewSession).toBeInViewport({ ratio: 1 })
    await expect(
      header.getByRole("button", { name: label("common.close"), exact: true })
    ).toBeInViewport({ ratio: 1 })
    expect(
      await header.evaluate((el) => el.scrollWidth <= el.clientWidth)
    ).toBe(true)
    await page.screenshot({
      path: info.outputPath(`after-trace-header-${colorScheme}.png`),
      animations: "disabled",
    })
    await viewSession.focus()
    await expect(page.getByRole("tooltip")).toHaveText(sessionId)
    await viewSession.press("Enter")
    await expect(
      sessionDrawer(page).getByTestId("native-session-turn")
    ).toContainText("Review checkout")
    await expect(header).toBeHidden()
    expect(fixture.unexpected).toEqual([])
  })
}

test("a public trace with a session keeps its session metadata read-only", async ({
  page,
}) => {
  await prepare(page)
  const unexpected = await publicTrace(page, { ...trace, sessionId })
  const header = page.getByTestId("native-trace-header")
  await expect(header).toBeVisible()
  await expect(
    header.getByRole("button", {
      name: label("traceLabels.viewSession"),
      exact: true,
    })
  ).toHaveCount(0)
  const preview = page.locator('[data-trace-panel="preview"]')
  await expect(preview.getByText(sessionId, { exact: true })).toBeVisible()
  await expect(
    preview.getByRole("button", { name: new RegExp(sessionId) })
  ).toHaveCount(0)
  expect(unexpected).toEqual([])
})
