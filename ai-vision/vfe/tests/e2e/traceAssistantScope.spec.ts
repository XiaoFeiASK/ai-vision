import { expect, test, type Page } from "@playwright/test"
import { qualityPage } from "./qualityOverview.fixtures"
import { mcpPage, prepare, trace, uiText } from "./traceLabs.fixtures"

const base = "/trace?spaceId=space-a&agent=Codex&agent_uuid=agent"
const draft = "Which tool failed and how long did it take?"

async function qualityDrawer(
  page: Page,
  detail = trace,
  permissions: string[] = []
) {
  const spaces = page.waitForResponse("**/api/v1/spaces")
  await qualityPage(page, "en-US", "list")
  // The board fixture grants diagnosis access alone. Add permission to read traces.
  const spaceResponse = await (await spaces).json()
  spaceResponse.data.items[0].permissions.push(
    "telemetry.trace.read",
    ...permissions
  )
  await page.route("**/api/v1/spaces", (route) =>
    route.fulfill({ json: spaceResponse })
  )
  await page
    .context()
    .addCookies([{ name: "csrftoken", value: "fixture-csrf", url: page.url() }])
  const sessionId = "checkout-session"
  const record = {
    uuid: "record-pass",
    job_uuid: "job",
    task_uuid: "batch",
    target_type: "trace",
    target_id: trace.traceId,
    target_created_at: trace.spans[0].start_time_unix_nano,
    verdict: "good",
    review_status: "pending",
    metrics: [],
    execution: { status: "succeeded" },
    trace_snapshot: {},
  }
  const runs = "/api/v1/spaces/space-a/trace-assistant/agents/agent/signoz/runs"
  let reads = 0
  await page.route("**/spaces/space-a/**", (route) => {
    const path = new URL(route.request().url()).pathname
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data } })
    if (path.endsWith("/diagnose/records/record-pass")) return ok(record)
    if (path.endsWith("/labs/mcp/configs")) return ok({ items: [] })
    if (path.endsWith("/trace-assistant/project/traces"))
      return ok({ trace_id: route.request().postDataJSON().trace_id })
    if (path === runs) {
      reads++
      return ok({ items: [], limit: 40 })
    }
    if (path.endsWith(`/trace/${trace.traceId}/detail`))
      return ok({ ...detail, sessionId })
    if (path.endsWith(`/session/${sessionId}/detail`))
      return ok({ sessionId, traceCount: 1, traceIds: [trace.traceId] })
    if (path.endsWith("/traces/list"))
      return ok({
        data: [trace.spans[0]],
        meta: { page: 1, limit: 200, totalItems: 1, totalPages: 1 },
      })
    if (path.endsWith("/traces/io")) return ok({ data: [] })
    return route.fallback()
  })

  const url = new URL(page.url())
  url.searchParams.set("detail", record.uuid)
  await page.goto(url.href)
  await page
    .getByRole("button", { name: uiText("en-US", "diagnose.quick.viewTrace") })
    .click()
  return {
    drawer: page.getByTestId("native-trace-detail"),
    runReads: () => reads,
  }
}

test("a Quality Board drawer shares one journal across the trace and session", async ({
  page,
}) => {
  const { drawer, runReads } = await qualityDrawer(page)
  await drawer.getByTestId("trace-assistant-open").click()
  const panel = drawer.getByTestId("trace-assistant")
  await panel.getByTestId("ask-errors").click()
  await expect(panel.getByTestId("trace-evidence")).toContainText(
    "github.search"
  )
  await panel.getByTestId("question-history-open").click()
  const question = uiText("en-US", "traceAssistant.prompts.errors")
  await expect(panel.getByTestId("question-run")).toContainText(question)
  await panel.getByTestId("saved-runs-tab").click()
  await expect.poll(runReads).toBe(1)
  await drawer
    .getByTestId("native-trace-header")
    .getByRole("button", {
      name: uiText("en-US", "traceLabels.viewSession"),
      exact: true,
    })
    .click()
  const session = page.locator("#native-dashboard-session-detail-sheet")
  await session.getByTestId("trace-assistant-open").click()
  await session.getByTestId("question-history-open").click()
  const archived = session.getByTestId("question-run")
  await expect(archived).toContainText(question)
  await archived.locator("summary").click()
  await expect(archived).toContainText(
    uiText("en-US", "traceAssistant.journal.archived")
  )
})

for (const access of ["authorized", "masked", "restricted", "redacted"]) {
  test(`standalone tool outcome stays consistent locally and in the model sample (${access})`, async ({
    page,
  }) => {
    if (access === "masked")
      await page.addInitScript(() =>
        localStorage.setItem("trace-desensitized", "1")
      )
    const detail = structuredClone(trace)
    if (access === "redacted")
      detail.meta = { complete: true, canReadSensitiveContent: false }
    const tool = detail.spans.find((span) => span.span_id === "mcp")!
    tool.status = { code: "OK", message: "" }
    tool.attributes = {
      ...tool.attributes,
      "gen_ai.input.messages": [
        {
          role: "user",
          content: [
            {
              type: "input_audio",
              input_audio: { format: "wav", data: "AAAA" },
            },
          ],
        },
      ],
      "gen_ai.tool.call.result": JSON.stringify({
        status: "error",
        message: "private-tool-failure",
      }),
    }
    const { drawer } = await qualityDrawer(page, detail, [
      "diagnosis.execute",
      "model_connection.read",
      ...(access === "restricted" ? [] : ["telemetry.trace.read_sensitive"]),
    ])
    const model = {
      uuid: "review",
      name: "Review",
      model_name: "review",
      api_key_configured: true,
      status: "available",
    }
    await page.route("**/spaces/space-a/diagnose/model-connections", (route) =>
      route.fulfill({ json: { code: 0, data: { items: [model], total: 1 } } })
    )
    const requests: unknown[] = []
    await page.route("**/spaces/space-a/trace-assistant/ask", (route) => {
      requests.push(route.request().postDataJSON())
      return route.fulfill({
        json: {
          code: 0,
          data: { supported: true, answer: "Tool status [4]." },
        },
      })
    })
    await drawer.getByTestId("trace-assistant-open").click()
    const panel = drawer.getByTestId("trace-assistant")
    await panel.getByTestId("ask-errors").click()
    const visible = access === "authorized"
    const failures = uiText("en-US", "traceAssistant.failures")
      .replace("{{measured}}", "5")
      .replace("{{total}}", "5")
      .replace("{{errors}}", visible ? "1" : "0")
    await expect(panel.getByRole("log")).toContainText(failures)
    const evidence = panel.getByTestId("trace-evidence")
    if (visible) await expect(evidence).toContainText("github.search")
    else await expect(evidence).toHaveCount(0)
    const filters = panel.getByTestId("call-filters")
    await filters.getByRole("combobox", { name: "Status" }).selectOption("")
    await filters
      .getByRole("combobox", {
        name: uiText("en-US", "traceAssistant.insights.kind.media"),
      })
      .selectOption("audio")
    await expect(evidence).toHaveCount(visible ? 1 : 0)
    if (visible) await expect(evidence).toContainText("github.search")
    await expect(panel.getByRole("log")).not.toContainText(
      /private-tool-failure|AAAA/
    )
    expect(requests).toEqual([])
    await panel.getByTestId("trace-assistant-model").selectOption(model.uuid)
    await expect(filters).toHaveCount(0)
    await expect(panel.getByTestId("trace-excerpts")).toHaveCount(0)
    const input = panel.locator("textarea")
    await input.fill("Which tool failed?")
    await input.press("Enter")
    await expect.poll(() => requests.length).toBe(1)
    expect(requests[0]).toMatchObject({
      history: [],
      summary: { error_count: visible ? 1 : 0 },
      rows: expect.arrayContaining([
        expect.objectContaining({
          name: "github.search",
          status: visible ? "error" : "ok",
        }),
      ]),
    })
    expect(requests[0]).not.toHaveProperty("excerpts")
    expect(JSON.stringify(requests)).not.toMatch(
      /private-tool-failure|Find the issue|Verified answer|gen_ai\.tool\.call\.result|AAAA/
    )
  })
}

for (const source of ["signoz", "langfuse"] as const) {
  test(`${source} background reads keep the draft but invalidate previous citations`, async ({
    page,
  }) => {
    await prepare(page)
    await page.clock.install({ time: new Date("2026-10-16T02:00:00Z") })
    await page.addInitScript(() =>
      localStorage.setItem("autoRefreshInterval", "30000")
    )
    await mcpPage(page, {
      navigate: false,
      spacePermissions: [
        "telemetry.trace.read",
        "model_connection.read",
        "diagnosis.execute",
      ],
    })
    await page.route("**/spaces/space-a/diagnose/model-connections", (route) =>
      route.fulfill({
        json: {
          code: 0,
          data: {
            items: [
              {
                uuid: "refresh-model",
                name: "Review",
                model_name: "review-model",
                api_key_configured: true,
                status: "available",
              },
            ],
            total: 1,
          },
        },
      })
    )
    await page.route("**/datasource-config", (route) =>
      route.fulfill({
        json: {
          code: 0,
          data: { traceSources: [source], defaultSource: source },
        },
      })
    )
    const prefix = source === "signoz" ? "signoz" : "lf"
    const row =
      source === "signoz"
        ? trace.spans[0]
        : {
            id: trace.traceId,
            name: "Review",
            latency: 6,
            timestamp: trace.spans[0].start_time_unix_nano,
            tags: [],
            metadata: {},
          }
    let reads = 0
    await page.route(`**/${prefix}/traces/list`, (route) => {
      reads++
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
    await page.route(`**/${prefix}/traces/io`, (route) =>
      route.fulfill({ json: { code: 0, data: { data: [] } } })
    )
    await page.goto(`${base}&source_system=${source}`)
    await page.getByTestId("trace-assistant-open").click()
    const panel = page.getByTestId("trace-assistant")
    await panel.getByTestId("ask-latency").click()
    await expect(panel.getByTestId("trace-evidence")).toHaveCount(1)
    const composer = panel.locator("textarea")
    const model = panel.getByTestId("trace-assistant-model")
    await model.selectOption("refresh-model")
    await composer.fill(draft)
    const previous = reads
    await page.clock.fastForward(30000)
    await expect.poll(() => reads).toBeGreaterThan(previous)
    await expect(panel.getByTestId("ask-latency")).toBeVisible()
    await expect(composer).toHaveValue(draft)
    await expect(model).toHaveValue("refresh-model")
    await expect(panel.getByTestId("trace-evidence")).toHaveCount(0)
    await composer.fill(uiText("en-US", "traceAssistant.prompts.sequence"))
    await composer.press("Enter")
    await expect(panel).toContainText(
      uiText("en-US", "traceAssistant.callScope")
    )
    await expect(panel.getByTestId("trace-evidence")).toHaveCount(0)
  })
}

test("a discarded late preview leaves the draft on its original outline", async ({
  page,
}) => {
  await prepare(page)
  await mcpPage(page, { navigate: false, traceDetail: true })
  const spans = trace.spans.map((span) => ({
    ...span,
    source_row_revision: "rev-" + span.span_id,
  }))
  const meta = {
    complete: true,
    expectedSpanCount: spans.length,
    fullPreviewAvailable: true,
  }
  const release = Promise.withResolvers<void>()
  const preview = page.waitForResponse((response) =>
    new URL(response.url()).searchParams.has("small_preview")
  )
  await page.route(
    `**/signoz/trace/${trace.traceId}/detail?**`,
    async (route) => {
      const full = new URL(route.request().url()).searchParams.has(
        "small_preview"
      )
      if (full) await release.promise
      const data = full
        ? { ...trace, meta, view: "preview", spans: [...spans].slice(1) }
        : { traceId: trace.traceId, meta, view: "outline", spans }
      await route.fulfill({ json: { code: 0, data } })
    }
  )
  await page.goto(`${base}&traceId=${trace.traceId}`)
  const drawer = page.getByTestId("native-trace-detail")
  const panel = drawer.getByTestId("trace-assistant")
  const composer = panel.locator("textarea")
  try {
    await drawer.getByTestId("trace-assistant-open").click()
    await panel.getByTestId("ask-errors").click()
    await expect(panel.getByTestId("trace-evidence")).toContainText(
      "github.search"
    )
    await composer.fill(draft)
  } finally {
    release.resolve()
  }
  await (await preview).finished()
  await panel.getByTestId("question-history-open").click()
  await panel.getByTestId("question-history-open").click()
  await expect(composer).toHaveValue(draft)
  await expect(panel.getByTestId("trace-evidence")).toContainText(
    "github.search"
  )
})
