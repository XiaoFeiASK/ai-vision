import { expect, test, type Page } from "@playwright/test"
import { prepare, trace } from "./traceLabs.fixtures"

test.use({ colorScheme: "light" })

const routes = [
  {
    path: "/trace-link",
    name: "Trace",
    visibleText: "MCP decision workflow",
    data: { trace, space_id: "space-a", agent_product: "Codex" },
  },
  {
    path: "/observation-link",
    name: "Observation",
    visibleText: "Theme fixture observation",
    data: {
      trace: { id: "fixture-trace" },
      observation: {
        id: "fixture-observation",
        traceId: "fixture-trace",
        name: "Theme fixture observation",
        type: "SPAN",
        latency: 0.25,
        input: { text: "Summarize a fixture trace" },
        output: { text: "Fixture trace summary" },
      },
      selected_observation_id: "fixture-observation",
      space_id: "space-a",
    },
  },
]

function savedTheme(page: Page) {
  return page.evaluate(() => localStorage.getItem("theme"))
}

async function expectTheme(page: Page, theme: "light" | "dark") {
  await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${theme}\\b`))
  await expect(page.locator("html")).toHaveCSS("color-scheme", theme)
}

function changeThemeParam(page: Page, theme: string | null) {
  return page.evaluate((theme) => {
    const url = new URL(location.href)
    if (theme === null) url.searchParams.delete("theme")
    else url.searchParams.set("theme", theme)
    // Notify the browser router of a search change in the same document.
    history.replaceState(history.state, "", url)
    dispatchEvent(new PopStateEvent("popstate", { state: history.state }))
  }, theme)
}

async function openLogin(page: Page, search = "") {
  await prepare(page)
  await page.route("**/api/**", (route) => route.fulfill({ json: { code: 0 } }))
  await page.goto(`/login${search}`)
  await expect(page.locator("form")).toBeVisible()
}

async function openSignedDetail(page: Page, scenario: (typeof routes)[number]) {
  await prepare(page)
  await page.route(`**/api/v1${scenario.path}/detail?*`, (route) =>
    route.fulfill({ json: { code: 0, data: scenario.data } })
  )
  await page.goto(`${scenario.path}?payload=fixture&sig=fixture&theme=dark`)
  await expect(
    page.getByText(scenario.visibleText, { exact: true }).first()
  ).toBeVisible()
}

for (const scenario of routes) {
  test(`signed ${scenario.name} theme stays local with a saved preference`, async ({
    page,
    context,
  }) => {
    const site = await context.newPage()
    await openLogin(site)
    await site.getByRole("button", { name: "Switch to dark theme" }).click()
    await site.getByRole("button", { name: "Switch to light theme" }).click()
    expect(await savedTheme(site)).toBe("light")

    await openSignedDetail(page, scenario)
    await expectTheme(page, "dark")
    expect(await savedTheme(page)).toBe("light")
    await expectTheme(site, "light")

    await page.keyboard.press("d")
    await expectTheme(page, "dark")
    expect(await savedTheme(page)).toBe("light")

    await changeThemeParam(page, "light")
    await expectTheme(page, "light")
    await changeThemeParam(page, "system")
    await page.emulateMedia({ colorScheme: "dark" })
    await expectTheme(page, "dark")
    await page.emulateMedia({ colorScheme: "light" })
    await expectTheme(page, "light")
    expect(await savedTheme(page)).toBe("light")

    await changeThemeParam(page, "dark")
    await expectTheme(page, "dark")
    await changeThemeParam(page, "invalid")
    await expectTheme(page, "light")
    await changeThemeParam(page, "dark")
    await expectTheme(page, "dark")
    await changeThemeParam(page, null)
    await expectTheme(page, "light")

    await changeThemeParam(page, "light")
    await site.getByRole("button", { name: "Switch to dark theme" }).click()
    await expectTheme(site, "dark")
    await expectTheme(page, "light")
    await changeThemeParam(page, null)
    await expectTheme(page, "dark")
    await page.keyboard.press("d")
    await expectTheme(page, "light")
    await expectTheme(site, "light")
    expect(await savedTheme(page)).toBe("light")

    await changeThemeParam(page, "dark")
    await expectTheme(page, "dark")
    await page.reload()
    await expect(
      page.getByText(scenario.visibleText, { exact: true }).first()
    ).toBeVisible()
    await expectTheme(page, "dark")
    expect(await savedTheme(page)).toBe("light")
    await page.close()
    await site.reload()
    await expectTheme(site, "light")
    expect(await savedTheme(site)).toBe("light")
  })

  test(`signed ${scenario.name} theme leaves an unset preference unset`, async ({
    page,
    context,
  }) => {
    await openSignedDetail(page, scenario)
    await expectTheme(page, "dark")
    expect(await savedTheme(page)).toBeNull()

    await page.reload()
    await expectTheme(page, "dark")
    expect(await savedTheme(page)).toBeNull()
    await page.close()

    const site = await context.newPage()
    await openLogin(site, "?theme=dark")
    await expectTheme(site, "light")
    expect(await savedTheme(site)).toBeNull()
    await site.emulateMedia({ colorScheme: "dark" })
    await expectTheme(site, "dark")
    await site.keyboard.press("d")
    await expectTheme(site, "light")
    expect(await savedTheme(site)).toBe("light")
    await site.reload()
    await expectTheme(site, "light")
  })
}

test("leaving a signed detail restores the site theme with the new route", async ({
  page,
}) => {
  await page.route("**/api/v1/auth/{me,refresh,csrf}", (route) =>
    route.request().url().endsWith("/csrf")
      ? route.fulfill({ json: { code: 0 } })
      : route.fulfill({ status: 401, json: { code: 401 } })
  )
  await openSignedDetail(page, routes[1])
  await expectTheme(page, "dark")

  const change = await page.evaluateHandle((detailText) => {
    const state = { switchedWhileShowingDetail: false }
    const root = document.documentElement
    const observer = new MutationObserver(() => {
      if (
        root.classList.contains("light") &&
        document.querySelector("main")?.textContent?.includes(detailText)
      ) {
        state.switchedWhileShowingDetail = true
      }
    })
    observer.observe(root, { attributes: true, attributeFilter: ["class"] })
    return { state, observer }
  }, routes[1].visibleText)

  await page.getByRole("link", { name: "AI Vision" }).click()
  await expect(page.locator("form")).toBeVisible()
  await expectTheme(page, "light")
  expect(await savedTheme(page)).toBeNull()
  const switchedWhileShowingDetail = await change.evaluate(
    ({ state, observer }) => {
      observer.disconnect()
      return state.switchedWhileShowingDetail
    }
  )
  expect(switchedWhileShowingDetail).toBe(false)
})

test("a signed route error keeps following the system theme", async ({
  page,
}) => {
  await prepare(page)
  await page.emulateMedia({ colorScheme: "dark" })
  await page.route("**/api/v1/observation-link/detail?*", (route) =>
    route.fulfill({
      json: { code: 0, data: { ...routes[1].data, trace: null } },
    })
  )
  await page.goto("/observation-link?payload=fixture&sig=fixture&theme=system")
  await expect(
    page.getByRole("heading", {
      name: /Page failed to load|Unexpected Application Error/,
    })
  ).toBeVisible()
  await expectTheme(page, "dark")
  await page.emulateMedia({ colorScheme: "light" })
  await expectTheme(page, "light")
  expect(await savedTheme(page)).toBeNull()
})
