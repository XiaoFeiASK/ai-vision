import { expect, test } from "@playwright/test"
import { qualityPage } from "./qualityOverview.fixtures"
import { trace, uiText } from "./traceLabs.fixtures"

const sessionId = "checkout-conversation"
const traceTime = trace.spans[0].start_time_unix_nano

const passingRecord = {
  uuid: "record-pass",
  job_uuid: "job",
  task_uuid: "batch",
  target_type: "trace",
  target_id: trace.traceId,
  target_created_at: traceTime,
  verdict: "good",
  review_status: "pending",
  metrics: [],
  execution: { status: "succeeded" },
  trace_snapshot: {},
}

for (const [language, verdict, review, status] of [
  ["zh-CN", "good", "pending", "statusNoAction"],
  ["en-US", "good", "skipped", "statusSkipped"],
  ["ja-JP", "good", "confirmed", "statusConfirmedGood"],
  ["ja-JP", "bad", "pending", "statusPending"],
  ["en-US", "failed", "pending", "statusPending"],
] as const) {
  test(`Quality Board keeps the verdict and review status distinct (${verdict}, ${review})`, async ({
    page,
  }, info) => {
    await qualityPage(page, language, "list")
    const record = {
      ...passingRecord,
      verdict,
      review_status: review,
      can_feedback: review !== "confirmed",
      diagnoser_uuid: "response-check",
      diagnosed_at: traceTime,
      metrics: [{ name: "response", verdict }],
      execution: { status: verdict === "failed" ? "failed" : "succeeded" },
      trace_snapshot: { user_query: "Review checkout", agent_output: "Done" },
    }
    await page.route("**/diagnose/records?*", (route) =>
      route.fulfill({ json: { code: 0, data: { items: [record], total: 1 } } })
    )
    await page.route(`**/diagnose/records/${record.uuid}`, (route) =>
      route.fulfill({ json: { code: 0, data: record } })
    )
    const url = new URL(page.url())
    url.searchParams.set("verdict", verdict)
    await page.goto(url.href)

    const row = page.getByRole("row").filter({ hasText: trace.traceId })
    const statusText = uiText(language, `diagnose.badcase.${status}`)
    await expect(row.getByText(statusText, { exact: true })).toBeVisible()
    await row.click()
    const drawer = page.getByRole("dialog", {
      name: uiText(language, "diagnose.detail.title"),
    })
    await expect(drawer.getByText(statusText, { exact: true })).toBeVisible()
    const outcome = uiText(
      language,
      `traceDetail.diagnosisHistory.outcomes.${verdict}`
    )
    await expect(drawer.getByText(outcome, { exact: true })).toHaveCount(2)
    const action = (key: string) =>
      drawer.getByRole("button", {
        name: uiText(language, `diagnose.badcase.${key}`),
        exact: true,
      })
    if (review === "confirmed") {
      await expect(action("feedbackConfirmGood")).toHaveCount(0)
    } else if (verdict === "good") {
      await expect(action("feedbackConfirmGood")).toBeEnabled()
      await expect(action("feedbackFalseNegative")).toBeEnabled()
      await expect(action("feedbackFalsePositive")).toHaveCount(0)
      await expect(action("feedbackConfirm")).toHaveCount(0)
    } else if (verdict === "bad") {
      await expect(action("feedbackConfirm")).toBeEnabled()
      await expect(action("feedbackFalsePositive")).toBeEnabled()
      await expect(action("feedbackFalseNegative")).toHaveCount(0)
    }

    await page.screenshot({
      path: info.outputPath("diagnosis-review.png"),
      animations: "disabled",
    })
  })
}

test("a missed issue stays a false negative after submitting and reopening a pass", async ({
  page,
}, info) => {
  const language = "zh-CN"
  const label = (key: string) => uiText(language, `diagnose.badcase.${key}`)
  await qualityPage(page, language, "list")
  const record = {
    ...passingRecord,
    can_feedback: true,
    diagnoser_uuid: "response-check",
    diagnosed_at: traceTime,
    summary: "The response contains text.",
    trace_snapshot: { user_query: "Review checkout", agent_output: " " },
    feedback: { remark: "" },
  }
  await page.route("**/diagnose/records?*", (route) =>
    route.fulfill({ json: { code: 0, data: { items: [record], total: 1 } } })
  )
  const path = `**/diagnose/records/${record.uuid}`
  await page.route(path, (route) =>
    route.fulfill({ json: { code: 0, data: record } })
  )
  await page.route(`${path}/feedback`, (route) => {
    Object.assign(record, route.request().postDataJSON(), {
      can_feedback: false,
    })
    return route.fulfill({ json: { code: 0, data: record } })
  })
  const url = new URL(page.url())
  url.searchParams.set("verdict", "good")
  await page.goto(url.href)
  const row = page.getByRole("row").filter({ hasText: trace.traceId })
  await row.click()
  const drawer = page.getByRole("dialog")
  await drawer
    .getByRole("button", { name: label("feedbackFalseNegative") })
    .click()
  const remark = "Only whitespace was returned."
  await drawer.getByPlaceholder(label("fnRemarkPlaceholder")).fill(remark)
  await drawer.getByRole("button", { name: label("feedbackSubmit") }).click()
  await expect(
    drawer.getByText(label("statusFalseNegative"), { exact: true })
  ).toBeVisible()
  expect(record.review_status).toBe("falsePositive")
  await page.goto(url.href)
  await expect(
    row.getByText(label("statusFalseNegative"), { exact: true })
  ).toBeVisible()
  await row.click()
  await expect(drawer.getByText(remark)).toBeVisible()
  await expect(
    drawer.getByText(label("statusFalseNegative"), { exact: true })
  ).toBeVisible()
  await expect(
    drawer.getByText(label("statusFalsePositive"), { exact: true })
  ).toHaveCount(0)
  await page.screenshot({
    path: info.outputPath("reviewed-pass.png"),
    animations: "disabled",
  })
})

for (const [review, issueLabel, passLabel] of [
  ["falsePositive", "statusFalsePositive", "statusFalseNegative"],
  ["confirmed", "statusConfirmed", "statusConfirmedGood"],
] as const) {
  test(`All verdicts include reviewed execution failures across pages (${review})`, async ({
    page,
  }) => {
    await qualityPage(page, "en-US", "list")
    const records = ["falsePositive", "confirmed", "pending"].flatMap(
      (status) =>
        ["bad", "failed", "good"].map((verdict) => ({
          ...passingRecord,
          uuid: `${status}-${verdict}`,
          target_id: `trace-${status}-${verdict}`,
          verdict,
          review_status: status,
          execution: { status: verdict === "failed" ? "failed" : "succeeded" },
        }))
    )
    await page.route("**/diagnose/records?*", (route) => {
      const params = new URL(route.request().url()).searchParams
      const verdicts = params.get("verdict")?.split(",")
      const status = params.get("review_status")
      const matches = records.filter(
        (r) =>
          (!verdicts || verdicts.includes(r.verdict)) &&
          (!status || r.review_status === status)
      )
      const offset = Number(params.get("offset"))
      const items = matches.slice(offset, offset + Number(params.get("limit")))
      return route.fulfill({
        json: { code: 0, data: { items, total: matches.length } },
      })
    })
    const url = new URL(page.url())
    url.searchParams.set("verdict", "__all__")
    url.searchParams.set("limit", "1")
    await page.goto(url.href)

    const label = (key: string) => uiText("en-US", `diagnose.badcase.${key}`)
    const filter = (key: string) =>
      page.getByRole("combobox").filter({ hasText: label(key) })
    const select = async (key: string, option: string) => {
      await filter(key).click()
      await page
        .getByRole("option", { name: label(option), exact: true })
        .click()
      await expect(filter(key)).toContainText(label(option))
    }
    const expectPage = async (verdict: string, total: number) => {
      const rows = page.locator("tbody tr")
      await expect(rows).toHaveCount(1)
      await expect(
        rows.getByText(`trace-${review}-${verdict}`, { exact: true })
      ).toBeVisible()
      const count = uiText("en-US", "common.total").replace(
        "{{count}}",
        String(total)
      )
      await expect(page.getByText(count, { exact: true })).toBeVisible()
    }

    await select("statusLabel", issueLabel)
    await expectPage("bad", 2)
    await expect(filter("verdictLabel")).toContainText(label("verdictAll"))
    await page
      .getByRole("link", { name: uiText("en-US", "common.next"), exact: true })
      .click()
    await expectPage("failed", 2)
    await expect(filter("verdictLabel")).toContainText(label("verdictAll"))

    await select("statusLabel", passLabel)
    await expectPage("good", 1)
    for (const [option, verdict] of [
      ["verdictFailed", "failed"],
      ["verdictBad", "bad"],
    ]) {
      await select("verdictLabel", option)
      await select("statusLabel", issueLabel)
      await expectPage(verdict, 1)
    }
  })
}

for (const period of [
  "in range",
  "historical",
  "at end",
  "permission revoked",
] as const) {
  test(`Quality Board navigates from a diagnosis to its original Trace and Session (${period})`, async ({
    page,
  }, info) => {
    await qualityPage(page, "en-US", "list")
    const record = passingRecord
    await page.route("**/diagnose/records/record-pass", (route) =>
      route.fulfill({ json: { code: 0, data: record } })
    )
    await page.route("**/labs/mcp/configs", (route) =>
      route.fulfill({ json: { code: 0, data: { items: [] } } })
    )
    const sessionRequests: URL[] = []
    await page.route("**/spaces/space-a/signoz/**", (route) => {
      const url = new URL(route.request().url())
      const ok = (data: unknown) => route.fulfill({ json: { code: 0, data } })
      if (url.pathname.endsWith(`/trace/${trace.traceId}/detail`))
        return ok({ ...trace, sessionId })
      if (url.pathname.endsWith(`/session/${sessionId}/detail`)) {
        sessionRequests.push(url)
        return ok({ sessionId, traceCount: 1, traceIds: [trace.traceId] })
      }
      if (url.pathname.endsWith("/traces/list"))
        return ok({
          data: [trace.spans[0]],
          meta: { page: 1, limit: 200, totalItems: 1, totalPages: 1 },
        })
      if (url.pathname.endsWith("/traces/io"))
        return ok({
          data: [
            { id: trace.traceId, input: "Review checkout", output: "Done" },
          ],
        })
      return ok({ data: [] })
    })

    const url = new URL(page.url())
    url.searchParams.set("detail", record.uuid)
    // An in-range trace can start inside the padding at the board boundary.
    url.searchParams.set(
      "from",
      period === "historical" ? "2026-10-25T00:00:00Z" : "2026-10-15T23:59:00Z"
    )
    if (period === "at end") url.searchParams.set("to", String(traceTime))
    await page.goto(url.href)
    const original = page.getByRole("button", {
      name: uiText("en-US", "diagnose.quick.viewTrace"),
    })
    await original.click()
    const traceDetail = page.getByTestId("native-trace-detail")
    const headerAction = traceDetail
      .getByTestId("native-trace-header")
      .getByRole("button", {
        name: uiText("en-US", "traceLabels.viewSession"),
        exact: true,
      })
    await expect(headerAction).toBeInViewport()
    const badge = traceDetail.getByRole("button", {
      name: new RegExp(sessionId),
    })
    if (period === "historical") await badge.click()
    else if (period === "in range") await headerAction.press("Enter")
    else await badge.press("Enter")
    const session = page.getByRole("dialog", {
      name: uiText("en-US", "traceLabels.sessionDetail"),
    })
    await expect(session.getByTestId("native-session-turn")).toContainText(
      "Review checkout"
    )
    await expect(session.getByText(sessionId, { exact: true })).toBeVisible()
    const query = sessionRequests[0].searchParams
    expect(query.get("agent_uuid")).toBe("agent")
    expect(query.get("session_semantics")).toBe("canonical-trace-v1")
    const from = Date.parse(query.get("from")!)
    const to = Date.parse(query.get("to")!)
    expect(from).toBeLessThanOrEqual(Date.parse(String(traceTime)))
    expect(to).toBeGreaterThan(Date.parse(String(traceTime)))
    if (period === "in range") {
      expect(from).toBe(Date.parse(url.searchParams.get("from")!))
      expect(to).toBe(Date.parse(url.searchParams.get("to")!))
    }
    await page.screenshot({ path: info.outputPath("session.png") })
    if (period === "permission revoked") {
      await page.route("**/diagnose/records/record-pass", (route) =>
        route.fulfill({
          status: 403,
          json: { code: 403, message: "Access denied" },
        })
      )
      await page.clock.setFixedTime(new Date("2026-10-28T12:02:00Z"))
      const refreshed = page.waitForResponse(
        (res) =>
          res.url().endsWith("/diagnose/records/record-pass") &&
          res.status() === 403
      )
      await page.evaluate(() =>
        window.dispatchEvent(new Event("visibilitychange"))
      )
      await refreshed
      await expect(page).not.toHaveURL(/[?&]detail=/)
      await expect(session).toBeHidden()
      await expect(traceDetail).toBeHidden()
      return
    }
    if (period === "at end") {
      // Leaving the source record through same-page browser history closes its overlays.
      await page.evaluate(() => {
        const next = new URL(location.href)
        next.searchParams.delete("detail")
        history.pushState(history.state, "", next)
        window.dispatchEvent(
          new PopStateEvent("popstate", { state: history.state })
        )
      })
      await expect(session).toBeHidden()
      await expect(traceDetail).toBeHidden()
      return
    }
    await page.keyboard.press("Escape")
    await expect(badge).toBeVisible()
    await expect(session).toBeHidden()
    await page.keyboard.press("Escape")
    await expect(traceDetail).toBeHidden()
    await expect(original).toBeVisible()
    expect(new URL(page.url()).searchParams.get("detail")).toBe(record.uuid)
  })
}
