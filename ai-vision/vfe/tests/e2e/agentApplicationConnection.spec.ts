import { expect, test, type Page } from "@playwright/test"
import { guideFixture, guideSpace } from "./productGuide.fixtures"

const agentUuid = "33333333-3333-4333-8333-333333333333"
const spaceUuid = "44444444-4444-4444-8444-444444444444"
const publicUrl = "https://vision.example.test"
const appName = "DeepSeek Harness"
type SavedGuide =
  | "linux-only"
  | "windows-and-unix"
  | "minimax-native"
  | "minimax-cli-only"
  | "minimax-legacy-windows"

interface DesktopDeployment {
  deploymentUrl?: string
  desktopCheck?: { available: boolean; invalid_fields: string[] } | null
  rejectedFields?: string[]
}

async function mockFleet(
  page: Page,
  options: {
    catalogUnavailable?: boolean
    hermes?: boolean
    savedGuide?: SavedGuide
    connected?: boolean
  } & DesktopDeployment = {}
) {
  const linuxOnly = options.savedGuide === "linux-only"
  const minimax = options.savedGuide?.startsWith("minimax") === true
  const name = minimax
    ? "MiniMax Code"
    : options.hermes
      ? "Hermes Agent"
      : linuxOnly
        ? "Codex"
        : appName
  const product = options.hermes
    ? "Hermes"
    : linuxOnly
      ? "Codex"
      : minimax
        ? "MiniMaxCode"
        : "DeepSeekHarness"
  const plugin = linuxOnly ? "codex" : minimax ? "minimax-code" : "dsh"
  const state = { runs: 0, unexpected: [] }
  const paths: string[] = []
  const baseUrl = options.deploymentUrl ?? publicUrl
  await page.addInitScript(() => localStorage.setItem("language", "zh-CN"))
  await page.route("**/api/**", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    paths.push(path)
    if (path === "/api/public/onboarding/catalog.json") {
      await route.fulfill(
        options.catalogUnavailable
          ? { status: 503, json: { code: 503 } }
          : { json: { code: 0, data: { cdn_base: baseUrl } } }
      )
      return
    }
    if (options.savedGuide && request.method() === "POST") {
      if (path === `/api/v1/spaces/${spaceUuid}/agents/create`) {
        await route.fulfill({
          json: { code: 0, data: { agent_uuid: agentUuid } },
        })
        return
      }
      if (
        path ===
        `/api/v1/spaces/${spaceUuid}/agents/${agentUuid}/installation-tokens`
      ) {
        if (
          request.postDataJSON().installation_surface === "desktop" &&
          options.rejectedFields
        ) {
          await route.fulfill({
            status: 409,
            json: {
              code: 4090,
              message: "MINIMAX_DESKTOP_DESTINATIONS_UNAVAILABLE",
              data: {
                available: false,
                invalid_fields: options.rejectedFields,
              },
            },
          })
          return
        }
        await route.fulfill({
          json: {
            code: 0,
            data: {
              installation_token: "fixture-install-token",
              base_url: baseUrl,
              expires_at: new Date(Date.now() + 60_000).toISOString(),
            },
          },
        })
        return
      }
    }
    const result = guideFixture(
      path.replace(spaceUuid, guideSpace),
      request.method(),
      null,
      state,
      url.searchParams
    )
    if (path === "/api/v1/spaces") {
      const data = result.body.data as {
        items: { space_id: string; permissions: string[] }[]
      }
      data.items[0].space_id = spaceUuid
      data.items[0].permissions.push("space.key.read_masked")
    }
    if (path === `/api/v2/spaces/${spaceUuid}/agents`) {
      const data = result.body.data as {
        agents: Record<string, unknown>[]
        agent_types: Record<string, unknown>[]
      }
      if (!options.savedGuide || options.connected) {
        data.agents.push({
          id: 2,
          uuid: agentUuid,
          agent_product: product,
          name,
          status: 1,
        })
      }
      const install = {
        modes: {
          cli: {
            label: "CLI",
            steps: [
              {
                title: "安装",
                command: minimax
                  ? "aiv connect minimax-code --base-url '{baseUrl}' --space-id '{spaceId}' --agent-uuid '{agentUuid}' --installation-token '{installationToken}'"
                  : `aiv connect ${plugin} --installation-token '{installationToken}'`,
              },
            ],
          },
        },
      }
      const applicationType = {
        agent_product: product,
        agent_name: product,
        // Existing spaces can retain the older suffixed catalog name.
        display_name: minimax ? name + " (Beta)" : name,
        category: "CUSTOM",
        description: "在 Agent 所在机器安装采集插件",
        icon: minimax
          ? "/assets/agents/minimax-code.png"
          : `/assets/agents/${plugin}.svg`,
        capabilities: {
          supports_trace: true,
          ...(minimax && options.savedGuide !== "minimax-legacy-windows"
            ? { supports_dashboard: false }
            : {}),
        },
        setup_mode: "CLI",
        config_guide: {
          schema: "v2",
          plugin_key: plugin,
          ...(minimax
            ? {
                preview: true,
                ...(options.savedGuide === "minimax-legacy-windows"
                  ? {}
                  : {
                      windows_cli_install:
                        options.savedGuide === "minimax-cli-only",
                    }),
                ...(options.savedGuide === "minimax-native"
                  ? {
                      minimax_desktop: {
                        url: "/api/public/onboarding/plugins/minimax-code/0.1.0/aivision-minimax-0.1.0.zip",
                        sha256: "a".repeat(64),
                        ...(options.desktopCheck === null
                          ? {}
                          : {
                              authorization: options.desktopCheck ?? {
                                available: true,
                                invalid_fields: [],
                              },
                            }),
                      },
                    }
                  : {}),
              }
            : {}),
          ...(linuxOnly ? {} : { host: minimax ? "mcode" : plugin }),
          sections: [
            {
              type: "prerequisites",
              title: "接入前提",
              items: [{ label: "Python", value: "3.11 或以上" }],
            },
            {
              type: "setup_steps",
              title: "在 Agent 所在机器安装",
              platforms: {
                [linuxOnly ? "Linux" : "macOS/Linux"]: install,
                ...(options.savedGuide === "windows-and-unix" ||
                options.savedGuide === "minimax-native" ||
                options.savedGuide === "minimax-legacy-windows"
                  ? { Windows: install }
                  : {}),
              },
            },
          ],
        },
      }
      data.agent_types.push(
        options.hermes
          ? {
              ...applicationType,
              description: "通过 Hermes 官方遥测接入",
              icon: "",
              setup_mode: "OTHER",
              config_guide: {
                schema: "v2",
                native_relay_onboarding: {
                  enabled: true,
                  integrations: ["hermes-relay"],
                  otlp_endpoint: `${publicUrl}/api/public/otel/v1/traces`,
                },
                sections: [],
              },
            }
          : applicationType
      )
    }
    await route.fulfill({ status: result.status, json: result.body })
  })
  await page.goto(`/access?spaceId=${spaceUuid}`)
  return { name, paths }
}

async function openFleet(
  page: Page,
  options: { catalogUnavailable?: boolean; hermes?: boolean } = {}
) {
  const { name, paths } = await mockFleet(page, options)
  const card = page
    .locator(".group")
    .filter({ has: page.getByRole("heading", { name, exact: true }) })
  await expect(card).toBeVisible()
  await expect(card.getByText("Agent UUID", { exact: true })).toHaveCount(0)
  const viewDetails = card.getByRole("button", {
    name: "接入信息",
    exact: true,
  })
  await expect(card.getByRole("button", { name: "编辑接入" })).toHaveCount(0)
  await viewDetails.click()
  const dialog = page.getByRole("dialog", {
    name: `${name} · 接入信息`,
    exact: true,
  })
  await expect(dialog).toBeVisible()
  return { card, dialog, viewDetails, paths }
}

async function openSavedGuide(
  page: Page,
  savedGuide: SavedGuide,
  userAgent: string,
  deployment: DesktopDeployment = {}
) {
  await page.addInitScript((value) => {
    Object.defineProperty(navigator, "userAgent", { value })
  }, userAgent)
  const { name, paths } = await mockFleet(page, { savedGuide, ...deployment })
  await page.locator('[data-product-guide="agent-market-tab"]').click()
  const card = page
    .locator('[data-product-guide="agent-market"] .rounded-xl')
    .filter({ has: page.getByRole("heading", { name, exact: true }) })
  if (savedGuide === "minimax-native") {
    await expect(card.getByText("测试版", { exact: true })).toBeVisible()
    await card
      .getByRole("img", { name, exact: true })
      .evaluate((image: HTMLImageElement) => image.decode())
  }
  await card.getByRole("button", { name: "查看接入说明" }).click()
  return { paths, dialog: page.getByRole("dialog") }
}

for (const savedGuide of [
  "minimax-native",
  "minimax-legacy-windows",
] as const) {
  test(`MiniMax Fleet opens Agent traces for its bound space and Agent (${savedGuide})`, async ({
    page,
  }) => {
    const { name } = await mockFleet(page, { savedGuide, connected: true })
    const card = page
      .locator(".group")
      .filter({ has: page.getByRole("heading", { name, exact: true }) })
    await expect(card.getByRole("button", { name: "数据看板" })).toHaveCount(0)
    const request = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        request.url().includes(`/spaces/${spaceUuid}/`) &&
        request.url().endsWith("/traces/list")
    )
    await card.getByRole("button", { name: "Agent 轨迹" }).click()
    expect((await request).postDataJSON()).toMatchObject({
      agent_product: "MiniMaxCode",
      agent_uuid: agentUuid,
    })
    const url = new URL(page.url())
    expect(url.pathname).toBe("/trace")
    expect(url.searchParams.get("agent")).toBe("MiniMaxCode")
    expect(url.searchParams.get("agent_uuid")).toBe(agentUuid)
    await expect(
      page.getByText("EZsell · 客户资料整理", { exact: true }).first()
    ).toBeVisible()
  })
}

test("MiniMax Desktop users download the plugin and copy a scoped grant without a CLI", async ({
  page,
  context,
}, testInfo) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const { paths, dialog } = await openSavedGuide(
    page,
    "minimax-native",
    "Windows"
  )
  await expect(dialog.getByText(/不能安装此采集插件/)).toBeVisible()
  await expect(
    dialog.getByRole("button", { name: "生成安装命令" })
  ).toHaveCount(0)
  await dialog.getByRole("tab", { name: "桌面客户端" }).click()
  await expect(dialog.getByText("数据看板", { exact: true })).toHaveCount(0)
  await expect(dialog.getByText("Agent 轨迹", { exact: true })).toBeVisible()
  await expect(
    dialog.getByRole("link", { name: /下载原生插件/ })
  ).toHaveAttribute("href", /aivision-minimax-0.1.0\.zip$/)
  await expect(
    dialog.getByText(
      "Mini App › Installed › Ant AI Vision for MiniMax Code (Beta) › Use"
    )
  ).toBeVisible()
  await expect(dialog.getByText(/将 JSON 粘贴到 Mini App/)).toBeVisible()
  await expect(dialog.getByText(/Get-Command aiv/)).toHaveCount(0)
  await expect(
    dialog.getByRole("button", { name: "复制安装授权" })
  ).toHaveCount(0)
  const issue = page.waitForRequest((request) =>
    request.url().endsWith("/installation-tokens")
  )
  await dialog.getByRole("button", { name: "生成安装授权" }).click()
  expect((await issue).postDataJSON()).toEqual({
    installation_surface: "desktop",
  })
  await dialog.getByRole("button", { name: "复制安装授权" }).click()
  expect(
    JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))
  ).toEqual({
    base_url: publicUrl,
    space_id: spaceUuid,
    agent_uuid: agentUuid,
    installation_token: "fixture-install-token",
  })
  expect(
    paths.filter((path) => path.endsWith("/installation-tokens"))
  ).toHaveLength(1)
  await dialog.screenshot({
    path: testInfo.outputPath("minimax-desktop-market.png"),
  })
})

for (const [scenario, baseUrl, fields] of [
  ["Docker HTTP", "http://docker.example.test:9556", ["base_url", "endpoint"]],
  ["HTTPS with HTTP ingest", publicUrl, ["endpoint"]],
  ["old backend", publicUrl, null],
] as const) {
  test(`MiniMax Desktop explains unavailable destinations before issuing authorization (${scenario})`, async ({
    page,
  }, testInfo) => {
    const { dialog, paths } = await openSavedGuide(
      page,
      "minimax-native",
      "Linux",
      {
        deploymentUrl: baseUrl,
        desktopCheck: fields && {
          available: false,
          invalid_fields: [...fields],
        },
      }
    )
    const desktop = dialog.getByRole("tab", { name: "桌面客户端" })
    await desktop.click()
    await expect(
      dialog.getByRole("heading", { name: "暂时无法生成新的桌面授权" })
    ).toBeVisible()
    const download = dialog.getByRole("link", { name: /下载原生插件/ })
    await expect(download).toHaveAttribute(
      "href",
      /aivision-minimax-0.1.0\.zip$/
    )
    await expect(
      dialog.getByText(/开启桌面观测」即可，无需新授权/)
    ).toBeVisible()
    await expect(
      dialog.getByText(/SpaceKey 接入仅适用于 CLI 启动器/)
    ).toBeVisible()
    await expect(dialog.getByText(/Mini App › Installed.*› Use/)).toBeVisible()
    for (const [field, label] of [
      ["base_url", "AIVISION_PUBLIC_BASE_URL"],
      ["endpoint", "AIVISION_OTLP_INGEST_ENDPOINT"],
    ]) {
      await expect(dialog.getByText(label, { exact: true })).toHaveCount(
        fields?.some((value) => value === field) ? 1 : 0
      )
    }
    if (fields) await expect(dialog.getByText(/本机回环/)).toBeVisible()
    else await expect(dialog.getByText(/更新 Ant AI Vision/)).toBeVisible()
    await expect(
      dialog.getByRole("button", { name: /生成安装授权|复制安装授权/ })
    ).toHaveCount(0)
    expect(
      paths.filter((path) =>
        /\/(agents\/create|installation-tokens)$/.test(path)
      )
    ).toEqual([])
    if (scenario === "Docker HTTP") {
      await dialog.getByText("查看运行要求、目录名和校验值").click()
      await expect(
        dialog.getByText("a".repeat(64), { exact: true })
      ).toBeVisible()
      await expect(
        dialog.getByText("aivision-minimax-desktop/", { exact: true })
      ).toBeVisible()
      await expect(download).toHaveAttribute("download", "")
      await dialog.getByText("查看运行要求、目录名和校验值").click()
      await dialog.screenshot({
        path: testInfo.outputPath("minimax-desktop-https-required.png"),
      })
      await page.setViewportSize({ width: 390, height: 720 })
      await dialog
        .getByRole("button", { name: "查看终端接入说明" })
        .scrollIntoViewIfNeeded()
      await expect(
        dialog.getByRole("button", { name: "查看终端接入说明" })
      ).toBeInViewport()
      await expect(dialog).toHaveJSProperty(
        "scrollWidth",
        await dialog.evaluate((node) => node.clientWidth)
      )
      await dialog.screenshot({
        path: testInfo.outputPath("minimax-desktop-https-required-mobile.png"),
      })
    }
    await dialog.getByRole("button", { name: "查看终端接入说明" }).click()
    await expect(
      dialog.getByRole("tab", { name: "终端", exact: true })
    ).toBeFocused()
    const issue = page.waitForRequest((request) =>
      request.url().endsWith("/installation-tokens")
    )
    await dialog.getByRole("button", { name: "生成安装命令" }).click()
    expect((await issue).postDataJSON()).toEqual({})
    await expect(
      dialog.getByText(/aiv connect minimax-code.*fixture-install-token/)
    ).toBeVisible()
    await desktop.click()
    await expect(dialog.getByText(/fixture-install-token/)).toHaveCount(0)
    await expect(
      dialog.getByRole("button", { name: /复制安装授权/ })
    ).toHaveCount(0)
  })
}

test("MiniMax Desktop reports a destination changed after the guide opened", async ({
  page,
}) => {
  const { dialog, paths } = await openSavedGuide(
    page,
    "minimax-native",
    "Linux",
    { rejectedFields: ["endpoint"] }
  )
  await dialog.getByRole("tab", { name: "桌面客户端" }).click()
  await dialog.getByRole("button", { name: "生成安装授权" }).click()
  await expect(
    dialog.getByText("AIVISION_OTLP_INGEST_ENDPOINT", { exact: true })
  ).toBeVisible()
  await expect(dialog.getByRole("link", { name: /下载原生插件/ })).toBeVisible()
  await expect(
    dialog.getByText("AIVISION_PUBLIC_BASE_URL", { exact: true })
  ).toHaveCount(0)
  await expect(
    dialog.getByText(/MINIMAX_DESKTOP_DESTINATIONS_UNAVAILABLE/)
  ).toHaveCount(0)
  await expect(
    dialog.getByRole("button", { name: /生成安装授权|复制安装授权/ })
  ).toHaveCount(0)
  expect(
    paths.filter((path) => path.endsWith("/installation-tokens"))
  ).toHaveLength(1)
})

test("MiniMax Desktop copies a verified loopback HTTP grant separately from the CLI", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const baseUrl = "http://127.0.0.1:9556"
  const { dialog } = await openSavedGuide(page, "minimax-native", "Linux", {
    deploymentUrl: baseUrl,
  })
  await dialog.getByRole("button", { name: "生成安装命令" }).click()
  await expect(
    dialog.getByText(/aiv connect minimax-code.*fixture-install-token/)
  ).toBeVisible()
  await dialog.getByRole("tab", { name: "桌面客户端" }).click()
  await expect(
    dialog.getByRole("button", { name: "复制安装授权" })
  ).toHaveCount(0)
  await dialog.getByRole("button", { name: "生成安装授权" }).click()
  await dialog.getByRole("button", { name: "复制安装授权" }).click()
  expect(
    JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))
      .base_url
  ).toBe(baseUrl)
  await dialog.getByRole("tab", { name: "终端", exact: true }).click()
  await expect(dialog.getByText(/fixture-install-token/)).toHaveCount(0)
})

for (const guide of ["minimax-cli-only", "minimax-legacy-windows"] as const) {
  test(`Windows MiniMax CLI can mint its install command without a Desktop ZIP (${guide})`, async ({
    page,
  }) => {
    const { paths, dialog } = await openSavedGuide(page, guide, "Windows")
    await expect(
      dialog.getByRole("tab", { name: "Windows", exact: true })
    ).toHaveAttribute("aria-selected", "true")
    await expect(dialog.getByRole("tab", { name: "桌面客户端" })).toHaveCount(0)
    await expect(dialog.locator("code")).toContainText("Get-Command mcode")
    await expect(dialog.getByText(/不能安装此采集插件/)).toHaveCount(0)
    await dialog.getByRole("button", { name: "生成安装命令" }).click()
    await expect(
      dialog.getByText(
        `aiv connect minimax-code --base-url '${publicUrl}' --space-id '${spaceUuid}' --agent-uuid '${agentUuid}' --installation-token 'fixture-install-token'`,
        {
          exact: true,
        }
      )
    ).toBeVisible()
    expect(
      paths.filter((path) => path.endsWith("/installation-tokens"))
    ).toHaveLength(1)
  })
}

test("a Windows browser can only generate a command for a supported Agent host", async ({
  page,
}, testInfo) => {
  const { dialog, paths } = await openSavedGuide(
    page,
    "windows-and-unix",
    "Windows"
  )
  const generate = dialog.getByRole("button", {
    name: "生成安装命令",
    exact: true,
  })
  const windows = dialog.getByRole("tab", { name: "Windows", exact: true })
  const unix = dialog
    .getByRole("tab", { name: "macOS/Linux", exact: true })
    .first()
  const windowsPath = dialog.getByText(/Windows 默认安装到/)
  const windowsLimitation = dialog.getByText(/不能安装此采集插件/)
  const unixPath = dialog.getByText(/默认安装到 ~\/\.local\/bin/)
  const unixReady = dialog.getByText(/确认看到 aiv、dsh 的路径和版本后/)
  const unixTroubleshooting = dialog.getByText(/接入预检会失败/)
  await expect(windows).toHaveAttribute("aria-selected", "true")
  await expect(dialog.locator("code")).toContainText("Get-Command dsh")
  await expect(windowsPath).toBeVisible()
  await expect(windowsLimitation).toBeVisible()
  await expect(generate).toHaveCount(0)
  await dialog.screenshot({
    path: testInfo.outputPath("windows-agent-onboarding.png"),
  })
  expect(paths.some((path) => path.endsWith("/installation-tokens"))).toBe(
    false
  )

  await unix.click()
  await expect(dialog.locator("code")).toContainText("command -v dsh")
  await expect(unixPath).toBeVisible()
  await expect(unixReady).toBeVisible()
  await expect(unixTroubleshooting).toBeVisible()
  await expect(windowsPath).toHaveCount(0)
  await expect(windowsLimitation).toHaveCount(0)
  await generate.click()
  const command = dialog.getByText(
    "aiv connect dsh --installation-token 'fixture-install-token'",
    { exact: true }
  )
  await expect(command).toBeVisible()
  await windows.click()
  await expect(windowsPath).toBeVisible()
  await expect(windowsLimitation).toBeVisible()
  await expect(unixPath).toHaveCount(0)
  await expect(unixReady).toHaveCount(0)
  await expect(unixTroubleshooting).toHaveCount(0)
  await expect(command).toHaveCount(0)
  await expect(dialog.getByRole("button", { name: /生成/ })).toHaveCount(0)
  expect(
    paths.filter((path) => path.endsWith("/installation-tokens"))
  ).toHaveLength(1)
})

test("a saved Linux-only Codex guide can still generate and show its install command", async ({
  page,
}, testInfo) => {
  const { dialog, paths } = await openSavedGuide(
    page,
    "linux-only",
    "Mozilla/5.0 (X11; Linux x86_64)"
  )
  const linux = dialog.getByRole("tab", { name: "Linux", exact: true }).first()
  const windows = dialog.getByRole("tab", { name: "Windows", exact: true })
  const generate = dialog.getByRole("button", {
    name: "生成安装命令",
    exact: true,
  })
  const command = dialog.getByText(
    "aiv connect codex --installation-token 'fixture-install-token'",
    { exact: true }
  )
  await expect(generate).toBeVisible()
  await expect(linux).toHaveAttribute("aria-selected", "true")
  await expect(dialog.locator("code")).toContainText("command -v codex")
  await expect(command).toHaveCount(0)

  await generate.click()
  await expect(command).toBeVisible()
  await command.scrollIntoViewIfNeeded()
  await expect(command).toBeInViewport()
  await dialog.screenshot({
    path: testInfo.outputPath("saved-linux-onboarding.png"),
  })

  await windows.click()
  await expect(dialog.locator("code")).toContainText("Get-Command codex")
  await expect(dialog.getByRole("button", { name: /生成/ })).toHaveCount(0)
  await expect(command).toHaveCount(0)
  await linux.click()
  await expect(command).toBeVisible()
  expect(paths.filter((path) => path.endsWith("/installation-tokens"))).toEqual(
    [`/api/v1/spaces/${spaceUuid}/agents/${agentUuid}/installation-tokens`]
  )
})

test("viewing an application opens a read-only guide with copyable connection details", async ({
  page,
  context,
}, testInfo) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const { card, dialog, viewDetails, paths } = await openFleet(page)
  await expect(dialog.getByText(/SpaceKey/)).toHaveCount(0)
  await expect(dialog.getByRole("link", { name: "空间设置" })).toHaveCount(0)
  await expect(dialog.getByText("接入前提", { exact: true })).toBeVisible()
  await expect(
    dialog.getByRole("button", { name: /生成|启用|加回/ })
  ).toHaveCount(0)
  await expect(dialog.getByText(/--installation-token/)).toHaveCount(0)
  const close = dialog.getByRole("button", { name: "关闭", exact: true })
  await expect(close).toHaveCount(1)
  await expect(dialog.getByText(publicUrl)).toBeVisible()
  await dialog.screenshot({
    path: testInfo.outputPath("agent-application-edit-dialog.png"),
  })

  const desktop = page.viewportSize()!
  await page.setViewportSize({ width: 390, height: 720 })
  await expect(close).toBeInViewport()
  const bounds = (await dialog.boundingBox())!
  expect(bounds.x).toBeGreaterThanOrEqual(0)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390)
  await dialog.screenshot({
    path: testInfo.outputPath("agent-application-edit-mobile.png"),
  })
  await page.setViewportSize(desktop)

  for (const [label, value] of [
    ["Agent UUID", agentUuid],
    ["Space UUID", spaceUuid],
    ["AI Vision 地址", publicUrl],
  ]) {
    await expect(dialog.getByText(value, { exact: true })).toBeVisible()
    await dialog
      .getByRole("button", { name: `复制 ${label}`, exact: true })
      .click()
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(value)
  }
  await close.click()
  await expect(dialog).toHaveCount(0)
  await expect(viewDetails).toBeFocused()
  await expect(card.getByRole("button", { name: "数据看板" })).toBeEnabled()
  await expect(card.getByRole("button", { name: "Agent 轨迹" })).toBeEnabled()
  await card.screenshot({
    path: testInfo.outputPath("agent-application-edit-card.png"),
  })
  await viewDetails.click()
  await expect(dialog.getByText(publicUrl)).toBeVisible()
  await expect(dialog.getByText(/SpaceKey/)).toHaveCount(0)
  await close.click()
  expect(
    paths.filter((path) =>
      /\/(space-keys|onboarding-credential|installation-tokens|agents\/create)(\/|$)/.test(
        path
      )
    )
  ).toEqual([])
})

test("the dialog does not offer an unverified address when the catalog is unavailable", async ({
  page,
}) => {
  const { dialog } = await openFleet(page, { catalogUnavailable: true })
  await expect(dialog.getByText("暂无", { exact: true })).toBeVisible()
  await expect(dialog.getByText(new URL(page.url()).origin)).toHaveCount(0)
  await expect(
    dialog.getByRole("button", { name: "复制 AI Vision 地址" })
  ).toHaveCount(0)
})

test("connected Hermes uses the same read-only details as other applications", async ({
  page,
}) => {
  const { dialog } = await openFleet(page, { hermes: true })
  await expect(dialog.getByText(publicUrl, { exact: true })).toBeVisible()
  await expect(
    dialog.getByRole("button", { name: "生成上报授权" })
  ).toHaveCount(0)
})
