import { expect, test, type Page } from "@playwright/test"
import {
  guideFixture,
  guideSpace,
  guideStart,
  type FixtureState,
} from "./productGuide.fixtures"
import { prepare, uiText } from "./traceLabs.fixtures"

const secondAgentName = "Langfuse instance B"
const secondAgentUuid = "22222222-2222-4222-8222-222222222222"
const secondTraceName = "Trace from instance B"
const listPath = `/api/v1/spaces/${guideSpace}/lf/traces/list`
const from = "2026-11-11T00:00:00.000Z"
const to = "2026-11-12T00:00:00.000Z"

test.use({ timezoneId: "UTC" })

async function mockSpace(page: Page) {
  await prepare(page)
  await page.clock.setFixedTime(new Date("2026-11-12T00:00:00Z"))
  const state: FixtureState = {
    runs: 0,
    unexpected: [],
    secondApp: secondAgentName,
  }
  const listRequests: { agent_product: string; agent_uuid: string }[] = []

  await page.route("**/api/**", (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const body = request.postData() ? request.postDataJSON() : null
    const ok = (data: unknown) =>
      route.fulfill({ json: { code: 0, message: "success", data } })

    if (url.pathname.endsWith("/datasource-config"))
      return ok({ traceSources: ["langfuse"], defaultSource: "langfuse" })

    if (url.pathname === listPath && request.method() === "POST") {
      const { agent_product, agent_uuid } = body
      listRequests.push({ agent_product, agent_uuid })
      const instance = agent_uuid === secondAgentUuid ? "B" : "A"
      return ok({
        data: [
          {
            id: `fixture-trace-${instance.toLowerCase()}`,
            name: `Trace from instance ${instance}`,
            timestamp: "2026-11-11T01:00:00.000Z",
            latency: 1,
            environment: "fixture",
            tags: [],
            observations: [],
            scores: [],
          },
        ],
        meta: { page: 1, limit: 20, totalItems: 1, totalPages: 1 },
      })
    }

    if (/\/lf\/traces\/(io|usage)$/.test(url.pathname)) return ok({ data: [] })

    const result = guideFixture(
      url.pathname,
      request.method(),
      body,
      state,
      url.searchParams
    )
    return route.fulfill({ status: result.status, json: result.body })
  })
  return listRequests
}

async function selectSecondInstance(page: Page, dashboardUrl: string) {
  await page.goto(dashboardUrl)
  await page.getByRole("button", { name: /^Select Agent:/i }).click()
  await page.getByRole("menuitem", { name: secondAgentName }).click()
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("agent_uuid") === secondAgentUuid
  )
}

function traceSidebarLink(page: Page) {
  return page.getByRole("link", { name: "Trace", exact: true })
}

test("a copied sidebar Trace link selects the instance on cold start and reload", async ({
  page,
  browser,
}, info) => {
  await mockSpace(page)
  await selectSecondInstance(page, guideStart)
  const copiedLink = await traceSidebarLink(page).evaluate(
    (link: HTMLAnchorElement) => link.href
  )
  const { pathname, searchParams: params } = new URL(copiedLink)
  expect(pathname).toBe("/trace")
  expect.soft(params.get("agent_uuid")).toBe(secondAgentUuid)
  expect(params.get("spaceId")).toBe(guideSpace)
  expect(params.get("agent")).toBe("langfuse")
  expect(params.get("range")).toBe("7d")

  const coldContext = await browser.newContext({
    viewport: page.viewportSize(),
    timezoneId: "UTC",
    serviceWorkers: "block",
  })
  try {
    const freshTab = await coldContext.newPage()
    const listRequests = await mockSpace(freshTab)
    await freshTab.goto(copiedLink)
    const trace = freshTab.getByRole("cell", {
      name: /^Trace from instance [AB]$/,
    })
    await expect(trace).toBeVisible()
    await freshTab.screenshot({
      path: info.outputPath("copied-trace-link.png"),
      animations: "disabled",
    })
    await expect.soft(trace).toHaveText(secondTraceName, { timeout: 1_000 })
    await expect
      .soft(
        freshTab.getByRole("button", {
          name: `${uiText("en-US", "agent.selectAgent")}: ${secondAgentName}`,
          exact: true,
        })
      )
      .toBeVisible({ timeout: 1_000 })
    expect
      .soft(listRequests.splice(0))
      .toEqual([{ agent_product: "langfuse", agent_uuid: secondAgentUuid }])

    await freshTab.reload()
    await expect(trace).toBeVisible()
    await expect.soft(trace).toHaveText(secondTraceName, { timeout: 1_000 })
    expect
      .soft(listRequests)
      .toEqual([{ agent_product: "langfuse", agent_uuid: secondAgentUuid }])
    expect
      .soft(new URL(freshTab.url()).searchParams.get("agent_uuid"))
      .toBe(secondAgentUuid)
  } finally {
    await coldContext.close()
  }

  await traceSidebarLink(page).click()
  await expect(page.getByRole("cell", { name: secondTraceName })).toBeVisible()
})

test("a UUID-only Dashboard link opens the selected Trace instance in a fresh context", async ({
  page,
  browser,
}) => {
  await mockSpace(page)
  await page.goto(
    `/dashboard?spaceId=${guideSpace}&agent_uuid=${secondAgentUuid}&range=7d`
  )
  await expect(
    page.getByRole("button", {
      name: `${uiText("en-US", "agent.selectAgent")}: ${secondAgentName}`,
      exact: true,
    })
  ).toBeVisible()
  const href = await traceSidebarLink(page).evaluate(
    (link: HTMLAnchorElement) => link.href
  )
  expect
    .soft(new URL(href).searchParams.get("agent_uuid"))
    .toBe(secondAgentUuid)

  const freshTab = await browser.newPage()
  try {
    const requests = await mockSpace(freshTab)
    await freshTab.goto(href)
    const trace = freshTab.getByRole("cell", {
      name: /^Trace from instance [AB]$/,
    })
    await expect(trace).toBeVisible()
    expect
      .soft(requests[0])
      .toEqual({ agent_product: "langfuse", agent_uuid: secondAgentUuid })
    await expect(trace).toHaveText(secondTraceName, { timeout: 1_000 })
  } finally {
    await freshTab.close()
  }
})

test("sidebar keeps management links Space-scoped with an instance selected", async ({
  page,
}) => {
  await mockSpace(page)
  const dashboard = new URL(guideStart, "http://fixture.invalid")
  dashboard.searchParams.delete("range")
  dashboard.searchParams.set("from", from)
  dashboard.searchParams.set("to", to)
  dashboard.searchParams.set("fixture_only", "dashboard")
  await selectSecondInstance(page, dashboard.pathname + dashboard.search)

  const traceHref = await traceSidebarLink(page).evaluate(
    (link: HTMLAnchorElement) => link.href
  )
  expect(Object.fromEntries(new URL(traceHref).searchParams)).toEqual({
    agent: "langfuse",
    agent_uuid: secondAgentUuid,
    spaceId: guideSpace,
    from,
    to,
  })

  for (const key of ["access", "modelConnections", "plugins", "settings"]) {
    const href = await page
      .getByRole("link", { name: uiText("en-US", `nav.${key}`), exact: true })
      .evaluate((link: HTMLAnchorElement) => link.href)
    expect(Object.fromEntries(new URL(href).searchParams)).toEqual({
      spaceId: guideSpace,
    })
  }

  const pricingHref = await page
    .getByRole("link", { name: /^Model pricing/ })
    .evaluate((link: HTMLAnchorElement) => link.href)
  expect(Object.fromEntries(new URL(pricingHref).searchParams)).toEqual({
    spaceId: guideSpace,
    from,
    to,
  })

  await page.goto(
    `/settings?spaceId=${guideSpace}&agent=langfuse&agent_uuid=${secondAgentUuid}`
  )
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/settings" &&
      !url.searchParams.has("agent") &&
      url.searchParams.get("agent_uuid") === secondAgentUuid
  )
  const managementTraceHref = await traceSidebarLink(page).evaluate(
    (link: HTMLAnchorElement) => link.href
  )
  expect(new URL(managementTraceHref).searchParams.has("agent_uuid")).toBe(
    false
  )
})
