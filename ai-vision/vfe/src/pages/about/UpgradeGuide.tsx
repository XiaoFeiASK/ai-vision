import { useId, useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { ChevronDown, Copy, ExternalLink } from "lucide-react"

import { Button } from "@/components/ui/button"
import { writeClipboardText } from "@/lib/clipboard"
import type { ReleaseInfo } from "@/features/version-updates/releaseInfo"
import { cliPlatforms, personalPlatforms } from "./upgradeAssets"
import { askValue, castCommands } from "./upgradePreflight"
import { verificationCommands } from "./upgradeVerification"

const modes = [
  "auto",
  "personal",
  "docker",
  "compose",
  "kubernetes",
  "custom",
] as const
type Mode = (typeof modes)[number]
type Step = { text: string; code?: string }

const refs =
  "https://github.com/ob-labs/ai-vision-skills/blob/main/skills/aivision-deploy/reference/"
const guides: Record<Mode, string> = {
  auto: "https://github.com/ob-labs/ai-vision-skills/blob/main/skills/aivision-deploy/SKILL.md",
  personal: refs + "all-in-one.md#stop-restart-or-recreate",
  docker: refs + "upgrade.md",
  compose: refs + "upgrade.md",
  kubernetes:
    "https://github.com/antgroup/ai-vision/blob/develop/docs/version-info.md#kubernetes-node-runtime-access",
  custom:
    "https://github.com/antgroup/ai-vision/blob/develop/docs/deployment/README.md",
}
function installerDownloads(release: ReleaseInfo, asset: string) {
  return [
    '  cd "$setup_dir" &&',
    `  base='https://github.com/antgroup/ai-vision/releases/download/${release.tag_name}' &&`,
    "  curl -fsSLO --proto '=https' \"$base/SHA256SUMS\" &&",
    `  curl -fsSLO --proto '=https' "$base/${asset}" &&`,
    `  awk '$2=="${asset}" {print; n++} END{exit(n!=1)}' SHA256SUMS > installer.sha256 &&`,
    "  if command -v sha256sum >/dev/null; then sha256sum -c installer.sha256; else shasum -a 256 -c installer.sha256; fi &&",
  ]
}

function installCLI(release: ReleaseInfo) {
  return [
    '( setup_dir="$(mktemp -d)" &&',
    "  trap 'rm -rf \"$setup_dir\"' EXIT &&",
    ...installerDownloads(release, "install-aiv.sh"),
    `  sh ./install-aiv.sh --repository antgroup/ai-vision --version '${release.tag_name}' --install-dir "$HOME/.local/bin"`,
    ') && export PATH="$HOME/.local/bin:$PATH" && aiv --version',
  ].join("\n")
}

function personalTrialCommands(release: ReleaseInfo, platforms: string[]) {
  return [
    'AIV_RELEASE_DIR="$(mktemp -d)" && ( setup_dir="$AIV_RELEASE_DIR" &&',
    '  case "$(uname -s)/$(uname -m)" in',
    ...platforms.map((arch) =>
      arch === "amd64"
        ? "    Linux/x86_64) ;;"
        : "    Linux/aarch64|Linux/arm64) ;;"
    ),
    '    *) echo "No published All-in-One package for this host" >&2; exit 1 ;;',
    "  esac &&",
    ...installerDownloads(release, "install-all-in-one.py"),
    `  curl -fsSLO --proto '=https' "$base/release-manifest.json" &&`,
    `  awk '$2=="release-manifest.json" {print; n++} END{exit(n!=1)}' SHA256SUMS > manifest.sha256 &&`,
    "  if command -v sha256sum >/dev/null; then sha256sum -c manifest.sha256; else shasum -a 256 -c manifest.sha256; fi &&",
    ...["AIV_NEW_NAME", "AIV_NEW_WEB_PORT", "AIV_NEW_OTLP_PORT"].map(
      (variable) => "  " + askValue(variable) + " &&"
    ),
    `  python3 install-all-in-one.py --tag '${release.tag_name}' \\`,
    '    --name "${AIV_NEW_NAME:?}" --web-port "${AIV_NEW_WEB_PORT:?}" --otlp-port "${AIV_NEW_OTLP_PORT:?}"',
    ")",
  ].join("\n")
}

function prepareLegacyRelease(release: ReleaseInfo, vars: string) {
  return [
    'AIV_RELEASE_DIR="$(mktemp -d)" && (',
    "  set -e",
    '  cd "$AIV_RELEASE_DIR"',
    `  base='https://github.com/antgroup/ai-vision/releases/download/${release.tag_name}'`,
    '  case "$(uname -s)/$(uname -m)" in',
    ...cliPlatforms
      .filter(([, archive]) => release.assets?.includes(archive))
      .map(([host, archive]) => `    ${host}) cli=${archive} ;;`),
    '    *) echo "No published CLI for $(uname -s)/$(uname -m)" >&2; exit 1 ;;',
    "  esac",
    `  files=(release-manifest.json ${vars} "$cli")`,
    '  for f in SHA256SUMS "${files[@]}"; do',
    "    curl -fsSLO --proto '=https' --retry 2 \"$base/$f\"",
    "  done",
    `  python3 - '${release.tag_name}' '${release.version}' "\${files[@]}" <<'PY'`,
    "import base64, hashlib, json, pathlib, re, sys",
    "tag, version, *files = sys.argv[1:]",
    'rows = [line.split() for line in pathlib.Path("SHA256SUMS").read_text().splitlines()]',
    "for name in files:",
    "    hashes = [r[0] for r in rows if len(r) == 2 and r[1] == name]",
    "    if hashes != [hashlib.sha256(pathlib.Path(name).read_bytes()).hexdigest()]:",
    '        raise SystemExit("SHA-256: " + name)',
    'm = json.loads(pathlib.Path("release-manifest.json").read_text())',
    'if (m.get("source_repository"), m.get("release_tag"), m.get("product_version")) != ("antgroup/ai-vision", tag, version):',
    '    raise SystemExit("release-manifest.json")',
    'keys = {"FE_IMAGE": "aivision-fe", "BE_IMAGE": "aivision-be", "GATEWAY_IMAGE": "antcollector-gw", "AGENTLENS_IMAGE": "agentlens", "SIGNOZ_IMAGE": "signoz-ob"}',
    'with pathlib.Path("upgrade-pins.args").open("x") as pins:',
    "    for key, name in keys.items():",
    '        image = m["images"][name]',
    '        if not re.fullmatch(r"[^\\s@]+@sha256:[0-9a-f]{64}", image):',
    '            raise SystemExit("Invalid image digest: " + name)',
    '        print(key + "=" + image, file=pins)',
    '    print("AIVISION_RELEASE_MANIFEST_BASE64=" + base64.b64encode(pathlib.Path("release-manifest.json").read_bytes()).decode(), file=pins)',
    "PY",
    '  tar -xzf "$cli" aiv',
    `  test "$(./aiv --version)" = 'aiv ${release.version}'`,
    ")",
  ].join("\n")
}

function activeCLICheck(version: string) {
  return [
    "hash -r",
    'resolved="$(command -v aiv)" || { echo "aiv is missing from PATH." >&2; exit 1; }',
    'if [[ "$(type -t aiv)" != file || ! "$(dirname "$resolved")" -ef "$(dirname "$AIV_INSTALL_PATH")" || ! "$resolved" -ef "$AIV_INSTALL_PATH" ]]; then',
    '  echo "PATH selects $resolved. Expected $AIV_INSTALL_PATH." >&2; exit 1',
    "fi",
    'reported="$(aiv --version)" || exit 1',
    'printf "%s at %s\\n" "$reported" "$resolved"',
    `test "$reported" = 'aiv ${version}'`,
  ]
}

function installPreparedCLI(version: string, legacy: boolean) {
  return [
    "(",
    "set -e",
    askValue("AIV_INSTALL_PATH"),
    '[[ "$AIV_INSTALL_PATH" == /* && "${AIV_INSTALL_PATH##*/}" == aiv ]] || exit 1',
    'case "$(type -t aiv || true)" in ""|file) ;; *) echo "Use an external aiv executable on PATH." >&2; exit 1 ;; esac',
    ...(legacy
      ? [
          '[[ ! -L "$AIV_INSTALL_PATH" && ! "$AIV_INSTALL_PATH" -ef "${AIV_RELEASE_DIR:?}/aiv" ]] || exit 1',
          '[[ ! -e "$AIV_INSTALL_PATH" || -f "$AIV_INSTALL_PATH" ]] || exit 1',
          'target_dir="$(dirname "$AIV_INSTALL_PATH")"',
          'remaining="${PATH-}:"',
          'while [[ -n "$remaining" ]]; do',
          "  entry=${remaining%%:*}; remaining=${remaining#*:}; entry=${entry:-.}",
          '  if [[ "$entry" -ef "$target_dir" ]]; then break; fi',
          '  if [[ -f "$entry/aiv" && -x "$entry/aiv" ]]; then',
          '    echo "PATH selects $entry/aiv. Fix PATH before installing." >&2; exit 1',
          "  fi",
          "done",
          '[[ "${entry:-}" -ef "$target_dir" ]] || { echo "$target_dir is missing from PATH." >&2; exit 1; }',
          'staged="$(mktemp "$target_dir/.aiv.XXXXXXXX")"',
          'backup=""; replacing=false',
          `replace_target() { python3 -c 'import os, sys; os.replace(sys.argv[1], sys.argv[2])' "$staged" "$AIV_INSTALL_PATH"; }`,
          "cleanup() {",
          '  if [[ "$replacing" == true && ! -e "$staged" ]]; then',
          '    if [[ -n "$backup" ]]; then',
          '      cp -p "$backup" "$staged" && replace_target || { echo "Restore the previous aiv from $backup." >&2; exit 1; }',
          '    else rm -f "$AIV_INSTALL_PATH"; fi',
          '    echo "Installation reverted." >&2',
          "  fi",
          '  rm -f "$staged"',
          "}",
          "trap cleanup EXIT",
          "trap 'exit 1' HUP INT TERM",
          'install -m 0755 "${AIV_RELEASE_DIR:?}/aiv" "$staged"',
          `test "$("$staged" --version)" = 'aiv ${version}'`,
          'if [[ -f "$AIV_INSTALL_PATH" ]]; then',
          '  backup="$(mktemp "${AIV_RELEASE_DIR:?}/aiv.previous.XXXXXXXX")"',
          '  cp -p "$AIV_INSTALL_PATH" "$backup"',
          '  printf "Backup: %s\\n" "$backup"',
          "fi",
          "replacing=true",
          "replace_target",
          'cmp -s "${AIV_RELEASE_DIR:?}/aiv" "$AIV_INSTALL_PATH"',
          ...activeCLICheck(version),
          "replacing=false",
        ]
      : [
          'sh "${AIV_RELEASE_DIR:?}/install-prepared-cli.sh" "$AIV_INSTALL_PATH"',
        ]),
    ")",
  ].join("\n")
}

function verifyInstalledCLI(version: string) {
  return [
    "(",
    "set -e",
    askValue("AIV_INSTALL_PATH"),
    '[[ "$AIV_INSTALL_PATH" == /* && "${AIV_INSTALL_PATH##*/}" == aiv ]] || exit 1',
    ...activeCLICheck(version),
    ")",
  ].join("\n")
}

function CopyAction({ text, label }: { text: string; label: string }) {
  const { t } = useTranslation(undefined, { keyPrefix: "upgradeGuide" })
  const [copy, setCopy] = useState<{ text: string; ok: boolean } | null>(null)
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={async () => {
          try {
            await writeClipboardText(text)
            setCopy({ text, ok: true })
          } catch {
            setCopy({ text, ok: false })
          }
        }}
      >
        <Copy aria-hidden className="size-3.5" />
        {label}
      </Button>
      {copy?.text === text && (
        <span role="status" className="text-xs text-muted-foreground">
          {t(copy.ok ? "copied" : "copyFailed")}
        </span>
      )}
    </span>
  )
}

function GuideLink({ href, children }: { href: string; children: string }) {
  return (
    <a
      className="inline-flex items-center gap-1 text-sm text-primary underline-offset-4 hover:underline"
      href={href}
      target="_blank"
      rel="noreferrer"
    >
      {children}
      <ExternalLink aria-hidden className="size-3.5" />
    </a>
  )
}

function CommandBlock({ code, label }: { code: string; label: string }) {
  const { t } = useTranslation(undefined, { keyPrefix: "upgradeGuide" })
  return (
    <div className="min-w-0 space-y-1">
      <CopyAction text={code} label={t("copyCommand")} />
      <pre
        tabIndex={0}
        aria-label={label}
        className="max-h-60 max-w-full overflow-auto rounded-md bg-muted p-3 text-xs leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap focus-visible:outline-2"
        dir="ltr"
      >
        <code>{code}</code>
      </pre>
    </div>
  )
}

export function UpgradeGuide({
  release,
  detailsRef,
  cached = false,
  identityWarning,
}: {
  release: ReleaseInfo
  detailsRef?: RefObject<HTMLDetailsElement | null>
  cached?: boolean
  identityWarning?: string
}) {
  const { t } = useTranslation(undefined, { keyPrefix: "upgradeGuide" })
  const id = useId()
  const [mode, setMode] = useState<Mode>("auto")
  const [db, setDb] = useState("ce")
  const [privateVars, setPrivateVars] = useState(false)
  const [legacy, setLegacy] = useState(false)
  const [method, setMethod] = useState<"agent" | "manual">("agent")

  const team = mode === "docker" || mode === "compose"
  const managed = team || mode === "kubernetes"
  const database = team && db === "seekdb" ? "seekdb" : "ce"
  const vars =
    team && db === "seekdb"
      ? "release-seekdb.vars.yaml"
      : "release-images.vars.yaml"
  const assets = new Set(release.assets)
  const platforms = personalPlatforms(assets)
  const archives = cliPlatforms
    .map(([, archive]) => archive)
    .filter((name) => assets.has(name))
  const cliInstaller =
    assets.has("install-aiv.sh") && archives.length ? installCLI(release) : null
  const supported =
    assets.has("SHA256SUMS") &&
    assets.has("release-manifest.json") &&
    (mode === "personal"
      ? platforms.length > 0
      : assets.has(vars) && archives.length > 0)
  const modeLabel =
    t("modes." + mode) +
    (team ? " · " + (db === "ce" ? "OceanBase CE" : "seekdb") : "")
  const steps: Step[] = []
  if (mode === "custom") {
    steps.push({ text: t("customIdentity") }, { text: t("customPath") })
  } else if (mode !== "auto" && !supported) {
    steps.push(
      { text: t("missingAssets") },
      {
        text: t("missingAction"),
        code: `gh release view '${release.tag_name}' --repo antgroup/ai-vision --json assets --jq '.assets[].name'`,
      }
    )
  } else if (mode === "personal") {
    steps.push(
      { text: t("personalLimit") },
      {
        text: t("personalBackup"),
        code:
          "(\n" +
          askValue("AIV_CONTAINER") +
          "\n" +
          "docker inspect --format '{{.State.Health.Status}} {{range .Mounts}}{{.Name}}:{{.Destination}} {{end}}' \"${AIV_CONTAINER:?}\"\n)",
      },
      {
        text: t("personalTrial", { platforms: platforms.join(", ") }),
        code: personalTrialCommands(release, platforms),
      },
      { text: t("personalVerify") }
    )
  } else if (managed) {
    steps.push(
      { text: t("backup") },
      {
        text: t(legacy ? "legacyPrepare" : "prepareRelease", { vars }),
        code: legacy
          ? prepareLegacyRelease(release, vars)
          : [
              ...(privateVars
                ? [
                    `aiv release prepare --help 2>&1 | grep -F 'original.vars.yaml' >/dev/null &&`,
                    askValue("AIV_BASE_VARS") + " &&",
                  ]
                : []),
              `aiv release prepare --version '${release.tag_name}' --database ${database}${privateVars ? ' --base-vars "${AIV_BASE_VARS:?}"' : ""} &&`,
              `AIV_RELEASE_DIR="$PWD/aiv-release-v${release.version}"`,
            ].join("\n"),
      },
      {
        text:
          mode === "kubernetes"
            ? t("clusterConfig", { vars })
            : t("teamConfig", { vars }),
      },
      {
        text:
          mode === "kubernetes" ? t("clusterOverrides") : t("teamOverrides"),
        code: "compgen -e | awk '/^AIV_VAR_/'",
      },
      {
        text:
          mode === "kubernetes" ? t("clusterSelectors") : t("teamSelectors"),
        code: castCommands(
          mode,
          release.version,
          legacy,
          database,
          release.tag_name
        ),
      },
      { text: t("verify") }
    )
  }
  if (supported && mode !== "custom" && mode !== "auto") {
    steps[steps.length - 1].code = verificationCommands(
      release.version,
      release.tag_name
    )
  }
  if (supported && managed) {
    steps.push(
      {
        text: t("permanentCli"),
        code: installPreparedCLI(release.version, legacy),
      },
      { text: t("freshTerminal"), code: verifyInstalledCLI(release.version) }
    )
  }
  const formattedSteps = steps
    .map(({ text, code }, index) =>
      [`${index + 1}. ${text}`, ...(code ? [code] : [])].join("\n")
    )
    .join("\n\n")
  const notices = [
    ...(identityWarning ? [identityWarning] : []),
    ...(cached ? [t("cachedNotice", { version: release.version })] : []),
  ]
  const planOnly = mode === "custom" || (mode !== "auto" && !supported)
  const handoff = [
    t("summaryIdentify"),
    t(
      planOnly
        ? "summaryPlan"
        : mode === "personal"
          ? "summaryTrial"
          : "summaryPrepare",
      { tag: release.tag_name }
    ),
    t("summaryVerify"),
  ]
  const prompt = [
    ...notices,
    mode === "auto"
      ? t("autoGoal", { tag: release.tag_name })
      : t("agentGoal", { tag: release.tag_name, mode: modeLabel }),
    release.url,
    t("agentScope"),
    guides[mode],
    ...(planOnly
      ? [t("agentUnsupported")]
      : mode === "personal"
        ? [t("agentPersonal"), t("personalLimit")]
        : [
            mode === "auto"
              ? t("autoRoute")
              : t(privateVars ? "agentFile" : "agentSaved"),
            t("agentPrepare", {
              tag: release.tag_name,
              database: mode === "auto" ? "$database" : database,
              source:
                "https://github.com/antgroup/ai-vision/releases/download/" +
                release.tag_name,
            }),
            ...(team || mode === "auto" ? [t("agentDockerPreflight")] : []),
            ...(mode === "kubernetes" || mode === "auto"
              ? [t("clusterSelectors")]
              : []),
            "https://github.com/antgroup/ai-vision/blob/develop/docs/version-info.md#upgrade-an-existing-installation",
            ...(mode === "auto" ? [t("autoSafety")] : []),
            t("agentExecute"),
          ]),
    t(mode === "personal" ? "personalVerify" : "verify"),
  ].join("\n\n")
  const content =
    method === "agent"
      ? prompt
      : [
          ...notices,
          release.url,
          t("bashScope"),
          formattedSteps,
          guides[mode],
        ].join("\n\n")
  return (
    <details ref={detailsRef} className="group scroll-mt-4 rounded-lg border">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-lg px-4 py-3 text-sm font-medium focus-visible:outline-2">
        {t(cached ? "cachedTitle" : "title", { version: release.version })}
        <ChevronDown
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
        />
      </summary>
      <div className="space-y-4 border-t p-4">
        {notices.map((notice) => (
          <p
            key={notice}
            role="note"
            className="rounded-md bg-muted p-2.5 text-sm"
          >
            {notice}
          </p>
        ))}
        <div className="flex flex-wrap items-end gap-3">
          <label
            className="flex flex-col gap-1 text-xs text-muted-foreground"
            htmlFor={id + "-mode"}
          >
            {t("deployment")}
            <select
              className="rounded-md border bg-background px-2 py-1.5 text-sm text-foreground"
              id={id + "-mode"}
              value={mode}
              onChange={(e) => setMode(e.target.value as Mode)}
            >
              {modes.map((item) => (
                <option key={item} value={item}>
                  {t("modes." + item)}
                </option>
              ))}
            </select>
          </label>
          {team && (
            <label
              className="flex flex-col gap-1 text-xs text-muted-foreground"
              htmlFor={id + "-db"}
            >
              {t("database")}
              <select
                className="rounded-md border bg-background px-2 py-1.5 text-sm text-foreground"
                id={id + "-db"}
                value={db}
                onChange={(e) => setDb(e.target.value)}
              >
                <option value="ce">OceanBase CE</option>
                <option value="seekdb">seekdb</option>
              </select>
            </label>
          )}
          {managed && (
            <label
              className="flex flex-col gap-1 text-xs text-muted-foreground"
              htmlFor={id + "-config"}
            >
              {t("originalConfig")}
              <select
                id={id + "-config"}
                className="rounded-md border bg-background px-2 py-1.5 text-sm text-foreground"
                value={privateVars ? "file" : "saved"}
                onChange={(e) => setPrivateVars(e.target.value === "file")}
              >
                <option value="saved">{t("savedConfig")}</option>
                <option value="file">{t("privateConfig")}</option>
              </select>
            </label>
          )}
        </div>
        <div
          className="flex flex-wrap gap-1"
          role="group"
          aria-label={t("method")}
        >
          {(["agent", "manual"] as const).map((item) => (
            <Button
              type="button"
              size="sm"
              variant={method === item ? "secondary" : "ghost"}
              aria-pressed={method === item}
              key={item}
              onClick={() => setMethod(item)}
            >
              {t(item)}
            </Button>
          ))}
        </div>
        {method === "agent" ? (
          <div className="space-y-3">
            <ol className="list-decimal space-y-1 ps-5 text-sm">
              {handoff.map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ol>
            <details>
              <summary className="cursor-pointer text-sm font-medium">
                {t("previewPrompt")}
              </summary>
              <textarea
                readOnly
                aria-label={t("agent")}
                className="mt-2 max-h-80 min-h-40 w-full resize-y rounded-md border bg-muted/30 p-3 text-sm leading-relaxed"
                value={prompt}
              />
            </details>
          </div>
        ) : mode === "auto" ? (
          <p className="text-sm text-muted-foreground">{t("selectMode")}</p>
        ) : (
          <div className="space-y-3">
            {managed && supported && (
              <label
                className="flex flex-col items-start gap-1 text-sm"
                htmlFor={id + "-prepare"}
              >
                {t("hostCli")}
                <select
                  id={id + "-prepare"}
                  className="max-w-full rounded-md border bg-background px-2 py-1.5 text-sm"
                  value={legacy ? "legacy" : "prepare"}
                  onChange={(e) => setLegacy(e.target.value === "legacy")}
                >
                  <option value="prepare">{t("capableCli")}</option>
                  <option value="legacy">{t("legacyCli")}</option>
                </select>
                <span className="text-xs text-muted-foreground">
                  {t("checkCapability")}
                </span>
              </label>
            )}
            {cliInstaller && supported && (team || mode === "kubernetes") && (
              <details className="rounded-md border bg-muted/20 p-3">
                <summary className="cursor-pointer text-sm font-medium">
                  {t("installCLITitle")}
                </summary>
                <div className="mt-2 space-y-2 text-sm text-muted-foreground">
                  <p>{t("installCLIText")}</p>
                  <CommandBlock
                    code={cliInstaller}
                    label={t("installCLITitle")}
                  />
                  <GuideLink href="https://github.com/antgroup/ai-vision/blob/develop/aivision-cli/README.md#windows-x64-remote-client">
                    {t("otherPlatforms")}
                  </GuideLink>
                </div>
              </details>
            )}
            {supported && mode !== "custom" && (
              <p className="text-xs text-muted-foreground">{t("bashScope")}</p>
            )}
            <ol className="list-decimal space-y-3 ps-5 text-sm">
              {steps.map(({ text, code }, index) => (
                <li key={index} className="space-y-2 ps-1">
                  <p>{text}</p>
                  {code && (
                    <CommandBlock
                      code={code}
                      label={t("commandPreview", { step: index + 1 })}
                    />
                  )}
                </li>
              ))}
            </ol>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {(method === "agent" || mode !== "auto") && (
            <CopyAction
              text={content}
              label={t(method === "agent" ? "copyAgent" : "copyManual")}
            />
          )}
          <GuideLink href={release.url}>{t("release")}</GuideLink>
          <GuideLink href={guides[mode]}>{t("guide")}</GuideLink>
        </div>
      </div>
    </details>
  )
}
