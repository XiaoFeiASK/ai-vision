import { expect, test } from "@playwright/test"
import {
  guideAgent,
  guideFixture,
  guideSpace,
  type FixtureState,
} from "./productGuide.fixtures"
import { uiText } from "./traceLabs.fixtures"

const text = (key: string) => uiText("en-US", key)

test("a failed Agent removal keeps its retry context and succeeds on retry", async ({
  page,
}, testInfo) => {
  const state: FixtureState = {
    runs: 0,
    unexpected: [],
    agentRemovalFailures: 1,
  }
  await page.addInitScript(() => localStorage.setItem("language", "en-US"))
  await page.route("**/api/**", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const body = request.postData() ? request.postDataJSON() : null
    const result = guideFixture(
      url.pathname,
      request.method(),
      body,
      state,
      url.searchParams
    )
    await route.fulfill({ status: result.status, json: result.body })
  })

  await page.goto(`/access?spaceId=${guideSpace}`)
  const card = page
    .locator(".group.relative")
    .filter({ hasText: "EZsell（测试响应）" })
  await expect(card).toBeVisible()

  await card
    .getByRole("button", { name: text("agentAccess.removeAgent") })
    .click()
  await page
    .getByRole("menuitem", { name: text("agentAccess.removeFromChannel") })
    .click()
  const dialog = page.getByRole("alertdialog")
  await expect(dialog).toBeVisible()

  const failedRequest = page.waitForResponse(
    (response) =>
      response
        .url()
        .endsWith(
          `/api/v1/spaces/${guideSpace}/agents/${guideAgent}/disable`
        ) && response.request().method() === "POST"
  )
  await dialog
    .getByRole("button", {
      name: text("agentAccess.confirmRemove"),
      exact: true,
    })
    .click()
  expect((await failedRequest).status()).toBe(503)
  await expect
    .poll(async () => {
      if (!(await dialog.isVisible())) return "closed"
      return (await dialog.getByRole("alert").isVisible()) ? "error" : "open"
    })
    .not.toBe("open")
  await page.screenshot({
    path: testInfo.outputPath("agent-removal-failure.png"),
    animations: "disabled",
  })

  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole("alert")).toContainText(
    text("agentAccess.removeFailed").replace("{{name}}", "EZsell（测试响应）")
  )
  await expect(card).toBeVisible()
  await expect(
    dialog.getByRole("button", { name: text("common.cancel"), exact: true })
  ).toBeEnabled()

  const retryRequest = page.waitForResponse(
    (response) =>
      response
        .url()
        .endsWith(
          `/api/v1/spaces/${guideSpace}/agents/${guideAgent}/disable`
        ) && response.request().method() === "POST"
  )
  await dialog
    .getByRole("button", {
      name: text("agentAccess.retryRemove"),
      exact: true,
    })
    .click()
  expect((await retryRequest).status()).toBe(200)
  await expect(dialog).toBeHidden()
  await expect(card).toHaveCount(0)
  expect(state.agentRemovalAttempts).toBe(2)
  expect(state.agentRemoved).toBe(true)
  expect(state.unexpected).toEqual([])
})
