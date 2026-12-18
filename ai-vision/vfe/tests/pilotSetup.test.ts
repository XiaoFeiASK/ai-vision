import assert from "node:assert/strict"
import { test } from "node:test"
import {
  agentOnboardingMetadata,
  agentRemovalHints,
  detectCodexPilotPlatform,
  pilotConfigOrigin,
  pilotConfiguration,
  pilotConfigurationMergeSnippet,
  pilotInstallCommands,
} from "../src/pages/onboarding/pilotSetup.ts"

const project = {
  agentId: "claude-code",
  projectUuid: "11111111-1111-4111-8111-111111111111",
  projectKey: "synthetic-project-key",
}

test("Codex Pilot preselects desktop systems and leaves other devices unselected", () => {
  const device = { platform: "", userAgent: "", maxTouchPoints: 0 }
  assert.equal(
    detectCodexPilotPlatform({
      ...device,
      userAgentData: { platform: "Windows" },
    }),
    "windows"
  )
  assert.equal(
    detectCodexPilotPlatform({ ...device, userAgent: "Windows NT 10.0" }),
    "windows"
  )
  assert.equal(
    detectCodexPilotPlatform({ ...device, platform: "MacIntel" }),
    "unix"
  )
  assert.equal(
    detectCodexPilotPlatform({ ...device, platform: "Linux x86_64" }),
    "unix"
  )
  assert.equal(
    detectCodexPilotPlatform({
      ...device,
      platform: "MacIntel",
      maxTouchPoints: 5,
    }),
    ""
  )
  assert.equal(
    detectCodexPilotPlatform({
      ...device,
      platform: "Linux x86_64",
      userAgent: "CrOS",
    }),
    ""
  )
  assert.equal(detectCodexPilotPlatform(device), "")
})

test("only a loopback console can fall back to its own HTTP origin", () => {
  assert.equal(
    pilotConfigOrigin("https://aivision.example", "http://localhost:5174"),
    "https://aivision.example"
  )
  assert.equal(
    pilotConfigOrigin("http://aivision.example", "http://127.0.0.1:5174"),
    "http://127.0.0.1:5174"
  )
  assert.equal(
    pilotConfigOrigin("http://aivision.example", "http://aivision.example"),
    null
  )
})

test("the Codex development guide can use the deployment's exact HTTP origin", () => {
  const deploymentUrl = "http://aivision.example:5174"
  assert.equal(
    pilotConfigOrigin(deploymentUrl, deploymentUrl, true),
    deploymentUrl
  )
  assert.equal(
    pilotConfigOrigin(deploymentUrl, "https://aivision.example:5174", true),
    null
  )
  assert.equal(
    pilotConfigOrigin(deploymentUrl, "http://other.example:5174", true),
    null
  )
  const config = pilotConfiguration({
    ...project,
    agentId: "codex",
    deploymentUrl,
    allowHttp: true,
    supplementalHttp: true,
  })
  assert.ok(config)
  assert.deepEqual(JSON.parse(config).http, {
    enabled: true,
    url: `${deploymentUrl}/api/public/pilot/v1/events`,
    headers: JSON.parse(config).otlpTrace.headers,
  })
  assert.deepEqual(JSON.parse(config).otlpTrace, {
    endpoint: `${deploymentUrl}/api/public/otel/v1/traces`,
    headers: {
      "X-AIVision-Pilot-codex": `Basic ${Buffer.from(`${project.projectUuid}:${project.projectKey}`).toString("base64")}`,
    },
    captureMessageContent: false,
  })
  assert.equal(pilotConfiguration({ ...project, deploymentUrl }), null)
})

test("Pilot only generates configuration for valid Agent IDs and safe origins", () => {
  for (const deploymentUrl of [
    "http://example.com",
    "https://user@example.com",
    "https://example.com/path",
    "https://example.com/?key=unexpected",
    "https://example.com/#fragment",
    "https://%",
  ]) {
    assert.equal(pilotConfiguration({ ...project, deploymentUrl }), null)
  }
  const deploymentUrl = "http://127.0.0.1:4321"
  assert.equal(
    pilotConfiguration({
      ...project,
      deploymentUrl,
      agentId: "Invalid Agent ID",
    }),
    null
  )
  assert.equal(
    pilotConfiguration({
      ...project,
      deploymentUrl,
      projectUuid: "not-a-uuid",
    }),
    null
  )
  assert.equal(
    pilotConfiguration({ ...project, deploymentUrl, projectKey: "bad:key" }),
    null
  )
  assert.equal(
    JSON.parse(pilotConfiguration({ ...project, deploymentUrl })!).otlpTrace
      .endpoint,
    `${deploymentUrl}/api/public/otel/v1/traces`
  )
})

test("Pilot merge snippets keep shared configuration for other applications intact", () => {
  const deploymentUrl = "https://aivision.example"
  const opencodeUuid = "22222222-2222-4222-8222-222222222222"
  const existing = {
    collectLog: false,
    collectTrace: true,
    cms: { enabled: false },
    agents: {
      opencode: { enabled: true, captureMessageContent: false },
    },
    http: {
      enabled: true,
      url: `${deploymentUrl}/api/public/pilot/v1/events`,
      headers: {
        "X-AIVision-Pilot-opencode": `Basic ${Buffer.from(`${opencodeUuid}:opencode-key`).toString("base64")}`,
      },
    },
    otlpTrace: {
      endpoint: `${deploymentUrl}/api/public/otel/v1/traces`,
      headers: {
        "X-AIVision-Pilot-opencode": `Basic ${Buffer.from(`${opencodeUuid}:opencode-key`).toString("base64")}`,
      },
      captureMessageContent: false,
    },
  }
  const codexSnippet = JSON.parse(
    pilotConfigurationMergeSnippet({
      ...project,
      agentId: "codex",
      deploymentUrl,
    })!
  )
  assert.deepEqual(codexSnippet, {
    agents: {
      codex: { enabled: true, captureMessageContent: false },
    },
    otlpTrace: {
      headers: {
        "X-AIVision-Pilot-codex": `Basic ${Buffer.from(`${project.projectUuid}:${project.projectKey}`).toString("base64")}`,
      },
    },
  })
  assert.deepEqual(
    {
      ...existing,
      agents: { ...existing.agents, ...codexSnippet.agents },
      otlpTrace: {
        ...existing.otlpTrace,
        ...codexSnippet.otlpTrace,
        headers: {
          ...existing.otlpTrace.headers,
          ...codexSnippet.otlpTrace.headers,
        },
      },
    },
    {
      ...existing,
      agents: {
        ...existing.agents,
        codex: { enabled: true, captureMessageContent: false },
      },
      otlpTrace: {
        ...existing.otlpTrace,
        headers: {
          ...existing.otlpTrace.headers,
          "X-AIVision-Pilot-codex": `Basic ${Buffer.from(`${project.projectUuid}:${project.projectKey}`).toString("base64")}`,
        },
      },
    }
  )
  const optedInSnippet = JSON.parse(
    pilotConfigurationMergeSnippet({
      ...project,
      agentId: "codex",
      deploymentUrl,
      captureMessageContent: true,
      supplementalHttp: true,
    })!
  )
  assert.deepEqual(optedInSnippet, {
    agents: {
      codex: { enabled: true, captureMessageContent: true },
    },
    http: {
      enabled: true,
      url: `${deploymentUrl}/api/public/pilot/v1/events`,
      headers: {
        "X-AIVision-Pilot-codex": `Basic ${Buffer.from(`${project.projectUuid}:${project.projectKey}`).toString("base64")}`,
      },
    },
    otlpTrace: {
      captureMessageContent: true,
      headers: {
        "X-AIVision-Pilot-codex": `Basic ${Buffer.from(`${project.projectUuid}:${project.projectKey}`).toString("base64")}`,
      },
    },
  })
  assert.equal(
    pilotConfigurationMergeSnippet({
      ...project,
      deploymentUrl: "http://example.com",
    }),
    null
  )
})

test("Qoder policies cover the JetBrains qoder-idea record type without changing other agents", () => {
  const deploymentUrl = "https://aivision.example"
  for (const captureMessageContent of [false, true]) {
    const expectedAgents = {
      qoder: { enabled: true, captureMessageContent },
      "qoder-idea": { enabled: true, captureMessageContent },
    }
    const fullConfig = JSON.parse(
      pilotConfiguration({
        ...project,
        agentId: "qoder",
        deploymentUrl,
        captureMessageContent,
      })!
    )
    assert.deepEqual(fullConfig.agents, expectedAgents)
    const mergeSnippet = JSON.parse(
      pilotConfigurationMergeSnippet({
        ...project,
        agentId: "qoder",
        deploymentUrl,
        captureMessageContent,
      })!
    )
    assert.deepEqual(mergeSnippet.agents, expectedAgents)
    assert.equal(
      mergeSnippet.otlpTrace.captureMessageContent,
      captureMessageContent ? true : undefined
    )
  }

  const existing = {
    agents: {
      opencode: { enabled: true, captureMessageContent: true },
      qoder: { enabled: true, captureMessageContent: true },
    },
    otlpTrace: {
      captureMessageContent: true,
      headers: {
        "X-AIVision-Pilot-opencode": "existing-opencode-credential",
      },
    },
  }
  const qoderSnippet = JSON.parse(
    pilotConfigurationMergeSnippet({
      ...project,
      agentId: "qoder",
      deploymentUrl,
    })!
  )
  assert.deepEqual(
    {
      ...existing,
      agents: { ...existing.agents, ...qoderSnippet.agents },
      otlpTrace: {
        ...existing.otlpTrace,
        ...qoderSnippet.otlpTrace,
        headers: {
          ...existing.otlpTrace.headers,
          ...qoderSnippet.otlpTrace.headers,
        },
      },
    },
    {
      ...existing,
      agents: {
        ...existing.agents,
        qoder: { enabled: true, captureMessageContent: false },
        "qoder-idea": { enabled: true, captureMessageContent: false },
      },
      otlpTrace: {
        ...existing.otlpTrace,
        headers: {
          ...existing.otlpTrace.headers,
          "X-AIVision-Pilot-qoder": `Basic ${Buffer.from(`${project.projectUuid}:${project.projectKey}`).toString("base64")}`,
        },
      },
    }
  )
  assert.equal(
    Object.hasOwn(
      JSON.parse(
        pilotConfigurationMergeSnippet({
          ...project,
          agentId: "qoder-cn",
          deploymentUrl,
        })!
      ).agents,
      "qoder-idea"
    ),
    false
  )
})

test("Agent removal guidance reflects recorded onboarding sources and stays conservative for legacy records", () => {
  assert.deepEqual(agentRemovalHints(null, "codex"), {
    native: true,
    pilotAppId: "codex",
  })
  assert.deepEqual(agentRemovalHints({}, "codex"), {
    native: true,
    pilotAppId: "codex",
  })
  assert.deepEqual(
    agentRemovalHints(agentOnboardingMetadata("pilot"), "codex"),
    { native: false, pilotAppId: "codex" }
  )
  assert.deepEqual(
    agentRemovalHints(agentOnboardingMetadata("native"), "codex"),
    { native: true }
  )
  assert.deepEqual(agentRemovalHints(null, undefined), { native: true })
  assert.deepEqual(
    agentRemovalHints(agentOnboardingMetadata("pilot"), undefined),
    { native: true }
  )
})

test("the Pilot installers and packages follow the latest GitHub release", () => {
  const latest =
    "https://github.com/alibaba/loongsuite-pilot/releases/latest/download"
  assert.ok(pilotInstallCommands.unix.includes(`${latest}/installer.sh`))
  assert.ok(pilotInstallCommands.windows.includes(`${latest}/installer.ps1`))
  assert.match(
    pilotInstallCommands.unix,
    /&& bash \/tmp\/loongsuite-pilot-installer\.sh install --package-url /
  )
  assert.ok(
    pilotInstallCommands.unix.endsWith(`${latest}/loongsuite-pilot.tar.gz`)
  )
  assert.ok(
    pilotInstallCommands.windows.endsWith(
      `-PackageUrl "${latest}/loongsuite-pilot.zip"`
    )
  )
})
