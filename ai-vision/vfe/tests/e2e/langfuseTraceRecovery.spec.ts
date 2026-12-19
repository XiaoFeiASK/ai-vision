import { expect, test, type Page } from "@playwright/test"

import { mcpPage, prepare, uiText } from "./traceLabs.fixtures"

const traceUrl =
  "/trace?spaceId=space-a&agent=Codex&agent_uuid=agent&from=2026-10-16T00%3A00%3A00Z&to=2026-10-16T01%3A00%3A00Z"

const observation = {
  id: "retry-observation",
  traceId: "retry-trace",
  parentObservationId: null,
  name: "Checkout lookup",
  type: "GENERATION",
  startTime: "2026-10-16T00:05:00Z",
  endTime: "2026-10-16T00:05:01Z",
  latency: 1,
  level: "DEFAULT",
  input: "Where is my order?",
  output: "Order shipped",
  metadata: {},
  model: "support-model",
  usage: { input: 12, output: 4, total: 16 },
  totalCost: 0.001,
}

const detail = {
  id: "retry-trace",
  name: "Retryable checkout",
  timestamp: observation.startTime,
  userId: "user-fixture",
  sessionId: "session-fixture",
  environment: "test",
  release: null,
  version: null,
  tags: ["fixture"],
  metadata: {},
  input: "Where is my order?",
  output: "Order shipped",
  latency: 1,
  totalCost: 0.001,
  observations: [observation],
  scores: [],
  htmlPath: "",
}

const listRow = {
  id: detail.id,
  name: detail.name,
  timestamp: detail.timestamp,
  userId: detail.userId,
  sessionId: detail.sessionId,
  environment: detail.environment,
  release: detail.release,
  version: detail.version,
  tags: detail.tags,
  metadata: detail.metadata,
  input: detail.input,
  output: detail.output,
  latency: detail.latency,
  inputTokens: observation.usage.input,
  outputTokens: observation.usage.output,
  totalTokens: observation.usage.total,
  totalCost: detail.totalCost,
  observationCount: 1,
  observations: [observation],
  scores: [],
  htmlPath: "",
}

type DetailHandler = Parameters<Page["route"]>[1]

async function prepareTrace(page: Page, detailHandler: DetailHandler) {
  await prepare(page, "en-US")
  const fixture = await mcpPage(page, { navigate: false })
  await page.route("**/datasource-config", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: { traceSources: ["langfuse"], defaultSource: "langfuse" },
      },
    })
  )
  await page.route("**/spaces/space-a/lf/traces/list", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          data: [listRow],
          facets: { env: [], scene: [], username: [], tags: [] },
          meta: {
            page: 1,
            limit: 20,
            totalItems: 1,
            totalPages: 1,
            hasNext: false,
            complete: true,
            environmentFacetsComplete: true,
          },
        },
      },
    })
  )
  await page.route("**/spaces/space-a/lf/traces/io*", (route) =>
    route.fulfill({ json: { code: 0, data: { data: [] } } })
  )
  await page.route("**/spaces/space-a/lf/traces/usage", (route) =>
    route.fulfill({ json: { code: 0, data: { data: [] } } })
  )
  await page.route(
    "**/spaces/space-a/lf/trace/retry-trace/detail*",
    detailHandler
  )
  return fixture
}

test("Langfuse Trace presents transient failure context and retries in place", async ({
  page,
}, info) => {
  let detailReads = 0
  const fixture = await prepareTrace(page, (route) => {
    detailReads += 1
    if (detailReads === 1) {
      return route.fulfill({
        status: 503,
        headers: { "Retry-After": "2" },
        json: {
          code: 3037,
          message: "Langfuse is temporarily unavailable",
        },
      })
    }
    return route.fulfill({ json: { code: 0, data: detail } })
  })

  await page.goto(traceUrl)
  await page.getByRole("row").filter({ hasText: detail.name }).click()

  const dialog = page.getByRole("dialog", {
    name: uiText("en-US", "traceLabels.traceDetail"),
    exact: true,
  })
  const alert = dialog.getByTestId("langfuse-trace-error")
  await expect(dialog).toBeVisible()
  await expect(page).toHaveURL(/traceId=retry-trace/)
  await expect(alert).toContainText(
    uiText("en-US", "traceLabels.traceLoadFailed")
  )
  await expect(alert).toContainText(
    uiText("en-US", "traceLabels.traceLoadRetryWaitHelp")
  )
  await expect(alert).not.toContainText(
    uiText("en-US", "traceLabels.traceLoadRetryHelp")
  )
  await expect(alert).toContainText(
    uiText("en-US", "traceLabels.retryAfterSeconds").replace("{{seconds}}", "2")
  )
  await expect(alert).toContainText(
    `${uiText("en-US", "traceLabels.traceIdLabel")}: retry-trace`
  )
  await expect(alert).toContainText("HTTP 503")
  await expect(alert).toContainText(
    uiText("en-US", "traceLabels.errorCode").replace("{{code}}", "3037")
  )
  await expect(alert).toContainText("Langfuse is temporarily unavailable")

  const retry = dialog.getByRole("button", {
    name: uiText("en-US", "common.retry"),
    exact: true,
  })
  const close = dialog.getByRole("button", {
    name: uiText("en-US", "common.close"),
    exact: true,
  })
  await expect(retry).toBeVisible()
  await expect(close.first()).toBeVisible()
  await page.screenshot({
    path: info.outputPath("langfuse-trace-503.png"),
    animations: "disabled",
  })

  await retry.click()
  await expect.poll(() => detailReads).toBe(2)
  await expect(dialog.getByTestId("langfuse-trace-header")).toBeVisible()
  await expect(dialog.getByText(detail.name, { exact: true })).toBeVisible()
  await expect(alert).toHaveCount(0)
  await expect(page).toHaveURL(/traceId=retry-trace/)
  await page.screenshot({
    path: info.outputPath("langfuse-trace-retried.png"),
    animations: "disabled",
  })

  await close.first().click()
  await expect(dialog).toBeHidden()
  await expect(page).not.toHaveURL(/[?&]traceId=/)
  expect(fixture.unexpected).toEqual([])
})

test("Langfuse Trace keeps a definitive not-found response distinct from retryable failures", async ({
  page,
}, info) => {
  let detailReads = 0
  const fixture = await prepareTrace(page, (route) => {
    detailReads += 1
    return route.fulfill({
      json: { code: 3019, message: "Trace not found" },
    })
  })

  await page.goto(traceUrl)
  await page.getByRole("row").filter({ hasText: detail.name }).click()
  const dialog = page.getByRole("dialog", {
    name: uiText("en-US", "traceLabels.traceDetail"),
    exact: true,
  })
  const alert = dialog.getByTestId("langfuse-trace-error")
  await expect(alert).toContainText(
    uiText("en-US", "traceLabels.traceNotFound")
  )
  await expect(alert).toContainText(
    uiText("en-US", "traceLabels.traceOutOfRange")
  )
  await expect(alert).toContainText(
    uiText("en-US", "traceLabels.errorCode").replace("{{code}}", "3019")
  )
  await expect(alert).toContainText("Trace not found")
  await expect(
    dialog.getByRole("button", {
      name: uiText("en-US", "common.retry"),
      exact: true,
    })
  ).toHaveCount(0)
  await expect(
    dialog
      .getByRole("button", {
        name: uiText("en-US", "common.close"),
        exact: true,
      })
      .first()
  ).toBeVisible()
  await page.screenshot({
    path: info.outputPath("langfuse-trace-3019.png"),
    animations: "disabled",
  })

  await dialog
    .getByRole("button", {
      name: uiText("en-US", "common.close"),
      exact: true,
    })
    .click()
  await expect(dialog).toBeHidden()
  expect(detailReads).toBe(1)
  expect(fixture.unexpected).toEqual([])
})

test("Langfuse Trace explains non-retryable capacity failures without offering Retry", async ({
  page,
}) => {
  let detailReads = 0
  const fixture = await prepareTrace(page, (route) => {
    detailReads += 1
    return route.fulfill({
      status: 413,
      json: {
        code: 3036,
        message: "Trace content scan exceeded capacity; narrow the time range",
      },
    })
  })

  await page.goto(traceUrl)
  await page.getByRole("row").filter({ hasText: detail.name }).click()
  const dialog = page.getByRole("dialog", {
    name: uiText("en-US", "traceLabels.traceDetail"),
    exact: true,
  })
  const alert = dialog.getByTestId("langfuse-trace-error")
  await expect(alert).toContainText(
    uiText("en-US", "traceLabels.traceLoadFailed")
  )
  await expect(alert).toContainText(
    uiText("en-US", "traceLabels.traceLoadNoRetryHelp")
  )
  await expect(alert).toContainText("HTTP 413")
  await expect(alert).toContainText(
    uiText("en-US", "traceLabels.errorCode").replace("{{code}}", "3036")
  )
  await expect(alert).toContainText(
    "Trace content scan exceeded capacity; narrow the time range"
  )
  await expect(
    dialog.getByRole("button", {
      name: uiText("en-US", "common.retry"),
      exact: true,
    })
  ).toHaveCount(0)
  await expect(
    dialog
      .getByRole("button", {
        name: uiText("en-US", "common.close"),
        exact: true,
      })
      .first()
  ).toBeVisible()
  expect(detailReads).toBe(1)
  expect(fixture.unexpected).toEqual([])
})

test("Langfuse Trace offers an in-place retry after a network failure", async ({
  page,
}) => {
  let detailReads = 0
  const fixture = await prepareTrace(page, (route) => {
    detailReads += 1
    if (detailReads === 1) return route.abort("failed")
    return route.fulfill({ json: { code: 0, data: detail } })
  })

  await page.goto(traceUrl)
  await page.getByRole("row").filter({ hasText: detail.name }).click()
  const dialog = page.getByRole("dialog", {
    name: uiText("en-US", "traceLabels.traceDetail"),
    exact: true,
  })
  const alert = dialog.getByTestId("langfuse-trace-error")
  await expect(alert).toContainText(
    uiText("en-US", "traceLabels.traceLoadFailed")
  )
  await expect(alert).toContainText(
    `${uiText("en-US", "traceLabels.traceIdLabel")}: retry-trace`
  )
  await expect(alert).not.toContainText("HTTP")

  await dialog
    .getByRole("button", {
      name: uiText("en-US", "common.retry"),
      exact: true,
    })
    .click()
  await expect.poll(() => detailReads).toBe(2)
  await expect(dialog.getByTestId("langfuse-trace-header")).toBeVisible()
  expect(fixture.unexpected).toEqual([])
})

test("Langfuse Trace keeps Retry without exposing a plain-text error body", async ({
  page,
}) => {
  let detailReads = 0
  const rawBody =
    "upstream diagnostic: internal-host=langfuse-staging internal-ticket=retry-503"
  const fixture = await prepareTrace(page, (route) => {
    detailReads += 1
    if (detailReads === 1) {
      return route.fulfill({
        status: 503,
        contentType: "text/plain",
        headers: { "Retry-After": "2" },
        body: rawBody,
      })
    }
    return route.fulfill({ json: { code: 0, data: detail } })
  })

  await page.goto(traceUrl)
  await page.getByRole("row").filter({ hasText: detail.name }).click()
  const dialog = page.getByRole("dialog", {
    name: uiText("en-US", "traceLabels.traceDetail"),
    exact: true,
  })
  const alert = dialog.getByTestId("langfuse-trace-error")
  await expect(alert).toContainText(
    uiText("en-US", "traceLabels.traceLoadFailed")
  )
  await expect(alert).toContainText(
    uiText("en-US", "traceLabels.traceLoadRetryWaitHelp")
  )
  await expect(alert).toContainText("HTTP 503")
  await expect(alert).not.toContainText("upstream diagnostic")
  await expect(alert).not.toContainText("internal-host")
  await expect(alert).not.toContainText("internal-ticket")

  await dialog
    .getByRole("button", {
      name: uiText("en-US", "common.retry"),
      exact: true,
    })
    .click()
  await expect.poll(() => detailReads).toBe(2)
  await expect(dialog.getByTestId("langfuse-trace-header")).toBeVisible()
  expect(fixture.unexpected).toEqual([])
})

test("Langfuse Trace keeps stale cached detail visible when a refresh fails and recovers the update", async ({
  page,
}, info) => {
  await page.clock.install({ time: new Date("2026-10-16T00:00:00Z") })
  const updatedDetail = {
    ...detail,
    name: "Updated checkout",
    output: "Order delivered",
  }
  let detailReads = 0
  const fixture = await prepareTrace(page, (route) => {
    detailReads += 1
    if (detailReads === 1) {
      return route.fulfill({ json: { code: 0, data: detail } })
    }
    if (detailReads === 2) {
      return route.fulfill({
        status: 503,
        headers: { "Retry-After": "2" },
        json: {
          code: 3037,
          message: "Langfuse is temporarily unavailable",
        },
      })
    }
    return route.fulfill({ json: { code: 0, data: updatedDetail } })
  })

  await page.goto(traceUrl)
  const row = page.getByRole("row").filter({ hasText: detail.name })
  await row.click()
  const dialog = page.getByRole("dialog", {
    name: uiText("en-US", "traceLabels.traceDetail"),
    exact: true,
  })
  await expect(dialog.getByTestId("langfuse-trace-header")).toContainText(
    detail.name
  )
  await dialog
    .getByRole("button", {
      name: uiText("en-US", "common.close"),
      exact: true,
    })
    .first()
    .click()
  await expect(dialog).toBeHidden()

  await page.clock.fastForward(31_000)
  await row.click()
  await expect.poll(() => detailReads).toBe(2)

  const refreshAlert = dialog.getByTestId("langfuse-trace-refresh-error")
  await expect(refreshAlert).toContainText(
    uiText("en-US", "traceLabels.traceRefreshFailed")
  )
  await expect(refreshAlert).toContainText(
    uiText("en-US", "traceLabels.traceLoadRetryWaitHelp")
  )
  await expect(refreshAlert).not.toContainText(
    uiText("en-US", "traceLabels.traceLoadRetryHelp")
  )
  await expect(refreshAlert).toContainText("HTTP 503")
  await expect(refreshAlert).toContainText(
    uiText("en-US", "traceLabels.retryAfterSeconds").replace("{{seconds}}", "2")
  )
  await expect(dialog.getByTestId("langfuse-trace-header")).toContainText(
    detail.name
  )
  const retry = refreshAlert.getByRole("button", {
    name: uiText("en-US", "common.retry"),
    exact: true,
  })
  await expect(retry).toBeVisible()
  await page.screenshot({
    path: info.outputPath("langfuse-trace-refresh-failed.png"),
    animations: "disabled",
  })

  await retry.click()
  await expect.poll(() => detailReads).toBe(3)
  await expect(dialog.getByTestId("langfuse-trace-header")).toContainText(
    updatedDetail.name
  )
  await expect(refreshAlert).toHaveCount(0)
  await page.screenshot({
    path: info.outputPath("langfuse-trace-refresh-recovered.png"),
    animations: "disabled",
  })
  expect(fixture.unexpected).toEqual([])
})
