import { expect, test } from "@playwright/test"
import { prepare, uiText } from "./traceLabs.fixtures"
import { localVersionObservation } from "./version.fixtures"

const codexUuid = "11111111-1111-4111-8111-111111111111"
const opencodeUuid = "22222222-2222-4222-8222-222222222222"
const kimiUuid = "33333333-3333-4333-8333-333333333333"
const spaceKey = "synthetic-shared-pilot-key"
const deploymentUrl = "https://aivision.example.invalid"
const text = (key: string) => uiText("en-US", key)

const agentTypes = [
  {
    product: "Codex",
    name: "Codex",
    plugin: "codex",
    pilotId: "codex",
    platforms: ["macos", "linux", "windows"],
  },
  {
    product: "OpenCode",
    name: "OpenCode",
    plugin: "opencode",
    pilotId: "opencode",
    platforms: ["macos", "linux", "windows"],
  },
  {
    product: "KimiCLI",
    name: "Kimi CLI",
    plugin: "kimi-cli",
    pilotId: "kimi-cli",
  },
].map(({ product, name, plugin, pilotId, platforms }) => ({
  agent_name: product,
  agent_product: product,
  display_name: name,
  display_scope: "ALL",
  category: "CUSTOM",
  setup_mode: "CLI",
  description: name,
  icon: null,
  capabilities: null,
  config_guide: platformGuide(plugin, pilotId, platforms),
}))

function platformGuide(plugin: string, pilotId?: string, platforms?: string[]) {
  return {
    schema: "v2",
    plugin_key: plugin,
    ...(pilotId
      ? {
          pilot: {
            agent_id: pilotId,
            platforms: platforms ?? ["macos", "linux", "windows"],
          },
        }
      : {}),
    sections: [],
  }
}

test("a shared Pilot configuration keeps other applications when one app is removed and added back", async ({
  page,
  context,
}) => {
  await prepare(page)
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const activeAgents = [
    {
      id: 1,
      uuid: codexUuid,
      agent_product: "Codex",
      agent_name: "Codex",
      category: "CUSTOM",
      status: 1,
      metadata: null,
    },
    {
      id: 2,
      uuid: opencodeUuid,
      agent_product: "OpenCode",
      agent_name: "OpenCode",
      category: "CUSTOM",
      status: 1,
      metadata: { onboarding_source: "pilot" },
    },
    {
      id: 3,
      uuid: kimiUuid,
      agent_product: "KimiCLI",
      agent_name: "Kimi CLI",
      category: "CUSTOM",
      status: 1,
      metadata: { onboarding_source: "native" },
    },
  ]
  const disabledAgents: typeof activeAgents = []
  const mutations: Array<{ path: string; body: unknown }> = []

  await page.route("**/api/**", async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const ok = (data: unknown) =>
      route.fulfill({ json: { code: 0, message: "success", data } })
    if (request.method() !== "GET") {
      mutations.push({
        path,
        body: request.postData() ? request.postDataJSON() : null,
      })
      const disableMatch = path.match(
        /^\/api\/v1\/spaces\/space-a\/agents\/([^/]+)\/disable$/
      )
      if (disableMatch) {
        const index = activeAgents.findIndex(
          (agent) => agent.uuid === disableMatch[1]
        )
        if (index < 0)
          return route.fulfill({ status: 404, json: { code: 404 } })
        const [agent] = activeAgents.splice(index, 1)
        disabledAgents.push({ ...agent, status: 0 })
        return ok({})
      }
      if (path === "/api/v1/spaces/space-a/agents/create") {
        const product = request.postDataJSON()?.agent_product
        const index = disabledAgents.findIndex(
          (agent) => agent.agent_product === product
        )
        if (index >= 0) {
          const [agent] = disabledAgents.splice(index, 1)
          activeAgents.push({ ...agent, status: 2 })
          return ok({ agent_uuid: agent.uuid, status: 2 })
        }
        return route.fulfill({ status: 500, json: { code: 500 } })
      }
      if (path.endsWith("/onboarding-credential")) return ok({ key: spaceKey })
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
            name: "Shared Pilot Space",
            type: 2,
            scope: 1,
            description: null,
            creator_name: "Reviewer",
            owner_uuid: "reviewer",
            is_owner: true,
            can_manage_admins: true,
            can_transfer_ownership: true,
            member_count: 1,
            agent_count: activeAgents.length,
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
        agents: activeAgents,
        disabled_agents: disabledAgents,
        agent_types: agentTypes,
      })
    if (path === "/api/public/onboarding/catalog.json")
      return ok({ cdn_base: deploymentUrl })
    return ok({})
  })

  const fleetCard = (name: string) =>
    page
      .getByRole("heading", { name, exact: true })
      .locator("xpath=ancestor::div[contains(@class,'group')][1]")
  const marketCard = (name: string) =>
    page.getByRole("article").filter({
      has: page.getByRole("heading", { name, exact: true }),
    })
  const openRemoveDialog = async (name: string) => {
    await fleetCard(name)
      .getByRole("button", { name: text("agentAccess.removeAgent") })
      .click()
    await page
      .getByRole("menuitem", {
        name: text("agentAccess.removeFromChannel"),
      })
      .click()
    return page.getByRole("alertdialog")
  }

  await page.goto("/access?spaceId=space-a")

  const genericDialog = await openRemoveDialog("Kimi CLI")
  await expect(genericDialog).toContainText(
    text("agentAccess.removeCollectionHint")
  )
  await expect(genericDialog).not.toContainText(
    text("agentAccess.removePilotCollectionHint").replaceAll(
      "{{appId}}",
      "kimi-cli"
    )
  )
  await genericDialog
    .getByRole("button", { name: text("common.cancel") })
    .click()

  const explicitPilotDialog = await openRemoveDialog("OpenCode")
  await expect(explicitPilotDialog).toContainText(
    text("agentAccess.removePilotCollectionHint").replaceAll(
      "{{appId}}",
      "opencode"
    )
  )
  await expect(explicitPilotDialog).not.toContainText(
    text("agentAccess.removeCollectionHint")
  )
  await explicitPilotDialog
    .getByRole("button", { name: text("common.cancel") })
    .click()

  const pilotDialog = await openRemoveDialog("Codex")
  await expect(pilotDialog).toContainText(
    text("agentAccess.removePilotCollectionHint").replaceAll(
      "{{appId}}",
      "codex"
    )
  )
  await expect(pilotDialog).toContainText(
    text("agentAccess.removeCollectionHint")
  )
  await pilotDialog
    .getByRole("button", { name: text("agentAccess.confirmRemove") })
    .click()

  await expect(fleetCard("Codex")).toHaveCount(0)
  await expect(fleetCard("OpenCode")).toContainText(
    text("agentAccess.connected")
  )

  await page
    .getByRole("button", { name: text("agentAccess.marketTab") })
    .click()
  await expect(marketCard("Codex")).toContainText(text("agentAccess.removed"))
  await marketCard("Codex")
    .getByRole("button", { name: text("agentAccess.viewGuide") })
    .click()
  const dialog = page.getByRole("dialog")
  const guide = dialog.getByTestId("pilot-setup-guide")
  await guide
    .getByRole("button", { name: text("agentAccess.createManualProject") })
    .click()
  await expect(guide).toContainText(`Agent UUID: ${codexUuid}`)
  await guide
    .getByRole("button", { name: text("pilotOnboarding.codex.getCredential") })
    .click()
  await guide
    .getByRole("button", { name: text("pilotOnboarding.copyMergeSnippet") })
    .click()

  const mergeSnippet = JSON.parse(
    await page.evaluate(() => navigator.clipboard.readText())
  )
  expect(mergeSnippet).toEqual({
    agents: {
      codex: { enabled: true, captureMessageContent: false },
    },
    otlpTrace: {
      headers: {
        "X-AIVision-Pilot-codex": `Basic ${Buffer.from(`${codexUuid}:${spaceKey}`).toString("base64")}`,
      },
    },
  })
  expect(mergeSnippet.agents.opencode).toBeUndefined()
  expect(mergeSnippet.http).toBeUndefined()
  expect(mergeSnippet.otlpTrace.endpoint).toBeUndefined()

  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: text("agentAccess.fleetTab") }).click()
  await expect(fleetCard("Codex")).toContainText(text("agentAccess.pending"))
  await expect(fleetCard("OpenCode")).toContainText(
    text("agentAccess.connected")
  )
  expect(mutations).toEqual([
    {
      path: `/api/v1/spaces/space-a/agents/${codexUuid}/disable`,
      body: null,
    },
    {
      path: "/api/v1/spaces/space-a/agents/create",
      body: {
        agent_product: "Codex",
        metadata: { onboarding_source: "pilot", pilot_app_id: "codex" },
      },
    },
    {
      path: `/api/v1/spaces/space-a/agents/${codexUuid}/onboarding-credential`,
      body: {},
    },
  ])
})

test("known Pilot installations without a current guide keep Pilot cleanup guidance", async ({
  page,
}) => {
  await prepare(page)
  const activeAgents = [
    {
      id: 1,
      uuid: "44444444-4444-4444-8444-444444444444",
      agent_product: "LegacyPilot",
      agent_name: "Legacy Pilot",
      category: "CUSTOM",
      status: 1,
      metadata: { onboarding_source: "pilot" },
    },
    {
      id: 2,
      uuid: "55555555-5555-4555-8555-555555555555",
      agent_product: "StoredPilot",
      agent_name: "Stored Pilot",
      category: "CUSTOM",
      status: 1,
      metadata: {
        onboarding_source: "pilot",
        pilot_app_id: "stored-pilot-app",
      },
    },
    {
      id: 3,
      uuid: "66666666-6666-4666-8666-666666666666",
      agent_product: "UnknownOnboarding",
      agent_name: "Unknown Onboarding",
      category: "CUSTOM",
      status: 1,
      metadata: {},
    },
    {
      id: 4,
      uuid: "77777777-7777-4777-8777-777777777777",
      agent_product: "ConflictedOnboarding",
      agent_name: "Conflicted Onboarding",
      category: "CUSTOM",
      status: 1,
      metadata: {
        onboarding_source: "native",
        pilot_app_id: "conflicting-pilot-app",
      },
    },
  ]
  const agentTypes = [
    { product: "LegacyPilot", name: "Legacy Pilot" },
    { product: "StoredPilot", name: "Stored Pilot" },
    { product: "UnknownOnboarding", name: "Unknown Onboarding" },
    { product: "ConflictedOnboarding", name: "Conflicted Onboarding" },
  ].map(({ product, name }) => ({
    agent_name: product,
    agent_product: product,
    display_name: name,
    display_scope: "ALL",
    category: "CUSTOM",
    setup_mode: "OTHER",
    description: name,
    icon: null,
    capabilities: null,
    config_guide: { schema: "v2", sections: [] },
  }))

  await page.route("**/api/**", async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const ok = (data: unknown) =>
      route.fulfill({ json: { code: 0, message: "success", data } })
    if (request.method() !== "GET") return ok({})
    if (path === "/api/v1/version") return ok(localVersionObservation)
    if (path === "/api/v1/user/me" || path === "/api/v1/auth/me")
      return ok({ user_uuid: "reviewer", name: "Reviewer" })
    if (path === "/api/v1/spaces")
      return ok({
        items: [
          {
            space_id: "space-a",
            name: "Pilot Cleanup Space",
            type: 2,
            scope: 1,
            description: null,
            creator_name: "Reviewer",
            owner_uuid: "reviewer",
            is_owner: true,
            can_manage_admins: true,
            can_transfer_ownership: true,
            member_count: 1,
            agent_count: activeAgents.length,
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
        agents: activeAgents,
        disabled_agents: [],
        agent_types: agentTypes,
      })
    if (path === "/api/public/onboarding/catalog.json")
      return ok({ cdn_base: deploymentUrl })
    return ok({})
  })

  const fleetCard = (name: string) =>
    page
      .getByRole("heading", { name, exact: true })
      .locator("xpath=ancestor::div[contains(@class,'group')][1]")
  const openRemoveDialog = async (name: string) => {
    await fleetCard(name)
      .getByRole("button", { name: text("agentAccess.removeAgent") })
      .click()
    await page
      .getByRole("menuitem", {
        name: text("agentAccess.removeFromChannel"),
      })
      .click()
    return page.getByRole("alertdialog")
  }

  await page.goto("/access?spaceId=space-a")

  const genericPilotDialog = await openRemoveDialog("Legacy Pilot")
  await expect(genericPilotDialog).toContainText(
    text("agentAccess.removePilotGenericCollectionHint")
  )
  await expect(genericPilotDialog).not.toContainText(
    text("agentAccess.removeCollectionHint")
  )
  await expect(genericPilotDialog).not.toContainText(
    text("agentAccess.removePilotCollectionHint").replaceAll(
      "{{appId}}",
      "legacy-pilot"
    )
  )
  await genericPilotDialog
    .getByRole("button", { name: text("common.cancel") })
    .click()

  const storedPilotDialog = await openRemoveDialog("Stored Pilot")
  await expect(storedPilotDialog).toContainText(
    text("agentAccess.removePilotCollectionHint").replaceAll(
      "{{appId}}",
      "stored-pilot-app"
    )
  )
  await expect(storedPilotDialog).not.toContainText(
    text("agentAccess.removePilotGenericCollectionHint")
  )
  await expect(storedPilotDialog).not.toContainText(
    text("agentAccess.removeCollectionHint")
  )
  await storedPilotDialog
    .getByRole("button", { name: text("common.cancel") })
    .click()

  const unknownDialog = await openRemoveDialog("Unknown Onboarding")
  await expect(unknownDialog).toContainText(
    text("agentAccess.removeCollectionHint")
  )
  await expect(unknownDialog).toContainText(
    text("agentAccess.removePilotGenericCollectionHint")
  )
  await unknownDialog
    .getByRole("button", { name: text("common.cancel") })
    .click()

  const conflictDialog = await openRemoveDialog("Conflicted Onboarding")
  await expect(conflictDialog).toContainText(
    text("agentAccess.removeCollectionHint")
  )
  await expect(conflictDialog).toContainText(
    text("agentAccess.removePilotCollectionHint").replaceAll(
      "{{appId}}",
      "conflicting-pilot-app"
    )
  )
  await conflictDialog
    .getByRole("button", { name: text("common.cancel") })
    .click()
})
