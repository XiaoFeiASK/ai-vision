import { expect, type Page, test } from "@playwright/test"
import { mcpPage, prepare, uiText } from "./traceLabs.fixtures"

const credentials = [
  { id: 11, scope: "WRITE", public_key: "pk_write" },
  { id: 12, scope: "READ", public_key: "pk_read" },
] as const

async function prepareSettings(page: Page, locale: string) {
  await prepare(page, locale)
  await mcpPage(page, { navigate: false, spaceType: 2 })
  await page.route("**/api/v1/spaces/space-a/members", (route) =>
    route.fulfill({
      json: { code: 0, data: { items: [], total: 0, role: 1 } },
    })
  )
  await page.route("**/api/v1/spaces/space-a/settings", (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          name: "Review space",
          type: 2,
          scope: 1,
          role: 1,
          permissions: ["space.key.manage"],
          write_key: credentials[0],
          read_key: credentials[1],
        },
      },
    })
  )
  await page.route("**/api/v1/spaces/space-a/space-keys*", (route) =>
    route.fulfill({ json: { code: 0, data: { items: [], total: 0 } } })
  )
  for (const credential of credentials) {
    await page.route(
      `**/api/v1/spaces/space-a/credentials/${credential.id}/reveal`,
      (route) =>
        route.fulfill({
          json: {
            code: 0,
            data: { ...credential, secret_key: "fixture_only" },
          },
        })
    )
  }
}

function keyRow(page: Page, publicKey: string) {
  return page.getByRole("row").filter({ hasText: publicKey })
}

for (const locale of ["en-US", "zh-CN", "ja-JP"]) {
  test(`dismissing the key sheet returns focus to the opening row in ${locale}`, async ({
    page,
  }) => {
    await prepareSettings(page, locale)
    await page.goto("/settings?spaceId=space-a")
    const sheet = page.getByRole("dialog")
    for (const credential of credentials) {
      const reveal = keyRow(page, credential.public_key).getByRole("button", {
        name: uiText(locale, "spaceSettings.keys.reveal"),
      })
      await reveal.press("Enter")
      await expect(sheet).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(sheet).toBeHidden()
      await expect(reveal).toBeFocused()

      await reveal.click()
      await expect(sheet).toBeVisible()
      // The custom close button precedes the copy actions.
      await sheet.getByRole("button").first().click()
      await expect(sheet).toBeHidden()
      await expect(reveal).toBeFocused()
    }
  })

  test(`observation key regeneration distinguishes Space errors in ${locale}`, async ({
    page,
  }, testInfo) => {
    await prepareSettings(page, locale)
    const cases = [
      {
        code: 3001,
        message: "Space not found",
        key: "regenerateSpaceNotFound",
      },
      {
        code: 3002,
        message: "You don't have access to this space",
        key: "regenerateSpaceAccessLost",
      },
    ]
    let index = 0
    await page.route(
      "**/api/v1/spaces/space-a/credentials/11/regenerate",
      (route) => {
        const { code, message } = cases[index++]
        return route.fulfill({ status: 400, json: { code, message } })
      }
    )

    await page.goto("/settings?spaceId=space-a")
    const action = uiText(locale, "spaceSettings.keys.regenerate")
    await keyRow(page, credentials[0].public_key)
      .getByRole("button", { name: action, exact: true })
      .click()
    const dialog = page.getByRole("alertdialog")
    for (const { code, key } of cases) {
      await dialog.getByRole("button", { name: action, exact: true }).click()
      const feedback = page.getByText(
        uiText(locale, `spaceSettings.keys.${key}`),
        { exact: true }
      )
      await expect(feedback).toBeVisible()
      await expect(dialog).toBeVisible()
      if (locale === "ja-JP") {
        await page.screenshot({
          path: testInfo.outputPath(`regeneration-${code}-${locale}.png`),
          animations: "disabled",
        })
      }
    }
    expect(index).toBe(cases.length)
  })

  test(`observation key sheet identifies the key and close control in ${locale}`, async ({
    page,
  }) => {
    await prepareSettings(page, locale)
    await page.goto("/settings?spaceId=space-a")
    const sheet = page.getByRole("dialog")
    for (const credential of credentials) {
      await keyRow(page, credential.public_key)
        .getByRole("button", {
          name: uiText(locale, "spaceSettings.keys.reveal"),
        })
        .click()
      await expect(sheet).toHaveAccessibleName(
        uiText(
          locale,
          credential.scope === "WRITE"
            ? "spaceSettings.keys.write"
            : "spaceSettings.keys.read"
        )
      )
      await expect(sheet).toHaveAccessibleDescription(
        uiText(locale, "spaceSettings.page.secretHint")
      )
      await sheet
        .getByRole("button", {
          name: uiText(locale, "common.close"),
          exact: true,
        })
        .click()
      await expect(sheet).toBeHidden()
    }
  })
}

test("the key sheet restores its trigger after focus moves during reveal", async ({
  page,
}) => {
  const locale = "en-US"
  await prepareSettings(page, locale)
  const path = "**/api/v1/spaces/space-a/credentials/11/reveal"
  const response = Promise.withResolvers<void>()
  await page.route(path, async (route) => {
    await response.promise
    await route.fallback()
  })
  await page.goto("/settings?spaceId=space-a")
  const row = keyRow(page, credentials[0].public_key)
  const reveal = row.getByRole("button", {
    name: uiText(locale, "spaceSettings.keys.reveal"),
  })
  const requested = page.waitForRequest(path)
  try {
    await reveal.press("Enter")
    await requested
    await page.keyboard.press("Tab")
    await expect(
      row.getByRole("button", {
        name: uiText(locale, "spaceSettings.keys.regenerate"),
      })
    ).toBeFocused()
  } finally {
    response.resolve()
  }
  const sheet = page.getByRole("dialog")
  await expect(sheet).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(sheet).toBeHidden()
  await expect(reveal).toBeFocused()
})
