import { expect, test, type Page } from "@playwright/test"
import { mcpPage, prepare, uiText } from "./traceLabs.fixtures"

const language = "en-US"
const billing = {
  uuid: "00000000-0000-4000-8000-000000000001",
  name: "Billing import",
  custom_name: "Billing Assistant",
}
const support = {
  uuid: "00000000-0000-4000-8000-000000000002",
  name: "Support import",
  custom_name: "Support Assistant",
}
const imported = {
  uuid: "00000000-0000-4000-8000-000000000003",
  name: "Imported Assistant",
  custom_name: null,
}
const unnamed = {
  uuid: "00000000-0000-4000-8000-000000000004",
  name: "",
  custom_name: " ",
}
const eino = {
  uuid: "00000000-0000-4000-8000-000000000005",
  agent_product: "Eino",
  agent_name: "Eino",
  runtime_type: "eino",
  category: "CUSTOM",
  name: "Eino instance",
  custom_name: "Eino alias",
}

async function fixture(
  page: Page,
  {
    billingName = billing.custom_name,
    spacePermissions = ["diagnosis.read"],
  } = {}
) {
  await prepare(page, language)
  const { unexpected } = await mcpPage(page, {
    navigate: false,
    spacePermissions,
  })
  await page.addInitScript(() =>
    localStorage.setItem(
      "ai-vision:onboarding:quality-overview:v2:reviewer",
      "done"
    )
  )
  await page.clock.setFixedTime(new Date("2026-12-01T09:00:00Z"))
  await page.route("**/api/v2/spaces/space-a/agents", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          agents: [
            ...[
              { ...billing, custom_name: billingName },
              support,
              imported,
              unnamed,
            ].map((agent) => ({
              ...agent,
              agent_product: "langfuse",
              agent_name: "langfuse",
              runtime_type: "langfuse-sdk",
              category: "BUILT_IN",
            })),
            eino,
          ],
          agent_types: [
            {
              agent_product: "langfuse",
              agent_name: "langfuse",
              display_name: "Langfuse",
              category: "BUILT_IN",
            },
            {
              agent_product: "Eino",
              agent_name: "Eino",
              display_name: "Eino Framework",
              category: "CUSTOM",
            },
          ],
        },
      },
    })
  )
  await page.route("**/api/v1/spaces/space-a/members", (route) =>
    route.fulfill({ json: { code: 0, data: { items: [] } } })
  )
  const requests: URL[] = []
  await page.route("**/api/v1/spaces/space-a/diagnose/**", (route) => {
    const url = new URL(route.request().url())
    const ok = (data: unknown) => route.fulfill({ json: { code: 0, data } })
    switch (url.pathname.split("/diagnose/")[1]) {
      case "jobs":
      case "diagnosers":
        requests.push(url)
        return ok({ items: [], total: 0 })
      case "model-connections":
        return ok({ items: [], total: 0 })
      case "diagnoser/trace-sample":
        return ok({ samples: [] })
      case "runs/options":
        return ok({ can_execute: false, diagnosers: [] })
      default:
        return route.fallback()
    }
  })
  return { requests, unexpected }
}

const longProjectName = "BillingAssistant".repeat(6) + "Prod"

for (const path of ["badcase", "diagnosers", "diagnose-jobs"]) {
  test(`${path} fits the full project name at a narrow viewport`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const { unexpected } = await fixture(page, {
      billingName: longProjectName,
      spacePermissions: ["diagnosis.read", "diagnosis.manage"],
    })
    await page.goto(`/${path}?spaceId=space-a&agent_uuid=${billing.uuid}`)
    const crumb = agentBreadcrumb(page)
    await expect(crumb).toHaveText(longProjectName)
    await page.screenshot({
      path: testInfo.outputPath("narrow-header.png"),
      animations: "disabled",
    })

    // A flex item can fit while its text overflows or is clipped.
    const bounds = await crumb.evaluate((node) => {
      const label = document.createRange()
      label.selectNodeContents(node)
      const { left, right } = label.getBoundingClientRect()
      const header = node.closest("nav")!.parentElement!.getBoundingClientRect()
      return {
        left,
        right,
        minLeft: Math.max(0, header.left),
        maxRight: Math.min(window.innerWidth, header.right),
      }
    })
    expect.soft(bounds.left).toBeGreaterThanOrEqual(bounds.minLeft - 1)
    expect.soft(bounds.right).toBeLessThanOrEqual(bounds.maxRight + 1)

    if (path === "diagnosers") {
      const create = page.getByRole("button", {
        name: uiText(language, "diagnose.diagnoser.create"),
        exact: true,
      })
      await expect(create).toBeInViewport({ ratio: 1 })
      await create.click()
      await expect(
        page.getByRole("dialog", {
          name: uiText(language, "diagnose.diagnoser.createTitle"),
        })
      ).toBeVisible()
    }
    expect(unexpected).toEqual([])
  })
}

function agentSelector(page: Page) {
  return page.locator("header").getByRole("button", {
    name: new RegExp(`^${uiText(language, "agent.selectAgent")}:`),
  })
}

function agentBreadcrumb(page: Page) {
  return page
    .getByRole("navigation", { name: "breadcrumb" })
    .locator("[data-slot=breadcrumb-page]")
    .nth(1)
}

async function selectAgent(page: Page, label: string) {
  await agentSelector(page).click()
  await page
    .getByRole("menuitem")
    .filter({ has: page.getByText(label, { exact: true }) })
    .click()
  await expect(agentSelector(page)).toHaveText(label)
}

async function expectScopedRequests(
  requests: URL[],
  endpoints: string[],
  uuid: string
) {
  await expect
    .poll(() => new Set(requests.map((url) => url.pathname.split("/").at(-1))))
    .toEqual(new Set(endpoints))
  expect(
    new Set(requests.map((url) => url.searchParams.get("agent_uuid")))
  ).toEqual(new Set([uuid]))
}

for (const { path, endpoints, emptyStateKey } of [
  {
    path: "badcase",
    endpoints: ["jobs"],
    emptyStateKey: "diagnose.overview.emptyCreateDesc",
  },
  {
    path: "diagnosers",
    endpoints: ["diagnosers", "jobs"],
    emptyStateKey: "diagnose.diagnoser.emptyNoMatch",
  },
  {
    path: "diagnose-jobs",
    endpoints: ["diagnosers", "jobs"],
    emptyStateKey: "diagnose.job.emptyTitle",
  },
]) {
  test(`${path} uses the selected Langfuse project label and UUID`, async ({
    page,
  }, testInfo) => {
    const { requests, unexpected } = await fixture(page)
    const space = `/${path}?spaceId=space-a`
    await page.goto(`${space}&agent=langfuse&agent_uuid=${billing.uuid}`)
    const crumb = agentBreadcrumb(page)
    const emptyState = page.getByText(uiText(language, emptyStateKey), {
      exact: true,
    })
    await expect(agentSelector(page)).toHaveText(billing.custom_name)
    await expectScopedRequests(requests, endpoints, billing.uuid)
    await expect(crumb).toBeVisible()
    await expect(emptyState).toBeVisible()
    await page.screenshot({
      path: testInfo.outputPath("billing.png"),
      animations: "disabled",
    })
    await expect(crumb).toHaveText(billing.custom_name)

    requests.length = 0
    await selectAgent(page, support.custom_name)
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === `/${path}` &&
        url.searchParams.get("agent") === "langfuse" &&
        url.searchParams.get("agent_uuid") === support.uuid
    )
    await expectScopedRequests(requests, endpoints, support.uuid)
    await expect(crumb).toHaveText(support.custom_name)
    await expect(emptyState).toBeVisible()
    await page.screenshot({
      path: testInfo.outputPath("support.png"),
      animations: "disabled",
    })

    // Leave another instance selected before loading the UUID-only link.
    await selectAgent(page, billing.custom_name)
    await expect(crumb).toHaveText(billing.custom_name)
    const deepLink = `${space}&agent_uuid=${support.uuid}`
    await page.goto(deepLink)
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === `/${path}` &&
        !url.searchParams.has("agent") &&
        url.searchParams.get("agent_uuid") === support.uuid
    )
    await expect(agentSelector(page)).toHaveText(support.custom_name)
    await expect(crumb).toHaveText(support.custom_name)

    requests.length = 0
    await page.reload()
    await expect(agentSelector(page)).toHaveText(support.custom_name)
    await expect(crumb).toHaveText(support.custom_name)
    await expectScopedRequests(requests, endpoints, support.uuid)
    expect(unexpected).toEqual([])
  })
}

test("Langfuse falls back to its instance or catalog label and Eino keeps its catalog label", async ({
  page,
}) => {
  const { unexpected } = await fixture(page)
  await page.goto(`/diagnosers?spaceId=space-a&agent_uuid=${imported.uuid}`)
  await expect(agentSelector(page)).toHaveText("Imported Assistant")
  await expect(agentBreadcrumb(page)).toHaveText("Imported Assistant")

  await selectAgent(page, "Langfuse")
  await expect(agentBreadcrumb(page)).toHaveText("Langfuse")
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("agent_uuid") === unnamed.uuid
  )

  await selectAgent(page, "Eino Framework")
  await expect(agentBreadcrumb(page)).toHaveText("Eino Framework")
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("agent_uuid") === eino.uuid
  )
  expect(unexpected).toEqual([])
})
