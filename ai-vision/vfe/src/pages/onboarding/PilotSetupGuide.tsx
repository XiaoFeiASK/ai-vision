import { useId, useState } from "react"
import { Check, Copy, KeyRound } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router-dom"
import { buildAgentScopedUrl } from "@/agents/lib/agentDashboardRoute"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useSpace } from "@/contexts/SpaceContext"
import { TraceVerification } from "./TraceVerification"
import { PilotLocalMerge } from "./PilotLocalMerge"
import { pilotSwitches } from "./pilotMerge"
import {
  pilotCheckCommands,
  pilotConfigOrigin,
  pilotConfiguration,
  pilotInstallCommands,
  pilotUsesCleartextHttp,
  type PilotEnvironment,
  type PilotGuidePlatform,
} from "./pilotSetup"
import {
  useOnboardingCopy,
  useOnboardingPublicUrl,
  useOnboardingTraceVerification,
  usePilotSupport,
  useProjectOnboardingCredential,
} from "./useOnboarding"

import { clientOptions } from "./pilotClients"
const agentCliCommands: Partial<Record<string, string>> = {
  AntigravityCLI: "agy",
  Cursor: "cursor-agent",
  GitHubCopilotCLI: "copilot",
  GrokBuild: "grok",
  KiroCLI: "kiro-cli",
  MiMoCode: "mimo",
  Qoder: "qodercli",
  QwenCodeCLI: "qwen",
}
const sharedClientCommands = new Map([
  ["Codex", "codex"],
  ["DeepSeekHarness", "dsh"],
  ["Hermes", "hermes"],
  ["OpenCode", "opencode"],
])

function PilotCommand({
  command,
  compact = false,
}: {
  command: string
  compact?: boolean
}) {
  const { t } = useTranslation()
  const { copy, copiedLabel, copyErrorLabel } = useOnboardingCopy()
  const copyLabel = t(copiedLabel ? "common.copied" : "agentAccess.copyCommand")
  return (
    <div className="relative space-y-2">
      <pre
        className={`overflow-auto rounded-md border bg-muted p-3 text-xs wrap-anywhere whitespace-pre-wrap${compact ? "pr-12" : ""}`}
      >
        <code>{command}</code>
      </pre>
      <Button
        size={compact ? "icon-sm" : "sm"}
        variant={compact ? "ghost" : "outline"}
        className={compact ? "absolute top-1.5 right-1.5" : undefined}
        aria-label={compact ? copyLabel : undefined}
        title={compact ? copyLabel : undefined}
        onClick={() => void copy("command", command)}
      >
        {compact ? (
          copiedLabel ? (
            <Check aria-hidden="true" />
          ) : (
            <Copy aria-hidden="true" />
          )
        ) : (
          copyLabel
        )}
      </Button>
      {copyErrorLabel && (
        <p role="alert" className="text-sm text-destructive">
          {t("common.copyFailed")}
        </p>
      )}
    </div>
  )
}

function PilotConfiguration({
  platform,
  appId,
  clientId,
  projectUuid,
  isPendingProject,
  readOnly,
  showCaptureOption,
}: {
  platform: PilotGuidePlatform
  appId: string
  clientId?: string
  projectUuid: string
  isPendingProject?: boolean
  readOnly?: boolean
  showCaptureOption: boolean
}) {
  const { t } = useTranslation()
  const [source, setSource] = useState("")
  const [captureOverride, setCaptureOverride] = useState<boolean>()
  const [captureEdited, setCaptureEdited] = useState(false)
  const [httpOverride, setHttpOverride] = useState<boolean>()
  const deploymentUrl = useOnboardingPublicUrl()
  const allowSameOriginHttp =
    import.meta.env.DEV ||
    import.meta.env.VITE_PILOT_HTTP_ORIGIN === window.location.origin
  const configOrigin =
    deploymentUrl.data &&
    pilotConfigOrigin(
      deploymentUrl.data,
      window.location.origin,
      allowSameOriginHttp
    )
  const viewExistingCredential = Boolean(readOnly) || isPendingProject === false
  const credential = useProjectOnboardingCredential(
    projectUuid,
    undefined,
    isPendingProject,
    viewExistingCredential
  )
  const revealedKey = credential.key
  const [manualKey, setManualKey] = useState("")
  const projectKey = revealedKey ?? manualKey.trim()
  const configurationAgentId =
    appId === "qoder" && clientId === "qoder-jetbrains" ? "qoder-idea" : appId
  const selectedPolicyId =
    appId === "cursor" && clientId === "cursor-cli"
      ? "cursor-cli"
      : configurationAgentId
  const imported = pilotSwitches(source, selectedPolicyId)
  const captureMessageContent = captureOverride ?? imported.capture
  const supplementalHttp = httpOverride ?? imported.http
  const cleartextHttp = Boolean(
    configOrigin && pilotUsesCleartextHttp(configOrigin)
  )
  const previewOrigin = "https://example.invalid"
  const previewKey = "<PROJECT_KEY>"
  const { copy, copiedLabel, copyErrorLabel } = useOnboardingCopy()
  const configOptions = {
    agentId: configurationAgentId,
    projectUuid,
    allowHttp: allowSameOriginHttp,
    captureMessageContent: showCaptureOption && captureMessageContent,
    supplementalHttp,
  }
  const config =
    configOrigin && projectKey
      ? pilotConfiguration({
          deploymentUrl: configOrigin,
          ...configOptions,
          projectKey,
        })
      : null
  const configPreview =
    config ??
    pilotConfiguration({
      deploymentUrl: configOrigin || previewOrigin,
      ...configOptions,
      projectKey: previewKey,
    })
      ?.replaceAll(
        btoa(`${projectUuid}:${previewKey}`),
        "<BASE64_AGENT_UUID_AND_PROJECT_KEY>"
      )
      .replaceAll(previewOrigin, "<AI_VISION_ORIGIN>")
  const copyLabel = t(
    copiedLabel === "config" ? "common.copied" : "pilotOnboarding.copyConfig"
  )
  const credentialFeedback = (
    <>
      {!viewExistingCredential && credential.isPending && (
        <p role="status">{t("common.loading")}</p>
      )}
      {credential.isError && (
        <p role="alert" className="text-sm text-destructive">
          {t("agentAccess.projectCredentialFailed")}
        </p>
      )}
    </>
  )
  const credentialButton = !revealedKey && (
    <Button
      size="sm"
      disabled={credential.isPending || !credential.canReveal}
      onClick={credential.show}
    >
      <KeyRound aria-hidden="true" />
      {t(
        viewExistingCredential
          ? "agentAccess.viewProjectCredential"
          : "pilotOnboarding.codex.getCredential"
      )}
    </Button>
  )
  return (
    <div className="space-y-2">
      {showCaptureOption && (
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1 size-4 shrink-0"
            checked={captureMessageContent}
            onChange={(event) => {
              setCaptureOverride(event.target.checked)
              setCaptureEdited(true)
            }}
          />
          <span>
            <span className="block font-medium">
              {t("pilotOnboarding.codex.captureContent")}
            </span>
            <span className="block text-muted-foreground">
              {t("pilotOnboarding.codex.captureContentHelp")}
            </span>
          </span>
        </label>
      )}
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1 size-4 shrink-0"
          checked={supplementalHttp}
          onChange={(event) => setHttpOverride(event.target.checked)}
        />
        <span>
          <span className="block font-medium">
            {t("pilotOnboarding.supplementalHttp")}
          </span>
          <span className="block text-muted-foreground">
            {t("pilotOnboarding.supplementalHttpHelp")}
          </span>
          <span className="mt-1 block text-muted-foreground">
            <strong>{t("pilotOnboarding.httpNoteLabel")}</strong>{" "}
            {t("pilotOnboarding.httpNote")}
          </span>
        </span>
      </label>
      {viewExistingCredential && (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">
            {t("pilotOnboarding.projectCredentialHint")}
          </p>
          {credentialFeedback}
        </div>
      )}
      {cleartextHttp && (
        <p
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive"
        >
          {t("pilotOnboarding.cleartextHttpWarning")}
        </p>
      )}
      <PilotLocalMerge
        config={config}
        platform={platform}
        appId={appId}
        selectedClient={selectedPolicyId}
        http={supplementalHttp}
        captureEdited={captureEdited || !showCaptureOption}
        onSourceChange={setSource}
      >
        {(output, hasInput) => (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-sm font-medium">config.json</span>
              {credentialButton && !config ? (
                credentialButton
              ) : (
                <Button
                  size="sm"
                  disabled={!output}
                  aria-label={copyLabel}
                  title={copyLabel}
                  onClick={() => output && void copy("config", output)}
                >
                  {copiedLabel === "config" ? (
                    <Check aria-hidden="true" />
                  ) : (
                    <Copy aria-hidden="true" />
                  )}
                  {copyLabel}
                </Button>
              )}
            </div>
            {(output || !hasInput) && (
              <details>
                <summary className="cursor-pointer text-xs text-muted-foreground">
                  {t("pilotMerge.preview")}
                </summary>
                <pre className="mt-2 max-h-64 overflow-auto rounded-md bg-muted p-3 text-xs wrap-anywhere whitespace-pre-wrap">
                  <code>{output ?? configPreview}</code>
                </pre>
              </details>
            )}
            {output && !hasInput && (
              <p className="text-xs text-muted-foreground">
                {t("pilotMerge.first")}
              </p>
            )}
          </div>
        )}
      </PilotLocalMerge>
      <details className="text-sm">
        <summary className="w-fit cursor-pointer">SpaceKey</summary>
        <label className="mt-2 block space-y-1">
          <span>SpaceKey</span>
          <Input
            value={revealedKey ?? manualKey}
            readOnly={readOnly || Boolean(revealedKey)}
            onChange={(event) => setManualKey(event.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </label>
      </details>
      {!viewExistingCredential && credentialFeedback}
      {deploymentUrl.data && !configOrigin && (
        <p className="text-sm text-muted-foreground">
          {t("pilotOnboarding.codex.credentialNeedsOrigin")}
        </p>
      )}
      {deploymentUrl.isError && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-destructive">
            {t("pilotOnboarding.endpointError")}
          </p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void deploymentUrl.refetch()}
          >
            {t("common.refresh")}
          </Button>
        </div>
      )}
      {copyErrorLabel && (
        <p role="alert" className="text-sm text-destructive">
          {t("common.copyFailed")}
        </p>
      )}
    </div>
  )
}

function PilotPreview({
  product,
  appId,
  clientId,
  projectUuid,
  preparing,
  canManage,
  onPrepareProject,
  codexPlatform,
  isPendingProject,
  showVariantStatus,
  canCreateProject,
  readOnly,
}: {
  product: string
  appId: string
  clientId?: string
  projectUuid?: string
  preparing: boolean
  canManage: boolean
  onPrepareProject: () => void
  codexPlatform: PilotGuidePlatform
  isPendingProject?: boolean
  showVariantStatus: boolean
  canCreateProject: boolean
  readOnly?: boolean
}) {
  const { t } = useTranslation()
  const { currentSpace } = useSpace()
  const codex = product === "Codex"
  const windows = codexPlatform === "windows"
  const showCaptureOption = product !== "DoubaoWork"
  const verification = useOnboardingTraceVerification({
    product,
    projectUuid: projectUuid ?? null,
    markProjectConnected: false,
  })
  return (
    <>
      <section className="space-y-2 border-t pt-4">
        <h4 className="font-medium">{t("pilotOnboarding.codex.configure")}</h4>
        <p className="text-sm text-muted-foreground">
          {t("pilotOnboarding.destinationHelp", { space: currentSpace?.name })}
        </p>
        {showVariantStatus && (projectUuid || !canCreateProject) && (
          <p role="status" className="text-sm text-muted-foreground">
            {t(
              isPendingProject
                ? "pilotOnboarding.variantPending"
                : "pilotOnboarding.variantAlreadyRegistered"
            )}
          </p>
        )}
        {projectUuid ? (
          <>
            {!readOnly && (
              <p className="text-sm wrap-anywhere">
                <span>Agent UUID: </span>
                <code>{projectUuid}</code>
              </p>
            )}
            <PilotConfiguration
              platform={codexPlatform}
              key={`${appId}:${projectUuid}`}
              appId={appId}
              clientId={clientId}
              projectUuid={projectUuid}
              isPendingProject={isPendingProject}
              readOnly={readOnly}
              showCaptureOption={showCaptureOption}
            />
            <p className="text-sm text-muted-foreground">
              {t(
                windows
                  ? "pilotOnboarding.windowsConfigHelp"
                  : "pilotOnboarding.configHelp"
              )}
            </p>
            <PilotCommand
              command={
                windows
                  ? 'notepad "$env:USERPROFILE\\.loongsuite-pilot\\config.json"'
                  : 'chmod 600 "$HOME/.loongsuite-pilot/config.json"'
              }
              compact
            />
            <p className="text-sm text-muted-foreground">
              {t("pilotOnboarding.multipleProjects")}
            </p>
            <details className="text-sm text-muted-foreground">
              <summary className="w-fit cursor-pointer">
                {t("pilotOnboarding.codex.legacyConfigSummary")}
              </summary>
              <p className="mt-2">{t("pilotOnboarding.codex.configChecks")}</p>
            </details>
          </>
        ) : (
          canCreateProject && (
            <>
              <Button
                size="sm"
                onClick={onPrepareProject}
                disabled={preparing || !canManage}
              >
                {t(
                  preparing
                    ? "agentAccess.enabling"
                    : "agentAccess.createManualProject"
                )}
              </Button>
              <p className="text-sm text-muted-foreground">
                {t("pilotOnboarding.codex.projectHelp")}
              </p>
              {!canManage && (
                <p className="text-sm text-muted-foreground">
                  {t("agentAccess.contactAdmin")}
                </p>
              )}
            </>
          )
        )}
      </section>
      <section className="space-y-2 border-t pt-4">
        <h4 className="font-medium">
          {t("pilotOnboarding.codex.restartTitle")}
        </h4>
        <p className="text-sm text-muted-foreground">
          {t(
            codex
              ? "pilotOnboarding.codex.restartHelp"
              : "pilotOnboarding.startHelp"
          )}
        </p>
        <PilotCommand
          command={
            windows
              ? "loongsuite-pilot restart\nloongsuite-pilot status"
              : '"$HOME/.local/bin/loongsuite-pilot" restart &&\n"$HOME/.local/bin/loongsuite-pilot" status'
          }
          compact
        />
      </section>
      <section className="space-y-2 border-t pt-4">
        <h4 className="font-medium">
          {t("pilotOnboarding.codex.verifyTitle")}
        </h4>
        <p className="text-sm text-muted-foreground">
          {t(
            windows
              ? "pilotOnboarding.windowsFirstRun"
              : "pilotOnboarding.firstRun"
          )}
        </p>
        {projectUuid && (
          <>
            <Link
              to={buildAgentScopedUrl(
                "/trace",
                product,
                "",
                projectUuid,
                currentSpace?.id
              )}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-block rounded text-sm underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring"
            >
              {t("pilotOnboarding.openTraces")}
            </Link>
            <TraceVerification verification={verification} readOnly />
            <p className="text-sm text-muted-foreground">
              {t("pilotOnboarding.troubleshoot")}
            </p>
          </>
        )}
      </section>
      <p className="border-t pt-4 text-sm text-muted-foreground">
        {t(windows ? "pilotOnboarding.windowsStop" : "pilotOnboarding.stop", {
          appId,
        })}
      </p>
    </>
  )
}

export function InlinePilotSetupGuide({
  platform,
  platformOptions,
  onPlatformChange,
  agentName,
  host,
  pilotCliCommand,
  supportedPlatforms,
  variants,
  onVariantChange,
  ...props
}: Omit<Parameters<typeof PilotPreview>[0], "codexPlatform"> & {
  platform: PilotGuidePlatform | ""
  platformOptions: readonly PilotGuidePlatform[]
  onPlatformChange: (platform: PilotGuidePlatform) => void
  agentName: string
  host?: string
  pilotCliCommand?: string
  supportedPlatforms: readonly PilotEnvironment[]
  variants?: {
    product: string
    label: string
    appId?: string
    platforms?: readonly string[]
  }[]
  onVariantChange: (product: string) => void
}) {
  const { t } = useTranslation()
  const platformLabelId = useId()
  const [selectedClient, setSelectedClient] = useState<string>()
  const { data: clients = [] } = usePilotSupport()
  const optionVariants = variants ?? [
    {
      product: props.product,
      label: agentName,
      appId: props.appId,
      platforms: supportedPlatforms,
    },
  ]
  const options = clientOptions(
    clients,
    optionVariants,
    platform || "unix",
    supportedPlatforms
  )
  const choices = options.filter((option) => option.product === props.product)
  const activeClient =
    choices.find((option) => option.label === selectedClient) ?? choices[0]
  const checkedAgentName = activeClient?.label ?? agentName
  const codex = props.product === "Codex"
  const mac = supportedPlatforms.includes("macos")
  const linux = supportedPlatforms.includes("linux")
  const unixLabel = mac && linux ? "macOS/Linux" : mac ? "macOS" : "Linux"
  const platformLabels = {
    unix: unixLabel,
    macos: "macOS",
    linux: "Linux",
    windows: "Windows",
  }
  const manifestCommand = [pilotCliCommand, host].find(
    (command) => command && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(command)
  )
  const sharedClientCommand = sharedClientCommands.get(props.product)
  const cli =
    sharedClientCommand ?? agentCliCommands[props.product] ?? manifestCommand
  const cliCheck = cli && {
    unix: `command -v ${cli} && ${cli} --version`,
    windows: `if (Get-Command ${cli}) { ${cli} --version }`,
  }

  return (
    <div className="min-w-0 space-y-4" data-testid="pilot-setup-guide">
      <Tabs
        value={platform}
        onValueChange={(value) => {
          const selected = platformOptions.find((option) => option === value)
          if (selected) onPlatformChange(selected)
        }}
      >
        <div className="space-y-2">
          <p id={platformLabelId} className="text-sm font-medium">
            {t("pilotOnboarding.codex.platform")}
          </p>
          <TabsList
            className="grid w-full"
            style={{
              gridTemplateColumns: `repeat(${platformOptions.length}, minmax(0, 1fr))`,
            }}
            aria-labelledby={platformLabelId}
          >
            {platformOptions.map((value) => (
              <TabsTrigger key={value} value={value} disabled={props.preparing}>
                {platformLabels[value]}
              </TabsTrigger>
            ))}
          </TabsList>
          <p className="text-xs text-muted-foreground">
            {t(
              codex
                ? "pilotOnboarding.codex.platformHelp"
                : "pilotOnboarding.inline.platformHelp",
              { name: checkedAgentName }
            )}
          </p>
        </div>
        {platformOptions.map((value) => {
          const windows = value === "windows"
          const shellPlatform = windows ? "windows" : "unix"
          const client = checkedAgentName.endsWith("JetBrains")
            ? "jetbrains"
            : /\bCLI\b/.test(checkedAgentName)
              ? "cli"
              : /\bIDE\b/.test(checkedAgentName)
                ? "ide"
                : /\b(Desktop|App)$/.test(checkedAgentName)
                  ? "desktop"
                  : cli && !sharedClientCommand
                    ? "cli"
                    : undefined
          let checkHelpKey = "pilotOnboarding.agentCheckHelp"
          if (client === "desktop") {
            checkHelpKey = "pilotOnboarding.codex.desktopCheckHelp"
          } else if (client === "ide" && props.product === "Qoder") {
            checkHelpKey = "pilotOnboarding.qoderIdeCheckHelp"
          } else if (client === "jetbrains") {
            checkHelpKey = "pilotOnboarding.jetbrainsCheckHelp"
          } else if (client === "cli" && cliCheck) {
            checkHelpKey = "pilotOnboarding.codex.cliCheckHelp"
          } else if (sharedClientCommand && !client) {
            checkHelpKey = "pilotOnboarding.appOrCliCheckHelp"
          }
          let installResultKey = "pilotOnboarding.inline.installResult"
          if (props.product === "Wukong") {
            installResultKey = "pilotOnboarding.installSelection.wukong"
          } else if (
            props.product === "CodeBuddyIDE" ||
            props.product === "CodeBuddyIDEIntl"
          ) {
            installResultKey = "pilotOnboarding.installSelection.codeBuddy"
          } else if (props.product === "Qoder") {
            installResultKey =
              client === "jetbrains"
                ? "pilotOnboarding.installSelection.qoderJetBrains"
                : "pilotOnboarding.installSelection.qoder"
          } else if (props.product === "Cursor") {
            installResultKey = "pilotOnboarding.installSelection.cursorCli"
          }
          const InstallSteps = props.readOnly ? "details" : "div"
          return (
            <TabsContent
              key={value}
              value={value}
              className="min-w-0 space-y-4 pt-2"
            >
              <InstallSteps className="space-y-4">
                {props.readOnly && (
                  <summary className="cursor-pointer text-sm font-medium">
                    {t("pilotMerge.install")}
                  </summary>
                )}
                <section className="space-y-2">
                  <h4 className="font-medium">
                    {t("pilotOnboarding.checkPilotTitle")}
                  </h4>
                  <PilotCommand
                    command={pilotCheckCommands[shellPlatform]}
                    compact
                  />
                  <p className="text-muted-foreground">
                    {t("pilotOnboarding.codex.checkResult")}
                  </p>
                </section>
                <section className="space-y-2 border-t pt-4">
                  <h4 className="font-medium">
                    {variants
                      ? t("pilotOnboarding.checkSelectedAgentTitle")
                      : t("pilotOnboarding.checkAgentTitle", {
                          name: checkedAgentName,
                        })}
                  </h4>
                  {(variants || options.length > 1) && (
                    <div
                      role="group"
                      aria-label={t(
                        variants
                          ? "pilotOnboarding.chooseIntegration"
                          : "pilotOnboarding.chooseClient"
                      )}
                      className="flex flex-wrap gap-2"
                    >
                      {options.map(({ product, label }) => (
                        <Button
                          key={`${product}:${label}`}
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={props.preparing}
                          className="aria-pressed:border-primary aria-pressed:bg-accent"
                          aria-pressed={
                            props.product === product &&
                            checkedAgentName === label
                          }
                          onClick={() => {
                            setSelectedClient(label)
                            if (variants) onVariantChange(product)
                          }}
                        >
                          {label}
                        </Button>
                      ))}
                    </div>
                  )}
                  <p className="text-sm text-muted-foreground">
                    {t(checkHelpKey, { name: checkedAgentName })}
                  </p>
                  {(client === "cli" || (!client && sharedClientCommand)) &&
                    cliCheck && (
                      <PilotCommand command={cliCheck[shellPlatform]} compact />
                    )}
                </section>
                <section className="space-y-2">
                  <h4 className="font-medium">
                    {t("pilotOnboarding.codex.installTitle")}
                  </h4>
                  <p className="text-muted-foreground">
                    {t(`pilotOnboarding.inline.installHelp.${shellPlatform}`, {
                      name: checkedAgentName,
                    })}
                  </p>
                  <PilotCommand
                    command={pilotInstallCommands[shellPlatform]}
                    compact
                  />
                  <p className="text-muted-foreground">
                    {t(installResultKey, {
                      name: checkedAgentName,
                    })}
                  </p>
                </section>
                <section className="space-y-2 border-t pt-4">
                  <h4 className="font-medium">
                    {t("pilotOnboarding.codex.statusTitle")}
                  </h4>
                  <p className="text-muted-foreground">
                    {t(`pilotOnboarding.codex.statusHelp.${shellPlatform}`)}
                  </p>
                  <PilotCommand
                    command={"loongsuite-pilot status\nloongsuite-pilot info"}
                    compact
                  />
                </section>
              </InstallSteps>
              <PilotPreview
                {...props}
                clientId={activeClient?.clientId}
                codexPlatform={value}
              />
              {!codex && (
                <p className="text-xs text-muted-foreground">
                  {t("pilotOnboarding.preview")}
                </p>
              )}
            </TabsContent>
          )
        })}
      </Tabs>
    </div>
  )
}
