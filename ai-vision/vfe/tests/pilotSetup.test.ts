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

type PilotAgentPolicy = {
  enabled?: boolean
  captureMessageContent?: boolean
}
type PilotRecord = Record<string, unknown> & {
  attributes?: Record<string, unknown>
}

const pilotDefaultAgentPolicy: PilotAgentPolicy = {
  captureMessageContent: true,
}

const pilotAgentTypeToConfigKey: Record<string, string> = {
  "qoder-app": "qoder",
  "qoder-cli": "qoder",
  "qoder-cli-hook": "qoder",
  "cursor-hook": "cursor",
  hermes: "hermes-agent",
}

const pilotMessageContentFields = [
  "gen_ai.input.messages",
  "gen_ai.input.messages_delta",
  "gen_ai.input.multimodal_metadata",
  "gen_ai.input.multimodal_metadata_delta",
  "gen_ai.output.messages",
  "gen_ai.output.messages_delta",
  "gen_ai.output.multimodal_metadata",
  "gen_ai.tool.call.arguments",
  "gen_ai.tool.call.result",
  "gen_ai.system_instructions",
  "gen_ai.tool.definitions",
  "gen_ai.llm.reasoning.text",
  "gen_ai.guardrail.reason",
  "input.messages",
  "input.messages_delta",
  "output.messages",
  "tool.arguments",
  "tool.result",
  "tool.result.payload",
  "system_instructions",
  "tool.definitions",
  "content",
  "inlineDiffMessage",
  "agent.content",
  "agent.inline_diff_message",
  "agent._cinput",
  "agent._ctext",
  "agent._ccontent",
  "agent._cthinking",
  "agent.doubao_work.tool_observations",
  "agent.doubao_work.task_input",
  "agent.doubao_work.task_output",
  "agent.doubao_work.assistant_rounds",
  "agent.openclaw.persisted_message",
  "agent.openclaw.message",
  "agent.openclaw.last_assistant_message",
  "error",
  "error.message",
  "error_message",
]

const pilotMessageContentAttributeFields = [
  "gen_ai.guardrail.reason",
  "content",
  "inlineDiffMessage",
  "agent.content",
  "agent.inline_diff_message",
  "_cinput",
  "_ctext",
  "_ccontent",
  "_cthinking",
  "agent._cinput",
  "agent._ctext",
  "agent._ccontent",
  "agent._cthinking",
]

function resolvePilotV1240AgentPolicy(
  record: PilotRecord,
  agents: Record<string, PilotAgentPolicy>
) {
  const agentType = (record["gen_ai.agent.type"] ?? record["agent.type"]) as
    | string
    | undefined
  if (!agentType) return pilotDefaultAgentPolicy
  if (agents[agentType]) return agents[agentType]
  const mapped = pilotAgentTypeToConfigKey[agentType]
  if (mapped && agents[mapped]) return agents[mapped]
  return pilotDefaultAgentPolicy
}

function applyPilotV1240ContentPolicy(
  record: PilotRecord,
  agents: Record<string, PilotAgentPolicy>
): PilotRecord {
  const policy = resolvePilotV1240AgentPolicy(record, agents)
  if (policy.captureMessageContent) return { ...record }
  const next: PilotRecord = { ...record }
  for (const field of pilotMessageContentFields) delete next[field]
  if (next.attributes) {
    const attributes = { ...next.attributes }
    for (const field of pilotMessageContentAttributeFields)
      delete attributes[field]
    next.attributes = attributes
  }
  return next
}

function mergePilotConfiguration(
  existing: {
    agents: Record<string, PilotAgentPolicy>
    otlpTrace: {
      captureMessageContent?: boolean
      headers: Record<string, string>
    }
  },
  snippet: {
    agents: Record<string, PilotAgentPolicy>
    otlpTrace: {
      captureMessageContent?: boolean
      headers: Record<string, string>
    }
  }
) {
  return {
    agents: { ...existing.agents, ...snippet.agents },
    otlpTrace: {
      ...existing.otlpTrace,
      ...snippet.otlpTrace,
      headers: {
        ...existing.otlpTrace.headers,
        ...snippet.otlpTrace.headers,
      },
    },
  }
}

function qoderIdeaRecord(): PilotRecord {
  return {
    "gen_ai.agent.type": "qoder-idea",
    "event.id": "qoder-idea-event-1",
    "gen_ai.session.id": "qoder-idea-session-1",
    "gen_ai.input.messages": "prompt",
    "gen_ai.output.messages": "reply",
    "gen_ai.tool.call.arguments": '{"path":"README.md"}',
    "gen_ai.tool.call.result": "tool output",
    attributes: {
      "gen_ai.agent.type": "qoder-idea",
      "gen_ai.session.id": "qoder-idea-session-1",
      "gen_ai.tool.name": "read_file",
      content: "prompt",
    },
  }
}

const qoderIdeaContentFields = [
  "gen_ai.input.messages",
  "gen_ai.output.messages",
  "gen_ai.tool.call.arguments",
  "gen_ai.tool.call.result",
]

const qoderIdeaAttributeContentFields = ["content"]

function assertQoderIdeaContentSuppressed(record: PilotRecord) {
  assert.equal(record["gen_ai.agent.type"], "qoder-idea")
  assert.equal(record["event.id"], "qoder-idea-event-1")
  assert.equal(record["gen_ai.session.id"], "qoder-idea-session-1")
  for (const field of qoderIdeaContentFields) {
    assert.equal(Object.hasOwn(record, field), false, field)
  }
  const attributes = record.attributes
  assert.ok(attributes)
  for (const field of qoderIdeaAttributeContentFields) {
    assert.equal(Object.hasOwn(attributes, field), false, field)
  }
  assert.equal(attributes["gen_ai.session.id"], "qoder-idea-session-1")
  assert.equal(attributes["gen_ai.tool.name"], "read_file")
}

function assertQoderIdeaContentPreserved(record: PilotRecord) {
  assert.equal(record["gen_ai.input.messages"], "prompt")
  assert.equal(record["gen_ai.output.messages"], "reply")
  assert.equal(record["gen_ai.tool.call.arguments"], '{"path":"README.md"}')
  assert.equal(record["gen_ai.tool.call.result"], "tool output")
  assert.equal(record.attributes?.content, "prompt")
}

test("Pilot v1.24.0 content policy suppresses qoder-idea prompts, replies, and tool payloads in full and merged configs", () => {
  const deploymentUrl = "https://aivision.example"
  const record = qoderIdeaRecord()
  assertQoderIdeaContentPreserved(record)

  assertQoderIdeaContentPreserved(
    applyPilotV1240ContentPolicy(record, {
      qoder: { enabled: true, captureMessageContent: false },
    })
  )

  const fullConfig = JSON.parse(
    pilotConfiguration({
      ...project,
      agentId: "qoder",
      deploymentUrl,
    })!
  )
  assert.deepEqual(fullConfig.agents, {
    qoder: { enabled: true, captureMessageContent: false },
    "qoder-idea": { enabled: true, captureMessageContent: false },
  })
  assertQoderIdeaContentSuppressed(
    applyPilotV1240ContentPolicy(record, fullConfig.agents)
  )

  const captureFullConfig = JSON.parse(
    pilotConfiguration({
      ...project,
      agentId: "qoder",
      deploymentUrl,
      captureMessageContent: true,
    })!
  )
  assertQoderIdeaContentPreserved(
    applyPilotV1240ContentPolicy(record, captureFullConfig.agents)
  )

  const mergeSnippet = JSON.parse(
    pilotConfigurationMergeSnippet({
      ...project,
      agentId: "qoder",
      deploymentUrl,
    })!
  )
  assert.equal(mergeSnippet.otlpTrace.captureMessageContent, undefined)

  const mergedWithoutGlobalCapture = mergePilotConfiguration(
    {
      agents: {
        opencode: { enabled: true, captureMessageContent: true },
      },
      otlpTrace: {
        headers: {
          "X-AIVision-Pilot-opencode": "existing-opencode-credential",
        },
      },
    },
    mergeSnippet
  )
  assert.equal(
    mergedWithoutGlobalCapture.otlpTrace.captureMessageContent,
    undefined
  )
  assertQoderIdeaContentSuppressed(
    applyPilotV1240ContentPolicy(record, mergedWithoutGlobalCapture.agents)
  )

  const mergedWithGlobalCapture = mergePilotConfiguration(
    {
      agents: {
        opencode: { enabled: true, captureMessageContent: true },
        qoder: { enabled: true, captureMessageContent: true },
        "qoder-idea": { enabled: true, captureMessageContent: true },
      },
      otlpTrace: {
        captureMessageContent: true,
        headers: {
          "X-AIVision-Pilot-opencode": "existing-opencode-credential",
        },
      },
    },
    mergeSnippet
  )
  assert.equal(mergedWithGlobalCapture.otlpTrace.captureMessageContent, true)
  assert.deepEqual(mergedWithGlobalCapture.agents, {
    opencode: { enabled: true, captureMessageContent: true },
    qoder: { enabled: true, captureMessageContent: false },
    "qoder-idea": { enabled: true, captureMessageContent: false },
  })
  assertQoderIdeaContentSuppressed(
    applyPilotV1240ContentPolicy(record, mergedWithGlobalCapture.agents)
  )
})

test("Agent removal guidance reflects recorded onboarding sources and stays conservative for legacy records", () => {
  assert.deepEqual(agentOnboardingMetadata("pilot", "opencode"), {
    onboarding_source: "pilot",
    pilot_app_id: "opencode",
  })
  assert.deepEqual(agentOnboardingMetadata("pilot"), {
    onboarding_source: "pilot",
  })
  assert.deepEqual(agentOnboardingMetadata("native", "opencode"), {
    onboarding_source: "native",
  })
  assert.deepEqual(agentRemovalHints(null, "codex"), {
    native: true,
    pilot: true,
    pilotAppId: "codex",
  })
  assert.deepEqual(agentRemovalHints({}, "codex"), {
    native: true,
    pilot: true,
    pilotAppId: "codex",
  })
  assert.deepEqual(
    agentRemovalHints(agentOnboardingMetadata("pilot", "opencode"), "codex"),
    { native: false, pilot: true, pilotAppId: "opencode" }
  )
  assert.deepEqual(
    agentRemovalHints(agentOnboardingMetadata("pilot"), "codex"),
    { native: false, pilot: true, pilotAppId: "codex" }
  )
  assert.deepEqual(
    agentRemovalHints(agentOnboardingMetadata("native"), "codex"),
    { native: true, pilot: false }
  )
  assert.deepEqual(agentRemovalHints(null, undefined), {
    native: true,
    pilot: true,
  })
  assert.deepEqual(agentRemovalHints({}, undefined), {
    native: true,
    pilot: true,
  })
  assert.deepEqual(
    agentRemovalHints(
      { onboarding_source: "native", pilot_app_id: "conflicting-pilot" },
      "codex"
    ),
    { native: true, pilot: true, pilotAppId: "conflicting-pilot" }
  )
  assert.deepEqual(
    agentRemovalHints(
      { onboarding_source: "unknown", pilot_app_id: "legacy-pilot" },
      undefined
    ),
    { native: true, pilot: true, pilotAppId: "legacy-pilot" }
  )
  assert.deepEqual(
    agentRemovalHints(agentOnboardingMetadata("pilot"), undefined),
    { native: false, pilot: true }
  )
  assert.deepEqual(
    agentRemovalHints(
      { onboarding_source: "pilot", pilot_app_id: "legacy-pilot" },
      undefined
    ),
    { native: false, pilot: true, pilotAppId: "legacy-pilot" }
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
