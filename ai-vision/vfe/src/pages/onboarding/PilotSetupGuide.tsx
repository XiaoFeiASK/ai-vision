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
import {
  pilotCheckCommands,
  pilotConfigOrigin,
  pilotConfiguration,
  pilotConfigurationMergeSnippet,
  pilotInstallCommands,
  type CodexPilotPlatform,
  type PilotEnvironment,
  type PilotGuidePlatform,
} from "./pilotSetup"
import {
  useOnboardingCopy,
  useOnboardingPublicUrl,
  useOnboardingTraceVerification,
  useProjectOnboardingCredential,
} from "./useOnboarding"

type ClientCheck = "desktop" | "ide" | "cli" | "jetbrains"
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
  appId,
  projectUuid,
  isPendingProject,
  readOnly,
  showCaptureOption,
}: {
  appId: string
  projectUuid: string
  isPendingProject?: boolean
  readOnly?: boolean
  showCaptureOption: boolean
}) {
  const { t } = useTranslation()
  const [captureMessageContent, setCaptureMessageContent] = useState(false)
  const [supplementalHttp, setSupplementalHttp] = useState(false)
  const deploymentUrl = useOnboardingPublicUrl()
  const allowSameOriginHttp = import.meta.env.DEV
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
  const previewOrigin = "https://example.invalid"
  const previewKey = "<PROJECT_KEY>"
  const { copy, copiedLabel, copyErrorLabel } = useOnboardingCopy()
  const config =
    configOrigin && projectKey
      ? pilotConfiguration({
          deploymentUrl: configOrigin,
          agentId: appId,
          projectUuid,
          projectKey,
          allowHttp: allowSameOriginHttp,
          captureMessageContent: showCaptureOption && captureMessageContent,
          supplementalHttp,
        })
      : null
  const configPreview =
    config ??
    pilotConfiguration({
      deploymentUrl: configOrigin || previewOrigin,
      agentId: appId,
      projectUuid,
      projectKey: previewKey,
      allowHttp: allowSameOriginHttp,
      captureMessageContent: showCaptureOption && captureMessageContent,
      supplementalHttp,
    })
      ?.replaceAll(
        btoa(`${projectUuid}:${previewKey}`),
        "<BASE64_AGENT_UUID_AND_PROJECT_KEY>"
      )
      .replaceAll(previewOrigin, "<AI_VISION_ORIGIN>")
  const mergeSnippet =
    configOrigin && projectKey
      ? pilotConfigurationMergeSnippet({
          deploymentUrl: configOrigin,
          agentId: appId,
          projectUuid,
          projectKey,
          allowHttp: allowSameOriginHttp,
          captureMessageContent: showCaptureOption && captureMessageContent,
          supplementalHttp,
        })
      : null
  const copyLabel = t(
    copiedLabel === "config" ? "common.copied" : "pilotOnboarding.copyConfig"
  )
  const mergeCopyLabel = t(
    copiedLabel === "merge"
      ? "common.copied"
      : "pilotOnboarding.copyMergeSnippet"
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
            onChange={(event) => setCaptureMessageContent(event.target.checked)}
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
          onChange={(event) => setSupplementalHttp(event.target.checked)}
        />
        <span>{t("pilotOnboarding.supplementalHttp")}</span>
      </label>
      {viewExistingCredential && (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">
            {t("pilotOnboarding.projectCredentialHint")}
          </p>
          {credentialFeedback}
        </div>
      )}
      <div className="overflow-hidden rounded-md border">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-3 py-2">
          <span className="text-xs text-muted-foreground">config.json</span>
          <div className="flex items-center gap-1">
            {credentialButton}
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={!config}
              aria-label={copyLabel}
              title={copyLabel}
              onClick={() => config && void copy("config", config)}
            >
              {copiedLabel === "config" ? (
                <Check aria-hidden="true" />
              ) : (
                <Copy aria-hidden="true" />
              )}
            </Button>
          </div>
        </div>
        <pre className="overflow-auto p-3 text-xs wrap-anywhere whitespace-pre-wrap">
          <code>{configPreview}</code>
        </pre>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/20 px-3 py-2">
          <span className="text-xs text-muted-foreground">
            {t("pilotOnboarding.mergeSnippetHelp")}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={!mergeSnippet}
            onClick={() => mergeSnippet && void copy("merge", mergeSnippet)}
          >
            {copiedLabel === "merge" ? (
              <Check aria-hidden="true" />
            ) : (
              <Copy aria-hidden="true" />
            )}
            {mergeCopyLabel}
          </Button>
        </div>
      </div>
      <details className="text-sm" open={Boolean(revealedKey)}>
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
  projectUuid?: string
  preparing: boolean
  canManage: boolean
  onPrepareProject: () => void
  codexPlatform: CodexPilotPlatform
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
            <p className="text-sm wrap-anywhere">
              <span>Agent UUID: </span>
              <code>{projectUuid}</code>
            </p>
            <PilotConfiguration
              key={`${appId}:${projectUuid}`}
              appId={appId}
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
              {t("pilotOnboarding.configChecks")}
            </p>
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
  variants?: { product: string; label: string }[]
  onVariantChange: (product: string) => void
}) {
  const { t } = useTranslation()
  const platformLabelId = useId()
  const [selectedClient, setSelectedClient] = useState<ClientCheck>()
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
              { name: agentName }
            )}
          </p>
        </div>
        {platformOptions.map((value) => {
          const windows = value === "windows"
          const shellPlatform = windows ? "windows" : "unix"
          const qoderClients: ClientCheck[] = []
          if (!windows && value !== "linux" && mac) qoderClients.push("desktop")
          qoderClients.push("ide", "cli")
          if (!windows) qoderClients.push("jetbrains")
          const clientChecks: ClientCheck[] = []
          if (props.product === "Qoder") {
            clientChecks.push(...qoderClients)
          } else if (props.product === "Cursor") {
            clientChecks.push("desktop")
            if (!windows) clientChecks.push("cli")
          } else if (props.product === "Antigravity") {
            clientChecks.push("desktop")
          } else if (
            !sharedClientCommand &&
            (cli || props.product === "TraeAgent")
          ) {
            clientChecks.push("cli")
          }
          const client =
            selectedClient && clientChecks.includes(selectedClient)
              ? selectedClient
              : clientChecks[0]
          const cursorClientName = (kind: ClientCheck | undefined) =>
            kind === "cli" ? "Cursor CLI" : "Cursor"
          const checkedAgentName =
            props.product === "Cursor"
              ? cursorClientName(client)
              : props.product === "GrokBuild"
                ? "Grok Build CLI"
                : agentName
          const clientOption = (product: string, kind: ClientCheck) => ({
            product,
            kind,
            label:
              product === "Cursor"
                ? cursorClientName(kind)
                : product === "Qoder" && kind === "desktop"
                  ? "Qoder"
                  : t(`pilotOnboarding.client.${kind}`),
          })
          const options: {
            product: string
            kind?: ClientCheck
            label: string
          }[] = variants
            ? variants.flatMap(({ product, label }) =>
                product === "Qoder"
                  ? qoderClients.map((kind) => clientOption(product, kind))
                  : [{ product, label }]
              )
            : clientChecks.map((kind) => clientOption(props.product, kind))
          let checkHelpKey = "pilotOnboarding.agentCheckHelp"
          if (client === "desktop") {
            checkHelpKey =
              props.product === "Qoder"
                ? "pilotOnboarding.qoderDesktopCheckHelp"
                : "pilotOnboarding.codex.desktopCheckHelp"
          } else if (client === "ide") {
            checkHelpKey = "pilotOnboarding.qoderIdeCheckHelp"
          } else if (client === "jetbrains") {
            checkHelpKey = "pilotOnboarding.jetbrainsCheckHelp"
          } else if (client === "cli" && cliCheck) {
            checkHelpKey = "pilotOnboarding.codex.cliCheckHelp"
          } else if (sharedClientCommand) {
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
          } else if (props.product === "Cursor" && client === "cli") {
            installResultKey = "pilotOnboarding.installSelection.cursorCli"
          }
          return (
            <TabsContent
              key={value}
              value={value}
              className="min-w-0 space-y-4 pt-2"
            >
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
                    {options.map(({ product, kind, label }) => (
                      <Button
                        key={kind ? `${product}:${kind}` : product}
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={props.preparing}
                        className="aria-pressed:border-primary aria-pressed:bg-accent"
                        aria-pressed={
                          props.product === product &&
                          (!kind || client === kind)
                        }
                        onClick={() => {
                          if (kind) setSelectedClient(kind)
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
                {(client === "cli" || sharedClientCommand) && cliCheck && (
                  <PilotCommand command={cliCheck[shellPlatform]} compact />
                )}
              </section>
              <section className="space-y-2">
                <h4 className="font-medium">
                  {t("pilotOnboarding.codex.installTitle")}
                </h4>
                <p className="text-muted-foreground">
                  {t(`pilotOnboarding.inline.installHelp.${shellPlatform}`, {
                    name: agentName,
                  })}
                </p>
                <PilotCommand
                  command={pilotInstallCommands[shellPlatform]}
                  compact
                />
                <p className="text-muted-foreground">
                  {t(installResultKey, {
                    name: agentName,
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
              <PilotPreview {...props} codexPlatform={shellPlatform} />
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
