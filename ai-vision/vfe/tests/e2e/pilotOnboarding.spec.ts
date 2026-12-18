import { expect, test } from "@playwright/test"
import { prepare, uiText } from "./traceLabs.fixtures"
import { localVersionObservation } from "./version.fixtures"

const agentUuid = "11111111-1111-4111-8111-111111111111"
const antigravityCliUuid = "22222222-2222-4222-8222-222222222222"
const antigravityAppUuid = "33333333-3333-4333-8333-333333333333"
const traceId = "a".repeat(32)
const spaceKey = "synthetic-pilot-ui-key"
const deploymentUrl = "https://aivision.example.invalid"
const text = (key: string) => uiText("en-US", key)

test("Pilot-covered Agents offer the shared Pilot guide without a native installer", async ({
  page,
  context,
}) => {
  await prepare(page)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgentData", {
      value: { platform: "Linux" },
    })
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
    })
  })
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await page.setViewportSize({ width: 390, height: 844 })
  const mutations: unknown[] = []
  const traceScopes: unknown[] = []
  let created = false
  let removed = false
  let connected = false
  let privateEncryptionAvailable = true
  const variantProjects = new Map<
    string,
    {
      uuid: string
      agent_product: string
      agent_name: string
      category: string
      status: number
    }
  >()

  await page.route("**/api/**", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    const ok = (data: unknown) =>
      route.fulfill({ json: { code: 0, message: "success", data } })
    if (request.method() !== "GET") {
      mutations.push([path, request.postDataJSON()])
      if (path === "/api/v1/spaces/space-a/agents/create") {
        const product = request.postDataJSON()?.agent_product
        if (product === "Antigravity" || product === "AntigravityCLI") {
          const uuid =
            product === "Antigravity" ? antigravityAppUuid : antigravityCliUuid
          variantProjects.set(product, {
            uuid,
            agent_product: product,
            agent_name: product,
            category: "CUSTOM",
            status: 2,
          })
          const app = variantProjects.get("Antigravity")
          if (product === "AntigravityCLI" && app) app.status = 1
          return ok({ agent_uuid: uuid, status: 2 })
        }
        created = true
        removed = false
        return ok({
          agent_uuid: agentUuid,
          status: 2,
        })
      }
      if (path.endsWith("/onboarding-credential")) {
        if (request.postDataJSON()?.connection_details)
          return ok({ key: spaceKey })
        return privateEncryptionAvailable
          ? ok({ key: spaceKey })
          : route.fulfill({
              status: 503,
              json: {
                code: 5032,
                message: "Project credential unavailable",
                data: null,
              },
            })
      }
      return route.fulfill({ status: 500, json: { code: 500 } })
    }
    if (path === "/api/v1/version") return ok(localVersionObservation)
    if (path === "/api/v1/user/me" || path === "/api/v1/auth/me")
      return ok({ user_uuid: "reviewer", name: "Reviewer" })
    if (path === "/api/v1/spaces")
      return ok({
        items: [
          {
            space_id: "space-a",
            name: "Pilot Test Space",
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
            gmt_create: "2026-12-08T00:00:00Z",
            role: 1,
            permissions: ["agent.manage", "agent.ingest_token.mint"],
            collaboration_enabled: true,
          },
        ],
      })
    if (path === "/api/v2/spaces/space-a/agents")
      return ok({
        agents: [
          ...variantProjects.values(),
          ...(created && !removed
            ? [
                {
                  uuid: agentUuid,
                  agent_product: "Codex",
                  agent_name: "Codex",
                  category: "CUSTOM",
                  status: connected ? 1 : 2,
                },
              ]
            : []),
        ],
        disabled_agents: removed
          ? [{ uuid: agentUuid, agent_product: "Codex", status: 0 }]
          : [],
        agent_types: [
          {
            product: "Codex",
            name: "Codex",
            plugin: "codex",
            pilotId: "codex",
          },
          { product: "KimiCLI", name: "Kimi CLI", plugin: "kimi-cli" },
          { product: "MiniMaxCode", name: "MiniMax Code", plugin: "minimax-code" },
          {
            product: "Pi",
            name: "Pi",
            plugin: "pi",
            pilotId: "pi-coding-agent",
          },
          {
            product: "ClaudeCode",
            name: "Claude Code",
            plugin: "claude-code",
            pilotId: "claude-code",
          },
          {
            product: "OpenCode",
            name: "OpenCode",
            plugin: "opencode",
            pilotId: "opencode",
          },
          {
            product: "Hermes",
            name: "Hermes Agent",
            plugin: "hermes-agent",
            pilotId: "hermes-agent",
            platforms: ["macos", "linux"],
          },
          {
            product: "DeepSeekHarness",
            name: "DeepSeek Harness",
            plugin: "dsh",
            pilotId: "dsh",
            platforms: ["macos", "linux"],
          },
          {
            product: "WorkBuddy",
            name: "WorkBuddy",
            plugin: "workbuddy",
            platforms: ["macos", "windows"],
          },
          {
            product: "CodeBuddyIDE",
            name: "CodeBuddy IDE",
            plugin: "codebuddy-ide",
            platforms: ["macos"],
          },
          {
            product: "CodeBuddyIDEIntl",
            name: "CodeBuddy IDE International",
            plugin: "codebuddy-ide-intl",
            platforms: ["macos"],
          },
          {
            product: "Doubao",
            name: "Doubao App",
            plugin: "doubao",
            platforms: ["macos", "windows"],
          },
          {
            product: "DoubaoWork",
            name: "Doubao Work",
            plugin: "doubao-work",
            platforms: ["macos", "windows"],
          },
          {
            product: "QwenCodeCLI",
            name: "Qwen Code CLI",
            plugin: "qwen-code-cli",
            platforms: ["macos", "linux"],
          },
          {
            product: "QwenWorkCN",
            name: "QwenWork CN",
            plugin: "qwen-work-cn",
            platforms: ["macos", "windows"],
          },
          {
            product: "TraeAgent",
            name: "trae-agent",
            plugin: "trae-agent",
            platforms: ["macos", "linux"],
            cliCommand: "trae-cli",
          },
          {
            product: "TraeCN",
            name: "TRAE CN",
            plugin: "trae-cn",
            platforms: ["macos"],
          },
          {
            product: "Antigravity",
            name: "Antigravity",
            plugin: "antigravity",
            platforms: ["macos", "linux"],
          },
          {
            product: "AntigravityCLI",
            name: "Antigravity CLI",
            plugin: "antigravity-cli",
            platforms: ["macos", "linux"],
          },
          {
            product: "Qoder",
            name: "Qoder (IDE / CLI / JetBrains)",
            plugin: "qoder",
            platforms: ["macos", "linux", "windows"],
            cliCommand: "qoder",
          },
          {
            product: "Cursor",
            name: "Cursor / Cursor CLI",
            plugin: "cursor",
            platforms: ["macos", "linux", "windows"],
          },
          {
            product: "QoderCN",
            name: "Qoder CN",
            plugin: "qoder-cn",
            platforms: ["macos", "linux"],
          },
          {
            product: "QoderWork",
            name: "QoderWork",
            plugin: "qoder-work",
            platforms: ["macos", "linux", "windows"],
          },
          {
            product: "aaaa",
            name: "Pilot aaaa",
            plugin: "aaaa",
            platforms: ["windows"],
            cliCommand: "aaaa-cli",
          },
        ].map(({ product, name, plugin, platforms, pilotId, cliCommand }) => ({
          agent_name: product,
          agent_product: product,
          display_scope: "ALL",
          display_name: name,
          category: "CUSTOM",
          setup_mode: platforms ? "OTHER" : "CLI",
          description: name,
          config_guide:
            plugin === "hermes-agent"
              ? {
                  schema: "v2",
                  native_relay_onboarding: {
                    enabled: true,
                    integrations: ["hermes-relay"],
                    otlp_endpoint: `${deploymentUrl}/api/public/otel/v1/traces`,
                  },
                  pilot: {
                    agent_id: "hermes-agent",
                    platforms: ["macos", "linux"],
                    cli_command: "hermes",
                  },
                  sections: [],
                }
              : platforms
            ? {
                schema: "v2",
                sections: [],
                pilot: { agent_id: plugin, platforms, cli_command: cliCommand },
              }
            : {
                schema: "v2",
                plugin_key: plugin,
                ...(pilotId
                  ? {
                      pilot: {
                        agent_id: pilotId,
                        platforms:
                          product === "Pi"
                            ? ["macos", "linux"]
                            : ["macos", "linux", "windows"],
                      },
                    }
                  : {}),
                ...(plugin === "claude-code" ? { host: "claude" } : {}),
                sections: [
                  {
                    type: "setup_steps",
                    title: "Existing installation",
                    platforms: {
                      "macOS/Linux": {
                        modes: {
                          cli: {
                            label: "Plugin",
                            steps: [
                              {
                                title: "Install existing plugin",
                                command: "legacy-install {installationToken}",
                              },
                            ],
                          },
                        },
                      },
                    },
                  },
                ],
              },
        })),
      })
    if (path === "/api/public/onboarding/catalog.json")
      return ok({ cdn_base: deploymentUrl })
    if (path === `/api/v1/spaces/space-a/signoz/trace/${traceId}/detail`) {
      traceScopes.push(Object.fromEntries(url.searchParams))
      return ok({
        traceId,
        spans: [{ trace_id: traceId, span_id: "b".repeat(16), name: "task" }],
      })
    }
    return ok({})
  })

  await page.goto("/access?tab=market&spaceId=space-a")
  const marketNames = page
    .getByRole("article")
    .getByRole("heading", { level: 3 })
  await expect(marketNames.filter({ hasText: /^TRAE$/ })).toBeVisible()
  const visibleNames = await marketNames.allTextContents()
  expect(visibleNames).toEqual(
    [...visibleNames].sort(
      new Intl.Collator("en-US", { numeric: true, sensitivity: "base" }).compare
    )
  )
  const card = (name: string) =>
    page.getByRole("article").filter({
      has: page.getByRole("heading", { name, exact: true }),
    })
  await expect(card("TRAE")).toContainText("LoongSuite Pilot · macOS / Linux")
  const heights = await card("TRAE").evaluate((article) =>
    Array.from(article.parentElement!.children, (card) => card.clientHeight)
  )
  expect(heights.length).toBeGreaterThan(1)
  expect(new Set(heights).size).toBe(1)
  await card("Codex").getByRole("button").click()
  const dialog = page.getByRole("dialog")
  const guide = dialog.getByTestId("pilot-setup-guide")
  const configCopyButton = guide
    .getByText("config.json", { exact: true })
    .locator("..")
    .getByRole("button", {
      name: new RegExp(
        `^(${text("pilotOnboarding.copyConfig")}|${text("common.copied")})$`
      ),
    })
  const methods = dialog.getByRole("tablist", {
    name: text("pilotOnboarding.codex.method"),
  })
  const linux = guide.getByRole("tab", { name: "macOS/Linux", exact: true })
  const windows = guide.getByRole("tab", { name: "Windows" })
  const install = guide.locator("section").filter({
    has: page.getByRole("heading", {
      name: text("pilotOnboarding.codex.installTitle"),
      exact: true,
    }),
  })
  const installCode = install.locator("pre")
  const checkTitle = guide.getByRole("heading", {
    name: text("pilotOnboarding.checkPilotTitle"),
  })
  const checks = guide
    .getByRole("heading", {
      name: text("pilotOnboarding.checkAgentTitle").replace(
        "{{name}}",
        "Codex"
      ),
    })
    .locator("..")
  const status = guide.locator("section").filter({
    has: page.getByRole("heading", {
      name: text("pilotOnboarding.codex.statusTitle"),
    }),
  })
  await expect(methods).toHaveCount(0)
  await expect(
    guide.getByRole("heading", { name: "LoongSuite Pilot", exact: true })
  ).toHaveCount(0)
  await expect(dialog).toHaveAccessibleDescription(
    text("pilotOnboarding.codex.dialogDescription")
  )
  await expect(linux).toHaveAttribute("aria-selected", "true")
  await expect(checkTitle).toBeVisible()
  await expect(guide).toContainText(text("pilotOnboarding.codex.checkResult"))
  expect(await guide.locator("pre").first().textContent()).toBe(
    'export PATH="$HOME/.local/bin:$PATH"\ncommand -v loongsuite-pilot && loongsuite-pilot status'
  )
  await expect(checks).toContainText(
    text("pilotOnboarding.appOrCliCheckHelp").replaceAll("{{name}}", "Codex")
  )
  await expect(checks.getByRole("group")).toHaveCount(0)
  await expect(checks.locator("code")).toHaveText(
    "command -v codex && codex --version"
  )
  await expect(installCode).toContainText(/curl -fsSL .*installer\.sh/)
  expect(await status.locator("pre").textContent()).toBe(
    "loongsuite-pilot status\nloongsuite-pilot info"
  )
  await expect(guide.locator("h4")).toHaveText([
    text("pilotOnboarding.checkPilotTitle"),
    text("pilotOnboarding.checkAgentTitle").replace("{{name}}", "Codex"),
    ...[
      "installTitle",
      "statusTitle",
      "configure",
      "restartTitle",
      "verifyTitle",
    ].map((key) => text(`pilotOnboarding.codex.${key}`)),
  ])
  await expect(guide.getByRole("checkbox")).toHaveCount(0)
  const checkPlatformLayout = async () => {
    const layout = await guide.getByRole("tablist").evaluate((tabs) => {
      const bounds = tabs.getBoundingClientRect()
      return {
        fillsRow:
          Math.abs(
            bounds.width - tabs.parentElement!.getBoundingClientRect().width
          ) < 1,
        hintBelow:
          tabs.nextElementSibling!.getBoundingClientRect().top >= bounds.bottom,
      }
    })
    expect(layout).toEqual({ fillsRow: true, hintBelow: true })
  }
  await checkPlatformLayout()
  await page.setViewportSize({ width: 1280, height: 900 })
  await checkPlatformLayout()
  await windows.click()
  await expect(checkTitle).toBeVisible()
  await expect(guide.locator("pre").first()).toContainText(
    "if (Get-Command loongsuite-pilot) { loongsuite-pilot status }"
  )
  await expect(checks.getByRole("group")).toHaveCount(0)
  await expect(checks.locator("code")).toHaveText(
    "if (Get-Command codex) { codex --version }"
  )
  await expect(installCode).toContainText("Invoke-WebRequest")
  await expect(status.locator("pre")).toContainText("loongsuite-pilot info")
  await expect(windows).toHaveAttribute("aria-selected", "true")
  await linux.click()
  await install
    .getByRole("button", { name: text("agentAccess.copyCommand"), exact: true })
    .click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(
    /&& bash \/tmp\/loongsuite-pilot-installer\.sh install --package-url https:\/\/github\.com\/alibaba\/loongsuite-pilot\/releases\/latest\/download\/loongsuite-pilot\.tar\.gz$/
  )
  expect(mutations).toEqual([])
  await guide
    .getByRole("button", { name: text("agentAccess.createManualProject") })
    .click()
  await expect(
    guide.locator("pre").filter({ hasText: /loongsuite-pilot" status/ })
  ).toContainText('loongsuite-pilot" restart')
  const reveal = guide.getByRole("button", {
    name: text("pilotOnboarding.codex.getCredential"),
  })
  const maskedCredential = "<BASE64_AGENT_UUID_AND_PROJECT_KEY>"
  await expect(guide).toContainText(maskedCredential)
  const keySection = guide.locator("details").filter({ hasText: "SpaceKey" })
  const keyField = keySection.getByRole("textbox", { name: "SpaceKey" })
  await expect(keySection).toHaveJSProperty("open", false)
  await keySection.locator("summary").click()
  await expect(keyField).toHaveValue("")
  const manualKey = "existing-project-key"
  await keyField.fill(` ${manualKey} `)
  await configCopyButton.click()
  const manualConfig = JSON.parse(
    await page.evaluate(() => navigator.clipboard.readText())
  )
  expect(manualConfig.otlpTrace.headers).toEqual({
    "X-AIVision-Pilot-codex": `Basic ${Buffer.from(`${agentUuid}:${manualKey}`).toString("base64")}`,
  })
  expect(manualConfig.agents.codex.captureMessageContent).toBe(false)
  expect(manualConfig.otlpTrace.captureMessageContent).toBe(false)
  expect(manualConfig.http).toEqual({ enabled: false })
  await keyField.fill("")
  await keySection.locator("summary").click()
  await expect(guide).toContainText(text("pilotOnboarding.multipleProjects"))
  await expect(
    guide.getByText(text("pilotOnboarding.configChecks"), { exact: true })
  ).toBeVisible()
  const legacyChecks = guide
    .locator("details")
    .filter({ hasText: text("pilotOnboarding.codex.legacyConfigSummary") })
  await expect(legacyChecks).toHaveCount(1)
  await expect(legacyChecks).toHaveJSProperty("open", false)
  await expect(
    legacyChecks.getByText(text("pilotOnboarding.codex.configChecks"), {
      exact: true,
    })
  ).toBeHidden()
  await legacyChecks.locator("summary").click()
  await expect(legacyChecks).toHaveJSProperty("open", true)
  await expect(
    legacyChecks.getByText(text("pilotOnboarding.codex.configChecks"), {
      exact: true,
    })
  ).toBeVisible()
  await reveal.click()
  const pilotHeader = "X-AIVision-Pilot-codex"
  const pilotCredential = `Basic ${Buffer.from(`${agentUuid}:${spaceKey}`).toString("base64")}`
  await expect(guide).toContainText(pilotCredential)
  await expect(keySection).toHaveJSProperty("open", true)
  await expect(keyField).toHaveValue(spaceKey)
  await expect(keyField).not.toBeEditable()
  await configCopyButton.click()
  const config = JSON.parse(
    await page.evaluate(() => navigator.clipboard.readText())
  )
  expect(config).toEqual({
    collectLog: false,
    collectTrace: true,
    cms: { enabled: false },
    agents: { codex: { enabled: true, captureMessageContent: false } },
    http: { enabled: false },
    otlpTrace: {
      endpoint: `${deploymentUrl}/api/public/otel/v1/traces`,
      headers: {
        [pilotHeader]: pilotCredential,
      },
      captureMessageContent: false,
    },
  })
  const captureContent = guide.getByRole("checkbox", {
    name: new RegExp(text("pilotOnboarding.codex.captureContent")),
  })
  await expect(captureContent).not.toBeChecked()
  await captureContent.check()
  await configCopyButton.click()
  const withContent = JSON.parse(
    await page.evaluate(() => navigator.clipboard.readText())
  )
  expect(withContent.agents.codex.captureMessageContent).toBe(true)
  expect(withContent.otlpTrace.captureMessageContent).toBe(true)
  expect(withContent.http.enabled).toBe(false)
  await captureContent.uncheck()
  await guide
    .getByRole("checkbox", { name: text("pilotOnboarding.supplementalHttp") })
    .check()
  await configCopyButton.click()
  const withoutContent = JSON.parse(
    await page.evaluate(() => navigator.clipboard.readText())
  )
  expect(withoutContent.agents.codex.captureMessageContent).toBe(false)
  expect(withoutContent.otlpTrace.captureMessageContent).toBe(false)
  expect(withoutContent.http).toEqual({
    enabled: true,
    url: `${deploymentUrl}/api/public/pilot/v1/events`,
    headers: { [pilotHeader]: pilotCredential },
  })
  await expect(keyField).toHaveValue(spaceKey)
  await expect(configCopyButton).toBeEnabled()
  const tracesHref = await guide
    .getByRole("link", { name: text("pilotOnboarding.openTraces") })
    .getAttribute("href")
  const destination = new URL(tracesHref!, deploymentUrl)
  expect(destination.searchParams.get("agent_uuid")).toBe(agentUuid)
  expect(destination.searchParams.get("spaceId")).toBe("space-a")
  const verifyTrace = async () => {
    await guide
      .getByRole("textbox", { name: text("frameworkOnboarding.traceId") })
      .fill(traceId)
    await guide
      .getByRole("button", {
        name: text("frameworkOnboarding.verify"),
        exact: true,
      })
      .click()
    await expect(
      guide.locator('[data-product-guide="onboarding-verified"]')
    ).toContainText(traceId)
  }
  await verifyTrace()
  expect(traceScopes).toEqual([
    { agent_product: "Codex", agent_uuid: agentUuid, detail: "1" },
  ])
  expect(mutations).toEqual([
    [
      "/api/v1/spaces/space-a/agents/create",
      {
        agent_product: "Codex",
        metadata: { onboarding_source: "pilot", pilot_app_id: "codex" },
      },
    ],
    [`/api/v1/spaces/space-a/agents/${agentUuid}/onboarding-credential`, {}],
  ])

  await windows.click()
  await expect(guide).toContainText(maskedCredential)
  await expect(keyField).toHaveCount(0)
  await expect(
    guide.locator("pre").filter({ hasText: /notepad/ })
  ).toContainText("$env:USERPROFILE\\.loongsuite-pilot\\config.json")
  await expect(
    guide.locator("pre").filter({ hasText: /loongsuite-pilot restart/ })
  ).toContainText("loongsuite-pilot status")
  privateEncryptionAvailable = false
  await reveal.click()
  await expect(guide).toContainText(text("agentAccess.projectCredentialFailed"))
  await expect(
    guide.getByRole("button", { name: text("pilotOnboarding.copyConfig") })
  ).toBeDisabled()
  await verifyTrace()
  expect(traceScopes).toEqual([
    { agent_product: "Codex", agent_uuid: agentUuid, detail: "1" },
    { agent_product: "Codex", agent_uuid: agentUuid, detail: "1" },
  ])
  await page.keyboard.press("Escape")
  await card("Codex").getByRole("button").click()
  await expect(guide).toBeVisible()
  await expect(linux).toHaveAttribute("aria-selected", "true")
  await expect(guide).toContainText(maskedCredential)
  await expect(dialog).not.toContainText("legacy-install")
  await expect(dialog).not.toContainText(text("agentAccess.cliInstall.guide"))
  expect(mutations).toEqual([
    [
      "/api/v1/spaces/space-a/agents/create",
      {
        agent_product: "Codex",
        metadata: { onboarding_source: "pilot", pilot_app_id: "codex" },
      },
    ],
    [`/api/v1/spaces/space-a/agents/${agentUuid}/onboarding-credential`, {}],
    [`/api/v1/spaces/space-a/agents/${agentUuid}/onboarding-credential`, {}],
  ])
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: text("agentAccess.fleetTab") }).click()
  await expect(
    page.getByRole("button", { name: text("agentAccess.connection.title") })
  ).toBeVisible()
  await expect(
    page.getByText(text("agentAccess.pending"), { exact: true })
  ).toBeVisible()
  connected = true
  await page.reload()
  await page
    .getByRole("button", { name: text("agentAccess.marketTab") })
    .click()
  await expect(card("Codex")).toContainText(text("agentAccess.connected"))
  const copyConfig = guide.getByRole("button", {
    name: text("pilotOnboarding.copyConfig"),
  })
  const viewCredential = guide.getByRole("button", {
    name: text("agentAccess.viewProjectCredential"),
  })
  await card("Codex")
    .getByRole("button", { name: text("agentAccess.viewGuide") })
    .click()
  await expect(guide).toBeVisible()
  await expect(copyConfig).toBeDisabled()
  await viewCredential.click()
  await expect(keyField).toHaveValue(spaceKey)
  await page.keyboard.press("Escape")
  const mutationCount = mutations.length
  await page.getByRole("button", { name: text("agentAccess.fleetTab") }).click()
  await page
    .getByRole("button", { name: text("agentAccess.connection.title") })
    .click()
  await expect(dialog).toHaveAccessibleName("Codex · Connection details")
  await expect(guide).toBeVisible()
  await expect(dialog.getByText(deploymentUrl, { exact: true })).toBeVisible()
  await expect(reveal).toHaveCount(0)
  await expect(viewCredential).toBeEnabled()
  await expect(guide).toContainText(
    text("pilotOnboarding.projectCredentialHint")
  )
  await expect(copyConfig).toBeDisabled()
  await expect(guide).toContainText(maskedCredential)
  expect(mutations).toHaveLength(mutationCount)
  await expect(
    dialog.getByRole("button", {
      name: text("agentAccess.generate"),
      exact: true,
    })
  ).toHaveCount(0)
  const cliGuideLink = dialog.getByRole("link", {
    name: text("agentAccess.cliInstall.guide"),
  })
  await expect(cliGuideLink).toHaveCount(0)
  await viewCredential.click()
  await expect(guide).toContainText(pilotCredential)
  await expect(keyField).toHaveValue(spaceKey)
  await expect(copyConfig).toBeEnabled()
  await expect(viewCredential).toHaveCount(0)
  expect(mutations.slice(mutationCount)).toEqual([
    [
      `/api/v1/spaces/space-a/agents/${agentUuid}/onboarding-credential`,
      { connection_details: true },
    ],
  ])
  await page.keyboard.press("Escape")
  await page
    .getByRole("button", { name: text("agentAccess.marketTab") })
    .click()
  removed = true
  await page.reload()
  await card("Codex").getByRole("button").click()
  await expect(
    guide.getByRole("button", { name: text("agentAccess.createManualProject") })
  ).toBeVisible()
  await guide
    .getByRole("button", { name: text("agentAccess.createManualProject") })
    .click()
  await expect(reveal).toBeEnabled()
  privateEncryptionAvailable = true
  await reveal.click()
  await expect(copyConfig).toBeEnabled()
  await page.keyboard.press("Escape")
  for (const name of ["Kimi CLI", "MiniMax Code"]) {
    await card(name).getByRole("button").click()
    await expect(dialog).toBeVisible()
    await expect(
      dialog.getByRole("button", { name: /LoongSuite Pilot/ })
    ).toHaveCount(0)
    await expect(guide).toHaveCount(0)
    await expect(methods).toHaveCount(0)
    await page.keyboard.press("Escape")
  }
  await card("Pi").getByRole("button").click()
  await expect(guide).toBeVisible()
  await page.keyboard.press("Escape")
  await card("Claude Code").getByRole("button").click()
  await expect(guide).toBeVisible()
  await expect(linux).toHaveAttribute("aria-selected", "true")
  await expect(guide).toContainText("command -v claude && claude --version")
  await expect(guide).toContainText(
    "bash /tmp/loongsuite-pilot-installer.sh install"
  )
  await expect(guide).toContainText("loongsuite-pilot status")
  await expect(guide).toContainText(text("pilotOnboarding.codex.configure"))
  await expect(guide).toContainText(text("pilotOnboarding.codex.verifyTitle"))
  await expect(guide.getByRole("combobox")).toHaveCount(0)
  await expect(
    guide.getByRole("group", { name: text("pilotOnboarding.chooseClient") })
  ).toHaveCount(0)
  await expect(guide.getByRole("checkbox")).toHaveCount(0)
  await windows.click()
  await expect(guide).toContainText(
    "if (Get-Command claude) { claude --version }"
  )
  await expect(guide).toContainText("-File $installer install")
  await expect(cliGuideLink).toHaveCount(0)
  await page.keyboard.press("Escape")
  await card("WorkBuddy").getByRole("button").click()
  await expect(methods).toHaveCount(0)
  await expect(guide.getByRole("combobox")).toHaveCount(0)
  await expect(
    guide.getByRole("tab", { name: "macOS", exact: true })
  ).toHaveAttribute("aria-selected", "true")
  await windows.click()
  await expect(guide).toContainText("-File $installer install")
  await guide
    .getByRole("button", { name: text("agentAccess.createManualProject") })
    .click()
  expect(mutations.at(-1)).toEqual([
    "/api/v1/spaces/space-a/agents/create",
    {
      agent_product: "WorkBuddy",
      metadata: { onboarding_source: "pilot", pilot_app_id: "workbuddy" },
    },
  ])
  await expect(guide).toContainText(maskedCredential)
  await reveal.click()
  await guide
    .getByRole("button", { name: text("pilotOnboarding.copyConfig") })
    .click()
  const workbuddyConfig = JSON.parse(
    await page.evaluate(() => navigator.clipboard.readText())
  )
  expect(workbuddyConfig.agents).toEqual({
    workbuddy: { enabled: true, captureMessageContent: false },
  })
  expect(workbuddyConfig.http.enabled).toBe(false)
  expect(workbuddyConfig.otlpTrace.headers).toEqual({
    "X-AIVision-Pilot-workbuddy": pilotCredential,
  })
  await page.keyboard.press("Escape")
  const variants = guide.getByRole("group", {
    name: text("pilotOnboarding.chooseIntegration"),
  })
  await card("CodeBuddy IDE").getByRole("button").click()
  for (const name of ["CodeBuddy IDE", "CodeBuddy IDE International"]) {
    await variants.getByRole("button", { name, exact: true }).click()
    await expect(guide).toContainText(
      text("pilotOnboarding.installSelection.codeBuddy")
    )
    await expect(guide).not.toContainText("Craft text")
  }
  await page.keyboard.press("Escape")
  await expect(card("Doubao Work")).toHaveCount(0)
  await card("Doubao").getByRole("button").click()
  await expect(guide).toBeVisible()
  await expect(guide).not.toContainText("Regular chat is outside")
  await expect(
    guide.getByRole("link", { name: /open-source LoongSuite Pilot/ })
  ).toHaveCount(0)
  await windows.click()
  await expect(guide).toContainText("-File $installer install")
  await expect(guide).toContainText(
    text("pilotOnboarding.inline.installResult").replace(
      "{{name}}",
      "Doubao App"
    )
  )
  await variants
    .getByRole("button", { name: "Doubao Work", exact: true })
    .click()
  await expect(guide).toContainText("agents.doubao-work.enabled")
  await expect(guide).not.toContainText("limited to the production client")
  await page.keyboard.press("Escape")
  for (const { family, cliName, desktop, desktopKey } of [
    {
      family: "Qwen",
      cliName: "Qwen Code CLI",
      desktop: "QwenWork CN",
      desktopKey: "qwen-work-cn",
    },
    {
      family: "TRAE",
      cliName: "trae-agent",
      desktop: "TRAE CN",
      desktopKey: "trae-cn",
    },
  ]) {
    await expect(card(cliName)).toHaveCount(0)
    await expect(card(desktop)).toHaveCount(0)
    await card(family).getByRole("button").click()
    await expect(
      guide.getByRole("tab", { name: "Linux", exact: true })
    ).toHaveAttribute("aria-selected", "true")
    await expect(variants.getByRole("button")).toHaveText([cliName])
    await guide.getByRole("tab", { name: "macOS", exact: true }).click()
    await variants.getByRole("button", { name: desktop, exact: true }).click()
    await expect(guide).toContainText(`agents.${desktopKey}.enabled`)
    if (family === "Qwen") {
      await windows.click()
      await expect(variants.getByRole("button")).toHaveText([desktop])
    } else {
      await expect(windows).toHaveCount(0)
    }
    await page.keyboard.press("Escape")
  }
  await expect(card("Antigravity CLI")).toHaveCount(0)
  await card("Antigravity").getByRole("button").click()
  for (const { name, product, appId, checkText, uuid } of [
    {
      name: text("pilotOnboarding.antigravityApp"),
      product: "Antigravity",
      appId: "antigravity",
      uuid: antigravityAppUuid,
      checkText: text("pilotOnboarding.codex.desktopCheckHelp").replace(
        "{{name}}",
        "Antigravity"
      ),
    },
    {
      name: "Antigravity CLI",
      product: "AntigravityCLI",
      appId: "antigravity-cli",
      uuid: antigravityCliUuid,
      checkText: "command -v agy && agy --version",
    },
  ]) {
    await variants.getByRole("button", { name, exact: true }).click()
    await expect(methods).toHaveCount(0)
    await expect(linux).toHaveAttribute("aria-selected", "true")
    await expect(windows).toHaveCount(0)
    await expect(
      guide.getByRole("group", { name: text("pilotOnboarding.chooseClient") })
    ).toHaveCount(0)
    await expect(guide).toContainText(checkText)
    await expect(guide.getByText("config.json", { exact: true })).toHaveCount(0)
    await guide
      .getByRole("button", { name: text("agentAccess.createManualProject") })
      .click()
    expect(mutations.at(-1)).toEqual([
      "/api/v1/spaces/space-a/agents/create",
      {
        agent_product: product,
        metadata: { onboarding_source: "pilot", pilot_app_id: appId },
      },
    ])
    await expect(
      guide.locator("pre").filter({ hasText: `"${appId}": {` })
    ).toBeVisible()
    await reveal.click()
    await expect(
      guide.getByRole("button", {
        name: text("agentAccess.createManualProject"),
      })
    ).toHaveCount(0)
    await expect(
      guide.getByText(text("pilotOnboarding.variantPending"))
    ).toBeVisible()
    await guide
      .getByRole("button", { name: text("pilotOnboarding.copyConfig") })
      .click()
    const config = JSON.parse(
      await page.evaluate(() => navigator.clipboard.readText())
    )
    expect(Object.keys(config.agents)).toEqual([appId])
    expect(config.otlpTrace.headers).toEqual({
      [`X-AIVision-Pilot-${appId}`]: `Basic ${Buffer.from(`${uuid}:${spaceKey}`).toString("base64")}`,
    })
  }
  await variants
    .getByRole("button", { name: text("pilotOnboarding.antigravityApp") })
    .click()
  await expect(
    guide.getByText(`Agent UUID: ${antigravityAppUuid}`)
  ).toBeVisible()
  await expect(
    guide.getByText(text("pilotOnboarding.variantAlreadyRegistered"))
  ).toBeVisible()
  await expect(
    guide.getByRole("button", { name: text("agentAccess.createManualProject") })
  ).toHaveCount(0)
  await page.keyboard.press("Escape")
  for (const name of ["OpenCode", "Hermes Agent", "DeepSeek Harness"]) {
    await card(name).getByRole("button").click()
    await expect(guide).toBeVisible()
    await expect(methods).toHaveCount(0)
    const agentCheck = guide
      .getByRole("heading", {
        name: text("pilotOnboarding.checkAgentTitle").replace("{{name}}", name),
      })
      .locator("..")
    await expect(agentCheck).toContainText(
      text("pilotOnboarding.appOrCliCheckHelp").replaceAll("{{name}}", name)
    )
    await expect(agentCheck.getByRole("group")).toHaveCount(0)
    if (name === "OpenCode") {
      await windows.click()
      await expect(guide).toContainText("-File $installer install")
    } else {
      await expect(windows).toHaveCount(0)
    }
    await page.keyboard.press("Escape")
  }
  await expect(card("Qoder CN")).toHaveCount(0)
  await expect(card("QoderWork")).toHaveCount(0)
  await card("Qoder").getByRole("button").click()
  await expect(variants.getByRole("button")).toHaveText([
    "Qoder",
    "Qoder IDE",
    "CLI",
    "JetBrains",
    "Qoder CN",
    "QoderWork",
  ])
  await expect(
    guide.getByRole("group", { name: text("pilotOnboarding.chooseClient") })
  ).toHaveCount(0)
  await expect(guide).toContainText("agents.qoder.enabled")
  await expect(
    guide.getByRole("link", { name: "View official Pilot Agent IDs" })
  ).toHaveCount(0)
  await expect(guide).not.toContainText(
    "If you use all of these clients, check each one."
  )
  await expect(guide).toContainText(
    text("pilotOnboarding.qoderDesktopCheckHelp")
  )
  await guide.getByRole("button", { name: "Qoder IDE", exact: true }).click()
  await expect(guide).toContainText(text("pilotOnboarding.qoderIdeCheckHelp"))
  await guide.getByRole("button", { name: "CLI", exact: true }).click()
  await expect(guide).toContainText("command -v qodercli && qodercli --version")
  await guide.getByRole("button", { name: "JetBrains", exact: true }).click()
  await expect(guide).toContainText(
    text("pilotOnboarding.installSelection.qoderJetBrains")
  )
  await guide
    .getByRole("button", { name: text("agentAccess.createManualProject") })
    .click()
  await expect(guide).toContainText(`Agent UUID: ${agentUuid}`)
  const qoderKeySection = guide
    .locator("details")
    .filter({ hasText: "SpaceKey" })
  await qoderKeySection.locator("summary").click()
  await qoderKeySection
    .getByRole("textbox", { name: "SpaceKey" })
    .fill(spaceKey)
  await guide
    .getByRole("button", { name: text("pilotOnboarding.copyMergeSnippet") })
    .click()
  const qoderMergeSnippet = JSON.parse(
    await page.evaluate(() => navigator.clipboard.readText())
  )
  expect(qoderMergeSnippet.agents).toEqual({
    qoder: { enabled: true, captureMessageContent: false },
    "qoder-idea": { enabled: true, captureMessageContent: false },
  })
  expect(qoderMergeSnippet.otlpTrace.captureMessageContent).toBeUndefined()
  expect(qoderMergeSnippet.otlpTrace.headers).toEqual({
    "X-AIVision-Pilot-qoder": `Basic ${Buffer.from(`${agentUuid}:${spaceKey}`).toString("base64")}`,
  })
  await variants.getByRole("button", { name: "Qoder CN", exact: true }).click()
  await expect(guide).toContainText("agents.qoder-cn.enabled")
  await variants.getByRole("button", { name: "JetBrains", exact: true }).click()
  await expect(variants.locator('[aria-pressed="true"]')).toHaveText(
    "JetBrains"
  )
  await expect(guide).toContainText("agents.qoder.enabled")
  await variants.getByRole("button", { name: "Qoder CN", exact: true }).click()
  await windows.click()
  await expect(
    variants.getByRole("button", { name: "Qoder CN", exact: true })
  ).toHaveCount(0)
  await variants.getByRole("button", { name: "QoderWork", exact: true }).click()
  await expect(guide).toContainText("agents.qoder-work.enabled")
  await expect(
    guide.getByRole("button", { name: "JetBrains", exact: true })
  ).toHaveCount(0)
  await page.keyboard.press("Escape")
  await card("Cursor / Cursor CLI").getByRole("button").click()
  const cursorClients = guide.getByRole("group", {
    name: text("pilotOnboarding.chooseClient"),
  })
  await expect(cursorClients.getByRole("button")).toHaveText([
    "Cursor",
    "Cursor CLI",
  ])
  await cursorClients
    .getByRole("button", { name: "Cursor CLI", exact: true })
    .click()
  await expect(
    guide.getByRole("heading", { name: "Check Cursor CLI", exact: true })
  ).toBeVisible()
  await expect(guide).toContainText(
    "command -v cursor-agent && cursor-agent --version"
  )
  await page.keyboard.press("Escape")
  await card("Pilot aaaa").getByRole("button").click()
  await expect(windows).toHaveAttribute("aria-selected", "true")
  await expect(guide.getByRole("tab")).toHaveCount(1)
  await expect(guide).toContainText(
    "if (Get-Command aaaa-cli) { aaaa-cli --version }"
  )
  await page.keyboard.press("Escape")
  await page
    .getByRole("button", { name: text("agentAccess.fleetTab"), exact: true })
    .click()
  await expect(page.getByText("Antigravity", { exact: true })).toBeVisible()
  await expect(page.getByText("Antigravity CLI", { exact: true })).toBeVisible()
})
