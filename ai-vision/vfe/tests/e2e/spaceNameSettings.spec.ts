import { expect, test } from "@playwright/test"
import { mcpPage, prepare, uiText } from "./traceLabs.fixtures"

const success = (data: unknown) => ({
  json: { code: 0, message: "success", data },
})

function makeSpace(id: string, name: string) {
  return {
    space_id: id,
    name,
    type: 2,
    scope: 1,
    description: null,
    billing_owner: null,
    creator_name: "Reviewer",
    owner_uuid: "reviewer",
    is_owner: true,
    can_manage_admins: true,
    can_transfer_ownership: true,
    member_count: 1,
    agent_count: 1,
    status: 1,
    gmt_create: "2026-11-01T00:00:00Z",
    role: 1,
    permissions: ["space.read", "space.settings.manage"],
    collaboration_enabled: true,
  }
}

test("a Space admin can save a new name and read it back", async ({ page }) => {
  const language = "en-US"
  const tr = (key: string) => uiText(language, key)
  const spacesPath = "/api/v1/spaces"
  const settingsPath = `${spacesPath}/space-a/settings`
  const originalName = "Review space"
  const updatedName = "Renamed review space"
  const space = makeSpace("space-a", originalName)

  await prepare(page, language)
  await mcpPage(page, { navigate: false })
  await page.route(`**${spacesPath}`, (route) =>
    route.fulfill(success({ items: [space] }))
  )
  await page.route(`**${spacesPath}/space-a/members`, (route) =>
    route.fulfill(success({ items: [], total: 0, role: space.role }))
  )
  await page.route(`**${settingsPath}`, (route) => {
    const request = route.request()
    switch (request.method()) {
      case "GET":
        return route.fulfill(success(space))
      case "PATCH":
        space.name = request.postDataJSON().name
        return route.fulfill(success(space))
      default:
        return route.fulfill({
          status: 405,
          json: { code: 405, message: "Method not allowed" },
        })
    }
  })

  await page.goto("/settings?spaceId=space-a")
  const settings = page.getByRole("tabpanel", {
    name: tr("spaceSettings.page.basic"),
  })
  await expect(settings.getByText(originalName, { exact: true })).toBeVisible()
  await expect(page.getByTitle(originalName)).toBeVisible()
  await settings
    .getByRole("button", { name: tr("spaceSettings.page.editSpaceName") })
    .click()
  await settings
    .getByRole("textbox", { name: tr("spaceSettings.page.spaceName") })
    .fill(`  ${updatedName}  `)
  await settings
    .getByRole("button", { name: tr("common.save"), exact: true })
    .click()

  const confirmation = page.getByRole("alertdialog", {
    name: tr("spaceSettings.page.confirmRename"),
  })
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === settingsPath &&
        response.request().method() !== "GET"
    ),
    confirmation
      .getByRole("button", { name: tr("spaceSettings.page.confirmUpdate") })
      .click(),
  ])
  const request = response.request()
  expect(request.method()).toBe("PATCH")
  expect(request.postDataJSON()).toEqual({ name: updatedName })
  expect(request.headers()["x-csrftoken"]).toBe("fixture-csrf")
  expect(response.ok()).toBe(true)

  await expect(settings.getByText(updatedName, { exact: true })).toBeVisible()
  await expect(page.getByTitle(updatedName)).toBeVisible()

  await page.reload()
  await expect(settings.getByText(updatedName, { exact: true })).toBeVisible()
})

test("switching Spaces resets an active name edit and open confirmation", async ({
  page,
}) => {
  const language = "en-US"
  const tr = (key: string) => uiText(language, key)
  const spacesPath = "/api/v1/spaces"
  const alphaName = "Alpha review space"
  const betaName = "Beta review space"
  const draftForAlpha = "Draft intended for Alpha"
  const draftForBeta = "Draft intended for Beta"
  const alpha = makeSpace("space-a", alphaName)
  const beta = makeSpace("space-b", betaName)
  const patches: { path: string; body: unknown }[] = []

  await prepare(page, language)
  await mcpPage(page, { navigate: false, multipleScopes: true })
  await page.route(`**${spacesPath}`, (route) =>
    route.fulfill(success({ items: [alpha, beta] }))
  )
  for (const space of [alpha, beta]) {
    await page.route(`**${spacesPath}/${space.space_id}/members`, (route) =>
      route.fulfill(success({ items: [], total: 0, role: space.role }))
    )
    await page.route(`**${spacesPath}/${space.space_id}/settings`, (route) => {
      const request = route.request()
      if (request.method() === "GET") return route.fulfill(success(space))
      if (request.method() === "PATCH") {
        patches.push({
          path: new URL(request.url()).pathname,
          body: request.postDataJSON(),
        })
        space.name = request.postDataJSON().name
        return route.fulfill(success(space))
      }
      return route.fulfill({
        status: 405,
        json: { code: 405, message: "Method not allowed" },
      })
    })
  }

  await page.goto("/settings?spaceId=space-a")
  const settings = page.getByRole("tabpanel", {
    name: tr("spaceSettings.page.basic"),
  })
  const nameInput = settings.getByRole("textbox", {
    name: tr("spaceSettings.page.spaceName"),
  })
  const renameDialog = page.getByRole("alertdialog", {
    name: tr("spaceSettings.page.confirmRename"),
  })

  await expect(settings.getByText(alphaName, { exact: true })).toBeVisible()
  await settings
    .getByRole("button", { name: tr("spaceSettings.page.editSpaceName") })
    .click()
  await nameInput.fill(draftForAlpha)

  await page.getByRole("button", { name: alphaName, exact: true }).click()
  await page.getByRole("menuitem", { name: betaName, exact: true }).click()

  await expect(page).toHaveURL(/[?&]spaceId=space-b(?:&|$)/)
  await expect(settings.getByText(betaName, { exact: true })).toBeVisible()
  await expect(nameInput).toHaveCount(0)
  await expect(settings.getByText(draftForAlpha, { exact: true })).toHaveCount(
    0
  )
  await settings
    .getByRole("button", { name: tr("spaceSettings.page.editSpaceName") })
    .click()
  await expect(nameInput).toHaveValue(betaName)

  await nameInput.fill(draftForBeta)
  await settings
    .getByRole("button", { name: tr("common.save"), exact: true })
    .click()
  await expect(renameDialog).toBeVisible()

  await page.evaluate(() => {
    window.history.pushState(
      { key: "space-a", idx: window.history.state.idx + 1 },
      "",
      "/settings?spaceId=space-a"
    )
    window.dispatchEvent(
      new PopStateEvent("popstate", { state: window.history.state })
    )
  })

  await expect(settings.getByText(alphaName, { exact: true })).toBeVisible()
  await expect(renameDialog).toHaveCount(0)
  await expect(nameInput).toHaveCount(0)
  await expect(patches).toEqual([])
})

test("a pending rename blocks overlapping saves after switching Spaces", async ({
  page,
}) => {
  const language = "en-US"
  const tr = (key: string) => uiText(language, key)
  const spacesPath = "/api/v1/spaces"
  const alphaName = "Alpha review space"
  const betaName = "Beta review space"
  const firstAlphaName = "Alpha temporary rename"
  const renamedBeta = "Renamed Beta review space"
  const alpha = makeSpace("space-a", alphaName)
  const beta = makeSpace("space-b", betaName)
  const patches: { path: string; body: unknown }[] = []
  let signalAlphaPatch!: () => void
  const alphaPatchStarted = new Promise<void>((resolve) => {
    signalAlphaPatch = resolve
  })
  let releaseAlphaPatch!: () => void
  const alphaPatchGate = new Promise<void>((resolve) => {
    releaseAlphaPatch = resolve
  })

  await prepare(page, language)
  await mcpPage(page, { navigate: false, multipleScopes: true })
  await page.route(`**${spacesPath}`, (route) =>
    route.fulfill(success({ items: [alpha, beta] }))
  )
  for (const space of [alpha, beta]) {
    await page.route(`**${spacesPath}/${space.space_id}/members`, (route) =>
      route.fulfill(success({ items: [], total: 0, role: space.role }))
    )
  }
  await page.route(`**${spacesPath}/space-b/settings`, (route) => {
    const request = route.request()
    if (request.method() === "GET") return route.fulfill(success(beta))
    if (request.method() === "PATCH") {
      patches.push({
        path: new URL(request.url()).pathname,
        body: request.postDataJSON(),
      })
      beta.name = request.postDataJSON().name
      return route.fulfill(success(beta))
    }
    return route.fulfill({
      status: 405,
      json: { code: 405, message: "Method not allowed" },
    })
  })
  await page.route(`**${spacesPath}/space-a/settings`, async (route) => {
    const request = route.request()
    if (request.method() === "GET") return route.fulfill(success(alpha))
    if (request.method() === "PATCH") {
      patches.push({
        path: new URL(request.url()).pathname,
        body: request.postDataJSON(),
      })
      signalAlphaPatch()
      await alphaPatchGate
      alpha.name = request.postDataJSON().name
      return route.fulfill(success(alpha))
    }
    return route.fulfill({
      status: 405,
      json: { code: 405, message: "Method not allowed" },
    })
  })

  await page.goto("/settings?spaceId=space-a")
  const settings = page.getByRole("tabpanel", {
    name: tr("spaceSettings.page.basic"),
  })
  const nameInput = settings.getByRole("textbox", {
    name: tr("spaceSettings.page.spaceName"),
  })
  const renameDialog = page.getByRole("alertdialog", {
    name: tr("spaceSettings.page.confirmRename"),
  })

  await expect(settings.getByText(alphaName, { exact: true })).toBeVisible()
  await settings
    .getByRole("button", { name: tr("spaceSettings.page.editSpaceName") })
    .click()
  await nameInput.fill(firstAlphaName)
  await settings
    .getByRole("button", { name: tr("common.save"), exact: true })
    .click()
  await renameDialog
    .getByRole("button", { name: tr("spaceSettings.page.confirmUpdate") })
    .click()
  await alphaPatchStarted
  expect(patches).toHaveLength(1)

  await page.getByRole("button", { name: alphaName, exact: true }).click()
  await page.getByRole("menuitem", { name: betaName, exact: true }).click()
  await expect(page).toHaveURL(/[?&]spaceId=space-b(?:&|$)/)
  await expect(settings.getByText(betaName, { exact: true })).toBeVisible()
  await settings
    .getByRole("button", { name: tr("spaceSettings.page.editSpaceName") })
    .click()
  await nameInput.fill(renamedBeta)
  await settings
    .getByRole("button", { name: tr("common.save"), exact: true })
    .click()
  const betaPatchResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `${spacesPath}/space-b/settings` &&
      response.request().method() === "PATCH"
  )
  await renameDialog
    .getByRole("button", { name: tr("spaceSettings.page.confirmUpdate") })
    .click()
  await betaPatchResponse
  await expect(settings.getByText(renamedBeta, { exact: true })).toBeVisible()
  expect(patches.map((patch) => patch.path)).toEqual([
    `${spacesPath}/space-a/settings`,
    `${spacesPath}/space-b/settings`,
  ])

  await page.getByRole("button", { name: renamedBeta, exact: true }).click()
  await page.getByRole("menuitem", { name: alphaName, exact: true }).click()
  await expect(page).toHaveURL(/[?&]spaceId=space-a(?:&|$)/)
  await expect(nameInput).toHaveValue(firstAlphaName)
  await expect(nameInput).toBeDisabled()
  await expect(
    settings.getByRole("button", { name: tr("common.save"), exact: true })
  ).toBeDisabled()
  expect(patches).toHaveLength(2)

  releaseAlphaPatch()
  await expect(nameInput).toHaveCount(0)
  await expect(
    settings.getByText(firstAlphaName, { exact: true })
  ).toBeVisible()
  await expect(page.getByTitle(firstAlphaName)).toBeVisible()
  expect(patches).toHaveLength(2)

  await page.reload()
  await expect(
    settings.getByText(firstAlphaName, { exact: true })
  ).toBeVisible()
  await page.getByRole("button", { name: firstAlphaName, exact: true }).click()
  await expect(
    page.getByRole("menuitem", { name: renamedBeta, exact: true })
  ).toBeVisible()
})

test("a delayed Alpha save response preserves Beta's name draft", async ({
  page,
}) => {
  const language = "en-US"
  const tr = (key: string) => uiText(language, key)
  const spacesPath = "/api/v1/spaces"
  const alphaName = "Alpha review space"
  const betaName = "Beta review space"
  const renamedAlpha = "Renamed Alpha review space"
  const betaDraft = "Draft intended for Beta"
  const alpha = makeSpace("space-a", alphaName)
  const beta = makeSpace("space-b", betaName)
  const patches: { path: string; body: unknown }[] = []
  let signalAlphaResponseReady!: () => void
  const alphaResponseReady = new Promise<void>((resolve) => {
    signalAlphaResponseReady = resolve
  })
  let releaseAlphaResponse!: () => void
  const alphaResponseGate = new Promise<void>((resolve) => {
    releaseAlphaResponse = resolve
  })

  await prepare(page, language)
  await mcpPage(page, { navigate: false, multipleScopes: true })
  await page.route(`**${spacesPath}`, (route) =>
    route.fulfill(success({ items: [alpha, beta] }))
  )
  for (const space of [alpha, beta]) {
    await page.route(`**${spacesPath}/${space.space_id}/members`, (route) =>
      route.fulfill(success({ items: [], total: 0, role: space.role }))
    )
  }
  await page.route(`**${spacesPath}/space-b/settings`, (route) => {
    if (route.request().method() === "GET") return route.fulfill(success(beta))
    return route.fulfill({
      status: 405,
      json: { code: 405, message: "Method not allowed" },
    })
  })
  await page.route(`**${spacesPath}/space-a/settings`, async (route) => {
    const request = route.request()
    if (request.method() === "GET") return route.fulfill(success(alpha))
    if (request.method() === "PATCH") {
      patches.push({
        path: new URL(request.url()).pathname,
        body: request.postDataJSON(),
      })
      alpha.name = request.postDataJSON().name
      signalAlphaResponseReady()
      await alphaResponseGate
      return route.fulfill(success(alpha))
    }
    return route.fulfill({
      status: 405,
      json: { code: 405, message: "Method not allowed" },
    })
  })

  await page.goto("/settings?spaceId=space-a")
  const settings = page.getByRole("tabpanel", {
    name: tr("spaceSettings.page.basic"),
  })
  const nameInput = settings.getByRole("textbox", {
    name: tr("spaceSettings.page.spaceName"),
  })
  const renameDialog = page.getByRole("alertdialog", {
    name: tr("spaceSettings.page.confirmRename"),
  })

  await settings
    .getByRole("button", { name: tr("spaceSettings.page.editSpaceName") })
    .click()
  await nameInput.fill(renamedAlpha)
  await settings
    .getByRole("button", { name: tr("common.save"), exact: true })
    .click()
  const alphaPatchResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `${spacesPath}/space-a/settings` &&
      response.request().method() === "PATCH"
  )
  await renameDialog
    .getByRole("button", { name: tr("spaceSettings.page.confirmUpdate") })
    .click()
  await alphaResponseReady

  await page.getByRole("button", { name: alphaName, exact: true }).click()
  await page.getByRole("menuitem", { name: betaName, exact: true }).click()
  await expect(page).toHaveURL(/[?&]spaceId=space-b(?:&|$)/)
  await settings
    .getByRole("button", { name: tr("spaceSettings.page.editSpaceName") })
    .click()
  await nameInput.fill(betaDraft)

  releaseAlphaResponse()
  await alphaPatchResponse
  await page.getByRole("button", { name: betaName, exact: true }).click()
  await expect(
    page.getByRole("menuitem", { name: renamedAlpha, exact: true })
  ).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(nameInput).toBeVisible()
  await expect(nameInput).toHaveValue(betaDraft)
  expect(patches).toHaveLength(1)

  await page.getByRole("button", { name: betaName, exact: true }).click()
  await page.getByRole("menuitem", { name: renamedAlpha, exact: true }).click()
  await expect(page).toHaveURL(/[?&]spaceId=space-a(?:&|$)/)
  await expect(settings.getByText(renamedAlpha, { exact: true })).toBeVisible()
})

for (const scenario of [
  {
    label: "rename response first with stale list data",
    releaseRenameFirst: true,
    staleListName: true,
  },
  {
    label: "list response first",
    releaseRenameFirst: false,
    staleListName: false,
  },
] as const) {
  test(`creating a Space stays available when a rename completes (${scenario.label})`, async ({
    page,
  }) => {
    const language = "en-US"
    const tr = (key: string) => uiText(language, key)
    const spacesPath = "/api/v1/spaces"
    const alphaName = "Alpha review space"
    const betaName = "Beta review space"
    const gammaName = "Gamma review space"
    const renamedAlpha = "Renamed Alpha review space"
    const alpha = makeSpace("space-a", alphaName)
    const beta = makeSpace("space-b", betaName)
    const gamma = makeSpace("space-c", gammaName)
    const patches: { path: string; body: unknown }[] = []
    let listRequests = 0
    let signalRenameResponseReady!: () => void
    const renameResponseReady = new Promise<void>((resolve) => {
      signalRenameResponseReady = resolve
    })
    let releaseRenameResponse!: () => void
    const renameResponseGate = new Promise<void>((resolve) => {
      releaseRenameResponse = resolve
    })
    let signalListRequestStarted!: () => void
    const listRequestStarted = new Promise<void>((resolve) => {
      signalListRequestStarted = resolve
    })
    let releaseListResponse!: () => void
    const listResponseGate = new Promise<void>((resolve) => {
      releaseListResponse = resolve
    })

    await prepare(page, language)
    await mcpPage(page, { navigate: false, multipleScopes: true })
    await page.route(`**${spacesPath}`, async (route) => {
      const request = route.request()
      if (request.method() === "POST") {
        return route.fulfill({
          status: 201,
          json: success(gamma).json,
        })
      }
      if (request.method() !== "GET") {
        return route.fulfill({
          status: 405,
          json: { code: 405, message: "Method not allowed" },
        })
      }
      listRequests += 1
      if (listRequests === 1) {
        return route.fulfill(success({ items: [alpha, beta] }))
      }
      signalListRequestStarted()
      await listResponseGate
      const listAlpha =
        scenario.staleListName && alpha.name !== alphaName
          ? { ...alpha, name: alphaName }
          : alpha
      return route.fulfill(success({ items: [listAlpha, beta, gamma] }))
    })
    for (const space of [alpha, beta, gamma]) {
      await page.route(`**${spacesPath}/${space.space_id}/members`, (route) =>
        route.fulfill(success({ items: [], total: 0, role: space.role }))
      )
    }
    await page.route(`**${spacesPath}/space-b/settings`, (route) =>
      route.fulfill(success(beta))
    )
    await page.route(`**${spacesPath}/space-c/settings`, (route) =>
      route.fulfill(success(gamma))
    )
    await page.route(`**${spacesPath}/space-c`, (route) =>
      route.fulfill(success(gamma))
    )
    await page.route(`**${spacesPath}/space-a/settings`, async (route) => {
      const request = route.request()
      if (request.method() === "GET") return route.fulfill(success(alpha))
      if (request.method() === "PATCH") {
        patches.push({
          path: new URL(request.url()).pathname,
          body: request.postDataJSON(),
        })
        alpha.name = request.postDataJSON().name
        signalRenameResponseReady()
        await renameResponseGate
        return route.fulfill(success(alpha))
      }
      return route.fulfill({
        status: 405,
        json: { code: 405, message: "Method not allowed" },
      })
    })
    await page.route("**/api/v2/spaces/space-c/agents", (route) =>
      route.fulfill(
        success({
          agents: [
            {
              uuid: "agent",
              agent_product: "Codex",
              agent_name: "Codex",
              runtime_type: "codex",
              category: "agent",
            },
          ],
          agent_types: [],
        })
      )
    )

    await page.goto("/settings?spaceId=space-a")
    const settings = page.getByRole("tabpanel", {
      name: tr("spaceSettings.page.basic"),
    })
    const nameInput = settings.getByRole("textbox", {
      name: tr("spaceSettings.page.spaceName"),
    })
    const renameDialog = page.getByRole("alertdialog", {
      name: tr("spaceSettings.page.confirmRename"),
    })

    await expect(settings.getByText(alphaName, { exact: true })).toBeVisible()
    await settings
      .getByRole("button", { name: tr("spaceSettings.page.editSpaceName") })
      .click()
    await nameInput.fill(renamedAlpha)
    await settings
      .getByRole("button", { name: tr("common.save"), exact: true })
      .click()
    await renameDialog
      .getByRole("button", { name: tr("spaceSettings.page.confirmUpdate") })
      .click()
    await renameResponseReady

    await page.getByRole("button", { name: alphaName, exact: true }).click()
    await page
      .getByRole("menuitem", { name: tr("spaceSelector.create"), exact: true })
      .click()
    const createDialog = page.getByRole("dialog", {
      name: tr("spaceSelector.create"),
    })
    await createDialog.getByLabel(tr("spaceSelector.name")).fill(gammaName)
    const createResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === spacesPath &&
        response.request().method() === "POST"
    )
    await createDialog
      .getByRole("button", {
        name: tr("spaceSelector.createAction"),
        exact: true,
      })
      .click()
    await createResponse
    await listRequestStarted

    if (scenario.releaseRenameFirst) {
      releaseRenameResponse()
      await expect(
        page.getByText(tr("spaceSettings.page.nameUpdated"))
      ).toBeVisible()
      releaseListResponse()
    } else {
      releaseListResponse()
      await expect(page.getByText(tr("spaceSelector.created"))).toBeVisible()
      releaseRenameResponse()
      await expect(
        page.getByText(tr("spaceSettings.page.nameUpdated"))
      ).toBeVisible()
    }

    await expect(page).toHaveURL(/[?&]spaceId=space-c(?:&|$)/)
    await expect(settings.getByText(gammaName, { exact: true })).toBeVisible()
    await expect(page.getByTitle(gammaName)).toBeVisible()
    await page.getByRole("button", { name: gammaName, exact: true }).click()
    await expect(
      page.getByRole("menuitem", { name: renamedAlpha, exact: true })
    ).toBeVisible()
    await page.keyboard.press("Escape")
    expect(patches).toEqual([
      {
        path: `${spacesPath}/space-a/settings`,
        body: { name: renamedAlpha },
      },
    ])
  })
}
