import { readFileSync } from "node:fs"
import { expect, test, type Page } from "@playwright/test"
import { prepare, publicTrace, trace } from "./traceLabs.fixtures"

async function openToolResult(page: Page, markdown: string) {
  await prepare(page)
  await publicTrace(page, {
    ...trace,
    spans: trace.spans.map((span) =>
      span.span_id === "plain"
        ? {
            ...span,
            attributes: {
              ...span.attributes,
              "gen_ai.operation.name": "execute_tool",
              "gen_ai.tool.call.result": markdown,
            },
          }
        : span
    ),
  })
  await page
    .locator('[data-testid="native-chain-span"][data-span-id="plain"]')
    .click()
  return page.getByTestId("native-span-detail")
}

test("inline and popup Markdown media load on activation and retain keyboard focus", async ({
  page,
}) => {
  const requested: string[] = []
  await page.route("https://media.example/**", async (route) => {
    const { pathname } = new URL(route.request().url())
    requested.push(pathname)
    if (pathname === "/notes.txt")
      return route.fulfill({ contentType: "text/plain", body: "Inline notes" })
    return route.fulfill({
      contentType: "image/png",
      body: readFileSync(
        new URL("../fixtures/trace-media/image.fixture", import.meta.url)
      ),
    })
  })
  const detail = await openToolResult(
    page,
    [
      "![file:embedded:Notes](https://media.example/notes.txt)",
      "![image:popup:Sketch](https://media.example/sketch.png)",
    ].join("\n\n")
  )
  const inline = detail.getByRole("button", { name: /Load media\s*Notes/i })
  const popup = detail.getByRole("button", { name: /Preview\s*Sketch/i })
  await expect(inline).toBeVisible()
  await expect(popup).toBeVisible()
  expect(requested).toEqual([])

  await inline.press("Enter")
  await expect(detail.getByText("Inline notes", { exact: true })).toBeVisible()
  const hide = detail.getByRole("button", { name: /Hide media\s*Notes/i })
  await expect(hide).toBeFocused()
  await hide.press("Enter")
  await expect(detail.getByText("Inline notes", { exact: true })).toHaveCount(0)
  await expect(inline).toBeFocused()

  await popup.press("Enter")
  const dialog = page.getByRole("dialog", { name: "Sketch", exact: true })
  const image = dialog.getByRole("img", { name: "Sketch" })
  await expect(image).toHaveJSProperty("naturalWidth", 8)
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  await expect(popup).toBeFocused()
  expect(requested).toEqual(["/notes.txt", "/sketch.png"])
})

test("Markdown hover media waits for consent and exposes its source link to the keyboard", async ({
  page,
}) => {
  let requests = 0
  await page.route("https://media.example/report.txt", (route) => {
    requests++
    return route.fulfill({ status: 404, body: "" })
  })
  const detail = await openToolResult(
    page,
    "![file:hover:Report](https://media.example/report.txt)"
  )
  const trigger = detail.getByRole("button", { name: /Report/ })
  await trigger.hover()
  // Remain over the trigger beyond its hover delay to verify first-use consent.
  await page.waitForTimeout(350)
  expect(requests).toBe(0)
  await trigger.press("Enter")
  const original = page.getByRole("link", { name: "Open source", exact: true })
  await expect(original).toBeVisible()
  if (!(await original.evaluate((link) => document.activeElement === link)))
    await page.keyboard.press("Tab")
  await expect(original).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(original).toHaveCount(0)
  await expect(trigger).toBeFocused()
  expect(requests).toBe(1)

  const heading = detail.getByRole("heading", {
    name: "ordinary-tool",
    exact: true,
  })
  await heading.hover()
  await trigger.hover()
  await expect(original).toBeVisible()
  await original.hover()
  await expect(original).toBeVisible()
  await heading.hover()
  await expect(original).toHaveCount(0)
})
