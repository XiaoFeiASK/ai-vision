import type { TFunction } from "i18next"
import type {
  ConfigGuideV2,
  GuideSection,
  PlatformConfig,
  SetupStepsSection,
} from "./types"

const BUILTIN_PLUGIN_KEYS = new Set([
  "claude-code",
  "codex",
  "kimi",
  "opencode",
  "openclaw",
  "pi",
  "dsh",
  "minimax-code",
])

const POWERCONTEXT_SERVER = "powercontext-server"

function installPlatforms(guide: ConfigGuideV2, section: SetupStepsSection) {
  const platforms = Object.entries(section.platforms)
  if (!BUILTIN_PLUGIN_KEYS.has(guide.plugin_key ?? "")) return platforms

  const windowsCli =
    guide.plugin_key === "minimax-code" &&
    (guide.windows_cli_install ?? Boolean(section.platforms.Windows))
  const isPluginConnect = ({ command }: { command: string }) => {
    const [cli, action, plugin] = command.trimStart().split(/\s+/, 3)
    return cli === "aiv" && action === "connect" && plugin === guide.plugin_key
  }
  // Older MiniMax guides were seeded with only the macOS/Linux command.
  // The aiv connect invocation also works in PowerShell. Keep Unix-only steps out.
  if (windowsCli && !section.platforms.Windows) {
    const cli = section.platforms["macOS/Linux"]?.modes.cli
    const steps = cli?.steps.filter(isPluginConnect)
    if (cli && steps?.length) {
      platforms.push(["Windows", { modes: { cli: { ...cli, steps } } }])
    }
  }
  return platforms.flatMap(([name, config]) => {
    if (name !== "Windows" || windowsCli) {
      return [[name, config] as const]
    }

    // Remove unsupported CLI steps without discarding other saved instructions.
    const modes = Object.entries(config.modes)
      .map(([key, mode]) => {
        const steps = mode.steps.filter((step) => !isPluginConnect(step))
        return [key, { ...mode, steps }] as const
      })
      .filter(([, mode]) => mode.steps.length > 0)
    return modes.length
      ? [[name, { modes: Object.fromEntries(modes) }] as const]
      : []
  })
}

function hasInstallSteps({ modes }: PlatformConfig) {
  return Object.values(modes).some(({ steps }) => steps.length > 0)
}

export function onboardingPlatforms(guide?: ConfigGuideV2) {
  const unixTargets = new Set<string>()
  for (const section of guide?.sections ?? []) {
    if (section.type !== "setup_steps") continue
    for (const [name, config] of Object.entries(section.platforms)) {
      if (name !== "Windows" && hasInstallSteps(config)) unixTargets.add(name)
    }
  }
  if (!unixTargets.size) unixTargets.add("macOS/Linux")
  return [...unixTargets, "Windows"]
}

export function supportsPluginInstallation(
  guide: ConfigGuideV2,
  platform: string
) {
  return guide.sections.some(
    (section) =>
      section.type === "setup_steps" &&
      installPlatforms(guide, section).some(
        ([name, config]) => name === platform && hasInstallSteps(config)
      )
  )
}

const GUIDE_TEXT_KEYS = [
  "prerequisitesTitle",
  "verificationTitle",
  "requirements.cli",
  "requirements.agent",
  "requirements.python",
  "requirements.node",
  "requirements.minimaxCli",
  "requirements.minimaxNode",
  "requirements.hermes",
  "requirements.sourceLabel",
  "requirements.source",
  "verification.restart",
  "verification.restartCodex",
  "verification.checkData",
  "verification.minimaxTraces",
  "verification.configDir",
  "verification.restartHermes",
  "verification.checkHermes",
  "verification.minimaxTask",
  "verification.minimaxConfig",
  "verification.minimaxLauncher",
  "setup.installOnHost",
  "setup.nativeMode",
  "setup.minimaxCli",
  "setup.runCommand",
  "setup.installProduction",
  "setup.sourceMode",
  "setup.hermesEnvironment",
  "setup.hermesEndpoints",
] as const

// Backend-seeded and previously saved guides still contain these published
// strings. Keep exact aliases when presentation copy changes; edited/custom
// instructions must never be translated by a fuzzy match.
const PUBLISHED_SOURCE_ALIASES = [
  [
    "重启 {{name}}，输入 /hooks 检查并信任新增的 AI Vision hooks，执行一次包含模型调用和工具调用的任务",
    "agentAccess.guide.verification.restartCodex",
  ],
  [
    "按同目录 README 设置 observ-hermes.json 的 OTLP 三信号端点。使用当前空间的 SpaceKey 申请短期 ingest token，仅将 Bearer token 配置为上报授权；不要把 SpaceKey 当作 gateway token。",
    "agentAccess.guide.setup.hermesEndpoints",
  ],
  ["Server 版本", "agentAccess.guide.powerContext.serverVersion"],
  ["Server 空间", "agentAccess.guide.powerContext.serverSpaceLabel"],
  [
    "请选择一个可代表整个 Server 流量上报的空间。",
    "agentAccess.guide.powerContext.serverSpace",
  ],
  ["凭据", "agentAccess.guide.powerContext.spaceCredential"],
  [
    "创建该 Agent 后，使用它的 Agent UUID 和当前空间的 SpaceKey 进行 OTLP Basic 认证。",
    "agentAccess.guide.powerContext.spaceCredentialValue",
  ],
  ["验证 Server 流量", "agentAccess.guide.powerContext.verifyTitle"],
  [
    "在 Space 设置 → API Keys 中使用已保存的查询 SpaceKey；如需新建，选择 Create query key，并在创建后复制显示的值。",
    "agentAccess.guide.powerContext.stepSpaceKey",
  ],
  [
    "在 Space 设置 → API Keys 中创建或复制当前空间的 SpaceKey（Write key）。",
    "agentAccess.guide.powerContext.stepSpaceKey",
  ],
  [
    "设置 POWERCONTEXT_SERVER_TRACING_ENABLED=true。",
    "agentAccess.guide.powerContext.stepTracing",
  ],
  [
    "将 OTEL_EXPORTER_OTLP_ENDPOINT 设为上方复制的 OTLP Endpoint（https://<ai-vision>/api/public/otel）。",
    "agentAccess.guide.powerContext.stepEndpoint",
  ],
  [
    "设置 OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic%20<单行 base64(agent-uuid:space-key)>。",
    "agentAccess.guide.powerContext.stepHeaders",
  ],
  [
    "使用该 Agent UUID 运行 deploy/tests/powercontext_server_acceptance.py。",
    "agentAccess.guide.powerContext.stepProbe",
  ],
] as const

export function localizeGuideSections(
  guide: ConfigGuideV2,
  t: TFunction,
  agentName?: string,
  agentProduct?: string
): GuideSection[] {
  const builtinPlugin = BUILTIN_PLUGIN_KEYS.has(guide.plugin_key ?? "")
  const localizableService =
    !guide.plugin_key &&
    (agentProduct === "Hermes" || agentProduct === POWERCONTEXT_SERVER)
  if (!builtinPlugin && !localizableService) {
    return guide.sections
  }

  // Saved v2 guides contain Chinese copy without translation IDs. Match only
  // published source text so customized instructions remain authoritative.
  const keysBySource = new Map(
    GUIDE_TEXT_KEYS.map((suffix) => {
      const key = `agentAccess.guide.${suffix}`
      return [t(key, { lng: "zh-CN", name: agentName ?? "" }), key]
    })
  )
  for (const [source, key] of PUBLISHED_SOURCE_ALIASES) {
    keysBySource.set(source.replace("{{name}}", agentName ?? ""), key)
  }
  if (guide.plugin_key === "minimax-code") {
    keysBySource.set(
      t("agentAccess.guide.verification.checkData", { lng: "zh-CN" }),
      "agentAccess.guide.verification.minimaxTraces"
    )
  }
  const translate = (text: string) => {
    const key = keysBySource.get(text)
    return key ? t(key, { name: agentName ?? "", defaultValue: text }) : text
  }

  return guide.sections.map((section): GuideSection => {
    switch (section.type) {
      case "prerequisites":
        return {
          ...section,
          title: translate(section.title),
          items: section.items.map((item) => ({
            ...item,
            label: translate(item.label),
            value:
              guide.plugin_key === "minimax-code" &&
              item.label === "Node.js" &&
              keysBySource.get(item.value) ===
                "agentAccess.guide.requirements.node"
                ? t("agentAccess.guide.requirements.minimaxNode")
                : translate(item.value),
          })),
        }
      case "verification":
        return {
          ...section,
          title: translate(section.title),
          steps: section.steps.map(translate),
        }
      case "setup_steps":
        return {
          ...section,
          title: translate(section.title),
          platforms: Object.fromEntries(
            installPlatforms(guide, section).map(([platform, config]) => [
              platform,
              {
                ...config,
                modes: Object.fromEntries(
                  Object.entries(config.modes).map(([mode, setup]) => [
                    mode,
                    {
                      ...setup,
                      label: translate(setup.label),
                      steps: setup.steps.map((step) => ({
                        ...step,
                        title: translate(step.title),
                      })),
                    },
                  ])
                ),
              },
            ])
          ),
        }
      default:
        return section
    }
  })
}
