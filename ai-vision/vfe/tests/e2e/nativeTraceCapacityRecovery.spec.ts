import { readFileSync } from "node:fs"
import { expect, test } from "@playwright/test"
import {
  mcpPage,
  prepare,
  projectCurrentTraceListPreview,
  uiText,
} from "./traceLabs.fixtures"

// Captured from the real SeekDB -> SigNoz HTTP -> Django provider test.
// Browser authentication/configuration and error responses remain fixtures.
const recovered = projectCurrentTraceListPreview(
  JSON.parse(
    readFileSync(
      new URL(
        "../../../../docs/testing/evidence/trace-summary-pagination-20261212/recovered-page-20.json",
        import.meta.url
      ),
      "utf8"
    )
  )
)

for (const language of ["en-US", "zh-CN", "ja-JP"] as const) {
  test(`recovered Trace list and separate capacity protections (${language})`, async ({
    page,
  }, testInfo) => {
    expect(recovered.meta).toMatchObject({
      totalItems: 42,
      complete: true,
      singleSnapshot: true,
      queryMode: "prepared_summary",
    })
    expect(recovered.data).toHaveLength(20)
    expect(recovered.data[0]).toMatchObject({
      trace_id: "00000000000000000000000000000027",
      span_count: 360,
      ioPreview: {
        version: "native-trace-preview-v2",
        inputTruncated: true,
        complete: true,
        inputSource: null,
        outputSource: null,
      },
    })
    await page.setViewportSize({ width: 1440, height: 1000 })
    await page.emulateMedia({ reducedMotion: "reduce" })
    await prepare(page, language)
    await mcpPage(page, { navigate: false })
    await page.route("**/api/v2/spaces/space-a/agents", (route) =>
      route.fulfill({
        json: {
          code: 0,
          data: {
            agents: [
              {
                uuid: "agent",
                agent_product: "OpenCode",
                agent_name: "OpenCode",
                runtime_type: "opencode",
                category: "agent",
              },
            ],
            agent_types: [],
          },
        },
      })
    )
    let failureCode: 0 | 3036 | 3037 = 0
    const responses: number[] = []
    await page.route("**/signoz/traces/list", (route) => {
      const params = route.request().postDataJSON()
      expect(params.page).toBe(1)
      expect(params.limit).toBe(20)
      expect(params.orderBy).toBe("start_time_unix_nano.desc")
      responses.push(failureCode)
      if (failureCode) {
        return route.fulfill({
          status: failureCode === 3036 ? 413 : 429,
          headers: failureCode === 3037 ? { "Retry-After": "1" } : {},
          json: {
            code: failureCode,
            message:
              failureCode === 3036
                ? "Trace request exceeds the byte budget"
                : "Trace query capacity is busy; retry shortly",
          },
        })
      }
      return route.fulfill({ json: { code: 0, data: recovered } })
    })
    await page.route("**/signoz/traces/io", (route) =>
      route.fulfill({ json: { code: 0, data: { data: [] } } })
    )
    const query = new URLSearchParams({
      spaceId: "space-a",
      agent: "OpenCode",
      agent_uuid: "agent",
      from: "2026-12-11T00:00:00.000Z",
      to: "2026-12-11T00:01:00.000Z",
    })
    const label = (key: string) => uiText(language, key)
    const rows = page.getByRole("row").filter({ hasText: "fixture" })
    const total = label("common.total").replace("{{count}}", "42")
    const capacity = page.getByText(label("traceFilters.queryCapacity"))
    const loadFailure = page.getByText(label("traceLabels.dataLoadFailed"))
    const busy = page
      .getByRole("alert")
      .filter({ hasText: label("traceLabels.listBusy") })
    await page.goto(`/trace?${query}`)
    await expect(rows).toHaveCount(20)
    await expect(page.getByText(total, { exact: true }).first()).toBeVisible()
    await expect(rows.first()).toContainText("360")
    await expect(rows.first()).toContainText("done")
    await expect(capacity).toHaveCount(0)
    await page.screenshot({
      path: testInfo.outputPath(`recovered-list-${language}.png`),
      animations: "disabled",
    })

    failureCode = 3036
    responses.length = 0
    await page.reload()
    await expect(capacity).toBeVisible()
    await expect(rows).toHaveCount(0)
    expect(responses).toEqual([3036])
    await page.screenshot({
      path: testInfo.outputPath(`byte-capacity-${language}.png`),
      animations: "disabled",
    })

    failureCode = 3037
    responses.length = 0
    await page.reload()
    await expect(busy).toBeVisible()
    await expect(loadFailure).toHaveCount(0)
    await expect(capacity).toHaveCount(0)
    await expect(rows).toHaveCount(0)
    expect(responses).toEqual([3037, 3037])
    const retry = page.getByRole("button", {
      name: label("common.retry"),
      exact: true,
    })
    await expect(retry).toBeVisible()
    await page.screenshot({
      path: testInfo.outputPath(`concurrency-busy-${language}.png`),
      animations: "disabled",
    })
    failureCode = 0
    await retry.click()
    await expect(rows).toHaveCount(20)
    await expect(rows.first()).toContainText("360")
    await expect(loadFailure).toHaveCount(0)
    await expect(busy).toHaveCount(0)
    expect(responses).toEqual([3037, 3037, 0])
  })
}
