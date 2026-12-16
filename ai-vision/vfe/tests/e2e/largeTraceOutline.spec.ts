import { expect, test, type Page, type Route } from "@playwright/test"
import type {
  NativeTraceDetailResponse,
  OTelSpan,
} from "../../src/components/traces-otel/types"
import { mcpPage, prepare, trace, uiText } from "./traceLabs.fixtures"

test("a filtered large outline locates body-only PDF evidence without preloading spans", async ({
  page,
}, testInfo) => {
  const language = "en-US"
  const traceId = "0123456789abcdef0123456789abcdef"
  const endpoint = `/api/v1/spaces/space-a/signoz/trace/${traceId}`
  const from = "2026-10-15T23:59:00.000Z"
  const to = "2026-10-16T00:01:00.000Z"
  const report = {
    ...trace.spans[4],
    trace_id: traceId,
    span_id: "pdf-node",
    name: "PDF source span",
    source_row_revision: "47",
    start_time_unix_nano: "2026-10-16T00:00:00.123456789Z",
    attributes: { "gen_ai.span.kind": "SPAN" },
  }
  const outline = {
    ...trace,
    traceId,
    view: "outline",
    spans: [
      { ...trace.spans[0], trace_id: traceId },
      ...Array.from({ length: 150 }, (_, index) => ({
        ...report,
        span_id: `empty-${index}`,
        name: `Outline node ${index}`,
      })),
      report,
    ],
    meta: {
      complete: true,
      expectedSpanCount: 152,
      fullPreviewAvailable: false,
      canReadSensitiveContent: true,
      from,
      to,
    },
  } satisfies NativeTraceDetailResponse
  const locator = {
    topic: "pdf",
    direction: "output",
    spanId: report.span_id,
    spanStartNs: (
      BigInt(Date.parse("2026-10-16T00:00:00Z")) * 1_000_000n +
      123_456_789n
    ).toString(),
  } as const
  let match = { ...locator, sourceRevision: undefined as string | undefined }
  let listContainsTrace = true
  let listDelay: Promise<void> | undefined
  let listReads = 0
  const locatorReads: unknown[] = []
  const traceReads: URL[] = []
  const spanReads: URL[] = []

  await prepare(page, language)
  const fixture = await mcpPage(page, { traceDetail: true, navigate: false })
  await page.route("**/signoz/traces/list", async (route) => {
    const params = route.request().postDataJSON()
    const exact = params.filters?.some(
      (filter: { field: string }) => filter.field === "trace_id"
    )
    if (exact) locatorReads.push(params)
    else {
      listReads++
      await listDelay
    }
    const includeTrace = exact || listContainsTrace
    return route.fulfill({
      json: {
        code: 0,
        data: {
          data: includeTrace
            ? [
                {
                  trace_id: traceId,
                  name: "Large PDF trace",
                  start_time_unix_nano: trace.spans[0].start_time_unix_nano,
                  end_time_unix_nano: trace.spans[0].end_time_unix_nano,
                  matchedContentTypes: ["pdf"],
                  ioPreview: {
                    input: null,
                    output: null,
                    inputTruncated: false,
                    outputTruncated: false,
                    rootObservationId: "root",
                    complete: true,
                    version: "native-trace-preview-v2",
                    inputSource: null,
                    outputSource: null,
                  },
                },
              ]
            : [],
          meta: {
            page: 1,
            limit: 20,
            totalItems: includeTrace ? 1 : 0,
            totalPages: includeTrace ? 1 : 0,
            matchedContentSources: includeTrace ? { [traceId]: [match] } : {},
          },
        },
      },
    })
  })
  await page.route(
    (url) => url.pathname === `${endpoint}/detail`,
    (route) => {
      traceReads.push(new URL(route.request().url()))
      return route.fulfill({ json: { code: 0, data: outline } })
    }
  )
  await page.route(
    (url) => url.pathname.startsWith(`${endpoint}/span/`),
    (route) => {
      spanReads.push(new URL(route.request().url()))
      return route.fulfill({
        json: {
          code: 0,
          data: {
            ...report,
            attributes: {
              ...report.attributes,
              "output.value": "ordinary tool result",
              "langfuse.trace.output": {
                type: "file",
                filename: "body-only.pdf",
                url: "https://example.test/body-only.pdf",
              },
            },
          },
        },
      })
    }
  )
  const search = new URLSearchParams({
    spaceId: "space-a",
    agent: "Codex",
    agent_uuid: "agent",
    from,
    to,
    content_types: "pdf",
    content_direction: "output",
  })
  const drawer = page.getByTestId("native-trace-detail")
  const pdf = drawer
    .getByTestId("trace-content-index")
    .getByRole("button", { name: /PDF/ })
  const expectOutline = () =>
    expect(
      drawer.getByText(uiText(language, "traceLabels.outlineLoaded"))
    ).toBeVisible()
  const openTrace = async () => {
    await page.goto(`/trace?${search}`)
    await page.getByText("Large PDF trace", { exact: true }).click()
    await expectOutline()
  }

  // Most supported SigNoz list reads do not return a revision. Confirm the
  // timestamp-bound hint gives a navigation action without a made-up count.
  await openTrace()
  await expect(pdf).toHaveText("PDF")
  await expect(pdf).toHaveAttribute("data-list-content-match", "true")
  expect(spanReads).toHaveLength(0)
  expect(locatorReads).toHaveLength(0)
  expect(listReads).toBe(1)

  const detailUrl = page.url()
  let releaseList!: () => void
  listDelay = new Promise<void>((resolve) => {
    releaseList = resolve
  })
  await page.reload()
  await expectOutline()
  // The drawer can finish before the list. It should wait for the existing
  // list read rather than dispatch a duplicate exact content read.
  expect(locatorReads).toHaveLength(0)
  releaseList()
  listDelay = undefined
  await expect(pdf).toHaveText("PDF")
  expect(locatorReads).toHaveLength(0)
  expect(listReads).toBe(2)

  // An independently opened link may land on a list page without the Trace.
  listContainsTrace = false
  await page.goto(detailUrl)
  await expectOutline()
  await expect(pdf).toHaveText("PDF")
  expect(locatorReads).toEqual([
    expect.objectContaining({
      agent_product: "Codex",
      agent_uuid: "agent",
      content_types: "pdf",
      content_direction: "output",
      fields: ["trace_id"],
      filters: [{ field: "trace_id", op: "=", value: traceId }],
      from,
      to,
      limit: 1,
    }),
  ])
  expect(spanReads).toHaveLength(0)
  expect(listReads).toBe(3)
  await page.screenshot({
    path: testInfo.outputPath("outlined-pdf-shortcut-restored-from-url.png"),
  })
  await pdf.click()
  await expect(drawer).toHaveAttribute("data-guide-selected", report.span_id)
  await expect(drawer.getByText("body-only.pdf", { exact: true })).toBeVisible()
  expect(spanReads.map((url) => url.pathname)).toEqual([
    `${endpoint}/span/pdf-node/detail`,
  ])

  match = { ...locator, sourceRevision: "46" }
  listContainsTrace = true
  await openTrace()
  await expect(pdf).toHaveCount(0)
  // The normal selected-node read can independently establish the current match.
  await drawer
    .locator('[data-testid="native-chain-span"][data-span-id="pdf-node"]')
    .click()
  await expect(pdf).toBeVisible()

  match = { ...locator, sourceRevision: "47" }
  outline.meta.canReadSensitiveContent = false
  listContainsTrace = false
  await page.goto(detailUrl)
  await expectOutline()
  await expect(pdf).toHaveCount(0)
  expect(spanReads.map((url) => url.pathname)).toEqual([
    `${endpoint}/span/pdf-node/detail`,
    `${endpoint}/span/pdf-node/detail`,
  ])
  expect(locatorReads).toHaveLength(1)
  expect(traceReads).toHaveLength(5)
  expect(traceReads.every((url) => url.searchParams.has("allow_outline"))).toBe(
    true
  )

  // A deep link must not wait for a whole time window to finish preparing.
  // Only the exact Trace ID is eligible for a separate locator read.
  outline.meta.canReadSensitiveContent = true
  await page.route("**/signoz/traces/list", (route) => {
    const params = route.request().postDataJSON()
    if (params.filters?.some((f: { field: string }) => f.field === "trace_id"))
      return route.fallback()
    return route.fulfill({
      status: 503,
      headers: { "Retry-After": "10" },
      json: { code: 3039, message: "List preparation in progress" },
    })
  })
  await page.goto(detailUrl)
  await expectOutline()
  await expect(pdf).toHaveText("PDF")
  expect(locatorReads).toEqual([locatorReads[0], locatorReads[0]])
  expect(spanReads).toHaveLength(2)

  // An exact keyword and a trace_id equality inspect the same body. An
  // over-limit read must not be repeated just to recover its locator.
  const exact = new URL(detailUrl)
  exact.searchParams.set("query_traceid", traceId.toUpperCase())
  exact.searchParams.set("trace_from", from)
  exact.searchParams.set("trace_to", to)
  await page.route("**/signoz/traces/list", (route) => {
    const params = route.request().postDataJSON()
    if (!params.keyword) return route.fallback()
    return route.fulfill({
      status: 413,
      json: {
        code: 3036,
        message: "Inspection limit exceeded",
        data: { reason: "content_inspection_limit" },
      },
    })
  })
  await page.goto(exact.href)
  await expectOutline()
  await expect(
    page.getByText(uiText(language, "traceLabels.listContentInspectionLimit"))
  ).toHaveCount(1)
  await drawer
    .locator('[data-testid="native-chain-span"][data-span-id="pdf-node"]')
    .click()
  await expect(pdf).toBeVisible()
  expect(locatorReads).toHaveLength(2)

  // A different window or ID can still supply the missing locator.
  for (const [key, value] of [
    ["from", "2026-10-15T22:00:00.000Z"],
    ["query_traceid", "123456789abcdef0123456789abcdef0"],
  ]) {
    const other = new URL(exact)
    other.searchParams.set(key, value)
    await page.goto(other.href)
    await expectOutline()
    await expect(pdf).toHaveText("PDF")
  }
  expect(locatorReads).toHaveLength(4)
  expect(fixture.unexpected).toEqual([])
})

test("large trace loads its complete outline and reads only the selected node", async ({
  page,
}, testInfo) => {
  const language = "en-US"
  const spaceId = "space-a"
  const traceId = trace.traceId
  const from = "2026-10-15T23:59:00.000Z"
  const to = "2026-10-16T00:01:00.000Z"
  const endpoint = `/api/v1/spaces/${spaceId}/signoz/trace/${traceId}`
  const outline: NativeTraceDetailResponse = {
    ...trace,
    view: "outline",
    meta: {
      complete: true,
      expectedSpanCount: 152,
      fullPreviewAvailable: false,
      from,
      to,
    },
    semantics: {
      ...trace.semantics!,
      userId: "outline-user",
      tags: ["latest-tag"],
      output: null,
      outputState: "cancelled",
    },
    spans: [
      {
        ...trace.spans[0],
        attributes: { "langfuse.trace.tags": ["previous-tag"] },
      },
      ...Array.from({ length: 151 }, (_, index) => ({
        ...trace.spans[4],
        span_id: `node-${index + 1}`,
        name: `Outline node ${index + 1}`,
        ...(index === 4 && {
          contentUnavailableReason: "span_payload_limit" as const,
        }),
        status:
          index === 2
            ? { code: "STATUS_CODE_ERROR", message: "Native fixture error" }
            : trace.spans[4].status,
        attributes:
          index === 0
            ? { ...trace.spans[2].attributes }
            : {
                "gen_ai.span.kind": "SPAN",
                ...(index === 3 && {
                  "langfuse.observation.level": "ERROR",
                  "langfuse.observation.status_message":
                    "Langfuse fixture error",
                }),
              },
      })),
    ],
  }
  const traceReads: URL[] = []
  const spanReads: URL[] = []
  const assertScope = (search: URLSearchParams) => {
    expect(search.get("agent_product")).toBe("Codex")
    expect(search.get("agent_uuid")).toBe("agent")
    expect(search.get("from")).toBe(from)
    expect(search.get("to")).toBe(to)
  }

  await prepare(page, language)
  const fixture = await mcpPage(page, { traceDetail: true, navigate: false })
  await page.route(
    (url) => url.pathname === `${endpoint}/detail`,
    (route) => {
      const url = new URL(route.request().url())
      traceReads.push(url)
      return route.fulfill({ json: { code: 0, data: outline } })
    }
  )
  await page.route(
    (url) => url.pathname.startsWith(`${endpoint}/span/`),
    (route) => {
      const url = new URL(route.request().url())
      spanReads.push(url)
      if (url.pathname === `${endpoint}/span/node-2/detail`) {
        return route.fulfill({
          status: 413,
          json: { code: 413, message: "Synthetic node exceeds loading limit" },
        })
      }
      if (url.pathname === `${endpoint}/span/node-6/detail`) {
        return route.fulfill({
          json: { code: 3036, message: "Synthetic node exceeds loading limit" },
        })
      }
      return route.fulfill({
        json: {
          code: 0,
          data: {
            ...outline.spans[1],
            attributes: {
              ...outline.spans[1].attributes,
              "output.value": url.searchParams.has("media_view")
                ? "Enhanced synthetic output"
                : "Original synthetic output",
            },
            usage: {
              cost: {
                total: "0.25",
                source: "reported",
                currency: "USD",
                pricingSource: "reported",
              },
            },
            costCoverage: {
              billableCalls: 1,
              knownCostCalls: 1,
              reportedCalls: 1,
              manualCalls: 0,
              aliasCalls: 0,
              catalogCalls: 0,
              referenceCalls: 0,
              subscriptionCalls: 0,
              listPriceEquivalentCalls: 0,
              unknownCalls: 0,
              knownSubtotal: "0.25",
              referenceSubtotal: null,
              listPriceEquivalentSubtotal: null,
              currency: "USD",
              unknownReasons: {},
              additive: true,
            },
          },
        },
      })
    }
  )
  const params = new URLSearchParams({
    spaceId,
    agent: "Codex",
    agent_uuid: "agent",
    traceId,
    trace_from: from,
    trace_to: to,
    content_types: "html",
  })
  await page.goto(`/trace?${params}`)

  const drawer = page.getByTestId("native-trace-detail")
  const tree = drawer.getByTestId("trace-tree-results")
  const node = (id: number) =>
    tree.locator(`[data-testid="native-chain-span"][data-span-id="node-${id}"]`)

  await expect(
    drawer.getByText(uiText(language, "traceLabels.outlineLoaded"))
  ).toBeVisible()
  await expect(
    drawer
      .getByTestId("trace-content-index")
      .getByText(uiText(language, "traceContent.indexPartial"))
  ).toBeVisible()
  const root = drawer.getByTestId("native-trace-root")
  // An older API may classify the absent output in the outline as cancelled.
  await expect(root).not.toContainText(
    uiText(language, "traceLabels.outputState")
  )
  await expect(root.locator("[data-trace-overview-output]")).toHaveCount(0)
  await expect(root.getByText("outline-user", { exact: true })).toBeVisible()
  await expect(root.getByText("latest-tag", { exact: true })).toBeVisible()
  await expect(root.getByText("previous-tag", { exact: true })).toHaveCount(0)
  await expect(tree.getByTestId("native-chain-span")).toHaveCount(152)
  await expect(node(151)).toHaveText(/Outline node 151/)
  const errorBadge = uiText(language, "traceLabels.error")
  await expect(node(3).getByText(errorBadge, { exact: true })).toBeVisible()
  await expect(node(4).getByText(errorBadge, { exact: true })).toBeVisible()
  await expect(node(1).getByText(errorBadge, { exact: true })).toHaveCount(0)
  expect(traceReads).toHaveLength(1)
  expect(traceReads[0].searchParams.get("allow_outline")).toBe("1")
  assertScope(traceReads[0].searchParams)
  expect(spanReads).toEqual([])

  const panel = drawer.getByTestId("native-span-detail")
  const limitMessage = uiText(language, "traceLabels.spanTooLarge")
  await expect(node(5)).toContainText(
    uiText(language, "traceLabels.spanContentLimit")
  )
  await node(5).click()
  await expect(panel).toContainText(limitMessage)
  await expect(panel).toContainText("node-5")
  await expect(panel.getByTestId("span-missing-content")).toHaveCount(0)
  await expect(tree.getByTestId("native-chain-span")).toHaveCount(152)
  expect(spanReads).toEqual([])
  await page.screenshot({
    path: testInfo.outputPath("oversized-span.png"),
    animations: "disabled",
  })

  await node(1).click()
  await expect(panel.getByTestId("trace-io-output")).toContainText(
    "Enhanced synthetic output"
  )
  await expect(panel.locator("[data-cost-summary]")).toContainText("0.25")
  expect(spanReads).toHaveLength(1)
  expect(spanReads[0].pathname).toBe(`${endpoint}/span/node-1/detail`)
  expect(spanReads[0].searchParams.get("lookup")).toBe("direct")
  assertScope(spanReads[0].searchParams)

  await drawer
    .getByRole("button", {
      name: uiText(language, "traceView.raw"),
      exact: true,
    })
    .click()
  await expect(panel.getByTestId("trace-io-output")).toContainText(
    "Original synthetic output"
  )
  expect(spanReads).toHaveLength(2)
  expect(spanReads[1].pathname).toBe(`${endpoint}/span/node-1/detail`)
  expect(traceReads).toHaveLength(1)

  await node(2).click()
  await expect(
    drawer.getByText(uiText(language, "traceLabels.spanTooLarge"))
  ).toBeVisible()
  await expect(tree.getByTestId("native-chain-span")).toHaveCount(152)
  expect(spanReads).toHaveLength(3)
  expect(spanReads[2].pathname).toBe(`${endpoint}/span/node-2/detail`)

  await node(6).click()
  await expect(panel).toContainText("node-6")
  await expect(panel).toContainText(limitMessage)
  await expect(tree.getByTestId("native-chain-span")).toHaveCount(152)
  expect(spanReads).toHaveLength(4)

  await node(1).click()
  await expect(panel.getByTestId("trace-io-output")).toContainText(
    "Original synthetic output"
  )
  expect(traceReads).toHaveLength(1)
  expect(fixture.unexpected).toEqual([])
})

const hermesOutlineCases = [
  { count: 2, outcome: "linked" },
  { count: 25, outcome: "linked" },
  { count: 25, outcome: "ambiguous" },
  { count: 25, outcome: "stale" },
] as const

for (const fixtureCase of hermesOutlineCases) {
  test(`a no-preview Hermes Skill with ${fixtureCase.count} same-parent candidates is ${fixtureCase.outcome}`, async ({
    page,
  }) => {
    await checkHermesSkillRelations(page, fixtureCase)
  })
}

async function checkHermesSkillRelations(
  page: Page,
  { count, outcome }: (typeof hermesOutlineCases)[number]
) {
  const language = "en-US"
  const spaceId = "space-a"
  const endpoint = `/api/v1/spaces/${spaceId}/signoz/trace/${trace.traceId}`
  const from = "2026-10-15T23:59:00.000Z"
  const to = "2026-10-16T00:01:00.000Z"
  const scope = { agent_product: "Hermes", agent_uuid: "agent", from, to }
  const filePath = "references/weather.md"
  const otherPath = "references/calendar.md"
  const fileBody = "Weather reference body from the selected span"
  const tool = {
    ...trace.spans[4],
    name: "skill_view",
    attributes: {
      "gen_ai.span.kind": "TOOL",
      "gen_ai.tool.call.name": "skill_view",
    },
  }
  const load = { ...tool, span_id: "weather-load" }
  const file = {
    ...tool,
    span_id: "weather-reference",
    source_row_revision: "test-weather-revision",
  }
  const otherFile = {
    ...tool,
    span_id: "calendar-reference",
    source_row_revision: "test-calendar-revision",
  }
  const extraCandidates = Array.from({ length: count - 2 }, (_, index) => ({
    ...tool,
    span_id: `extra-skill-${index + 1}`,
    source_row_revision: `test-extra-revision-${index + 1}`,
  }))
  const candidates = [file, otherFile, ...extraCandidates]
  const loadPath = `${endpoint}/span/${load.span_id}/detail`
  const selectedFilePath = `${endpoint}/span/${file.span_id}/detail`
  const nestedFile = {
    ...file,
    span_id: "nested-weather-reference",
    parent_span_id: trace.spans[4].span_id,
  }
  const spans = [
    trace.spans[0],
    load,
    ...candidates,
    ...(count === 2 ? [trace.spans[4], nestedFile] : []),
  ]
  const outline: NativeTraceDetailResponse = {
    traceId: trace.traceId,
    view: "outline",
    meta: {
      complete: true,
      expectedSpanCount: spans.length,
      fullPreviewAvailable: false,
      from,
      to,
    },
    spans,
  }
  const evidence = {
    "gen_ai.span.kind": "TOOL",
    "agentic.skill.invocation.source": "hermes_relay_skill_view",
    "gen_ai.tool.call.result": { status: "success" },
  }
  const fileMetadata = (owner: string, path: string) => ({
    ...evidence,
    "gen_ai.skill.name": owner,
    "gen_ai.skill.resource.name": path,
    "agentic.skill.file.action": "read",
  })
  const fileEvidence = fileMetadata("weather", filePath)
  const project = (span: OTelSpan, attributes: OTelSpan["attributes"]) => ({
    span_id: span.span_id,
    trace_id: span.trace_id,
    parent_span_id: span.parent_span_id,
    source_row_revision: span.source_row_revision,
    name: span.name,
    attributes,
  })
  const relations = [
    project(file, fileEvidence),
    project(otherFile, fileMetadata("calendar", otherPath)),
    ...extraCandidates.map((candidate, index) => {
      const last = index === extraCandidates.length - 1
      const relation = project(candidate, {
        ...evidence,
        "agentic.tool.type": "skill",
        "agentic.tool.name":
          last && outcome === "ambiguous" ? "weather" : candidate.span_id,
      })
      return last && outcome === "stale"
        ? { ...relation, source_row_revision: "updated-row-revision" }
        : relation
    }),
  ]
  const relationsById = new Map(relations.map((span) => [span.span_id, span]))
  const detailResponses = new Map<string, OTelSpan>([
    [
      loadPath,
      {
        ...load,
        attributes: {
          ...tool.attributes,
          ...evidence,
          "agentic.tool.type": "skill",
          "agentic.tool.name": "weather",
          "output.value": "Weather Skill instructions",
        },
      },
    ],
    [
      selectedFilePath,
      {
        ...file,
        attributes: {
          ...tool.attributes,
          ...fileEvidence,
          "input.value": JSON.stringify({
            name: "weather",
            file_path: `./${filePath}`,
          }),
          "output.value": fileBody,
        },
      },
    ],
  ])
  const fulfill = (route: Route, data: unknown) =>
    route.fulfill({ json: { code: 0, data } })
  const traceReads: URL[] = []
  const spanReads: URL[] = []
  const relationReads: {
    method: string
    query: Record<string, string>
    body: unknown
  }[] = []
  const releaseLastBatch = Promise.withResolvers<void>()
  const candidateIds = candidates.map((candidate) => candidate.span_id)
  const expectedBatches =
    count > 24
      ? [candidateIds.slice(0, 24), candidateIds.slice(24)]
      : [candidateIds]
  const call = {
    name: "weather",
    status: "ok",
    traceId: trace.traceId,
    spanId: load.span_id,
    agentProduct: scope.agent_product,
    sourceSystem: "signoz",
    durationMs: 100,
    timestamp: load.start_time_unix_nano,
  }
  const stats = {
    calls: 1,
    errors: 0,
    failedReads: 0,
    errorRate: 0,
    reportedStatusCalls: 1,
    unknownStatusCalls: 0,
    measuredCalls: 1,
    p50Ms: 100,
    p95Ms: 100,
    provenance: { inferred: 0, reported: 1 },
  }

  await prepare(page, language)
  const fixture = await mcpPage(page, { traceDetail: true, navigate: false })
  await page.route("**/labs/skill/observations?*", (route) => {
    const query = new URL(route.request().url()).searchParams
    if (query.has("history_versions")) {
      return fulfill(route, { calls: [], totalPages: 0 })
    }
    if (query.has("history_skill")) {
      return fulfill(route, {
        calls: [call],
        page: 1,
        limit: 5,
        total: 1,
        unfilteredTotal: 1,
        totalPages: 1,
        complete: true,
        spanCount: spans.length,
      })
    }
    return fulfill(route, {
      overview: { ...stats, skillCount: 1, scanned: 1 },
      skills: [
        {
          ...stats,
          name: call.name,
          totalMs: call.durationMs,
          lastSeen: call.timestamp,
          sourceAgents: [scope.agent_product],
          recentCalls: [call],
        },
      ],
      relations: [],
    })
  })
  await page.route(
    (url) => url.pathname === `/api/v2/spaces/${spaceId}/agents`,
    (route) =>
      fulfill(route, {
        agents: [
          {
            uuid: scope.agent_uuid,
            agent_product: scope.agent_product,
            agent_name: "Hermes",
            runtime_type: "agent-framework",
            category: "agent",
          },
        ],
        agent_types: [],
      })
  )
  await page.route(
    (url) => url.pathname === `${endpoint}/detail`,
    (route) => {
      traceReads.push(new URL(route.request().url()))
      return fulfill(route, outline)
    }
  )
  await page.route(
    (url) => url.pathname === `${endpoint}/spans/list`,
    async (route) => {
      const request = route.request()
      const body = request.postDataJSON() as { spanIds: string[] }
      relationReads.push({
        method: request.method(),
        query: Object.fromEntries(new URL(request.url()).searchParams),
        body,
      })
      if (relationReads.length === 2) await releaseLastBatch.promise
      return fulfill(route, {
        spans: body.spanIds.map((spanId) => relationsById.get(spanId)),
      })
    }
  )
  await page.route(
    (url) => url.pathname.startsWith(`${endpoint}/span/`),
    (route) => {
      const url = new URL(route.request().url())
      spanReads.push(url)
      const data = detailResponses.get(url.pathname)
      return data ? fulfill(route, data) : route.fulfill({ status: 404 })
    }
  )
  const params = new URLSearchParams({
    spaceId,
    agent: scope.agent_product,
    agent_uuid: scope.agent_uuid,
    from,
    to,
  })
  await page.goto(`/labs/skill?${params}`)
  await page
    .locator("article")
    .filter({
      has: page.getByRole("heading", { name: call.name, exact: true }),
    })
    .click()
  const skill = page.getByRole("dialog")
  await skill.getByRole("tab", { name: "Recent calls", exact: true }).click()
  const viewTrace = skill.getByRole("link", { name: "View trace", exact: true })
  await expect(viewTrace).toBeVisible()
  expect(traceReads).toEqual([])
  expect(spanReads).toEqual([])
  expect(relationReads).toEqual([])
  await viewTrace.click()

  const drawer = page.getByTestId("native-trace-detail")
  await expect(
    drawer.getByText(uiText(language, "traceLabels.outlineLoaded"))
  ).toBeAttached()
  const detail = drawer.getByTestId("native-span-detail")
  await expect(detail).toHaveAttribute("data-span-id", load.span_id)
  await expect(
    detail.getByText("Weather Skill instructions", { exact: true })
  ).toBeVisible()
  const reference = detail.getByRole("button", { name: filePath })
  await expect.poll(() => relationReads.length).toBe(expectedBatches.length)
  if (expectedBatches.length > 1) {
    const lastBatch = page.waitForResponse((response) => {
      const request = response.request()
      return (
        new URL(request.url()).pathname === `${endpoint}/spans/list` &&
        request.postDataJSON().spanIds.includes(candidateIds.at(-1))
      )
    })
    try {
      await expect(reference).toHaveCount(0)
    } finally {
      releaseLastBatch.resolve()
    }
    expect(await (await lastBatch).finished()).toBeNull()
  }
  expect(relationReads).toEqual(
    expectedBatches.map((spanIds) => ({
      method: "POST",
      query: { lookup: "direct", view: "skill_relations" },
      body: { ...scope, spanIds },
    }))
  )
  expect(spanReads.map((url) => url.pathname)).toEqual([loadPath])

  if (outcome === "linked") {
    await expect(reference).toBeVisible()
    await expect(reference).toContainText(
      uiText(language, "labs.skill.span.fileReadSucceeded")
    )
    await expect(detail.getByRole("button", { name: otherPath })).toHaveCount(0)
    await reference.click()
    await expect(detail).toHaveAttribute("data-span-id", file.span_id)
    await expect(detail.getByText(fileBody, { exact: true })).toBeVisible()
    expect(spanReads.map((url) => url.pathname)).toEqual([
      loadPath,
      selectedFilePath,
    ])
  } else {
    await expect(reference).toHaveCount(0)
  }
  for (const url of spanReads) {
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      ...scope,
      lookup: "direct",
    })
  }
  expect(traceReads).toHaveLength(1)
  expect(traceReads[0].searchParams.get("allow_outline")).toBe("1")
  expect(relationReads).toHaveLength(expectedBatches.length)
  expect(fixture.unexpected).toEqual([])
}

for (const recovery of [
  {
    label: "span-count mismatch",
    reason: "span_count_mismatch",
    message: "Fixture storage message",
    hint: "incompleteTraceNarrow",
    retry: false,
  },
  {
    label: "legacy span-count mismatch",
    reason: null,
    message:
      "Incomplete trace spans or storage row limit; narrow the time range",
    hint: "incompleteTraceNarrow",
    retry: false,
  },
  {
    label: "changed snapshot",
    reason: "snapshot_changed",
    message: "Fixture storage message",
    hint: "incompleteTraceChanged",
    retry: true,
  },
  {
    label: "invalid snapshot",
    reason: "invalid_snapshot",
    message: "Fixture storage message",
    hint: "incompleteTraceRetry",
    retry: true,
  },
]) {
  test(`incomplete trace offers recovery for ${recovery.label}`, async ({
    page,
  }) => {
    const language = "en-US"
    const endpoint = `/api/v1/spaces/space-a/signoz/trace/${trace.traceId}/detail`
    const reads: string[] = []
    await prepare(page, language)
    const fixture = await mcpPage(page, { traceDetail: true, navigate: false })
    await page.route(
      (url) => url.pathname === endpoint,
      (route) => {
        reads.push(route.request().url())
        if (reads.length === 1) {
          return route.fulfill({
            status: 400,
            json: {
              code: 3035,
              message: recovery.message,
              data: recovery.reason ? { reason: recovery.reason } : null,
            },
          })
        }
        return route.fulfill({ json: { code: 0, data: trace } })
      }
    )
    await page.goto(
      `/trace?spaceId=space-a&agent=Codex&traceId=${trace.traceId}`
    )

    const drawer = page.getByTestId("native-trace-detail")
    const tree = drawer.getByTestId("trace-tree-results")
    await expect(
      drawer.getByText(uiText(language, "traceLabels.incompleteTrace"))
    ).toBeVisible()
    await expect(
      drawer.getByText(uiText(language, `traceLabels.${recovery.hint}`))
    ).toBeVisible()
    await expect(drawer.getByText(recovery.message)).toHaveCount(0)
    await expect(tree).toHaveCount(0)
    expect(reads).toHaveLength(1)
    await drawer
      .getByRole("button", {
        name: uiText(
          language,
          recovery.retry ? "common.retry" : "common.close"
        ),
        exact: true,
      })
      .click()
    if (recovery.retry) {
      await expect(tree.getByTestId("native-chain-span")).toHaveCount(
        trace.spans.length
      )
      expect(reads).toEqual([reads[0], reads[0]])
    } else {
      await expect(drawer).toBeHidden()
      expect(reads).toHaveLength(1)
    }
    expect(fixture.unexpected).toEqual([])
  })
}

const versionedSpans = trace.spans.map((span) => ({
  ...span,
  source_row_revision: `fixture-revision-${span.span_id}`,
}))

const at = (seconds: number) =>
  new Date(Date.UTC(2026, 9, 16) + seconds * 1000).toISOString()

async function mockMismatchingTrace(
  page: Page,
  { mismatch, start, end }: { mismatch: string; start: string; end: string }
) {
  const language = "en-US"
  const endpoint = `/api/v1/spaces/space-a/signoz/trace/${trace.traceId}`
  const badRecord = Date.parse(mismatch)
  const spans = versionedSpans.map((span) => ({
    ...span,
    start_time_unix_nano: start,
    end_time_unix_nano: end,
  }))
  const detailReads: URL[] = []
  const previewReads: URL[] = []
  const spanReads: URL[] = []
  const listReads: { from: string; to: string }[] = []
  await prepare(page, language)
  const fixture = await mcpPage(page, { traceDetail: true, navigate: false })
  await page.route("**/signoz/traces/list", (route) => {
    const { from, to } = route.request().postDataJSON()
    listReads.push({ from, to })
    return route.fulfill({
      json: {
        code: 0,
        data: {
          data: [
            {
              trace_id: trace.traceId,
              name: "Trace with a mismatching record",
              start_time_unix_nano: start,
              end_time_unix_nano: end,
              span_count: trace.spans.length,
            },
          ],
          meta: { page: 1, limit: 20, totalItems: 1, totalPages: 1 },
        },
      },
    })
  })
  await page.route("**/signoz/traces/io", (route) =>
    route.fulfill({ json: { code: 0, data: { data: [] } } })
  )
  await page.route(
    (url) => url.pathname === `${endpoint}/detail`,
    (route) => {
      const url = new URL(route.request().url())
      if (url.searchParams.has("small_preview")) {
        previewReads.push(url)
        // Keep the outline available for the direct node read.
        return route.fulfill({
          status: 413,
          json: { code: 3036, message: "Fixture exceeds preview budget" },
        })
      }
      detailReads.push(url)
      const from = url.searchParams.get("from")!
      const to = url.searchParams.get("to")!
      if (Date.parse(from) <= badRecord && badRecord <= Date.parse(to)) {
        return route.fulfill({
          status: 400,
          json: {
            code: 3035,
            message: "Storage mismatch",
            data: { reason: "span_count_mismatch" },
          },
        })
      }
      return route.fulfill({
        json: {
          code: 0,
          data: {
            ...trace,
            view: "outline",
            spans,
            meta: {
              complete: true,
              fullPreviewAvailable: true,
              expectedSpanCount: trace.spans.length,
              from,
              to,
            },
          },
        },
      })
    }
  )
  await page.route(
    (url) => url.pathname.startsWith(`${endpoint}/span/`),
    (route) => {
      const url = new URL(route.request().url())
      spanReads.push(url)
      const span = spans.find(
        (s) => url.pathname === `${endpoint}/span/${s.span_id}/detail`
      )!
      return route.fulfill({
        json: {
          code: 0,
          data: {
            ...span,
            attributes: {
              ...span.attributes,
              "output.value": "Selected node inside the list window",
            },
          },
        },
      })
    }
  )

  const row = page
    .getByRole("row")
    .filter({ hasText: "Trace with a mismatching record" })
  const drawer = page.getByTestId("native-trace-detail")
  return {
    row,
    drawer,
    detailReads,
    previewReads,
    spanReads,
    listReads,
    fixture,
  }
}

test("narrowing the list excludes the later mismatch from the outline and selected node", async ({
  page,
}) => {
  const language = "en-US"
  const { row, drawer, detailReads, spanReads, listReads, fixture } =
    await mockMismatchingTrace(page, {
      mismatch: at(130),
      start: at(0),
      end: at(37.999),
    })
  const openFromList = async (
    start: number,
    end: number,
    viaPlugins = false
  ) => {
    const bounds = { from: at(start), to: at(end) }
    const search = new URLSearchParams({
      spaceId: "space-a",
      agent: "Codex",
      agent_uuid: "agent",
      ...bounds,
    })
    await page.goto(`/trace?${search}`)
    if (viaPlugins) {
      await page.route("**/spaces/space-a/settings", (route) =>
        route.fulfill({ json: { code: 0, data: { permissions: [] } } })
      )
      await page
        .getByRole("link", {
          name: uiText(language, "nav.plugins"),
          exact: true,
        })
        .click()
      await expect(page).toHaveURL((url) => url.pathname === "/plugins")
      await page
        .getByRole("link", { name: uiText(language, "nav.trace"), exact: true })
        .click()
      await expect(page).toHaveURL(
        (url) =>
          url.pathname === "/trace" &&
          !url.searchParams.has("from") &&
          !url.searchParams.has("to")
      )
    }
    await row.click()
    expect(listReads.at(-1)).toEqual(bounds)
  }
  const assertWindow = (url: URL, start: number, end: number) => {
    expect(url.searchParams.get("from")).toBe(at(start))
    expect(url.searchParams.get("to")).toBe(at(end))
  }
  for (const [start, end] of [
    [-900, 1000],
    [0, 152],
  ]) {
    await openFromList(start, end)
    await expect(
      drawer.getByText(uiText(language, "traceLabels.incompleteTraceNarrow"))
    ).toBeVisible()
    await drawer
      .getByRole("button", {
        name: uiText(language, "common.close"),
        exact: true,
      })
      .click()
    await expect(drawer).toBeHidden()
  }

  await openFromList(0, 38, true)
  await expect.poll(() => detailReads.length).toBe(3)
  assertWindow(detailReads[2], 0, 38)
  assertWindow(detailReads[1], 0, 152)
  assertWindow(detailReads[0], -600, 637.999)
  const tree = drawer.getByTestId("trace-tree-results")
  await expect(tree.getByTestId("native-chain-span")).toHaveCount(
    trace.spans.length
  )
  const search = new URL(page.url()).searchParams
  expect(search.get("trace_from")).toBe(at(0))
  expect(search.get("trace_to")).toBe(at(38))
  await tree.locator('[data-span-id="model"]').click()
  await expect(drawer.getByTestId("trace-io-output")).toContainText(
    "Selected node inside the list window"
  )
  expect(spanReads.at(-1)!.pathname).toMatch(/\/span\/model\/detail$/)
  for (const url of spanReads) {
    assertWindow(url, 0, 38)
    expect(url.searchParams.get("lookup")).toBe("direct")
    expect(url.searchParams.get("agent_product")).toBe("Codex")
    expect(url.searchParams.get("agent_uuid")).toBe("agent")
  }
  expect(detailReads).toHaveLength(3)
  expect(fixture.unexpected).toEqual([])
})

test("narrowing a rolling preset recovers the trace within the displayed list window", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date(at(15 * 60)))
  const {
    row,
    drawer,
    detailReads,
    previewReads,
    spanReads,
    listReads,
    fixture,
  } = await mockMismatchingTrace(page, {
    mismatch: at(9 * 60 + 10),
    start: at(10 * 60),
    end: at(11 * 60 + 32),
  })
  await page.goto(
    "/trace?spaceId=space-a&agent=Codex&agent_uuid=agent&range=15m"
  )
  await row.click()
  await expect(
    drawer.getByText(uiText("en-US", "traceLabels.incompleteTraceNarrow"))
  ).toBeVisible()
  await drawer
    .getByRole("button", { name: uiText("en-US", "common.close"), exact: true })
    .click()
  await expect(drawer).toBeHidden()

  await page
    .getByRole("button", {
      name: uiText("en-US", "timeFilter.presets.15m"),
      exact: true,
    })
    .click()
  await page
    .getByRole("button", {
      name: uiText("en-US", "timeFilter.presets.5m"),
      exact: true,
    })
    .click()
  const displayed = { from: at(10 * 60), to: at(15 * 60) }
  await expect.poll(() => listReads.at(-1)).toEqual(displayed)
  await row.click()
  await expect
    .poll(() => detailReads.at(-1)?.searchParams.get("from"))
    .toBe(displayed.from)
  await drawer.locator('[data-span-id="model"]').click()
  await expect(drawer.getByTestId("trace-io-output")).toContainText(
    "Selected node inside the list window"
  )
  expect(detailReads).toHaveLength(2)
  expect(previewReads).toHaveLength(1)
  expect(spanReads).toHaveLength(1)
  for (const url of [detailReads[1], ...previewReads, ...spanReads]) {
    expect(url.searchParams.get("from")).toBe(displayed.from)
    expect(url.searchParams.get("to")).toBe(displayed.to)
  }
  const search = new URL(page.url()).searchParams
  expect(search.get("range")).toBe("5m")
  expect(search.get("trace_from")).toBe(displayed.from)
  expect(search.get("trace_to")).toBe(displayed.to)
  expect(fixture.unexpected).toEqual([])
})

const previewWindow = {
  from: "2026-10-15T23:59:00.000Z",
  to: "2026-10-16T00:01:00.000Z",
}
const previewMeta = {
  complete: true,
  expectedSpanCount: trace.spans.length,
  ...previewWindow,
}
const fullPreview = (mode: string): NativeTraceDetailResponse => ({
  ...trace,
  view: "preview",
  meta: previewMeta,
  semantics: { ...trace.semantics!, output: `${mode} trace answer` },
  spans: versionedSpans
    .map((span) => ({
      ...span,
      attributes: {
        ...span.attributes,
        ...(span.span_id === "model" && {
          "gen_ai.input.messages": [
            { role: "user", content: `${mode} process question` },
          ],
        }),
        "output.value": `${mode} body of ${span.name}`,
      },
    }))
    .reverse(),
})

async function openSmallOutline(
  page: Page,
  fullPreviewAvailable: boolean,
  servePreview: (route: Route) => Promise<void>,
  limitedSpanId?: string
) {
  const language = "en-US"
  const endpoint = `/api/v1/spaces/space-a/signoz/trace/${trace.traceId}`
  const reads: URL[] = []
  const selectedReads: URL[] = []
  const meta: NonNullable<NativeTraceDetailResponse["meta"]> = {
    ...previewMeta,
    fullPreviewAvailable,
    canReadSensitiveContent: true,
  }
  const outline = {
    traceId: trace.traceId,
    view: "outline",
    meta,
    spans: versionedSpans.map(
      (span): OTelSpan => ({
        ...span,
        ...(span.span_id === limitedSpanId && {
          contentUnavailableReason: "span_payload_limit",
        }),
        attributes: {},
      })
    ),
  } satisfies NativeTraceDetailResponse
  const plainBody = {
    ...versionedSpans[4],
    attributes: { "output.value": "Direct node body" },
  }
  await prepare(page, language)
  const fixture = await mcpPage(page, { traceDetail: true, navigate: false })
  await page.route(
    (url) => url.pathname === `${endpoint}/detail`,
    (route) => {
      const url = new URL(route.request().url())
      reads.push(url)
      if (url.searchParams.has("allow_outline")) {
        return route.fulfill({ json: { code: 0, data: outline } })
      }
      return servePreview(route)
    }
  )
  await page.route(
    (url) => url.pathname === `${endpoint}/span/plain/detail`,
    (route) => {
      selectedReads.push(new URL(route.request().url()))
      return route.fulfill({ json: { code: 0, data: plainBody } })
    }
  )
  await page.route("**/signoz/traces/list", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          data: [
            {
              trace_id: trace.traceId,
              name: "Small trace row",
              start_time_unix_nano: trace.spans[0].start_time_unix_nano,
              end_time_unix_nano: trace.spans[0].end_time_unix_nano,
              ioPreview: {
                input: null,
                output: null,
                inputTruncated: false,
                outputTruncated: false,
                rootObservationId: "root",
                complete: true,
                version: "native-trace-preview-v2",
                inputSource: null,
                outputSource: null,
              },
            },
          ],
          meta: { page: 1, limit: 20, totalItems: 1, totalPages: 1 },
        },
      },
    })
  )
  const search = new URLSearchParams({
    spaceId: "space-a",
    agent: "Codex",
    agent_uuid: "agent",
    ...previewWindow,
    traceId: trace.traceId,
    trace_from: previewWindow.from,
    trace_to: previewWindow.to,
  })
  await page.goto(`/trace?${search}`)
  const drawer = page.getByTestId("native-trace-detail")
  const tree = drawer.getByTestId("trace-tree-results")
  await expect(tree.getByTestId("native-chain-span")).toHaveCount(
    trace.spans.length
  )
  return { drawer, tree, reads, selectedReads, fixture, outline, plainBody }
}

test("reopening a trace respects current permission, node limits and source revisions", async ({
  page,
}) => {
  const { drawer, tree, selectedReads, fixture, outline, plainBody } =
    await openSmallOutline(page, false, (route) => route.abort(), "root")
  const panel = drawer.getByTestId("native-span-detail")
  const plain = tree.locator('[data-span-id="plain"]')
  const node = outline.spans.find((span) => span.span_id === "plain")!
  const reopen = async () => {
    await page.keyboard.press("Escape")
    await expect(drawer).toBeHidden()
    await page.getByRole("row").filter({ hasText: "Small trace row" }).click()
    await plain.click()
  }
  await plain.click()
  await expect(panel).toContainText("Direct node body")
  await tree.locator('[data-span-id="root"]').click()
  await expect(panel).toContainText(uiText("en-US", "traceLabels.spanTooLarge"))
  await plain.click()
  await expect(panel).toContainText("Direct node body")
  expect(selectedReads).toHaveLength(1)

  node.contentUnavailableReason = "span_payload_limit"
  await reopen()
  await expect(panel).toContainText(uiText("en-US", "traceLabels.spanTooLarge"))
  await expect(panel).not.toContainText("Direct node body")
  expect(selectedReads).toHaveLength(1)

  delete node.contentUnavailableReason
  outline.meta.canReadSensitiveContent = false
  plainBody.attributes["output.value"] = "Filtered body"
  await reopen()
  await expect(panel).toContainText("Filtered body")
  await expect(panel).not.toContainText("Direct node body")
  expect(selectedReads).toHaveLength(2)

  node.source_row_revision = "new-revision"
  await reopen()
  await expect(
    drawer.getByText(uiText("en-US", "traceLabels.spanChanged"))
  ).toBeVisible()
  await expect(panel).toHaveCount(0)
  expect(selectedReads).toHaveLength(3)
  plainBody.source_row_revision = node.source_row_revision
  plainBody.attributes["output.value"] = "Updated filtered body"
  await reopen()
  await expect(panel).toContainText("Updated filtered body")
  expect(selectedReads).toHaveLength(4)
  expect(fixture.unexpected).toEqual([])
})

test("an oversized root prevents an unsafe full preview and keeps children available in all views", async ({
  page,
}) => {
  const { drawer, tree, reads, selectedReads, fixture } =
    await openSmallOutline(
      page,
      true,
      (route) => route.fulfill({ status: 413 }),
      "root"
    )
  const marker = uiText("en-US", "traceLabels.spanContentLimit")
  await tree.locator('[data-span-id="root"]').click()
  await expect(drawer.getByTestId("native-span-detail")).toContainText(
    uiText("en-US", "traceLabels.spanTooLarge")
  )
  for (const mode of ["graph", "timeline", "chain"]) {
    await drawer
      .getByRole("radio", {
        name: uiText("en-US", `traceLabels.${mode}`),
        exact: true,
      })
      .click()
    await expect(tree.getByText(marker, { exact: true })).toBeVisible()
  }
  await tree.locator('[data-span-id="plain"]').click()
  await expect(drawer.getByTestId("trace-io-output")).toContainText(
    "Direct node body"
  )
  expect(reads).toHaveLength(1)
  expect(selectedReads).toHaveLength(1)
  expect(fixture.unexpected).toEqual([])
})

test("a certified small trace keeps nodes usable while loading complete mode-specific content", async ({
  page,
}) => {
  const gate = Promise.withResolvers<void>()
  const { drawer, tree, reads, selectedReads, fixture } =
    await openSmallOutline(page, true, async (route) => {
      await gate.promise
      const mode = new URL(route.request().url()).searchParams.has("media_view")
        ? "Enhanced"
        : "Original"
      await route.fulfill({ json: { code: 0, data: fullPreview(mode) } })
    })
  await expect.poll(() => reads.length).toBe(2)
  const root = drawer.getByTestId("native-trace-root")
  await expect(root).not.toContainText("Enhanced trace answer")
  await tree.locator('[data-span-id="plain"]').click()
  await expect(drawer.getByTestId("trace-io-output")).toContainText(
    "Direct node body"
  )
  await drawer.locator("[data-return-trace]").click()
  gate.resolve()
  await expect(root).toContainText("Enhanced trace answer")
  await expect(root.locator("[data-trace-overview-output]")).toBeVisible()
  await expect(root).toContainText(uiText("en-US", "traceLabels.outputState"))
  await expect(
    drawer.getByText(uiText("en-US", "traceLabels.outlineLoaded"))
  ).toHaveCount(0)
  const search = drawer.getByPlaceholder(
    uiText("en-US", "nativeSpanSearch.placeholder")
  )
  await search.fill("gpt-6-sol")
  await expect(tree.locator('[data-span-id="plain"]')).toHaveCount(0)
  await expect(tree.locator('[data-span-id="model"]')).toBeVisible()
  await search.fill("")
  await drawer
    .getByRole("button", {
      name: uiText("en-US", "traceProcess.tab"),
      exact: true,
    })
    .click()
  await expect(drawer.locator("[data-trace-process]")).toContainText(
    "Enhanced process question"
  )
  await drawer
    .getByRole("button", {
      name: uiText("en-US", "traceLabels.preview"),
      exact: true,
    })
    .click()
  await tree.locator('[data-span-id="model"]').click()
  await expect(drawer.getByTestId("native-span-detail")).toContainText(
    "Enhanced body of chat-model"
  )
  await drawer.locator("[data-return-trace]").click()
  await drawer
    .getByRole("button", {
      name: uiText("en-US", "traceView.raw"),
      exact: true,
    })
    .click()
  await expect(root).toContainText("Original body of MCP decision workflow")
  await expect(root).not.toContainText("Original trace answer")
  await expect(root).not.toContainText("Enhanced trace answer")
  await drawer
    .getByRole("button", {
      name: uiText("en-US", "traceView.enhanced"),
      exact: true,
    })
    .click()
  await expect(root).toContainText("Enhanced trace answer")
  expect(reads).toHaveLength(3)
  expect(
    reads.map((url) => [
      url.searchParams.get("allow_outline"),
      url.searchParams.get("small_preview"),
      url.searchParams.get("media_view"),
    ])
  ).toEqual([
    ["1", null, "1"],
    [null, "1", "1"],
    [null, "1", null],
  ])
  expect(selectedReads).toHaveLength(1)
  for (const url of [...reads, ...selectedReads]) {
    expect(url.searchParams.get("from")).toBe(previewWindow.from)
    expect(url.searchParams.get("to")).toBe(previewWindow.to)
    expect(url.searchParams.get("agent_product")).toBe("Codex")
    expect(url.searchParams.get("agent_uuid")).toBe("agent")
  }
  expect(fixture.unexpected).toEqual([])
})

for (const outcome of [
  "too large",
  "grew",
  "replaced",
  "body updated",
  "missing revision",
  "capacity",
] as const) {
  test(`a small-count trace retains its outline when the preview cannot be used (${outcome})`, async ({
    page,
  }) => {
    const { drawer, tree, reads, fixture } = await openSmallOutline(
      page,
      outcome !== "too large",
      async (route) => {
        if (outcome === "capacity") {
          await route.fulfill({
            status: 413,
            json: { code: 3036, message: "Fixture exceeds preview budget" },
          })
          return
        }
        const full = fullPreview("Changed")
        if (outcome === "grew") {
          full.spans.push({ ...trace.spans[4], span_id: "later" })
          full.meta = { ...previewMeta, expectedSpanCount: full.spans.length }
        }
        if (outcome === "replaced")
          full.spans[0].start_time_unix_nano = "2026-10-16T00:00:02.500000001Z"
        if (outcome === "body updated")
          full.spans[0].source_row_revision =
            "fixture-revision-after-body-update"
        if (outcome === "missing revision")
          delete full.spans[0].source_row_revision
        await route.fulfill({ json: { code: 0, data: full } })
      }
    )
    await tree.locator('[data-span-id="plain"]').click()
    await expect(drawer.getByTestId("trace-io-output")).toContainText(
      "Direct node body"
    )
    await drawer.locator("[data-return-trace]").click()
    await expect(
      drawer.getByText(uiText("en-US", "traceLabels.outlineLoaded"))
    ).toBeVisible()
    await expect(drawer.getByTestId("native-trace-root")).not.toContainText(
      "Changed trace answer"
    )
    expect(reads).toHaveLength(outcome === "too large" ? 1 : 2)
    expect(fixture.unexpected).toEqual([])
  })
}

test("a denied background preview closes the protected outline", async ({
  page,
}) => {
  const gate = Promise.withResolvers<void>()
  const { drawer, reads } = await openSmallOutline(
    page,
    true,
    async (route) => {
      await gate.promise
      await route.fulfill({
        status: 403,
        contentType: "text/plain",
        body: "Access revoked",
      })
    }
  )
  await expect.poll(() => reads.length).toBe(2)
  await expect(drawer).toBeVisible()
  gate.resolve()
  await expect(drawer).toBeHidden()
  await expect(page).toHaveURL((url) => !url.searchParams.has("traceId"))
})

const denySpaceAccess = (route: Route) =>
  route.fulfill({
    status: 400,
    json: {
      code: 3002,
      message: "You don't have access to this space",
      data: null,
    },
  })

test("a pending node read cannot affect a reopened outline", async ({
  page,
}) => {
  const { drawer, tree, selectedReads, fixture } = await openSmallOutline(
    page,
    false,
    (route) => route.abort(),
    "root"
  )
  const path = "**/span/plain/detail*"
  const first = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.route(
    path,
    async (route) => {
      first.resolve()
      await release.promise
      await denySpaceAccess(route)
    },
    { times: 1 }
  )
  const plain = tree.locator('[data-span-id="plain"]')
  try {
    await plain.click()
    await first.promise
    await page.keyboard.press("Escape")
    await expect(drawer).toBeHidden()
    await page.getByRole("row").filter({ hasText: "Small trace row" }).click()
    await plain.click()
    const panel = drawer.getByTestId("native-span-detail")
    await expect(panel).toContainText("Direct node body")
    const late = page.waitForResponse(
      (response) =>
        response.url().includes("/span/plain/detail") &&
        response.status() === 400
    )
    release.resolve()
    await (await late).finished()
    await tree.locator('[data-span-id="root"]').click()
    await expect(panel).toContainText(
      uiText("en-US", "traceLabels.spanTooLarge")
    )
    await plain.click()
    await expect(panel).toContainText("Direct node body")
    expect(selectedReads).toHaveLength(1)
    expect(fixture.unexpected).toEqual([])
  } finally {
    release.resolve()
  }
})

for (const deniedRead of ["preview", "selected span"] as const) {
  test(`a denied Original ${deniedRead} evicts cached Enhanced content and closes the trace`, async ({
    page,
  }) => {
    const { drawer, tree, reads, selectedReads } = await openSmallOutline(
      page,
      deniedRead === "preview",
      (route) =>
        new URL(route.request().url()).searchParams.has("media_view")
          ? route.fulfill({ json: { code: 0, data: fullPreview("Enhanced") } })
          : denySpaceAccess(route)
    )
    if (deniedRead === "preview") {
      await expect(drawer.getByTestId("native-trace-root")).toContainText(
        "Enhanced trace answer"
      )
    } else {
      await tree.locator('[data-span-id="plain"]').click()
      await expect(drawer.getByTestId("trace-io-output")).toContainText(
        "Direct node body"
      )
      await page.route(
        (url) =>
          url.pathname.endsWith("/span/plain/detail") &&
          !url.searchParams.has("media_view"),
        denySpaceAccess
      )
    }
    await drawer
      .getByRole("button", {
        name: uiText("en-US", "traceView.raw"),
        exact: true,
      })
      .click()
    await expect(drawer).toBeHidden()
    await expect(page).toHaveURL((url) => !url.searchParams.has("traceId"))

    // Reopening the same trace and window must reauthorize the outline and node.
    const priorReads = reads.length
    await page.getByRole("row").filter({ hasText: "Small trace row" }).click()
    await expect
      .poll(
        () =>
          reads.filter((url) => url.searchParams.has("allow_outline")).length
      )
      .toBe(2)
    expect(reads[priorReads].searchParams.get("from")).toBe(previewWindow.from)
    expect(reads[priorReads].searchParams.get("to")).toBe(previewWindow.to)
    if (deniedRead === "selected span") {
      await drawer
        .getByRole("button", {
          name: uiText("en-US", "traceView.enhanced"),
          exact: true,
        })
        .click()
      await tree.locator('[data-span-id="plain"]').click()
      await expect(drawer.getByTestId("trace-io-output")).toContainText(
        "Direct node body"
      )
      expect(selectedReads).toHaveLength(2)
    } else {
      await expect(drawer).toBeHidden()
    }
  })
}

test("space access denied on the initial detail read closes the trace", async ({
  page,
}) => {
  await prepare(page, "en-US")
  await mcpPage(page, { traceDetail: true, navigate: false })
  const path = `/api/v1/spaces/space-a/signoz/trace/${trace.traceId}/detail`
  await page.route((url) => url.pathname === path, denySpaceAccess)
  const denial = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === path && response.status() === 400
  )
  await page.goto(
    `/trace?spaceId=space-a&agent=Codex&agent_uuid=agent&traceId=${trace.traceId}`
  )
  await denial
  await expect(page).toHaveURL((url) => !url.searchParams.has("traceId"))
  await expect(page.getByTestId("native-trace-detail")).toBeHidden()
})

async function downloadEnhancedTrace(
  page: Page,
  serveDownload: (route: Route) => Promise<void>
) {
  const result = await openSmallOutline(page, true, (route) =>
    new URL(route.request().url()).searchParams.has("small_preview")
      ? route.fulfill({ json: { code: 0, data: fullPreview("Enhanced") } })
      : serveDownload(route)
  )
  await expect(result.drawer.getByTestId("native-trace-root")).toContainText(
    "Enhanced trace answer"
  )
  await result.drawer
    .getByRole("button", { name: uiText("en-US", "traceDetail.downloadJson") })
    .click()
  return result
}

for (const status of [400, 200, 403]) {
  test(`denied Download JSON evicts the cached Enhanced trace (HTTP ${status})`, async ({
    page,
  }) => {
    const { drawer, reads } = await downloadEnhancedTrace(page, (route) =>
      status === 403
        ? route.fulfill({
            status,
            contentType: "text/plain",
            body: "Forbidden",
          })
        : route.fulfill({
            status,
            json: {
              code: 3002,
              message: "You don't have access to this space",
              data: null,
            },
          })
    )
    await expect(drawer).toBeHidden()
    await expect(page).toHaveURL((url) => !url.searchParams.has("traceId"))
    await page.getByRole("row").filter({ hasText: "Small trace row" }).click()
    await expect(drawer.getByTestId("native-trace-root")).toContainText(
      "Enhanced trace answer"
    )
    expect(
      reads.filter((url) => url.searchParams.has("allow_outline"))
    ).toHaveLength(2)
    expect(
      reads.filter((url) => url.searchParams.has("small_preview"))
    ).toHaveLength(2)
  })
}

test("a late denied download cannot close the reopened trace", async ({
  page,
}) => {
  const release = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const { drawer, reads } = await downloadEnhancedTrace(page, async (route) => {
    started.resolve()
    await release.promise
    await denySpaceAccess(route)
  })
  await started.promise
  await drawer
    .getByRole("button", { name: uiText("en-US", "common.close"), exact: true })
    .click()
  await expect(drawer).toBeHidden()
  await page.getByRole("row").filter({ hasText: "Small trace row" }).click()
  await expect(drawer.getByTestId("native-trace-root")).toContainText(
    "Enhanced trace answer"
  )
  const denied = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith(
        `/trace/${trace.traceId}/detail`
      ) && response.status() === 400
  )
  release.resolve()
  await (await denied).finished()
  await drawer.locator('[data-span-id="plain"]').click()
  await expect(drawer.getByTestId("native-span-detail")).toContainText(
    "Enhanced body of ordinary-tool"
  )
  // Reopening validates the source again before showing the complete preview.
  expect(
    reads.map((url) => [
      url.searchParams.get("allow_outline"),
      url.searchParams.get("small_preview"),
    ])
  ).toEqual([
    ["1", null],
    [null, "1"],
    [null, null], // The first visit's pending download.
    ["1", null],
    [null, "1"],
  ])
})
