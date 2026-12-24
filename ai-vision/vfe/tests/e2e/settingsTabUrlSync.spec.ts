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

async function prepareSettings(page: Page, locale: string) {
  await prepare(page, locale)
  await mcpPage(page, {
    navigate: false,
    spaceType: 2,
    spaceRole: 1,
    spacePermissions: ["space.member.manage", "space.settings.manage"],
  })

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
        write_key: null,
        read_key: null,
        can_archive: false,
      })
    )
  )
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
