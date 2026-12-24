import { expect, test, type Page } from "@playwright/test"
import { mcpPage, prepare, uiText } from "./traceLabs.fixtures"

const success = (data: unknown) => ({
  json: { code: 0, message: "success", data },
})

type FixtureMember = {
  user_uuid: string
  name: string
  email: string
  role: number
  joined_at: string
  avatar_url: null
  account_status: "active"
  is_owner: boolean
}

function fixtureMember(index: number): FixtureMember {
  return {
    user_uuid: index === 0 ? "reviewer" : `member-${index}`,
    name: index === 0 ? "Reviewer" : `Fixture Member ${index}`,
    email:
      index === 0
        ? "reviewer@example.invalid"
        : `member-${index}@example.invalid`,
    role: index === 0 ? 1 : 3,
    joined_at: new Date(Date.UTC(2026, 11, index + 1)).toISOString(),
    avatar_url: null,
    account_status: "active",
    is_owner: index === 0,
  }
}

async function prepareMemberPage(page: Page, count: number) {
  const language = "en-US"
  const tr = (key: string) => uiText(language, key)
  let members = Array.from({ length: count }, (_, index) =>
    fixtureMember(index)
  )
  let nextMemberIndex = count

  await prepare(page, language)
  await mcpPage(page, { navigate: false, spaceType: 2, spaceRole: 1 })
  await page.route("**/api/v1/spaces/space-a/settings", (route) =>
    route.fulfill(
      success({
        name: "Fixture review space",
        type: 2,
        scope: 1,
        role: 1,
        permissions: ["space.key.manage", "space.member.manage"],
        write_key: null,
        read_key: null,
      })
    )
  )
  await page.route("**/api/v1/spaces/space-a/members**", async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.method() === "DELETE") {
      const userUuid = path.split("/").pop()
      members = members.filter((member) => member.user_uuid !== userUuid)
      return route.fulfill(success({}))
    }
    if (request.method() === "PATCH") {
      const userUuid = path.split("/").pop()
      const body = request.postDataJSON() as { role: number }
      members = members.map((member) =>
        member.user_uuid === userUuid ? { ...member, role: body.role } : member
      )
      return route.fulfill(success({}))
    }
    if (request.method() === "GET") {
      return route.fulfill(
        success({ items: members, total: members.length, role: 1 })
      )
    }
    return route.fallback()
  })

  return {
    tr,
    addMember: () => {
      members = [...members, fixtureMember(nextMemberIndex)]
      nextMemberIndex += 1
    },
  }
}

test("removing the only member on page 2 returns to the previous page", async ({
  page,
}) => {
  const { tr, addMember } = await prepareMemberPage(page, 21)

  await page.goto("/settings?spaceId=space-a&tab=members")
  await page
    .getByRole("button", { name: tr("common.next"), exact: true })
    .click()
  await expect(
    page.getByText("Fixture Member 20", { exact: true })
  ).toBeVisible()
  await expect(
    page.getByText(
      tr("spaceSettings.members.pagination")
        .replace("{{count}}", "21")
        .replace("{{page}}", "2")
        .replace("{{pages}}", "2"),
      { exact: true }
    )
  ).toBeVisible()

  await page
    .getByRole("row")
    .filter({ hasText: "Fixture Member 20" })
    .getByRole("button", {
      name: tr("spaceSettings.members.remove"),
      exact: true,
    })
    .click()
  const confirmation = page.getByRole("alertdialog")
  await confirmation
    .getByRole("button", {
      name: tr("spaceSettings.members.confirmRemoveAction"),
      exact: true,
    })
    .click()

  await expect(
    page.getByText("Fixture Member 20", { exact: true })
  ).toHaveCount(0)
  await expect(
    page.getByText("Fixture Member 19", { exact: true })
  ).toBeVisible()
  await expect(page.locator("tbody tr")).toHaveCount(20)
  await expect(
    page.getByText(
      tr("spaceSettings.members.pagination")
        .replace("{{count}}", "20")
        .replace("{{page}}", "1")
        .replace("{{pages}}", "1"),
      { exact: true }
    )
  ).toHaveCount(0)

  addMember()
  const memberRow = page
    .getByRole("row")
    .filter({ has: page.getByText("Fixture Member 1", { exact: true }) })
  await memberRow.getByRole("combobox").click()
  await page
    .getByRole("option", {
      name: tr("spaceSettings.roles.developer"),
      exact: true,
    })
    .click()
  await page
    .getByRole("alertdialog")
    .getByRole("button", {
      name: tr("spaceSettings.members.confirm"),
      exact: true,
    })
    .click()
  await expect(
    page.getByText(
      tr("spaceSettings.members.pagination")
        .replace("{{count}}", "21")
        .replace("{{page}}", "1")
        .replace("{{pages}}", "2"),
      { exact: true }
    )
  ).toBeVisible()
  await expect(memberRow).toBeVisible()
})

test("shrinking from three pages clamps to page 2 and keeps navigation usable", async ({
  page,
}) => {
  const { tr } = await prepareMemberPage(page, 41)

  await page.goto("/settings?spaceId=space-a&tab=members")
  const next = page.getByRole("button", {
    name: tr("common.next"),
    exact: true,
  })
  await next.click()
  await next.click()
  await expect(
    page.getByText("Fixture Member 40", { exact: true })
  ).toBeVisible()

  await page
    .getByRole("row")
    .filter({ hasText: "Fixture Member 40" })
    .getByRole("button", {
      name: tr("spaceSettings.members.remove"),
      exact: true,
    })
    .click()
  await page
    .getByRole("alertdialog")
    .getByRole("button", {
      name: tr("spaceSettings.members.confirmRemoveAction"),
      exact: true,
    })
    .click()

  await expect(
    page.getByText("Fixture Member 39", { exact: true })
  ).toBeVisible()
  await expect(page.locator("tbody tr")).toHaveCount(20)
  await expect(
    page.getByText(
      tr("spaceSettings.members.pagination")
        .replace("{{count}}", "40")
        .replace("{{page}}", "2")
        .replace("{{pages}}", "2"),
      { exact: true }
    )
  ).toBeVisible()
  await expect(next).toBeDisabled()

  await page
    .getByRole("button", { name: tr("common.prev"), exact: true })
    .click()
  await expect(
    page.getByText("Fixture Member 19", { exact: true })
  ).toBeVisible()
  await expect(
    page.getByText(
      tr("spaceSettings.members.pagination")
        .replace("{{count}}", "40")
        .replace("{{page}}", "1")
        .replace("{{pages}}", "2"),
      { exact: true }
    )
  ).toBeVisible()
})
