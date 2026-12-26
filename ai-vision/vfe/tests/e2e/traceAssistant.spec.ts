import { expect, test, type Page } from "@playwright/test"
import {
  mcpPage,
  prepare,
  publicTrace,
  sharedTrace,
  trace,
  uiText,
} from "./traceLabs.fixtures"

// Run the real AVA browser engine. Only the platform APIs are fixtures.
const traceUrl =
  "/trace?spaceId=space-a&agent=Codex&from=2026-10-16T00:00:00Z&to=2026-10-16T01:00:00Z"

test("local analysis ranks the current page and opens the failing call in its trace", async ({
  page,
}, info) => {
  await prepare(page, "zh-CN")
  const fixture = await mcpPage(page, { traceDetail: true, navigate: false })
  const rows = [
    ["Quick lookup", "查找配置文件", "找到 2 个文件", 150, 334],
    ["Review changes", "检查本次变更", "发现 1 个问题", 3300, 3240],
    ["Run tests", "运行单元测试", "测试超时", 4500, 682],
    ["Plan edits", "制定修复计划", "列出 3 个步骤", 1200, 1250],
    ["Read logs", "查看运行日志", "读取最近 10 条", 400, 472],
    ["Summarize", "总结最近的提交", "共 3 次提交", 2250, 1930],
    ["Read files", "读取项目说明", "已读取 README", 650, 185],
    [
      "MCP decision workflow",
      trace.semantics!.input,
      trace.semantics!.output,
      6000,
      15,
    ],
  ].map(([name, input, output, elapsed, tokens], i) => {
    const start = Date.UTC(2026, 9, 16, 0, 7 - i)
    return {
      trace_id: i === 7 ? trace.traceId : "row-" + i,
      name,
      status_code: i === 2 ? 2 : 1,
      usage: { total: tokens },
      start_time_unix_nano: new Date(start).toISOString(),
      end_time_unix_nano: new Date(start + Number(elapsed)).toISOString(),
      ioPreview: {
        input,
        output,
        inputTruncated: false,
        outputTruncated: false,
        rootObservationId: "root",
        complete: true,
        version: "native-trace-preview-v2",
        inputSource: null,
        outputSource: null,
      },
    }
  })
  await page.route("**/signoz/traces/list", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          data: rows,
          meta: { page: 1, limit: 20, totalItems: rows.length, totalPages: 1 },
        },
      },
    })
  )
  await page.goto(traceUrl)
  await page.getByTestId("trace-assistant-open").click()
  const list = page.getByTestId("trace-assistant")
  await expect(list.getByTestId("ask-latency")).toBeVisible()
  expect((await list.boundingBox())?.height).toBeGreaterThan(780)
  await page.screenshot({
    path: info.outputPath("welcome.png"),
    animations: "disabled",
  })
  await list.getByTestId("ask-latency").click()
  const ranked = list.getByTestId("trace-evidence")
  await expect(ranked).toHaveText([
    /MCP decision workflow/,
    /Run tests/,
    /Review changes/,
    /Summarize/,
    /Plan edits/,
  ])
  await expect(list).toContainText("P95 为 6.00s")
  await page.screenshot({
    path: info.outputPath("list-latency.png"),
    animations: "disabled",
  })
  await ranked.first().click()
  const drawer = page.getByTestId("native-trace-detail")
  await expect(drawer).toHaveAttribute("data-guide-trace", trace.traceId)
  await drawer.getByTestId("trace-assistant-open").click()
  const detail = drawer.getByTestId("trace-assistant")
  await detail.getByTestId("ask-errors").click()
  const failed = detail.getByTestId("trace-evidence")
  await expect(failed).toContainText("github.search")
  await page.screenshot({
    path: info.outputPath("trace-failures.png"),
    animations: "disabled",
  })
  await failed.click()
  await expect(drawer).toHaveAttribute("data-guide-selected", "mcp")
  await expect(drawer.getByTestId("native-span-detail")).toBeVisible()
  await drawer.getByTestId("trace-assistant-open").click()
  await expect(failed).toBeVisible()
  await detail
    .getByRole("button", { name: uiText("zh-CN", "traceAssistant.clear") })
    .click()
  await expect(failed).toHaveCount(0)
  await detail.getByTestId("question-history-open").click()
  const archived = detail.getByTestId("question-run")
  await expect(archived).toHaveCount(2)
  await archived.first().locator("summary").click()
  await expect(archived.first()).toContainText(
    uiText("zh-CN", "traceAssistant.journal.archived")
  )
  await expect(
    archived.first().getByRole("button", { name: /github.search/ })
  ).toHaveCount(0)
  await detail.getByTestId("question-history-open").click()
  await detail.getByTestId("ask-sequence").click()
  await expect(detail.getByTestId("trace-evidence").nth(3)).toContainText(
    "+400ms"
  )
  await page.screenshot({
    path: info.outputPath("trajectory.png"),
    animations: "disabled",
  })
  expect(fixture.unexpected).toEqual([])
})

const connection = {
  uuid: "connection-a",
  space_uuid: "space-a",
  name: "Trace review",
  endpoint: "https://example.invalid/v1",
  model_name: "review-model",
  api_key_configured: true,
  status: "available",
}
async function mockModels(page: Page) {
  await page.route("**/spaces/space-a/diagnose/model-connections", (route) =>
    route.fulfill({
      json: { code: 0, data: { items: [connection], total: 1 } },
    })
  )
}

for (const single of [false, true]) {
  test(
    "verified token usage survives conflicting model prose, history and saving " +
      (single ? "for one call" : "for loaded records"),
    async ({ page }) => {
      await prepare(page, "en-US")
      await mcpPage(page, {
        traceDetail: true,
        navigate: false,
        spacePermissions: [
          "telemetry.trace.read",
          "model_connection.read",
          "diagnosis.execute",
        ],
      })
      await mockModels(page)
      const question = single
        ? "How many tokens did [3] use?"
        : "How many tokens were recorded?"
      const summary = single
        ? { scope: "call", ref: 3, tokens: 15 }
        : {
            scope: "loaded",
            total_rows: 5,
            measured_rows: 1,
            model_calls: 1,
            reported_model_calls: 1,
            missing_model_calls: 0,
            unknown_call_types: 2,
            subtotal_status: "available",
            reported_model_tokens: 15,
          }
      const conflict = "807 tokens. Only 1/3 reported usage [4]."
      const requests: { history: { question: string; answer: string }[] }[] = []
      await page.route("**/spaces/space-a/trace-assistant/ask", (route) => {
        requests.push(route.request().postDataJSON())
        const data =
          requests.length === 1
            ? { answer: conflict, supported: single, token_summary: summary }
            : { answer: "Follow-up analysis [3].", supported: true }
        return route.fulfill({ json: { code: 0, data } })
      })
      let saved: { answer: string; state: string } | undefined
      await page.route(
        "**/trace-assistant/agents/agent/signoz/runs",
        (route) => {
          if (route.request().method() === "POST")
            saved = route.request().postDataJSON()
          const item = {
            ...saved,
            uuid: "saved-1",
            created_at: new Date().toISOString(),
          }
          return route.fulfill({
            json: {
              code: 0,
              data:
                route.request().method() === "POST"
                  ? item
                  : { items: saved ? [item] : [], limit: 40 },
            },
          })
        }
      )
      await page.goto(traceUrl + "&traceId=" + trace.traceId)
      const detail = page.getByTestId("native-trace-detail")
      await detail.getByTestId("trace-assistant-open").click()
      const panel = detail.getByTestId("trace-assistant")
      await panel
        .getByTestId("trace-assistant-model")
        .selectOption(connection.uuid)
      const input = panel.locator("textarea")
      await input.fill(question)
      await input.press("Enter")
      const usage = panel.getByTestId("recorded-tokens")
      await expect(usage).toContainText("15 tokens")
      await expect(usage).toContainText("[3]")
      if (single) {
        await expect(usage).not.toContainText("1/5")
      } else {
        await expect(usage).toContainText("1/1")
        await expect(usage).toContainText("1/5")
        await expect(usage).toContainText("unknown")
      }
      await expect(panel).not.toContainText(conflict)
      await expect(panel.getByTestId("trace-evidence")).toHaveText([
        /chat-model/,
      ])
      const text = await usage.innerText()
      expect(text.match(/\[\d+\]/g)).toEqual(["[3]"])
      expect(text).not.toContain("chat-model")
      const history = panel.getByTestId("question-history-open")
      await history.click()
      const recent = panel.getByTestId("question-run").first()
      await recent.locator("summary").click()
      await expect(recent).toContainText(text)
      await recent.getByTestId("save-run").click()
      await expect(recent.getByTestId("save-preview")).toContainText(text)
      await recent.getByTestId("confirm-save-run").click()
      await expect.poll(() => saved?.answer).toBe(text)
      expect(saved?.state).toBe(single ? "answered" : "insufficient")
      await panel.getByTestId("saved-runs-tab").click()
      const item = panel.getByTestId("saved-run").first()
      await item.locator("summary").click()
      await expect(item).toContainText(text)
      await expect(item).not.toContainText(conflict)
      if (!single) await expect(item).toContainText("model explanation")
      await history.click()
      await input.fill("How long did that call take?")
      await input.press("Enter")
      await expect(panel).toContainText("Follow-up analysis")
      expect(requests[1].history).toEqual([{ question, answer: text }])
    }
  )
}

test("starters protect the draft and wait for explicit submission of excerpts", async ({
  page,
}) => {
  await prepare(page, "zh-CN")
  await mcpPage(page, {
    traceDetail: true,
    navigate: false,
    spacePermissions: [
      "telemetry.trace.read",
      "telemetry.trace.read_sensitive",
      "model_connection.read",
      "diagnosis.execute",
    ],
  })
  await mockModels(page)
  const requests: unknown[] = []
  await page.route("**/spaces/space-a/trace-assistant/ask", (route) => {
    requests.push(route.request().postDataJSON())
    return route.fulfill({
      json: { code: 0, data: { supported: true, answer: "github.search [4]" } },
    })
  })
  await page.goto(traceUrl + "&traceId=" + trace.traceId)
  const detail = page.getByTestId("native-trace-detail")
  await detail.getByTestId("trace-assistant-open").click()
  const panel = detail.getByTestId("trace-assistant")
  await panel.getByTestId("trace-assistant-model").selectOption(connection.uuid)
  const input = panel.locator("textarea")
  const preset = panel.getByTestId("ask-errors")
  const question = uiText("zh-CN", "traceAssistant.prompts.errors")
  await panel.getByTestId("more-questions").click()
  await expect(panel.getByTestId("ask-compare")).toBeVisible()
  await panel.getByTestId("more-questions").click()
  await expect(panel.getByTestId("ask-compare")).toBeHidden()
  await panel
    .getByRole("button", {
      name: uiText("zh-CN", "traceAssistant.compose.details"),
    })
    .click()
  await expect(
    page.getByText(uiText("zh-CN", "traceAssistant.compose.included"))
  ).toBeVisible()
  await page.keyboard.press("Escape")
  await panel.getByTestId("trace-excerpts").click()
  for (const field of ["input", "output"]) {
    await page
      .getByRole("checkbox", {
        name: uiText("zh-CN", "traceSearch.types." + field),
        exact: true,
      })
      .check()
  }
  await page.keyboard.press("Escape")
  await preset.click()
  await expect(input).toHaveValue(question)
  await input.fill("保留这个问题")
  await preset.click()
  await expect(page.getByRole("alertdialog")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(input).toHaveValue("保留这个问题")
  await expect(input).toBeFocused()
  await panel.getByTestId("remove-excerpt-output").click()
  await preset.click()
  await page.getByTestId("replace-draft").click()
  await expect(input).toHaveValue(question)
  await expect(input).toBeFocused()
  await expect(panel.getByTestId("remove-excerpt-input")).toBeVisible()
  expect(requests).toEqual([])
  await page.keyboard.press("Enter")
  await expect(panel.getByRole("log")).toContainText("github.search")
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({
    question,
    excerpts: { input: "Find the issue" },
  })
  expect(JSON.stringify(requests[0])).not.toContain("Verified answer")
  await expect(panel.getByTestId("remove-excerpt-input")).toHaveCount(0)
})

test("model follow-ups link citations and only share approved excerpts once", async ({
  page,
}, info) => {
  await prepare(page)
  await page.addInitScript(() => localStorage.setItem("theme", "dark"))
  const fixture = await mcpPage(page, {
    traceDetail: true,
    navigate: false,
    spacePermissions: [
      "telemetry.trace.read",
      "telemetry.trace.read_sensitive",
      "model_connection.read",
      "diagnosis.execute",
    ],
  })
  await mockModels(page)
  const requests: unknown[] = []
  const traceIds: string[] = []
  const question = "Which tool failed?"
  const answer = "The search tool failed [4]."
  await page.route("**/spaces/space-a/trace-assistant/ask", (route) => {
    const request = route.request()
    expect(request.method()).toBe("POST")
    expect(request.headers()["x-csrftoken"]).toBe("fixture-csrf")
    const headers = request.headers()
    traceIds.push(headers["x-ava-trace-id"])
    expect(headers["x-ava-trace-id"]).toMatch(/^[a-f0-9]{32}$/)
    expect(headers["x-ava-turn"]).toBe(String(traceIds.length))
    expect(headers["x-ava-source"]).toBe("signoz")
    expect(request.postData()).not.toContain(headers["x-ava-session-id"])
    requests.push(request.postDataJSON())
    return route.fulfill({
      json: {
        code: 0,
        data: {
          supported: true,
          answer: [
            answer,
            "It took 2 s [4].",
            "Trace input says Find the issue.",
            "Five calls are recorded.",
          ][requests.length - 1],
        },
      },
    })
  })
  await page.goto(`${traceUrl}&traceId=${trace.traceId}`)
  const drawer = page.getByTestId("native-trace-detail")
  await drawer.getByTestId("trace-assistant-open").click()
  const panel = drawer.getByTestId("trace-assistant")
  await panel.getByTestId("trace-assistant-model").selectOption(connection.uuid)
  const composer = panel.locator("textarea")
  await composer.fill(question)
  await composer.press("Enter")
  await expect(panel).toContainText("The search tool failed")
  expect(requests[0]).toMatchObject({
    question,
    connection_uuid: connection.uuid,
    scope: "spans",
    total_rows: 5,
    summary: { duration_p95_ms: 6000, error_count: 1, duration_count: 5 },
    rows: expect.arrayContaining([
      expect.objectContaining({
        ref: 4,
        parent_ref: 1,
        status: "error",
        duration_ms: 2000,
        name: "github.search",
      }),
    ]),
  })
  const followUp = "How long did it take?"
  await composer.fill(followUp)
  await composer.press("Enter")
  await expect(panel).toContainText("It took 2 s")
  expect(requests).toHaveLength(2)
  expect(requests[1]).toMatchObject({
    question: followUp,
    history: [{ question, answer }],
  })
  expect(JSON.stringify(requests)).not.toMatch(
    /labs-trace|Find the issue|Verified answer|Search repository issues|attributes|span_id|api_key|example\.invalid/
  )
  await page.screenshot({
    path: info.outputPath("followup-dark.png"),
    animations: "disabled",
  })
  await panel.getByTestId("trace-excerpts").click()
  await expect(page.getByText("Find the issue", { exact: true })).toBeVisible()
  await page
    .getByRole("checkbox", {
      name: uiText("en-US", "traceSearch.types.input"),
      exact: true,
    })
    .check()
  await composer.click()
  await expect(composer).toBeFocused()
  await expect(panel.getByTestId("remove-excerpt-input")).toBeVisible()
  await composer.fill("What did the user ask?")
  await composer.press("Enter")
  await expect(panel).toContainText("Trace input says Find the issue.")
  expect(requests[2]).toMatchObject({ excerpts: { input: "Find the issue" } })
  expect(JSON.stringify(requests[2])).not.toContain("Verified answer")
  await composer.fill("How many calls?")
  await composer.press("Enter")
  await expect(panel).toContainText("Five calls are recorded.")
  expect(JSON.stringify(requests[3])).not.toMatch(
    /excerpts|Find the issue|What did the user ask/
  )
  const reports = () =>
    fixture.writes.filter((w) => w.path.endsWith("/project/traces"))
  await expect.poll(() => reports().length).toBe(4)
  for (const id of traceIds) {
    expect(reports()).toContainEqual(
      expect.objectContaining({
        csrf: "fixture-csrf",
        method: "POST",
        body: expect.objectContaining({
          trace_id: id,
          mode: "model",
          sample_rows: 5,
          attached: id === traceIds[2],
        }),
      })
    )
  }
  expect(JSON.stringify(reports())).not.toMatch(
    /excerpts|Find the issue|What did the user ask|Which tool failed|The search tool failed|github\.search|review-model|connection-a|labs-trace/
  )
  const history = panel.getByTestId("question-history")
  await panel.getByTestId("question-history-open").click()
  await expect(history.getByTestId("question-run")).toHaveCount(4)
  await expect(history).toContainText(
    uiText("en-US", "traceAssistant.journal.private")
  )
  await expect(history).not.toContainText(
    /Find the issue|What did the user ask/
  )
  await expect(
    history.getByTestId("question-run").nth(1).getByTestId("save-run")
  ).toHaveCount(0)
  await expect(history.getByTestId("save-run")).toHaveCount(3)
  await history.getByTestId("question-run").first().locator("summary").click()
  await expect(history).toContainText("review-model")
  await page.screenshot({
    path: info.outputPath("question-history-dark.png"),
    animations: "disabled",
  })
  await panel.getByTestId("question-history-open").click()
  await panel.getByTestId("trace-evidence").last().click()
  await expect(drawer).toHaveAttribute("data-guide-selected", "mcp")
  expect(fixture.unexpected).toEqual([])
})

test("an unavailable model restores the question and allows a local retry without sharing text", async ({
  page,
}) => {
  await prepare(page)
  const fixture = await mcpPage(page, {
    traceDetail: true,
    navigate: false,
    spacePermissions: [
      "telemetry.trace.read",
      "model_connection.read",
      "diagnosis.execute",
    ],
  })
  await mockModels(page)
  let sent = 0
  await page.route("**/spaces/space-a/trace-assistant/ask", (route) => {
    sent++
    expect(route.request().postDataJSON()).not.toHaveProperty("excerpts")
    return route.fulfill({
      status: 502,
      json: { code: 5001, message: "private provider failure" },
    })
  })
  await page.goto(`${traceUrl}&traceId=${trace.traceId}`)
  const drawer = page.getByTestId("native-trace-detail")
  await drawer.getByTestId("trace-assistant-open").click()
  const panel = drawer.getByTestId("trace-assistant")
  const model = panel.getByTestId("trace-assistant-model")
  await model.selectOption(connection.uuid)
  await expect(panel.getByTestId("trace-excerpts")).toHaveCount(0)
  const question = "Which calls failed?"
  const composer = panel.locator("textarea")
  await composer.fill(question)
  await composer.press("Enter")
  await expect(panel.getByRole("alert")).toHaveText(
    uiText("en-US", "traceAssistant.modelFailure")
  )
  await expect(composer).toHaveValue(question)
  await model.selectOption("")
  await composer.press("Enter")
  await expect(panel.getByTestId("trace-evidence")).toContainText(
    "github.search"
  )
  expect(sent).toBe(1)
  const outcomes = () =>
    fixture.writes
      .filter((w) => w.path.endsWith("/project/traces"))
      .map((w) => w.body)
  await expect
    .poll(outcomes)
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: "failed", mode: "model", turn: 1 }),
        expect.objectContaining({ state: "answered", mode: "local", turn: 2 }),
      ])
    )
  expect(JSON.stringify(outcomes())).not.toContain("private provider failure")
  await panel.getByTestId("question-history-open").click()
  const history = panel.getByTestId("question-history")
  await history.getByRole("combobox").selectOption("failed")
  await expect(history.getByTestId("question-run")).toHaveCount(1)
  await expect(history).not.toContainText("private provider failure")
  await history.getByRole("button", { name: "Clear", exact: true }).click()
  await history
    .getByRole("button", {
      name: uiText("en-US", "traceAssistant.journal.confirm"),
    })
    .click()
  await expect(history.getByTestId("question-run")).toHaveCount(0)
  expect(fixture.unexpected).toEqual([])
})

test("stopping a masked question records one stopped run, discards late answers and clears on reload", async ({
  page,
}) => {
  await prepare(page)
  await page.addInitScript(() =>
    localStorage.setItem("trace-desensitized", "1")
  )
  const fixture = await mcpPage(page, {
    traceDetail: true,
    navigate: false,
    spacePermissions: [
      "telemetry.trace.read",
      "telemetry.trace.read_sensitive",
      "model_connection.read",
      "diagnosis.execute",
    ],
  })
  await mockModels(page)
  const path = "**/spaces/space-a/trace-assistant/ask"
  let finish!: () => void
  const release = new Promise<void>((resolve) => {
    finish = resolve
  })
  await page.route(path, async (route) => {
    await release
    await route.fulfill({
      json: { code: 0, data: { answer: "Late answer [1].", supported: true } },
    })
  })
  await page.goto(`${traceUrl}&traceId=${trace.traceId}`)
  const drawer = page.getByTestId("native-trace-detail")
  const panel = drawer.getByTestId("trace-assistant")
  const browse = panel.getByTestId("question-history-open")
  await drawer.getByTestId("trace-assistant-open").click()
  await panel.getByTestId("trace-assistant-model").selectOption(connection.uuid)
  await expect(panel.getByTestId("trace-excerpts")).toHaveCount(0)
  const sent = page.waitForRequest(path)
  await panel.getByTestId("ask-errors").click()
  await sent
  await panel
    .getByRole("button", { name: uiText("en-US", "traceAssistant.stop") })
    .click()
  finish()
  await browse.click()
  const runs = panel.getByTestId("question-run")
  await expect(runs).toHaveCount(1)
  await expect(runs).toContainText(
    uiText("en-US", "traceAssistant.journal.stopped")
  )
  await expect(panel).not.toContainText("Late answer")
  await page.reload()
  await drawer.getByTestId("trace-assistant-open").click()
  await browse.click()
  await expect(runs).toHaveCount(0)
  const reports = fixture.writes.filter((w) =>
    w.path.endsWith("/project/traces")
  )
  expect(reports).toHaveLength(1)
  expect(reports[0].body).toMatchObject({
    state: "stopped",
    steps: expect.arrayContaining([
      expect.objectContaining({ name: "model.request", state: "stopped" }),
    ]),
  })
  expect(fixture.unexpected).toEqual([])
})

test("telemetry downtime leaves local answers and citations usable", async ({
  page,
}) => {
  await prepare(page)
  const fixture = await mcpPage(page, {
    traceDetail: true,
    navigate: false,
    spacePermissions: ["telemetry.trace.read"],
  })
  await page.route("**/trace-assistant/project/traces", (route) =>
    route.fulfill({
      status: 401,
      json: { code: 4010, message: "Telemetry unavailable" },
    })
  )
  await page.goto(`${traceUrl}&traceId=${trace.traceId}`)
  const drawer = page.getByTestId("native-trace-detail")
  await drawer.getByTestId("trace-assistant-open").click()
  const panel = drawer.getByTestId("trace-assistant")
  await panel.getByTestId("ask-errors").click()
  await expect(panel).toContainText(uiText("en-US", "assistantTraces.missed"))
  await expect(panel.getByTestId("assistant-view-trace")).toHaveCount(0)
  await panel.getByTestId("trace-evidence").click()
  await expect(drawer).toHaveAttribute("data-guide-selected", "mcp")
  expect(fixture.unexpected).toEqual([])
})

async function langfusePage(page: Page) {
  const fixture = await mcpPage(page, { navigate: false })
  const observation = {
    id: "lookup",
    traceId: "lf-trace",
    name: "Lookup catalog",
    parentObservationId: null,
    type: "SPAN",
    startTime: "2026-10-16T00:00:00Z",
    endTime: "2026-10-16T00:00:02Z",
    latency: 2,
    level: "DEFAULT",
    input: "Query",
    output: "Result",
    metadata: {},
    model: null,
    usage: null,
    totalCost: null,
  }
  const item = {
    id: observation.traceId,
    name: "Browse catalog",
    timestamp: observation.startTime,
    latency: 2,
    tags: [],
    metadata: {},
    totalCost: null,
    totalTokens: 0,
    observations: [observation],
    scores: [],
  }
  await page.route("**/datasource-config", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: { traceSources: ["langfuse"], defaultSource: "langfuse" },
      },
    })
  )
  await page.route("**/spaces/space-a/lf/**", (route) => {
    const path = new URL(route.request().url()).pathname
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data } })
    if (path.endsWith("/traces/list"))
      return ok({
        data: [item],
        meta: { page: 1, limit: 20, totalItems: 1, totalPages: 1 },
      })
    if (path.endsWith("/traces/usage")) return ok({ data: [] })
    if (path.endsWith("/trace/lf-trace/detail")) return ok(item)
    if (path.endsWith("/trace/lf-trace/span/lookup/detail"))
      return ok(observation)
    return route.fallback()
  })
  return { fixture, observation }
}

test("Langfuse list evidence opens the trace and its recorded observation", async ({
  page,
}, info) => {
  await prepare(page, "ja-JP")
  await page.setViewportSize({ width: 390, height: 844 })
  const { fixture, observation } = await langfusePage(page)
  await page.goto(traceUrl)
  await page.getByTestId("trace-assistant-open").click()
  const panel = page.getByTestId("trace-assistant")
  await panel.getByTestId("ask-latency").click()
  await panel.getByTestId("trace-evidence").click()
  const drawer = page.getByRole("dialog", {
    name: uiText("ja-JP", "traceLabels.traceDetail"),
    exact: true,
  })
  await expect(drawer.getByTestId("langfuse-trace-header")).toBeVisible()
  await expect(
    drawer.getByRole("button", {
      name: uiText("ja-JP", "common.close"),
      exact: true,
    })
  ).toHaveCount(1)
  await drawer.getByTestId("trace-assistant-open").click()
  const detail = drawer.getByTestId("trace-assistant")
  await detail.getByTestId("ask-sequence").click()
  await expect(detail.getByTestId("trace-evidence")).toBeInViewport({
    ratio: 0.99,
  })
  await expect(detail.locator("textarea")).toBeInViewport({ ratio: 0.99 })
  await page.screenshot({
    path: info.outputPath("langfuse-mobile.png"),
    animations: "disabled",
  })
  await detail.getByTestId("trace-evidence").click()
  await expect(
    drawer.getByRole("heading", { name: observation.name, exact: true })
  ).toBeVisible()
  expect(fixture.unexpected).toEqual([])
})

test("one Escape returns to the assistant while a Langfuse citation is loading", async ({
  page,
}) => {
  await prepare(page)
  await langfusePage(page)
  const detail = Promise.withResolvers<void>()
  await page.route("**/lf/trace/lf-trace/detail*", async (route) => {
    await detail.promise
    await route.fallback()
  })
  await page.goto(traceUrl)
  await page.getByTestId("trace-assistant-open").click()
  const panel = page.getByTestId("trace-assistant")
  await panel.getByTestId("ask-latency").click()
  const evidence = panel.getByTestId("trace-evidence")
  const drawer = page.getByRole("dialog", {
    name: uiText("en-US", "traceLabels.traceDetail"),
    exact: true,
  })
  try {
    await evidence.click()
    await expect(
      drawer.getByRole("button", {
        name: uiText("en-US", "common.close"),
      })
    ).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(drawer).toBeHidden()
    await expect(page).not.toHaveURL(/[?&]traceId=/)
    await expect(evidence).toBeInViewport()
  } finally {
    detail.resolve()
  }
})

test.describe("Langfuse touch navigation", () => {
  test.use({ hasTouch: true, viewport: { width: 960, height: 768 } })

  test("a pending Langfuse session can be dismissed with touch", async ({
    page,
  }, info) => {
    await prepare(page)
    const { fixture } = await langfusePage(page)
    const pending = Promise.withResolvers<void>()
    await page.route("**/lf/sessions/list", (route) =>
      route.fulfill({
        json: {
          code: 0,
          data: {
            data: [],
            meta: { page: 1, limit: 20, totalItems: 0, totalPages: 0 },
          },
        },
      })
    )
    await page.route("**/lf/session/review-changes/detail*", async (route) => {
      await pending.promise
      await route.fulfill({
        json: { code: 0, data: { id: "review-changes", traces: [] } },
      })
    })
    const request = page.waitForRequest("**/lf/session/review-changes/detail*")
    await page.goto(`${traceUrl}&view=session&sessionId=review-changes`)
    await request
    const drawer = page.getByRole("dialog", {
      name: uiText("en-US", "traceLabels.sessionDetail"),
      exact: true,
    })
    const close = drawer.getByRole("button", {
      name: uiText("en-US", "common.close"),
      exact: true,
    })
    try {
      await expect(drawer).toContainText(
        uiText("en-US", "traceLabels.loadingSession")
      )
      await expect(close).toBeInViewport({ ratio: 1 })
      await drawer.screenshot({
        path: info.outputPath("pending-session.png"),
        animations: "disabled",
      })
      await close.tap()
      await expect(drawer).toBeHidden()
      await expect(page).not.toHaveURL(/[?&]sessionId=/)
    } finally {
      pending.resolve()
    }
    expect(fixture.unexpected).toEqual([])
  })

  test("closing a 3019 detail returns to the assistant without refetching", async ({
    page,
  }, info) => {
    await prepare(page, "zh-CN")
    const { fixture } = await langfusePage(page)
    let reads = 0
    const detail = Promise.withResolvers<void>()
    await page.route("**/lf/trace/lf-trace/detail*", async (route) => {
      reads++
      await detail.promise
      await route.fulfill({ json: { code: 3019, message: "Trace not found" } })
    })
    await page.goto(traceUrl)
    await page.getByTestId("trace-assistant-open").tap()
    const panel = page.getByTestId("trace-assistant")
    await panel.getByTestId("ask-latency").tap()
    const evidence = panel.getByTestId("trace-evidence")
    await evidence.tap()
    const drawer = page.getByRole("dialog", {
      name: uiText("zh-CN", "traceLabels.traceDetail"),
      exact: true,
    })
    const close = drawer.getByRole("button", {
      name: uiText("zh-CN", "common.close"),
      exact: true,
    })
    await expect(drawer).toBeVisible()
    await expect.soft(close).toBeInViewport({ ratio: 1, timeout: 1500 })
    detail.resolve()
    await expect(drawer).toContainText(
      uiText("zh-CN", "traceLabels.traceNotFound")
    )
    await page.screenshot({
      path: info.outputPath("langfuse-3019.png"),
      animations: "disabled",
    })
    await expect(close).toBeInViewport({ ratio: 1, timeout: 1500 })
    await close.tap()
    await expect(drawer).toBeHidden()
    await expect(page).not.toHaveURL(/[?&]traceId=/)
    await expect(panel.getByRole("log")).toContainText(
      uiText("zh-CN", "traceAssistant.prompts.latency")
    )
    await expect(evidence).toBeInViewport()
    expect(reads).toBe(1)
    expect(fixture.unexpected).toEqual([])
  })
})

test("empty results have no analysis and unsupported questions stay local on mobile", async ({
  page,
}) => {
  await prepare(page)
  await page.setViewportSize({ width: 390, height: 844 })
  const fixture = await mcpPage(page, { traceDetail: true, navigate: false })
  await page.goto(traceUrl)
  await page.getByTestId("trace-assistant-open").click()
  const list = page.getByTestId("trace-assistant")
  await expect(list.locator("textarea")).toBeDisabled()
  await expect(list.getByTestId("ask-latency")).toHaveCount(0)
  await page.goto(`${traceUrl}&traceId=${trace.traceId}`)
  const drawer = page.getByTestId("native-trace-detail")
  await drawer.getByTestId("trace-assistant-open").click()
  const panel = drawer.getByTestId("trace-assistant")
  await expect(panel.getByTestId("trace-assistant-model")).toHaveCount(0)
  await expect(panel.locator("textarea")).toBeInViewport({ ratio: 0.99 })
  await panel.locator("textarea").fill("Explain the root cause")
  await panel.locator("textarea").press("Enter")
  await expect(panel).toContainText(
    uiText("en-US", "traceAssistant.unsupported")
  )
  await expect(panel.getByTestId("trace-evidence")).toHaveCount(0)
  expect(fixture.unexpected).toEqual([])
})

for (const source of ["signed", "shared"] as const) {
  test(`${source} trace cannot start a private assistant session`, async ({
    page,
  }) => {
    await prepare(page)
    const unexpected =
      source === "signed"
        ? await publicTrace(page)
        : await sharedTrace(page, "trace")
    await expect(
      page.getByText("MCP decision workflow", { exact: true }).first()
    ).toBeVisible()
    await expect(page.getByTestId("trace-assistant-open")).toHaveCount(0)
    expect(unexpected).toEqual([])
  })
}

test("equivalent cost questions stay local and consume pending excerpt consent", async ({
  page,
}) => {
  await prepare(page)
  await mcpPage(page, {
    traceDetail: true,
    navigate: false,
    spacePermissions: [
      "telemetry.trace.read",
      "telemetry.trace.read_sensitive",
      "model_connection.read",
      "diagnosis.execute",
    ],
  })
  await mockModels(page)
  const requests: unknown[] = []
  await page.route("**/spaces/space-a/trace-assistant/ask", (route) => {
    requests.push(route.request().postDataJSON())
    return route.fulfill({
      json: {
        code: 0,
        data: { supported: true, answer: "Duration verified [4]." },
      },
    })
  })
  await page.goto(traceUrl + "&traceId=" + trace.traceId)
  const detail = page.getByTestId("native-trace-detail")
  await detail.getByTestId("trace-assistant-open").click()
  const panel = detail.getByTestId("trace-assistant")
  await panel.getByTestId("trace-assistant-model").selectOption(connection.uuid)
  const composer = panel.locator("textarea")
  for (const question of [
    "What was the total bill for this trace?",
    "这条 Trace 总共花了多少？",
    "How much did we spend on this trace?",
    "How much have we spent in the last 24 hours?",
    "What was our total spending on input tokens?",
    "How much do we spend per million output tokens?",
    "这条 Trace 花了多少美元？",
    "过去 24 小时的输入 Token 花费是多少？",
    "这次调用用了 100 个输入 Token，花了多少钱？",
    "这次调用花了多少个输入 Token，收费多少？",
    "这次调用花了多少个输入 Token，金额是多少？",
    "这次调用花了几个小时？实际付款是多少？",
    "这次调用花了几个小时？账户余额扣了多少？",
    "这次调用花了多少个输入 Token？实际付款是多少？",
    "这次调用花了几千个 Token，是否收费？",
    "这条 Trace 花费了 2 个小时，总花费是多少？",
    "このトレースはいくらですか？",
    "過去24時間の入力トークンの料金はいくらですか？",
  ]) {
    await panel.getByTestId("trace-excerpts").click()
    await page
      .getByRole("checkbox", {
        name: uiText("en-US", "traceSearch.types.input"),
        exact: true,
      })
      .check()
    await composer.click()
    await composer.fill(question)
    await composer.press("Enter")
    await expect(panel, question).toContainText(
      uiText("en-US", "traceAssistant.cost.unsupported")
    )
    await expect(panel.getByTestId("trace-excerpts")).toHaveText(
      uiText("en-US", "traceAssistant.attach")
    )
  }
  expect(requests).toEqual([])
  const measurements = [
    "How much time did we spend on this trace?",
    "How many seconds were spent waiting for the model?",
    "How many input tokens did we spend in the last hour?",
    "Which call spent the most tokens?",
    "这次调用花费了多少时间？",
    "这次调用花了多少毫秒？",
    "这次调用花费了多少输入 Token？",
    "这次调用花费了多少个输入 Token？",
    "这次调用花了多少个输入 Token？",
    "这次调用花了多少个 Token？",
    "这次调用花了几个小时？",
    "这次调用花费了两个小时吗？",
    "这次调用花了几千个 Token？",
    "调用收费接口花费了两个多小时吗？",
    "この呼び出しに何秒かかりましたか？",
  ]
  for (const [index, question] of measurements.entries()) {
    await composer.fill(question)
    await composer.press("Enter")
    await expect(panel.getByText("Duration verified"), question).toHaveCount(
      index + 1
    )
    expect(requests[index]).toMatchObject({ question })
    expect(requests[index]).not.toHaveProperty("excerpts")
  }
  expect(requests).toHaveLength(measurements.length)
})
