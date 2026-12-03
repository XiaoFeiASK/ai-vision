import { expect, test } from "@playwright/test"
import { qualityPage } from "./qualityOverview.fixtures"
import { trace, uiText } from "./traceLabs.fixtures"

const sessionId = "checkout-conversation"
const traceTime = trace.spans[0].start_time_unix_nano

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
    const record = {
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
