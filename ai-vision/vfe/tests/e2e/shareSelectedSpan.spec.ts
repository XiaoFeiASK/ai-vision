import { expect, test } from "@playwright/test"
import { mcpPage, prepare, trace } from "./traceLabs.fixtures"

test.use({ timezoneId: "UTC" })

const selectedSpanId = "mcp"
const selectedSpanName = "github.search"
const nestedTrace = {
  ...trace,
  spans: trace.spans.map((span) =>
    span.span_id === selectedSpanId
      ? { ...span, parent_span_id: "model" }
      : span
  ),
}

function shareData(focusSpanId?: string) {
  return {
    code: 0,
    data: {
      resource_type: "trace",
      trace: focusSpanId ? nestedTrace : trace,
      ...(focusSpanId ? { focus_span_id: focusSpanId } : {}),
      protocol: "signoz",
      space_id: "space-a",
      agent_product: "Codex",
      share_info: {
        sharer_name: "Reviewer",
        created_at: "2026-10-16T00:00:00Z",
        expires_at: "2099-01-01T00:00:00Z",
      },
    },
  }
}

test("selected span links keep their ancestor path and full Trace remains explicit", async ({
  context,
  page,
}) => {
  await prepare(page, "en-US")
  const fixture = await mcpPage(page, { traceDetail: true })
  const generatedBodies: Record<string, unknown>[] = []
  await page.route("**/spaces/space-a/share-links/generate", (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>
    generatedBodies.push(body)
    const params = new URLSearchParams({
      payload: body.focus_span_id ? "selected" : "full",
      sig: "fixture",
    })
    return route.fulfill({
      json: {
        code: 0,
        data: {
          url: `/share/trace?${params}`,
          expires_at: "2026-12-23T00:00:00Z",
        },
      },
    })
  })
  await page.route("**/api/v1/share/data?*", (route) => {
    const payload = new URL(route.request().url()).searchParams.get("payload")
    return route.fulfill({
      json: shareData(payload === "selected" ? selectedSpanId : undefined),
    })
  })

  await page
    .locator(
      `[data-testid="native-chain-span"][data-span-id="${selectedSpanId}"]`
    )
    .click()
  await page.getByRole("button", { name: "Share Link", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: /^Share Link - / })
  const link = dialog.getByRole("textbox")
  await expect(link).toHaveValue(/payload=selected/)
  await expect(
    dialog.getByRole("radio", { name: /Selected step/ })
  ).toBeChecked()
  await expect(
    dialog.getByText(`Open at: ${selectedSpanName} · Error`, {
      exact: true,
    })
  ).toBeVisible()
  expect(generatedBodies.at(-1)?.focus_span_id).toBe(selectedSpanId)
  const selectedUrl = new URL(await link.inputValue(), page.url()).href

  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await dialog.getByRole("button", { name: "Copy Link", exact: true }).click()
  await expect(
    dialog.getByRole("button", { name: "Copied", exact: true })
  ).toBeVisible()
  await dialog.getByRole("radio", { name: /Full Trace/ }).check()
  await expect(link).toHaveValue(/payload=full/)
  expect(generatedBodies.at(-1)).not.toHaveProperty("focus_span_id")
  await expect(
    dialog.getByRole("button", { name: "Copy Link", exact: true })
  ).toBeVisible()

  await page.goto(selectedUrl)
  await expect(
    page.locator(
      `[data-testid="native-span-detail"][data-span-id="${selectedSpanId}"]`
    )
  ).toBeVisible()
  await expect(
    page.locator('[data-testid="native-chain-span"][data-span-id="model"]')
  ).toBeVisible()
  await expect(
    page.locator(
      `[data-testid="native-chain-span"][data-span-id="${selectedSpanId}"]`
    )
  ).toBeVisible()
  expect(fixture.unexpected).toEqual([])
})

test("root span shares keep the full Trace behavior", async ({ page }) => {
  await prepare(page, "en-US")
  const fixture = await mcpPage(page, { traceDetail: true })
  await page.route("**/spaces/space-a/share-links/generate", (route) => {
    expect(route.request().postDataJSON()).not.toHaveProperty("focus_span_id")
    return route.fulfill({
      json: {
        code: 0,
        data: {
          url: "/share/trace?payload=full&sig=fixture",
          expires_at: "2026-12-23T00:00:00Z",
        },
      },
    })
  })

  await page
    .locator('[data-testid="native-chain-span"][data-span-id="root"]')
    .click()
  await page.getByRole("button", { name: "Share Link", exact: true }).click()

  const dialog = page.getByRole("dialog", { name: /^Share Link - / })
  await expect(dialog.getByRole("textbox")).toHaveValue(/payload=full/)
  await expect(dialog.getByRole("radio")).toHaveCount(0)
  expect(fixture.unexpected).toEqual([])
})

test("legacy links keep opening the full Trace without a missing-step notice", async ({
  page,
}) => {
  await prepare(page, "en-US")
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/api/v1/share/data")
      return route.fulfill({ json: shareData() })
    return route.fulfill({
      status: 500,
      json: { code: 500, message: `Unexpected API: ${path}` },
    })
  })

  await page.goto("/share/trace?payload=fixture&sig=fixture")

  await expect(
    page.locator('[data-testid="native-chain-span"][data-span-id="mcp"]')
  ).toBeVisible()
  await expect(
    page.getByText("The requested step is unavailable", { exact: false })
  ).toHaveCount(0)
  await expect(page.getByTestId("native-span-detail")).toHaveCount(0)
})

test("an unavailable target opens the full Trace and explains the fallback", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await prepare(page, "en-US")
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/api/v1/share/data")
      return route.fulfill({ json: shareData("deleted-span") })
    return route.fulfill({
      status: 500,
      json: { code: 500, message: `Unexpected API: ${path}` },
    })
  })

  await page.goto("/share/trace?payload=fixture&sig=fixture")

  await expect(
    page.getByText(
      "The requested step is unavailable in this shared Trace. The full Trace is shown instead.",
      { exact: true }
    )
  ).toBeVisible()
  await expect(page.getByTestId("trace-tree-pane")).toBeVisible()
  await expect(
    page.locator('[data-testid="native-chain-span"][data-span-id="mcp"]')
  ).toBeVisible()
  await expect(page.getByTestId("native-span-detail")).toHaveCount(0)
})
