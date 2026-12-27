import { expect, test, type Page } from "@playwright/test"
import { mcpPage, prepare, trace, uiText } from "./traceLabs.fixtures"

const scope = "spaceId=space-a&agent=Eino&agent_uuid=eino-checkout"
const traceId = "ae169fb608134967a18fd0832504ef12"
const expiredId = "b74837ed919a4ad8bb750999c79c050d"
const sourceTime = Date.parse("2026-10-16T00:00:00Z")
const endTime = sourceTime + 6_000
const finished = "2026-11-30T09:10:00Z"
const older = "2026-11-29T07:00:00Z"

async function fixture(page: Page, ids: string[] | null, spaceType: 1 | 2 = 2) {
  await prepare(page)
  await mcpPage(page, {
    navigate: false,
    spaceType,
    spacePermissions: ["diagnosis.read", "diagnosis.job.manage"],
  })
  await page.clock.setFixedTime(new Date("2026-11-30T10:00:00Z"))
  await page.addInitScript(() =>
    localStorage.setItem(
      "ai-vision:onboarding:quality-overview:v2:reviewer",
      "done"
    )
  )
  const job = {
    uuid: "job-checkout",
    space_uuid: "space-a",
    agent_uuid: "eino-checkout",
    name: "Checkout quality",
    trigger_type: ids ? "manual" : "schedule",
    status: "enabled",
    dataset_uuid: "dataset-checkout",
    diagnoser_uuids: [],
    spec: {},
    gmt_create: older,
    gmt_modified: finished,
  }
  const counters = {
    good: 0,
    bad: 0,
    failed: 0,
    total: 0,
    skipped: ids?.length ?? 2,
  }
  const task = {
    uuid: "earlier-execution",
    job_uuid: job.uuid,
    status: "succeeded",
    worker: "worker-1",
    scheduled_at: older,
    started_at: older,
    finished_at: older,
    attempt: 1,
    msg: "",
    stats: {
      source: { total: ids?.length ?? 2 },
      schema_version: 3,
      diagnosers: { tool: { success: counters } },
    },
    definition_source: "task_snapshot",
    quick_run: ids ? { agent_uuid: job.agent_uuid, trace_ids: ids } : null,
  }
  const latest = {
    ...task,
    uuid: "latest-execution",
    scheduled_at: finished,
    started_at: finished,
    finished_at: finished,
  }
  const tasks = ids ? [task] : [latest, task]
  const requests: URL[] = []
  await page.route("**/spaces/space-a/agents", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          agents: ["eino-other", job.agent_uuid].map((uuid) => ({
            uuid,
            agent_product: "Eino",
            agent_name: uuid,
            runtime_type: "eino",
            category: "framework",
          })),
          agent_types: [],
        },
      },
    })
  )
  await page.route("**/spaces/space-a/members", (route) =>
    route.fulfill({ json: { code: 0, data: { items: [] } } })
  )
  await page.route("**/Eino/datasource-config", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          traceSources: ["langfuse", "signoz"],
          defaultSource: "langfuse",
        },
      },
    })
  )
  await page.route("**/spaces/space-a/signoz/**", (route) => {
    const url = new URL(route.request().url())
    requests.push(url)
    if (url.pathname.endsWith("/detail")) {
      const params = url.searchParams
      const available =
        url.pathname.endsWith(`/trace/${traceId}/detail`) &&
        params.get("agent_uuid") === job.agent_uuid &&
        Date.parse(params.get("from") ?? "") <= sourceTime &&
        Date.parse(params.get("to") ?? "") >= endTime
      if (!available)
        return route.fulfill({
          status: 404,
          json: { code: 3019, message: "Telemetry record not found" },
        })
      return route.fulfill({
        json: {
          code: 0,
          data: {
            ...trace,
            traceId,
            spans: [
              {
                ...trace.spans[0],
                name: "Checkout workflow",
                trace_id: traceId,
                resource: {
                  "aivision.space.id": job.space_uuid,
                  "aivision.agent.id": job.agent_uuid,
                },
              },
            ],
          },
        },
      })
    }
    return route.fulfill({
      json: {
        code: 0,
        data: {
          data: [],
          meta: { page: 1, limit: 20, totalItems: 0, totalPages: 0 },
        },
      },
    })
  })
  await page.route("**/diagnose/**", (route) => {
    const url = new URL(route.request().url())
    requests.push(url)
    const path = url.pathname.split("/diagnose/")[1]
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data } })
    if (path === "jobs") return ok({ items: [job], total: 1 })
    if (path === "tasks") return ok({ items: tasks, total: tasks.length })
    if (path.startsWith("jobs/")) return ok(job)
    if (path.endsWith("/source-window")) {
      const selectedId = path.split("/")[3]
      return ok({
        trace_id: selectedId,
        window:
          selectedId === traceId
            ? { start_ms: sourceTime, end_ms: endTime }
            : null,
      })
    }
    if (path.startsWith("tasks/"))
      return ok(tasks.find((t) => path === "tasks/" + t.uuid))
    if (path === "stats") {
      const category = { id: "process", name: "Process" }
      const metric = {
        id: "success",
        name: "Tool success",
        score: null,
        ...counters,
      }
      const diagnoser = {
        uuid: "tool",
        name: "Tool success",
        weight: 1,
        score: null,
        score_role: "quality",
        metrics: [metric],
      }
      const selectedTask = url.searchParams.get("task_uuid")
      return ok({
        categories: [category],
        tasks: [...tasks]
          .reverse()
          .filter((t) => !selectedTask || selectedTask === t.uuid)
          .map((t) => ({
            task_uuid: t.uuid,
            time: t.finished_at,
            target_type: "trace",
            target_count: t.uuid === latest.uuid ? 8 : (ids?.length ?? 2),
            schema_version: 3,
            definition_source: "task_snapshot",
            global: {
              score: null,
              categories: [
                { ...category, score: null, diagnosers: [diagnoser] },
              ],
            },
          })),
      })
    }
    return ok({ items: [], total: 0 })
  })
  return { requests, job, task }
}

async function openExecution(page: Page) {
  await page.goto(`/diagnose-jobs?${scope}`)
  await page
    .getByRole("row")
    .filter({ hasText: "Checkout quality" })
    .locator("button")
    .filter({ has: page.locator(".lucide-history") })
    .click()
  const history = page.getByRole("dialog", {
    name: uiText("en-US", "diagnose.job.executionHistory"),
    exact: true,
  })
  await history.getByRole("row").filter({ hasText: "earlier-exec" }).click()
  const dialog = page.getByRole("dialog", {
    name: uiText("en-US", "diagnose.job.task.title"),
    exact: true,
  })
  await expect(dialog.getByText("job-checkout", { exact: true })).toBeVisible()
  return dialog
}

test("a failed latest execution lookup retries only its row without opening job details", async ({
  page,
}) => {
  const { job, task } = await fixture(page, null)
  const scheduled = { ...job, schedule_cron: "*/5 * * * *" }
  const empty = { ...scheduled, uuid: "new-job", name: "New check" }
  await page.route("**/diagnose/jobs?*", (route) =>
    route.fulfill({
      json: { code: 0, data: { items: [scheduled, empty], total: 2 } },
    })
  )
  let available = false
  const lookups: string[] = []
  await page.route("**/diagnose/tasks?*", (route) => {
    const params = new URL(route.request().url()).searchParams
    const id = params.get("job_uuid")
    if (!id || params.get("limit") !== "10") return route.fallback()
    lookups.push(id)
    if (id === job.uuid && !available) {
      return route.fulfill({ status: 503, json: { message: "Unavailable" } })
    }
    const items = id === job.uuid ? [{ ...task, status: "failed" }] : []
    return route.fulfill({
      json: { code: 0, data: { items, total: items.length } },
    })
  })

  await page.goto(`/diagnose-jobs?${scope}`)
  const row = page.getByRole("row").filter({ hasText: job.name })
  const other = page.getByRole("row").filter({ hasText: empty.name })
  const pending = uiText("en-US", "diagnose.job.pendingStart")
  await expect(row).toContainText(
    uiText("en-US", "diagnose.job.latestExecutionLoadFailed")
  )
  await expect(row).not.toContainText(pending)
  await expect(other).toContainText(pending)

  available = true
  lookups.length = 0
  await row
    .getByRole("button", { name: uiText("en-US", "common.retry") })
    .click()
  await expect(row).toContainText(
    uiText("en-US", "diagnose.scope.executionFailed")
  )
  await expect(page.getByRole("dialog")).toHaveCount(0)
  expect(lookups).toEqual([job.uuid])
})

test("a failed background refresh keeps the cached execution visible alongside retry", async ({
  page,
}) => {
  const { job, task } = await fixture(page, null)
  await page.goto(`/diagnose-jobs?${scope}`)
  const row = page.getByRole("row").filter({ hasText: job.name })
  const cached = uiText("en-US", "diagnose.scope.executionEnded")
  const error = uiText("en-US", "diagnose.job.latestExecutionLoadFailed")
  await expect(row).toContainText(cached)

  let available = false
  await page.route("**/diagnose/tasks?*", (route) => {
    if (!available) {
      return route.fulfill({ status: 503, json: { message: "Unavailable" } })
    }
    return route.fulfill({
      json: {
        code: 0,
        data: { items: [{ ...task, status: "failed" }], total: 1 },
      },
    })
  })
  // Refocus after the cached query has become stale.
  await page.clock.setFixedTime(new Date("2026-11-30T10:01:00Z"))
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")))
  await expect(row).toContainText(error)
  await expect(row).toContainText(cached)

  available = true
  await row
    .getByRole("button", { name: uiText("en-US", "common.retry") })
    .click()
  await expect(row).toContainText(
    uiText("en-US", "diagnose.scope.executionFailed")
  )
  await expect(row).not.toContainText(error)
  await expect(row).not.toContainText(cached)
})

test("scheduled execution detail keeps metadata when its source data was deleted", async ({
  page,
}, info) => {
  const { task } = await fixture(page, null)
  await page.route(`**/diagnose/tasks/${task.uuid}`, (route) =>
    route.fulfill({
      json: { code: 0, data: { ...task, source_data_deleted: true } },
    })
  )
  const dialog = await openExecution(page)
  await expect(dialog.getByRole("status")).toHaveText(
    uiText("en-US", "diagnose.overview.sourceDataDeleted")
  )
  await expect(dialog.getByText("worker-1")).toBeVisible()
  await expect(
    dialog.getByText(/no saved list of selected trace IDs/)
  ).toBeHidden()
  await expect(
    dialog.getByText("Selected 2 Traces", { exact: true })
  ).toBeHidden()
  await page.screenshot({ path: info.outputPath("task-source-deleted.png") })
})

test("execution history opens the older scheduled result and keeps it on reload", async ({
  page,
}) => {
  const { requests, job, task } = await fixture(page, null)
  const dialog = await openExecution(page)
  await expect(
    dialog.getByText(/no saved list of selected trace IDs/)
  ).toBeVisible()
  await dialog.getByRole("link", { name: "View quality results" }).click()
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get("job") === job.uuid &&
      url.searchParams.get("task") === task.uuid
  )
  for (const reload of [false, true]) {
    if (reload) await page.reload()
    await expect(
      page.getByText("Selected 2 Traces", { exact: true })
    ).toBeVisible()
    await expect(
      page.getByText(/no saved list of selected trace IDs/)
    ).toBeVisible()
    await expect(
      page.getByRole("link", { name: /View original trace/ })
    ).toHaveCount(0)
    await expect
      .poll(
        () =>
          requests.filter(
            (u) =>
              u.pathname.endsWith("/stats") &&
              u.searchParams.get("task_uuid") === task.uuid
          ).length
      )
      .toBeGreaterThan(reload ? 1 : 0)
  }
})

for (const ids of [[traceId], [traceId, expiredId]]) {
  test(`${ids.length} selected traces survive all checks skipping`, async ({
    page,
  }, info) => {
    const { requests, task } = await fixture(page, ids)
    const dialog = await openExecution(page)
    const multiple = ids.length > 1
    if (multiple) await dialog.getByText("Original traces (2)").click()
    const links = dialog.getByRole("link", { name: /View original trace/ })
    await expect(links).toHaveCount(ids.length)
    await page.screenshot({
      path: info.outputPath("task.png"),
      animations: "disabled",
    })
    const destination = await links.first().getAttribute("href")
    await dialog.getByRole("link", { name: "View quality results" }).click()
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === "/badcase" &&
        url.searchParams.get("task") === task.uuid
    )
    await expect(dialog).toHaveCount(0)
    if (multiple) await page.getByText("Original traces (2)").click()
    const originals = page.getByRole("link", { name: /View original trace/ })
    await expect(originals).toHaveCount(ids.length)
    await expect(originals.first()).toHaveAttribute("href", destination!)
    await expect(
      page.getByText(uiText("en-US", "diagnose.scope.no_evaluation"), {
        exact: true,
      })
    ).toBeVisible()
    await page.screenshot({
      path: info.outputPath("quality.png"),
      animations: "disabled",
    })
    expect(
      requests.some((url) => url.pathname.endsWith("/source-window"))
    ).toBe(false)
    if (multiple) {
      await originals.filter({ hasText: expiredId }).click()
      const detail = page.getByTestId("native-trace-detail")
      await expect(detail).toHaveAttribute("data-guide-state", "error")
      await expect(detail.getByText(expiredId, { exact: true })).toBeVisible()
      await expect(detail.getByTestId("trace-searched-window")).toBeVisible()
      await expect(
        detail.getByRole("button", {
          name: uiText("en-US", "traceLabels.adjustTimeRange"),
        })
      ).toBeVisible()
      await expect(page.getByText(/may have expired/i)).toHaveCount(0)
      const expiredParams = new URL(page.url()).searchParams
      expect(expiredParams.has("trace_from")).toBe(true)
      expect(expiredParams.has("trace_to")).toBe(true)
      expect(Date.parse(expiredParams.get("trace_to")!)).toBeGreaterThan(
        Date.parse(expiredParams.get("trace_from")!)
      )
      await page.screenshot({
        path: info.outputPath("expired.png"),
        animations: "disabled",
      })
    } else {
      await originals.first().click()
      await expect(page.getByTestId("native-trace-detail")).toHaveAttribute(
        "data-guide-state",
        "ready"
      )
      const url = new URL(page.url())
      expect(url.searchParams.get("agent_uuid")).toBe("eino-checkout")
      expect(url.searchParams.get("spaceId")).toBe("space-a")
      expect(url.searchParams.get("source_system")).toBe("signoz")
      expect(url.searchParams.get("traceId")).toBe(traceId)
      const detail = requests.find((u) =>
        u.pathname.endsWith(`/signoz/trace/${traceId}/detail`)
      )!
      expect(detail.searchParams.get("agent_uuid")).toBe("eino-checkout")
      expect(Date.parse(url.searchParams.get("trace_from")!)).toBe(
        sourceTime - 600_000
      )
      expect(Date.parse(url.searchParams.get("trace_to")!)).toBe(
        endTime + 600_000
      )
      expect(detail.searchParams.get("from")).toBe(
        url.searchParams.get("trace_from")
      )
      expect(detail.searchParams.get("to")).toBe(
        url.searchParams.get("trace_to")
      )
      await page.screenshot({
        path: info.outputPath("historical-trace.png"),
        animations: "disabled",
      })
    }
    const lookup = requests.find((u) => u.pathname.endsWith("/source-window"))!
    expect(lookup.pathname).toContain(
      `/tasks/${task.uuid}/traces/${multiple ? expiredId : traceId}/`
    )
    expect(lookup.searchParams.get("agent_uuid")).toBe("eino-checkout")
  })
}

test("the default overview offers the latest fixed selection without needing a saved case", async ({
  page,
}) => {
  const { job } = await fixture(page, [traceId])
  await page.goto(`/badcase?${scope}&job=${job.uuid}`)
  await expect(
    page.getByRole("link", { name: new RegExp(traceId) })
  ).toBeVisible()
})

test("a transient source failure can be retried from the task's trace link", async ({
  page,
}) => {
  await fixture(page, [traceId])
  await page.route(
    "**/source-window?*",
    (route) =>
      route.fulfill({
        status: 503,
        json: { code: 5030, message: "Source unavailable" },
      }),
    { times: 1 }
  )
  const dialog = await openExecution(page)
  await dialog.getByRole("link", { name: new RegExp(traceId) }).click()
  await expect(page.getByText(traceId, { exact: true })).toBeVisible()
  await expect(page.getByText(/could not be reached/)).toBeVisible()
  await page
    .getByRole("button", { name: uiText("en-US", "common.retry") })
    .click()
  await expect(page.getByTestId("native-trace-detail")).toHaveAttribute(
    "data-guide-state",
    "ready"
  )
})

test("personal space normalization preserves the execution's original trace", async ({
  page,
}, info) => {
  const { requests, job, task } = await fixture(page, [traceId], 1)
  const { promise, resolve } = Promise.withResolvers<void>()
  await page.route("**/source-window?*", async (route) => {
    await promise
    await route.fallback()
  })
  await page.goto(`/badcase?${scope}&job=${job.uuid}&task=${task.uuid}`)
  await page.getByRole("link", { name: new RegExp(traceId) }).click()
  try {
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === "/trace" &&
        url.searchParams.has("diagnosis_task") &&
        !url.searchParams.has("spaceId")
    )
  } finally {
    resolve()
  }
  await expect(page.getByTestId("native-trace-detail")).toHaveAttribute(
    "data-guide-state",
    "ready"
  )
  expect(
    requests.some(
      (u) =>
        u.pathname.endsWith(
          `/spaces/space-a/diagnose/tasks/${task.uuid}/traces/${traceId}/source-window`
        ) && u.searchParams.get("agent_uuid") === "eino-checkout"
    )
  ).toBe(true)
  await page.screenshot({
    path: info.outputPath("personal-trace.png"),
    animations: "disabled",
  })
})

test("a different execution space cannot use the current personal space", async ({
  page,
}) => {
  const { requests, task } = await fixture(page, [traceId], 1)
  await page.goto(
    `/trace?${scope}&diagnosis_task=${task.uuid}&diagnosis_space=other-space&traceId=${traceId}`
  )
  await expect(page).toHaveURL((url) => !url.searchParams.has("spaceId"))
  await expect(page.getByText(traceId, { exact: true })).toBeVisible()
  await expect(
    page.getByText(
      uiText("en-US", "diagnose.job.task.originalTraces.unavailable")
    )
  ).toBeVisible()
  await expect(page.getByText(/may have expired/i)).toHaveCount(0)
  expect(
    requests.filter((u) => u.pathname.endsWith("/source-window"))
  ).toHaveLength(0)
})

for (const { outcome, status, json } of [
  {
    outcome: "HTTP 404",
    status: 404,
    json: { code: 404, message: "Not found" },
  },
  {
    outcome: "code 3019",
    status: 200,
    json: { code: 3019, message: "Telemetry record not found" },
  },
  {
    outcome: "empty spans",
    status: 200,
    json: { code: 0, data: { traceId, spans: [] } },
  },
]) {
  test(`native detail ${outcome} with a missing trace preserves the selected ID`, async ({
    page,
  }, info) => {
    const { requests } = await fixture(page, [traceId])
    await page.route(`**/signoz/trace/${traceId}/detail?*`, (route) =>
      route.fulfill({ status, json })
    )
    const dialog = await openExecution(page)
    await dialog.getByRole("link", { name: new RegExp(traceId) }).click()
    const detail = page.getByTestId("native-trace-detail")
    await expect(detail).toHaveAttribute("data-guide-state", "error")
    expect(requests.some((u) => u.pathname.endsWith("/source-window"))).toBe(
      true
    )
    await expect(detail.getByText(traceId, { exact: true })).toBeVisible()
    await expect(
      detail.getByText(uiText("en-US", "traceLabels.traceNotFoundInWindow"))
    ).toBeVisible()
    await expect(detail.getByTestId("trace-searched-range")).toContainText(
      "Searched time range:"
    )
    await expect(detail.getByTestId("trace-searched-timezone")).toContainText(
      "Time zone:"
    )
    await expect(detail.getByTestId("trace-adjust-range")).toBeVisible()
    await expect(page.getByText(/may have expired/i)).toHaveCount(0)
    const detailParams = new URL(page.url()).searchParams
    expect(detailParams.has("trace_from")).toBe(true)
    expect(detailParams.has("trace_to")).toBe(true)
    const searched = detail.getByTestId("trace-searched-window")
    await expect(searched).toHaveAttribute(
      "data-from",
      detailParams.get("trace_from")!
    )
    await expect(searched).toHaveAttribute(
      "data-to",
      detailParams.get("trace_to")!
    )
    await page.screenshot({
      path: info.outputPath("detail-unavailable.png"),
      animations: "disabled",
    })
    await detail
      .getByRole("button", {
        name: uiText("en-US", "common.close"),
        exact: true,
      })
      .click()
    await expect(detail).toHaveCount(0)
  })
}

test("adjusting a missing detail window retries with exact bounds and keeps the trace scope", async ({
  page,
}, info) => {
  const { requests } = await fixture(page, [traceId])
  const focusSpanId = trace.spans[0].span_id
  const wrongFrom = new Date(sourceTime - 3 * 60 * 60 * 1000).toISOString()
  const wrongTo = new Date(sourceTime - 2 * 60 * 60 * 1000).toISOString()
  const params = new URLSearchParams({
    spaceId: "space-a",
    agent: "Eino",
    agent_uuid: "eino-checkout",
    source_system: "signoz",
    traceId,
    trace_from: wrongFrom,
    trace_to: wrongTo,
    focus_span: focusSpanId,
  })
  await page.goto(`/trace?${params}`)
  const detail = page.getByTestId("native-trace-detail")
  await expect(detail).toHaveAttribute("data-guide-state", "error")
  await expect(detail.getByTestId("trace-searched-window")).toHaveAttribute(
    "data-from",
    wrongFrom
  )
  const detailRequests = () =>
    requests.filter((url) => url.pathname.endsWith(`/trace/${traceId}/detail`))
  const requestsBeforeAdjust = detailRequests().length
  const localInput = (ms: number) =>
    page.evaluate((value) => {
      const date = new Date(value)
      const pad = (part: number) => String(part).padStart(2, "0")
      const milliseconds = String(date.getMilliseconds()).padStart(3, "0")
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${milliseconds}`
    }, ms)
  // Playwright's fill validation rejects exact-zero millisecond datetime-local
  // values, so set the native input value and notify React directly.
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

  await detail.getByTestId("trace-adjust-range").click()
  const retry = detail.getByRole("button", {
    name: uiText("en-US", "common.retry"),
    exact: true,
  })

  await setDateTime("trace-adjust-from", await localInput(endTime + 60_000))
  await setDateTime("trace-adjust-to", await localInput(sourceTime))
  await retry.click()
  await expect(detail.getByRole("alert")).toHaveText(
    uiText("en-US", "traceLabels.invalidTimeRange")
  )
  expect(detailRequests()).toHaveLength(requestsBeforeAdjust)

  const adjustedFrom = new Date(sourceTime - 600_000).toISOString()
  const adjustedTo = new Date(endTime + 600_000).toISOString()
  await setDateTime("trace-adjust-from", await localInput(sourceTime - 600_000))
  await setDateTime("trace-adjust-to", await localInput(endTime + 600_000))
  await retry.click()
  await expect(detail).toHaveAttribute("data-guide-state", "ready")
  await expect
    .poll(() => detailRequests().at(-1)?.searchParams.get("from"))
    .toBe(adjustedFrom)
  await expect
    .poll(() => detailRequests().at(-1)?.searchParams.get("to"))
    .toBe(adjustedTo)

  const url = new URL(page.url())
  expect(url.searchParams.get("spaceId")).toBe("space-a")
  expect(url.searchParams.get("agent")).toBe("Eino")
  expect(url.searchParams.get("agent_uuid")).toBe("eino-checkout")
  expect(url.searchParams.get("traceId")).toBe(traceId)
  expect(url.searchParams.get("focus_span")).toBe(focusSpanId)
  expect(url.searchParams.get("trace_from")).toBe(adjustedFrom)
  expect(url.searchParams.get("trace_to")).toBe(adjustedTo)
  await page.screenshot({
    path: info.outputPath("detail-adjusted.png"),
    animations: "disabled",
  })
})

test("a disabled original source keeps the selected trace ID next to the reason", async ({
  page,
}, info) => {
  const { requests } = await fixture(page, [traceId])
  await page.route("**/Eino/datasource-config", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: { traceSources: ["langfuse"], defaultSource: "langfuse" },
      },
    })
  )
  const detailReads: string[] = []
  page.on("request", (req) => {
    if (/\/(signoz|lf)\/trace\//.test(new URL(req.url()).pathname))
      detailReads.push(req.url())
  })
  const dialog = await openExecution(page)
  await dialog.getByRole("link", { name: new RegExp(traceId) }).click()
  await expect(
    page.getByRole("heading", {
      name: uiText("en-US", "hint.requestedSourceUnavailable"),
    })
  ).toBeVisible()
  await expect(
    page.getByText(/Source signoz is unsupported or not configured/)
  ).toBeVisible()
  expect(
    requests.filter((u) => u.pathname.endsWith("/source-window"))
  ).toHaveLength(1)
  const params = new URL(page.url()).searchParams
  expect(params.get("source_system")).toBe("signoz")
  expect(Date.parse(params.get("trace_from")!)).toBe(sourceTime - 600_000)
  await expect(page.getByText(traceId, { exact: true })).toBeVisible()
  await page.screenshot({
    path: info.outputPath("disabled-source.png"),
    animations: "disabled",
  })
  expect(detailReads).toEqual([])
})

test("a latest execution detail failure can retry its original links in place", async ({
  page,
}, info) => {
  const { requests, job, task } = await fixture(page, [traceId, expiredId])
  const reads: string[] = []
  await page.route("**/diagnose/tasks/*", (route) => {
    reads.push(new URL(route.request().url()).pathname)
    if (reads.length === 1)
      return route.fulfill({
        status: 503,
        json: { code: 5030, message: "Task details temporarily unavailable" },
      })
    return route.fallback()
  })
  await page.goto(`/badcase?${scope}&job=${job.uuid}`)
  const selected = page.getByText("Selected 2 Traces", { exact: true })
  await expect(selected).toBeVisible()
  const path = `/api/v1/spaces/space-a/diagnose/tasks/${task.uuid}`
  await expect.poll(() => reads).toEqual([path])
  const statsReads = () =>
    requests.filter((u) => u.pathname.endsWith("/stats")).length
  const statsBeforeRetry = statsReads()
  const links = page.getByRole("link", { name: /View original trace/ })
  await expect(links).toHaveCount(0)
  const error = page.getByRole("status").filter({
    hasText: uiText("en-US", "diagnose.job.task.originalTraces.linksLoadError"),
  })
  await expect(error).toBeVisible()
  await page.screenshot({
    path: info.outputPath("overview-detail-error.png"),
    animations: "disabled",
  })
  await error
    .getByRole("button", { name: uiText("en-US", "common.retry") })
    .click()
  await expect(error).toHaveCount(0)
  await expect(selected).toBeVisible()
  await page.getByText("Original traces (2)").click()
  await expect(links).toHaveCount(2)
  for (const id of [traceId, expiredId]) {
    const href = await links.filter({ hasText: id }).getAttribute("href")
    const params = new URL(href!, page.url()).searchParams
    expect(params.get("diagnosis_task")).toBe(task.uuid)
    expect(params.get("traceId")).toBe(id)
  }
  expect(reads).toEqual([path, path])
  expect(statsReads()).toBe(statsBeforeRetry)
  await page.screenshot({
    path: info.outputPath("overview-detail-recovered.png"),
    animations: "disabled",
  })
})

test("resetting list filters keeps the selected non-default job and historical batch", async ({
  page,
}) => {
  const { job, task, requests } = await fixture(page, null)
  await page.route("**/diagnose/jobs?*", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          items: [{ ...job, uuid: "default-job", name: "default" }, job],
          total: 2,
        },
      },
    })
  )
  await page.goto(`/badcase?${scope}&job=${job.uuid}&task=${task.uuid}`)
  const history = page.getByText(
    uiText("en-US", "diagnose.overview.historicalBatch"),
    { exact: true }
  )
  await expect(history).toBeVisible()
  await page
    .getByRole("tab", { name: uiText("en-US", "diagnose.badcase.viewList") })
    .click()
  const notice = page.getByText(
    uiText("en-US", "diagnose.badcase.fixedTaskScope"),
    { exact: true }
  )
  const verdict = page
    .getByRole("combobox")
    .filter({ hasText: uiText("en-US", "diagnose.badcase.verdictLabel") })
  await expect(notice).toBeVisible()
  const beforeFilterChange = requests.length
  await verdict.click()
  await page
    .getByRole("option", {
      name: uiText("en-US", "diagnose.badcase.verdictGood"),
    })
    .click()
  await expect
    .poll(() =>
      requests
        .slice(beforeFilterChange)
        .some(
          (url) =>
            url.pathname.endsWith("/records") &&
            url.searchParams.get("verdict") === "good"
        )
    )
    .toBe(true)
  const reset = page.getByRole("button", {
    name: uiText("en-US", "diagnose.badcase.resetFilters"),
  })
  // The empty state also offers Reset filters.
  await reset.first().click()
  await expect(verdict).toContainText(
    uiText("en-US", "diagnose.badcase.verdictBad")
  )
  await expect(notice).toBeVisible()
  await expect(reset).toHaveCount(0)
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get("job") === job.uuid &&
      url.searchParams.get("task") === task.uuid &&
      !url.searchParams.has("verdict")
  )
  const records = requests
    .slice(beforeFilterChange)
    .filter((url) => url.pathname.endsWith("/records"))
  for (const { searchParams } of records) {
    expect(searchParams.getAll("job_uuid")).toEqual([job.uuid])
    expect(searchParams.get("task_uuid")).toBe(task.uuid)
    expect(searchParams.has("start_time")).toBe(false)
    expect(searchParams.has("end_time")).toBe(false)
  }
  await page
    .getByRole("tab", {
      name: uiText("en-US", "diagnose.badcase.viewOverview"),
    })
    .click()
  await expect(history).toBeVisible()
})

for (const { name, total, requestedPage, requestedLimit } of [
  { name: "one record", total: 1, requestedPage: "2", requestedLimit: "10" },
  { name: "two pages", total: 11, requestedPage: "3", requestedLimit: "10" },
  {
    name: "invalid numbers",
    total: 1,
    requestedPage: "NaN",
    requestedLimit: "-2",
  },
]) {
  test(`a saved list bookmark opens the last valid page without a click (${name})`, async ({
    page,
  }) => {
    const { job, task } = await fixture(page, null)
    const records = Array.from({ length: total }, (_, i) => ({
      uuid: `record-${i + 1}`,
      job_uuid: job.uuid,
      task_uuid: task.uuid,
      target_id: `checkout-trace-${i + 1}`,
      diagnoser_uuid: "tool",
      verdict: "good",
      review_status: "pending",
      summary: "Checkout complete",
      diagnosed_at: older,
    }))
    const queries: URLSearchParams[] = []
    await page.route("**/diagnose/records?*", (route) => {
      const query = new URL(route.request().url()).searchParams
      queries.push(query)
      const offset = Number(query.get("offset") ?? 0)
      const limit = Number(query.get("limit"))
      return route.fulfill({
        json: {
          code: 0,
          data: { items: records.slice(offset, offset + limit), total },
        },
      })
    })
    const lastPage = Math.ceil(total / 10)
    await page.goto(
      `/badcase?${scope}&view=list&job=${job.uuid}&task=${task.uuid}&verdict=good&limit=${requestedLimit}&page=${requestedPage}#results`
    )
    if (name === "invalid numbers") {
      await expect.poll(() => queries[0]?.get("offset")).toBe("0")
      expect(queries[0].get("limit")).toBe("10")
    }
    await expect(
      page.getByText(`${total} total`, { exact: true })
    ).toBeVisible()
    await expect(
      page.getByRole("link", { name: `Page ${lastPage}`, exact: true })
    ).toHaveAttribute("aria-current", "page")
    await expect(
      page.getByRole("cell", { name: `checkout-trace-${total}`, exact: true })
    ).toBeVisible()
    await expect(page).toHaveURL(
      (url) =>
        Number(url.searchParams.get("page") ?? 1) === lastPage &&
        Number(url.searchParams.get("limit") ?? 10) === 10 &&
        url.hash === "#results"
    )
    const corrected = queries.at(-1)!
    expect(Number(corrected.get("offset") ?? 0)).toBe((lastPage - 1) * 10)
    expect(corrected.get("limit")).toBe("10")
    expect(corrected.get("verdict")).toBe("good")
    expect(corrected.getAll("job_uuid")).toEqual([job.uuid])
    expect(corrected.get("task_uuid")).toBe(task.uuid)
  })
}
