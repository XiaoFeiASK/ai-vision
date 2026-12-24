import { expect, test, type Page, type Route } from "@playwright/test"
import { mcpPage, prepare, uiText } from "./traceLabs.fixtures"

const ok = (data: unknown) => ({
  code: 0,
  message: "success",
  data,
})

type MockError = {
  key: string
  status: number
  translationKey: string
}

const SPACE_NAMES: Record<string, string> = {
  "en-US": "Fixture review space",
  "zh-CN": "评审空间",
  "ja-JP": "レビュー用スペース",
}

const pendingInvitation = {
  invitation_uuid: "pending-1",
  email: "pending@example.invalid",
  role: 3,
  status: "Pending",
  expires_at: "2027-01-01T00:00:00Z",
  invited_by_uuid: "reviewer",
}

function errorResponse(errorCase: MockError) {
  return {
    status: errorCase.status,
    json: {
      code: 4000,
      message: errorCase.key,
      data: { error_key: errorCase.key },
    },
  }
}

function nextError(route: Route, queue: MockError[]) {
  const errorCase = queue.shift()
  if (!errorCase) {
    return route.fulfill({
      status: 500,
      json: { code: 500, message: "Fixture error queue exhausted" },
    })
  }
  return route.fulfill(errorResponse(errorCase))
}

async function prepareInvitationSettings(
  page: Page,
  locale: string,
  {
    createErrors,
    resendErrors,
    revokeErrors,
  }: {
    createErrors: MockError[]
    resendErrors: MockError[]
    revokeErrors: MockError[]
  }
) {
  await prepare(page, locale)
  await mcpPage(page, {
    navigate: false,
    spaceType: 2,
    spaceRole: 1,
    spacePermissions: ["space.member.manage"],
  })
  await page.route("**/api/v1/spaces", (route) => {
    if (route.request().method() !== "GET") return route.fallback()
    return route.fulfill({
      json: ok({
        items: [
          {
            space_id: "space-a",
            name: SPACE_NAMES[locale],
            type: 2,
            scope: 1,
            description: null,
            creator_name: "Reviewer",
            owner_uuid: "reviewer",
            is_owner: true,
            can_manage_admins: true,
            can_transfer_ownership: true,
            member_count: 1,
            agent_count: 1,
            status: 1,
            gmt_create: "2026-12-01T00:00:00Z",
            role: 1,
            permissions: ["space.member.manage"],
            collaboration_enabled: true,
          },
        ],
      }),
    })
  })
  await page.route("**/api/v1/spaces/space-a/settings", (route) =>
    route.fulfill({
      json: ok({
        name: SPACE_NAMES[locale],
        type: 2,
        scope: 1,
        role: 1,
        permissions: ["space.member.manage"],
        write_key: null,
        read_key: null,
      }),
    })
  )
  await page.route("**/api/v1/spaces/space-a/members", (route) =>
    route.fulfill({
      json: ok({
        items: [
          {
            user_uuid: "reviewer",
            name: "Reviewer",
            email: "reviewer@example.invalid",
            role: 1,
            joined_at: "2026-12-01T00:00:00Z",
            avatar_url: null,
            account_status: "active",
            is_owner: true,
          },
        ],
        total: 1,
        role: 1,
      }),
    })
  )
  await page.route("**/api/v1/spaces/space-a/invitations", (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({ json: ok({ items: [pendingInvitation] }) })
    }
    if (route.request().method() === "POST") {
      return nextError(route, createErrors)
    }
    return route.fallback()
  })
  await page.route("**/api/v1/spaces/space-a/invitations/*/resend", (route) =>
    nextError(route, resendErrors)
  )
  await page.route("**/api/v1/spaces/space-a/invitations/*/revoke", (route) =>
    nextError(route, revokeErrors)
  )
  await page.goto("/settings?spaceId=space-a&tab=members")
}

async function expectLocalizedToast(
  page: Page,
  locale: string,
  errorCase: MockError
) {
  await expect(
    page
      .locator("[data-sonner-toast]")
      .filter({ hasText: uiText(locale, errorCase.translationKey) })
      .last()
  ).toBeVisible()
  await expect(
    page.locator("[data-sonner-toast]").filter({ hasText: errorCase.key })
  ).toHaveCount(0)
}

const CREATE_ERRORS: MockError[] = [
  {
    key: "ALREADY_MEMBER",
    status: 409,
    translationKey: "spaceSettings.invite.errors.alreadyMember",
  },
  {
    key: "INVITATION_ALREADY_PENDING",
    status: 409,
    translationKey: "spaceSettings.invite.errors.alreadyPending",
  },
  {
    key: "INVITATION_INVALID",
    status: 409,
    translationKey: "spaceSettings.invite.errors.invalid",
  },
  {
    key: "VALIDATION_ERROR",
    status: 422,
    translationKey: "spaceSettings.invite.errors.invalidInput",
  },
  {
    key: "PERSONAL_SPACE_SINGLE_USER_ONLY",
    status: 409,
    translationKey: "spaceSettings.invite.errors.personalSpaceOnly",
  },
  {
    key: "RATE_LIMITED",
    status: 429,
    translationKey: "spaceSettings.invite.errors.rateLimited",
  },
  {
    key: "SPACE_PERMISSION_DENIED",
    status: 403,
    translationKey: "spaceSettings.invite.errors.permissionDenied",
  },
  {
    key: "SPACE_NOT_FOUND",
    status: 404,
    translationKey: "spaceSettings.invite.errors.spaceNotFound",
  },
  {
    key: "FUTURE_INVITATION_ERROR",
    status: 400,
    translationKey: "spaceSettings.invite.createFailed",
  },
  {
    key: "SPACE_OWNER_REQUIRED",
    status: 403,
    translationKey: "spaceSettings.owner.errors.SPACE_OWNER_REQUIRED",
  },
]

for (const locale of ["en-US", "zh-CN", "ja-JP"]) {
  test(`invitation creation errors are localized in ${locale}`, async ({
    page,
  }) => {
    const createErrors = [...CREATE_ERRORS]
    await prepareInvitationSettings(page, locale, {
      createErrors,
      resendErrors: [],
      revokeErrors: [],
    })

    await page
      .getByRole("button", {
        name: uiText(locale, "spaceSettings.members.invite"),
        exact: true,
      })
      .click()
    const sheet = page.getByRole("dialog")
    await sheet
      .getByLabel(uiText(locale, "spaceSettings.page.email"), {
        exact: true,
      })
      .fill("existing@example.invalid")
    const generate = sheet.getByRole("button", {
      name: uiText(locale, "spaceSettings.invite.generate"),
      exact: true,
    })

    for (const [index, errorCase] of CREATE_ERRORS.entries()) {
      if (index === 0) {
        await generate.click()
      } else {
        await expect(generate).toBeEnabled()
        await generate.focus()
        await page.keyboard.press("Enter")
      }
      await expectLocalizedToast(page, locale, errorCase)
    }
    expect(createErrors).toHaveLength(0)
  })

  test(`pending invitation actions are localized in ${locale}`, async ({
    page,
  }) => {
    const resendCases: MockError[] = [
      {
        key: "INVITATION_INVALID",
        status: 409,
        translationKey: "spaceSettings.invite.errors.invalid",
      },
      {
        key: "FUTURE_RESEND_ERROR",
        status: 500,
        translationKey: "spaceSettings.invite.regenerateFailed",
      },
      {
        key: "SPACE_OWNER_UNRESOLVED",
        status: 409,
        translationKey: "spaceSettings.owner.errors.SPACE_OWNER_UNRESOLVED",
      },
    ]
    const revokeCases: MockError[] = [
      {
        key: "RATE_LIMITED",
        status: 429,
        translationKey: "spaceSettings.invite.errors.rateLimited",
      },
      {
        key: "FUTURE_REVOKE_ERROR",
        status: 500,
        translationKey: "spaceSettings.invite.revokeFailed",
      },
      {
        key: "SPACE_PERMISSION_DENIED",
        status: 403,
        translationKey: "spaceSettings.invite.errors.permissionDenied",
      },
    ]
    const resendErrors = [...resendCases]
    const revokeErrors = [...revokeCases]
    await prepareInvitationSettings(page, locale, {
      createErrors: [],
      resendErrors,
      revokeErrors,
    })

    const regenerate = page.getByRole("button", {
      name: uiText(locale, "spaceSettings.invite.regenerate"),
      exact: true,
    })
    for (const errorCase of resendCases) {
      await regenerate.click()
      await expectLocalizedToast(page, locale, errorCase)
      await expect(regenerate).toBeEnabled()
    }

    const revoke = page.getByRole("button", {
      name: uiText(locale, "spaceSettings.invite.revoke"),
      exact: true,
    })
    for (const errorCase of revokeCases) {
      await revoke.click()
      await expectLocalizedToast(page, locale, errorCase)
      await expect(revoke).toBeEnabled()
    }
    expect(resendErrors).toHaveLength(0)
    expect(revokeErrors).toHaveLength(0)
  })
}
