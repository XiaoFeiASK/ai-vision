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
    if (result.networkError) {
      await route.abort(result.networkError)
      return
    }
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
  const retry = dialog.getByRole("button", {
    name: text("agentAccess.retryRemove"),
    exact: true,
  })
  await expect(retry).toBeVisible()

  const retryRequest = page.waitForResponse(
    (response) =>
      response
        .url()
        .endsWith(
          `/api/v1/spaces/${guideSpace}/agents/${guideAgent}/disable`
        ) && response.request().method() === "POST"
  )
  await retry.click()
  expect((await retryRequest).status()).toBe(200)
  await expect(dialog).toBeHidden()
  await expect(card).toHaveCount(0)
  expect(state.agentRemovalAttempts).toBe(2)
  expect(state.agentRemoved).toBe(true)
  expect(state.unexpected).toEqual([])
})

test("a lost Agent removal response is reconciled when retry confirms it was already removed", async ({
  page,
}) => {
  const state: FixtureState = {
    runs: 0,
    unexpected: [],
    agentRemovalLostResponses: 1,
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
    if (result.networkError) {
      await route.abort(result.networkError)
      return
    }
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

  await dialog
    .getByRole("button", {
      name: text("agentAccess.confirmRemove"),
      exact: true,
    })
    .click()

  await expect(dialog.getByRole("alert")).toHaveText(
    text("agentAccess.removeOutcomeUnknown").replace(
      "{{name}}",
      "EZsell（测试响应）"
    )
  )
  await expect(dialog.getByRole("alert")).not.toContainText(
    "still in your Agent channel"
  )
  await expect(card).toBeVisible()
  expect(state.agentRemovalAttempts).toBe(1)
  expect(state.agentRemoved).toBe(true)

  const cancel = dialog.getByRole("button", {
    name: text("common.cancel"),
    exact: true,
  })
  const retry = dialog.getByRole("button", {
    name: text("agentAccess.retryRemove"),
    exact: true,
  })
  await expect(cancel).toBeEnabled()
  await expect(retry).toBeEnabled()

  const confirmationResponse = page.waitForResponse(
    (response) =>
      response
        .url()
        .endsWith(
          `/api/v1/spaces/${guideSpace}/agents/${guideAgent}/disable`
        ) && response.request().method() === "POST"
  )
  await retry.click()
  const confirmedRemoved = await confirmationResponse
  expect(confirmedRemoved.status()).toBe(400)
  expect(await confirmedRemoved.json()).toMatchObject({ code: 1011 })

  await expect(dialog).toBeHidden()
  await expect(card).toHaveCount(0)
  expect(state.agentRemovalAttempts).toBe(2)
  expect(state.agentRemoved).toBe(true)
  expect(state.unexpected).toEqual([])
})
