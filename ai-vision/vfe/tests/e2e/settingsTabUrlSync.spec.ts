import { expect, test, type Page } from "@playwright/test"
import { mcpPage, prepare, uiText } from "./traceLabs.fixtures"

const ok = (data: unknown) => ({
  json: {
    code: 0,
    message: "success",
    data,
  },
})

const spaceNames: Record<string, string> = {
  "en-US": "Fixture review space",
  "zh-CN": "评审空间",
  "ja-JP": "レビュー用スペース",
}

const memberNames: Record<string, string> = {
  "en-US": "Reviewer",
  "zh-CN": "审查员",
  "ja-JP": "レビュアー",
}

async function prepareSettings(
  page: Page,
  locale: string,
  options: { credentials?: boolean } = {}
) {
  await prepare(page, locale)
  await mcpPage(page, {
    navigate: false,
    spaceType: 2,
    spaceRole: 1,
    spacePermissions: ["space.member.manage", "space.settings.manage"],
  })

  const credential = {
    id: 11,
    scope: "WRITE",
    public_key: "pk_demo",
  }
  const space = {
    space_id: "space-a",
    name: spaceNames[locale],
    type: 2,
    scope: 1,
    description: null,
    billing_owner: null,
    creator_name: memberNames[locale],
    owner_uuid: "reviewer",
    is_owner: true,
    can_manage_admins: true,
    can_transfer_ownership: true,
    member_count: 1,
    agent_count: 1,
    status: 1,
    gmt_create: "2026-12-01T00:00:00Z",
    role: 1,
    permissions: ["space.member.manage", "space.settings.manage"],
    collaboration_enabled: true,
  }
  const member = {
    user_uuid: "reviewer",
    name: memberNames[locale],
    email: "reviewer@example.invalid",
    role: 1,
    joined_at: "2026-12-01T00:00:00Z",
    avatar_url: null,
    account_status: "active",
    is_owner: true,
  }

  await page.route("**/api/v1/spaces", (route) =>
    route.fulfill(ok({ items: [space] }))
  )
  await page.route("**/api/v1/user/me", (route) =>
    route.fulfill(
      ok({
        user_uuid: "reviewer",
        name: memberNames[locale],
        email: "reviewer@example.invalid",
      })
    )
  )
  await page.route("**/api/v1/spaces/space-a/settings", (route) =>
    route.fulfill(
      ok({
        ...space,
        write_key: options.credentials ? credential : null,
        read_key: null,
        can_archive: false,
      })
    )
  )
  if (options.credentials) {
    await page.route(
      "**/api/v1/spaces/space-a/credentials/11/reveal",
      (route) =>
        route.fulfill(
          ok({
            ...credential,
            secret_key: "SYNTHETIC_EXAMPLE_ONLY",
          })
        )
    )
  }
  await page.route("**/api/v1/spaces/space-a/members", (route) =>
    route.fulfill(ok({ items: [member], total: 1, role: 1 }))
  )
  await page.route("**/api/v1/spaces/space-a/invitations", (route) =>
    route.fulfill(ok({ items: [] }))
  )
  await page.route("**/api/v1/spaces/space-a/space-keys*", (route) =>
    route.fulfill(ok({ items: [], total: 0 }))
  )
  await page.route("**/api/v1/spaces/space-a/operation-logs*", (route) =>
    route.fulfill(
      ok({
        items: [],
        categories: [],
        pagination: { page: 1, pageSize: 20, total: 0, totalPages: 1 },
      })
    )
  )
}

for (const locale of ["en-US", "zh-CN", "ja-JP"]) {
  test(`Settings tabs keep the URL and browser history in sync in ${locale}`, async ({
    page,
  }) => {
    await prepareSettings(page, locale)
    const basicTab = page.getByRole("tab", {
      name: uiText(locale, "spaceSettings.page.basic"),
    })
    const membersTab = page.getByRole("tab", {
      name: uiText(locale, "spaceSettings.page.members"),
    })
    const logsTab = page.getByRole("tab", {
      name: uiText(locale, "spaceSettings.page.logs"),
    })
    const membersPanel = page.getByRole("tabpanel", {
      name: uiText(locale, "spaceSettings.page.members"),
    })
    const logsPanel = page.getByRole("tabpanel", {
      name: uiText(locale, "spaceSettings.page.logs"),
    })

    await page.goto("/settings?spaceId=space-a&tab=members&keep=fixture")
    await expect(membersTab).toHaveAttribute("aria-selected", "true")
    await expect(membersPanel).toContainText("reviewer@example.invalid")
    const initialHistoryLength = await page.evaluate(() => history.length)

    await logsTab.click()
    await expect(logsPanel).toContainText(
      uiText(locale, "spaceSettings.operationLogs.empty")
    )
    await expect(page).toHaveURL(
      /\/settings\?spaceId=space-a&tab=logs&keep=fixture$/
    )
    expect(await page.evaluate(() => history.length)).toBe(
      initialHistoryLength + 1
    )

    await page.reload()
    await expect(logsTab).toHaveAttribute("aria-selected", "true")
    await expect(logsPanel).toContainText(
      uiText(locale, "spaceSettings.operationLogs.empty")
    )

    await page.goBack()
    await expect(page).toHaveURL(
      /\/settings\?spaceId=space-a&tab=members&keep=fixture$/
    )
    await expect(membersTab).toHaveAttribute("aria-selected", "true")
    await expect(membersPanel).toContainText("reviewer@example.invalid")

    await page.goForward()
    await expect(page).toHaveURL(
      /\/settings\?spaceId=space-a&tab=logs&keep=fixture$/
    )
    await expect(logsTab).toHaveAttribute("aria-selected", "true")
    await expect(logsPanel).toContainText(
      uiText(locale, "spaceSettings.operationLogs.empty")
    )

    await basicTab.click()
    await expect(basicTab).toHaveAttribute("aria-selected", "true")
    await expect(page).toHaveURL(
      /\/settings\?spaceId=space-a&tab=info&keep=fixture$/
    )
  })
}

test("returning focus to the tab list preserves Forward history", async ({
  page,
}) => {
  const locale = "en-US"
  const tr = (key: string) => uiText(locale, key)
  await prepareSettings(page, locale)
  await page.goto(
    "/settings?spaceId=space-a&tab=members&keep=first&keep=second"
  )
  const basicTab = page.getByRole("tab", {
    name: tr("spaceSettings.page.basic"),
  })
  const membersTab = page.getByRole("tab", {
    name: tr("spaceSettings.page.members"),
  })
  const logsTab = page.getByRole("tab", {
    name: tr("spaceSettings.page.logs"),
  })
  const membersPanel = page.getByRole("tabpanel", {
    name: tr("spaceSettings.page.members"),
  })

  await expect(membersTab).toHaveAttribute("aria-selected", "true")
  await expect(membersPanel).toContainText("reviewer@example.invalid")
  const initialIndex = await page.evaluate(() => history.state.idx)
  const initialLength = await page.evaluate(() => history.length)

  await logsTab.click()
  await expect(logsTab).toHaveAttribute("aria-selected", "true")
  await basicTab.click()
  await expect(basicTab).toHaveAttribute("aria-selected", "true")
  expect(await page.evaluate(() => history.state.idx)).toBe(initialIndex + 2)
  expect(await page.evaluate(() => history.length)).toBe(initialLength + 2)

  await page.goBack()
  await expect(logsTab).toHaveAttribute("aria-selected", "true")
  await page.goBack()
  await expect(membersTab).toHaveAttribute("aria-selected", "true")
  await expect(membersPanel).toContainText("reviewer@example.invalid")
  await expect(membersTab).toHaveAttribute("tabindex", "0")
  await expect(basicTab).toHaveAttribute("tabindex", "-1")
  await expect(membersTab).toBeFocused()

  const rewindIndex = await page.evaluate(() => history.state.idx)
  const rewindLength = await page.evaluate(() => history.length)
  await page.keyboard.press("Tab")
  await expect(page.getByRole("tabpanel")).toBeFocused()
  await page.keyboard.press("Shift+Tab")
  await expect(membersTab).toBeFocused()
  await expect(page).toHaveURL(/[?&]tab=members(?:&|$)/)
  expect(await page.evaluate(() => history.state.idx)).toBe(rewindIndex)
  expect(await page.evaluate(() => history.length)).toBe(rewindLength)
  expect(new URL(page.url()).searchParams.getAll("keep")).toEqual([
    "first",
    "second",
  ])

  await page.goForward()
  await expect(logsTab).toHaveAttribute("aria-selected", "true")
  await page.goForward()
  await expect(basicTab).toHaveAttribute("aria-selected", "true")

  const beforeArrowIndex = await page.evaluate(() => history.state.idx)
  await basicTab.focus()
  await page.keyboard.press("ArrowRight")
  await expect(membersTab).toHaveAttribute("aria-selected", "true")
  await expect(page).toHaveURL(/[?&]tab=members(?:&|$)/)
  expect(await page.evaluate(() => history.state.idx)).toBe(
    beforeArrowIndex + 1
  )
  expect(new URL(page.url()).searchParams.getAll("keep")).toEqual([
    "first",
    "second",
  ])
})

for (const kind of ["rename", "reveal"] as const) {
  test(`leaving Basic information through history closes the ${kind} overlay`, async ({
    page,
  }) => {
    const locale = "en-US"
    const tr = (key: string) => uiText(locale, key)
    const settingsPath = "/api/v1/spaces/space-a/settings"
    const patches: unknown[] = []
    await prepareSettings(page, locale, { credentials: true })
    page.on("request", (request) => {
      if (
        request.method() === "PATCH" &&
        new URL(request.url()).pathname === settingsPath
      ) {
        patches.push(request.postDataJSON())
      }
    })
    await page.goto("/settings?spaceId=space-a&tab=members")
    const basicTab = page.getByRole("tab", {
      name: tr("spaceSettings.page.basic"),
    })
    const membersTab = page.getByRole("tab", {
      name: tr("spaceSettings.page.members"),
    })
    const membersPanel = page.getByRole("tabpanel", {
      name: tr("spaceSettings.page.members"),
    })

    await expect(membersTab).toHaveAttribute("aria-selected", "true")
    await basicTab.click()
    await expect(basicTab).toHaveAttribute("aria-selected", "true")

    const dialog =
      kind === "rename"
        ? page.getByRole("alertdialog", {
            name: tr("spaceSettings.page.confirmRename"),
          })
        : page.getByRole("dialog")
    if (kind === "rename") {
      const panel = page.getByRole("tabpanel", {
        name: tr("spaceSettings.page.basic"),
      })
      await panel
        .getByRole("button", { name: tr("spaceSettings.page.editSpaceName") })
        .click()
      await panel
        .getByRole("textbox", { name: tr("spaceSettings.page.spaceName") })
        .fill("Fixture pending rename")
      await panel
        .getByRole("button", { name: tr("common.save"), exact: true })
        .click()
    } else {
      await page
        .getByRole("button", { name: tr("spaceSettings.keys.reveal") })
        .click()
      await expect(dialog).toContainText("SYNTHETIC_EXAMPLE_ONLY")
    }
    await expect(dialog).toBeVisible()

    await page.goBack()
    await expect(page).toHaveURL(/[?&]tab=members(?:&|$)/)
    await expect(membersTab).toHaveAttribute("aria-selected", "true")
    await expect(membersTab).toHaveAttribute("tabindex", "0")
    await expect(basicTab).toHaveAttribute("tabindex", "-1")
    await expect(membersPanel).toContainText("reviewer@example.invalid")
    await expect(dialog).toBeHidden()
    await expect(page.getByText("SYNTHETIC_EXAMPLE_ONLY")).toHaveCount(0)
    await expect(page.getByRole("alertdialog")).toHaveCount(0)
    expect(patches).toEqual([])

    const search = membersPanel.getByPlaceholder(
      tr("spaceSettings.members.search")
    )
    await search.click()
    await expect(search).toBeFocused()

    await page.goForward()
    await expect(page).toHaveURL(/[?&]tab=info(?:&|$)/)
    await expect(basicTab).toHaveAttribute("aria-selected", "true")
    await expect(basicTab).toHaveAttribute("tabindex", "0")
    await expect(dialog).toBeHidden()
    await expect(page.getByText("SYNTHETIC_EXAMPLE_ONLY")).toHaveCount(0)
    if (kind === "rename") {
      await expect(
        page.getByRole("textbox", {
          name: tr("spaceSettings.page.spaceName"),
        })
      ).toHaveCount(0)
    } else {
      await expect(page.getByRole("dialog")).toHaveCount(0)
    }
    expect(patches).toEqual([])
  })
}

test("an in-flight rename stays protected after history navigation", async ({
  page,
}) => {
  const locale = "en-US"
  const tr = (key: string) => uiText(locale, key)
  const settingsPath = "/api/v1/spaces/space-a/settings"
  const patches: unknown[] = []
  let signalPatchStarted!: () => void
  const patchStarted = new Promise<void>((resolve) => {
    signalPatchStarted = resolve
  })
  let releasePatch!: () => void
  const patchGate = new Promise<void>((resolve) => {
    releasePatch = resolve
  })

  await prepareSettings(page, locale)
  await page.route(`**${settingsPath}`, async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback()
    patches.push(route.request().postDataJSON())
    signalPatchStarted()
    await patchGate
    return route.fallback()
  })
  await page.goto("/settings?spaceId=space-a&tab=members")
  const basicTab = page.getByRole("tab", {
    name: tr("spaceSettings.page.basic"),
  })
  const membersTab = page.getByRole("tab", {
    name: tr("spaceSettings.page.members"),
  })
  await basicTab.click()
  const basicPanel = page.getByRole("tabpanel", {
    name: tr("spaceSettings.page.basic"),
  })
  await basicPanel
    .getByRole("button", { name: tr("spaceSettings.page.editSpaceName") })
    .click()
  await basicPanel
    .getByRole("textbox", { name: tr("spaceSettings.page.spaceName") })
    .fill("Fixture in-flight rename")
  await basicPanel
    .getByRole("button", { name: tr("common.save"), exact: true })
    .click()
  await page
    .getByRole("alertdialog", {
      name: tr("spaceSettings.page.confirmRename"),
    })
    .getByRole("button", { name: tr("spaceSettings.page.confirmUpdate") })
    .click()
  await patchStarted
  expect(patches).toHaveLength(1)

  try {
    await page.goBack()
    await expect(membersTab).toHaveAttribute("aria-selected", "true")
    await page.goForward()
    await expect(basicTab).toHaveAttribute("aria-selected", "true")
    await basicPanel
      .getByRole("button", { name: tr("spaceSettings.page.editSpaceName") })
      .click()
    await expect(
      basicPanel.getByRole("textbox", {
        name: tr("spaceSettings.page.spaceName"),
      })
    ).toHaveCount(0)
    expect(patches).toHaveLength(1)
  } finally {
    releasePatch()
  }
  await expect(
    basicPanel.getByRole("button", {
      name: tr("spaceSettings.page.editSpaceName"),
    })
  ).toBeVisible()
  expect(patches).toHaveLength(1)
})
