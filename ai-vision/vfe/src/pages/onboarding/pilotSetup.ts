export type CodexPilotPlatform = "unix" | "windows"
export type PilotGuidePlatform = CodexPilotPlatform | "macos" | "linux"

const latestPilotRelease =
  "https://github.com/alibaba/loongsuite-pilot/releases/latest/download"

export const pilotCheckCommands: Record<CodexPilotPlatform, string> = {
  unix: [
    'export PATH="$HOME/.local/bin:$PATH"',
    "command -v loongsuite-pilot && loongsuite-pilot status",
  ].join("\n"),
  windows: [
    '$env:Path = "$env:USERPROFILE\\.local\\bin;$env:Path"',
    "if (Get-Command loongsuite-pilot) { loongsuite-pilot status }",
  ].join("\n"),
}

type PilotDevice = Pick<
  Navigator,
  "platform" | "userAgent" | "maxTouchPoints"
> & {
  userAgentData?: { platform: string }
}

export function detectPilotEnvironment(
  device: PilotDevice
): "macos" | "linux" | "windows" | "" {
  const platform = device.userAgentData?.platform || device.platform
  const isIPad = platform === "MacIntel" && device.maxTouchPoints > 1
  if (isIPad || /Android|iPhone|iPad|iPod|CrOS/i.test(device.userAgent))
    return ""
  if (/^win/i.test(platform)) return "windows"
  if (/^mac/i.test(platform)) return "macos"
  if (/^(linux|x11)/i.test(platform)) return "linux"
  if (/Windows NT/i.test(device.userAgent)) return "windows"
  if (/Macintosh/i.test(device.userAgent)) return "macos"
  if (/Linux/i.test(device.userAgent)) return "linux"
  return ""
}

export function detectCodexPilotPlatform(
  device: PilotDevice
): CodexPilotPlatform | "" {
  const environment = detectPilotEnvironment(device)
  return environment === "macos" || environment === "linux"
    ? "unix"
    : environment
}

export type PilotEnvironment = "macos" | "linux" | "windows"

export function pilotTraceEndpoint(deploymentUrl: string, allowHttp = false) {
  let url: URL
  try {
    url = new URL(deploymentUrl)
  } catch {
    return null
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && (loopback || allowHttp))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    return null

  return `${url.origin}/api/public/otel/v1/traces`
}

export function pilotConfigOrigin(
  deploymentUrl: string,
  browserOrigin: string,
  allowSameOriginHttp = false
) {
  if (pilotTraceEndpoint(deploymentUrl)) return deploymentUrl
  const httpEndpoint =
    allowSameOriginHttp && pilotTraceEndpoint(deploymentUrl, true)
  if (httpEndpoint && new URL(httpEndpoint).origin === browserOrigin)
    return deploymentUrl
  if (
    /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(
      browserOrigin
    ) &&
    pilotTraceEndpoint(browserOrigin)
  ) {
    return browserOrigin
  }
  return null
}

type PilotConfigurationOptions = {
  deploymentUrl: string
  agentId: string
  projectUuid: string
  projectKey: string
  allowHttp?: boolean
  captureMessageContent?: boolean
  supplementalHttp?: boolean
}

const AGENT_ONBOARDING_SOURCE_METADATA_KEY = "onboarding_source"
const AGENT_PILOT_APP_ID_METADATA_KEY = "pilot_app_id"
export type AgentOnboardingSource = "pilot" | "native"

export function agentOnboardingMetadata(
  source: AgentOnboardingSource,
  pilotAppId?: string
) {
  return {
    [AGENT_ONBOARDING_SOURCE_METADATA_KEY]: source,
    ...(source === "pilot" && pilotAppId
      ? { [AGENT_PILOT_APP_ID_METADATA_KEY]: pilotAppId }
      : {}),
  }
}

export function agentRemovalHints(
  metadata: Record<string, unknown> | null | undefined,
  pilotAppId?: string
): { native: boolean; pilot: boolean; pilotAppId?: string } {
  const source = metadata?.[AGENT_ONBOARDING_SOURCE_METADATA_KEY]
  const storedPilotAppId = metadata?.[AGENT_PILOT_APP_ID_METADATA_KEY]
  const resolvedPilotAppId =
    typeof storedPilotAppId === "string" && storedPilotAppId
      ? storedPilotAppId
      : pilotAppId
  if (source === "pilot") {
    return resolvedPilotAppId
      ? { native: false, pilot: true, pilotAppId: resolvedPilotAppId }
      : { native: false, pilot: true }
  }
  if (source === "native") {
    if (typeof storedPilotAppId === "string" && storedPilotAppId) {
      return { native: true, pilot: true, pilotAppId: resolvedPilotAppId }
    }
    return { native: true, pilot: false }
  }
  return resolvedPilotAppId
    ? { native: true, pilot: true, pilotAppId: resolvedPilotAppId }
    : { native: true, pilot: true }
}

function pilotAgentPolicies(appId: string, captureMessageContent: boolean) {
  const policy = { enabled: true, captureMessageContent }
  return appId === "qoder"
    ? { qoder: policy, "qoder-idea": policy }
    : { [appId]: policy }
}

function pilotConfigurationParts({
  deploymentUrl,
  agentId: appId,
  projectUuid,
  projectKey,
  allowHttp = false,
}: PilotConfigurationOptions) {
  const endpoint = pilotTraceEndpoint(deploymentUrl, allowHttp)
  if (
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(appId) ||
    !endpoint ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(projectUuid) ||
    !/^[\x21-\x7e]+$/.test(projectKey) ||
    projectKey.includes(":")
  )
    return null
  return {
    endpoint,
    origin: new URL(endpoint).origin,
    headers: {
      [`X-AIVision-Pilot-${appId}`]: `Basic ${btoa(`${projectUuid}:${projectKey}`)}`,
    },
  }
}

export function pilotConfiguration(options: PilotConfigurationOptions) {
  const parts = pilotConfigurationParts(options)
  if (!parts) return null
  const {
    agentId: appId,
    captureMessageContent = false,
    supplementalHttp = false,
  } = options
  const { endpoint, origin, headers } = parts
  return JSON.stringify(
    {
      collectLog: false,
      collectTrace: true,
      cms: { enabled: false },
      agents: pilotAgentPolicies(appId, captureMessageContent),
      http: supplementalHttp
        ? {
            enabled: true,
            url: `${origin}/api/public/pilot/v1/events`,
            headers,
          }
        : { enabled: false },
      otlpTrace: {
        endpoint,
        headers,
        captureMessageContent,
      },
    },
    null,
    2
  )
}

export function pilotConfigurationMergeSnippet(
  options: PilotConfigurationOptions
) {
  const parts = pilotConfigurationParts(options)
  if (!parts) return null
  const {
    agentId: appId,
    captureMessageContent = false,
    supplementalHttp = false,
  } = options
  const { origin, headers } = parts
  const snippet: Record<string, unknown> = {
    agents: pilotAgentPolicies(appId, captureMessageContent),
  }
  if (supplementalHttp) {
    snippet.http = {
      enabled: true,
      url: `${origin}/api/public/pilot/v1/events`,
      headers,
    }
  }
  snippet.otlpTrace = {
    ...(captureMessageContent ? { captureMessageContent: true } : {}),
    headers,
  }
  return JSON.stringify(snippet, null, 2)
}

export const pilotInstallCommands: Record<CodexPilotPlatform, string> = {
  unix: `curl -fsSL ${latestPilotRelease}/installer.sh -o /tmp/loongsuite-pilot-installer.sh && bash /tmp/loongsuite-pilot-installer.sh install --package-url ${latestPilotRelease}/loongsuite-pilot.tar.gz`,
  windows: [
    '$installer = "$env:TEMP\\loongsuite-pilot-installer.ps1"',
    "Invoke-WebRequest `",
    `  -Uri "${latestPilotRelease}/installer.ps1" \``,
    "  -OutFile $installer",
    `powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer install -PackageUrl "${latestPilotRelease}/loongsuite-pilot.zip"`,
  ].join("\n"),
}
