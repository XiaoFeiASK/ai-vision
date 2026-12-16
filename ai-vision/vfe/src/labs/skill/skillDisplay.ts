import { decodeEmbeddedPayload } from "@/components/labs/decision/decisionDisplay"
import { parseTimestampMs } from "@/components/traces-otel/format"
import {
  resolveSdkToolMessageOutcome,
  resolveToolSpanOutcome,
} from "@/components/traces-otel/spanContent"
import type { SpanIOValue } from "@/components/traces-otel/spanIO"
import type { OTelSpan } from "@/components/traces-otel/types"
import { ARGUMENT_KEYS } from "@/labs/mcp/mcpDisplay"

const HERMES_RELAY_SKILL_VIEW = "hermes_relay_skill_view"
// The direct skill_relations handler accepts at most 24 IDs per request.
export const HERMES_SKILL_RELATION_BATCH_SIZE = 24
const MAX_HERMES_SKILL_RELATION_BATCHES = 4

export interface SkillSpanInfo {
  name: string | null
  id: string | null
  /** True when reconstructed from the payload shape rather than native attributes. */
  derived: boolean
}

/**
 * The Agent Skills file layout is the cross-host invariant: codex `exec`,
 * deepagents `read_file` and friends all end up touching
 * `skills/<name>/SKILL.md` when they load a skill.
 */
// Codex keeps its bundled skills below an intermediate .system/ directory,
// which the collector strips before naming the skill.
const SKILL_MD_PATH =
  /(?:^|\/)(skills\/(?:\.system\/)?([A-Za-z0-9._-]+)\/SKILL\.md)$(?![\s\S])/

type SkillEntryMatch = { name: string; path: string; conditional?: boolean }

function matchSkillEntryPath(value: string): SkillEntryMatch | null {
  const match = SKILL_MD_PATH.exec(value.replace(/\\\//g, "/"))
  return match ? { name: match[2], path: match[1] } : null
}
// head/tail count options: -n N / -c N / --lines N / --bytes N split, and
// -20 / -n20 / -c20 / --lines=20 / --bytes=20 attached to the count.
const HEAD_TAIL_OPTIONS = new Set(["-n", "-c", "--lines", "--bytes"])
const SEARCH_OPTIONS = new Set([
  "-A",
  "-B",
  "-C",
  "-m",
  "-g",
  "--glob",
  "--include",
  "--exclude",
  "--exclude-dir",
])
const ATTACHED_COUNT = /^(?:-(?:n|c)?([+-]?[0-9]+)|--(?:lines|bytes)=([0-9]+))$/
const ZERO_COUNT = /^[+-]?0+$/

/** Detail rows read the codex SkillInvocation shape out of the arguments JSON. */
const ARGUMENT_JSON_KEYS = [
  "agentic.tool.call.arguments",
  "gen_ai.tool.call.arguments",
] as const

function text(attrs: Record<string, unknown>, key: string): string | null {
  const value = attrs[key]
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function isTrue(value: unknown): boolean {
  return value === true || value === "true" || value === "1"
}

function joinArguments(attrs: Record<string, unknown>): string {
  return ARGUMENT_KEYS.map((key) => attrs[key])
    .filter(
      (value): value is string => typeof value === "string" && !!value.trim()
    )
    .map(decodeEmbeddedPayload)
    .join("\n")
}

// Reader-gate allowlists, mirroring the collector side (skill.rs
// READER_PROGRAMS / WRAPPER_PROGRAMS) and labs_skill.py.
const SKILL_READER_PROGRAMS = new Set([
  "cat",
  "head",
  "tail",
  "sed",
  "awk",
  "grep",
  "rg",
  "less",
  "more",
  "bat",
  "read_file",
  "readfile",
])
const SKILL_WRAPPER_PROGRAMS = new Set(["sh", "bash", "zsh", "dash", "ksh"])
const SKILL_PATH_READER_TOOLS = new Set(["read", "read_file", "readfile"])
// Tool names that maintain a SKILL.md rather than use the skill: a write
// shape never derives usage even when the path matches.
const SKILL_WRITER_TOOL_NAMES = new Set([
  "write",
  "write_file",
  "writefile",
  "edit",
  "edit_file",
  "apply_patch",
  "multi_edit",
  "create_file",
  "notebook_edit",
  "str_replace",
])

function readArgumentValues(attrs: Record<string, unknown>): string[] {
  // Raw argument values without the embedded-escape round: the JSON-envelope
  // channel needs quotes intact to extract values.
  return ARGUMENT_KEYS.map((key) => attrs[key]).filter(
    (value): value is string => typeof value === "string" && !!value.trim()
  )
}

function splitUnquotedOperators(text: string) {
  // Split on ; | & and newlines outside quotes, so a reader named inside an
  // echo "..." string cannot pass the gate.
  const segments: Array<{
    segment: string
    conditional: boolean
    operator: string
  }> = []
  let start = 0
  let conditional = false
  let quote: string | null = null
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (quote !== null) {
      if (ch === "\\" && quote === '"') escaped = true
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "\\") {
      escaped = true
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === "#" && (index === start || /\s/.test(text[index - 1]))) {
      const segment = text.slice(start, index)
      const newline = text.indexOf("\n", index)
      segments.push({
        segment,
        conditional,
        operator: newline === -1 ? "" : "\n",
      })
      if (newline === -1) return segments
      index = newline
      start = index + 1
      if (segment.trim()) conditional = false
    } else if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") {
      const segment = text.slice(start, index)
      const shortCircuit = (ch === "|" || ch === "&") && text[index + 1] === ch
      segments.push({
        segment,
        conditional,
        operator: shortCircuit ? ch + ch : ch,
      })
      if (shortCircuit) index += 1
      if (shortCircuit || segment.trim() || ch !== "\n") {
        conditional = shortCircuit || (ch === "|" && conditional)
      }
      start = index + 1
    }
  }
  segments.push({ segment: text.slice(start), conditional, operator: "" })
  return segments
}

function shellTokens(
  segment: string,
  requireComplete = false,
  splitRedirects = false
): string[] {
  // Whitespace tokens that respect quoting, so "cat a; b" stays one token.
  const tokens: string[] = []
  let start: number | null = null
  let quote: string | null = null
  let escaped = false
  for (let index = 0; index < segment.length; index += 1) {
    const ch = segment[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (quote !== null) {
      if (ch === "\\" && quote === '"') escaped = true
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "\\") {
      escaped = true
      if (start === null) start = index
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      if (start === null) start = index
      continue
    }
    if (splitRedirects && (ch === "<" || ch === ">")) {
      if (start !== null && !/^\d+$/.test(segment.slice(start, index))) {
        tokens.push(segment.slice(start, index))
      }
      tokens.push(ch)
      while (segment[index + 1] === ch) index += 1
      start = null
      continue
    }
    if (/\s/.test(ch)) {
      if (start !== null) {
        tokens.push(segment.slice(start, index))
        start = null
      }
      continue
    }
    if (start === null) start = index
  }
  if (requireComplete && (quote !== null || escaped)) return []
  if (start !== null) tokens.push(segment.slice(start))
  return tokens
}

function unquote(token: string): string {
  const trimmed = token.trim()
  if (
    trimmed.length >= 2 &&
    trimmed[0] === trimmed[trimmed.length - 1] &&
    (trimmed[0] === '"' || trimmed[0] === "'")
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function editsInPlace(tokens: string[]): boolean {
  // True for sed -i / sed --in-place / sed -i.bak shapes.
  for (let position = 1; position < tokens.length; position += 1) {
    const bare = unquote(tokens[position])
    if (!bare.startsWith("-")) continue
    if (
      bare.startsWith("--in-place") ||
      (!bare.startsWith("--") && bare[1] === "i")
    ) {
      return true
    }
  }
  return false
}

function argvSkillEntry(argv: string[], depth: number): SkillEntryMatch | null {
  const [executable, ...operands] = argv
  if (!executable || depth >= 3) return null
  const program = executable.split("/").at(-1) ?? ""
  if (SKILL_READER_PROGRAMS.has(program)) {
    if (program === "sed" && editsInPlace(argv)) return null
    const needsExpression = ["sed", "awk", "grep", "rg"].includes(program)
    let expression = !needsExpression
    let options = true
    for (let index = 0; index < operands.length; index += 1) {
      const operand = operands[index]
      if (options && operand === "--") {
        options = false
      } else if (options && operand.startsWith("-") && operand !== "-") {
        if (operand === "--help" || operand === "--version") return null
        if (
          needsExpression &&
          /^(?:-[ef]|--(?:regexp|expression|file))(?:=|$)/.test(operand)
        ) {
          expression = true
          if (!operand.includes("=")) index += 1
        } else if (needsExpression && /^-[ef].+/.test(operand)) {
          expression = true
        } else if (
          (HEAD_TAIL_OPTIONS.has(operand) &&
            ["head", "tail"].includes(program)) ||
          (SEARCH_OPTIONS.has(operand) && ["grep", "rg"].includes(program)) ||
          (program === "awk" && ["-v", "-F"].includes(operand))
        ) {
          index += 1
        }
      } else if (!expression) {
        expression = true
      } else {
        const entry = matchSkillEntryPath(operand)
        if (entry) return entry
      }
    }
    return null
  }
  if (!SKILL_WRAPPER_PROGRAMS.has(program)) return null
  const commandIndex = operands.findIndex(
    (arg) => arg === "-c" || arg === "-lc"
  )
  const inner = operands[commandIndex + 1]
  return commandIndex >= 0 && inner ? shellSkillEntry(inner, depth + 1) : null
}

function shellSkillEntry(text: string, depth = 0): SkillEntryMatch | null {
  let possible: SkillEntryMatch | null = null
  for (const { segment, conditional } of splitUnquotedOperators(text)) {
    const tokens = shellTokens(segment, false, true)
    const argv: string[] = []
    let writesEntry = false
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]
      if (token === "<" || token === ">") {
        if (
          token === ">" &&
          matchSkillEntryPath(unquote(tokens[index + 1] ?? ""))
        ) {
          writesEntry = true
        }
        index += 1
      } else {
        argv.push(unquote(token))
      }
    }
    if (writesEntry) continue
    const entry = argvSkillEntry(argv, depth)
    if (!entry) continue
    if (!conditional && !entry.conditional) return entry
    possible ??= { ...entry, conditional: true }
  }
  return possible
}

function filePathArgument(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return null
  const { path, file_path, filePath } = payload as Record<string, unknown>
  return (
    [path, file_path, filePath].find(
      (value): value is string => typeof value === "string" && !!value
    ) ?? null
  )
}

const STATIC_EXEC_STRING = String.raw`"(?:[^"\\\r\n]|\\.)*"`
const STATIC_EXEC_COMMAND_KEY = '(?:cmd|command|"cmd"|"command")'
const STATIC_EXEC_OTHER_FIELD = String.raw`(?!${STATIC_EXEC_COMMAND_KEY}\s*:)(?:[A-Za-z_$][A-Za-z0-9_$]*|"[A-Za-z_$][A-Za-z0-9_$]*")\s*:\s*(?:${STATIC_EXEC_STRING}|[0-9]+|true|false)`
const STATIC_EXEC_CALL =
  String.raw`tools\.exec_command\s*\(\s*\{\s*(?:${STATIC_EXEC_OTHER_FIELD}\s*,\s*)*${STATIC_EXEC_COMMAND_KEY}\s*:\s*(?<command>${STATIC_EXEC_STRING})` +
  String.raw`(?:\s*,\s*${STATIC_EXEC_OTHER_FIELD})*\s*,?\s*\}\s*\)`
const STATIC_EXEC = new RegExp(
  String.raw`^(?:(?:const|let)\s+([\w$]+)\s*=\s*)?(?:await\s+)?${STATIC_EXEC_CALL}\s*;?\s*(?:text\(\1\.output\)\s*;?)?$`
)
const INLINE_STATIC_EXEC = new RegExp(
  String.raw`^text\s*\(\s*\(\s*await\s+${STATIC_EXEC_CALL}\s*\)\s*\.output\s*\)\s*;?$`
)
const DESTRUCTURED_STATIC_EXEC = new RegExp(
  String.raw`^(?:const|let)\s+\{\s*output\s*\}\s*=\s*await\s+${STATIC_EXEC_CALL}\s*[;\r\n\u2028\u2029]\s*text\s*\(\s*output\s*\)\s*;?$`
)
const MAIN_STATIC_EXEC = new RegExp(
  String.raw`^async\s+function\s+main\s*\(\s*\)\s*\{\s*return[^\S\r\n\u2028\u2029]+await\s+${STATIC_EXEC_CALL}\s*;?\s*\}$`
)
const LEADING_EXEC_COMMENTS =
  /^(?:(?:\/\/[^\r\n\u2028\u2029]*|\/\*(?:[^*]|\*(?!\/))*\*\/)\s*)*/
const LITERAL_SHELL_WORD = /^(?:[A-Za-z0-9_./-]+|'[^']*'|"[^"\\$`]*")$/

function staticExecCommand(source: string): string | null {
  const code = source.trim().replace(LEADING_EXEC_COMMENTS, "")
  const literal = (
    STATIC_EXEC.exec(code) ??
    INLINE_STATIC_EXEC.exec(code) ??
    DESTRUCTURED_STATIC_EXEC.exec(code) ??
    MAIN_STATIC_EXEC.exec(code)
  )?.groups?.command
  if (!literal) return null
  try {
    return JSON.parse(literal)
  } catch {
    return null
  }
}

function isSingleReadShellWrapper(argv: string[]): boolean {
  return (
    argv.length === 3 &&
    SKILL_WRAPPER_PROGRAMS.has(argv[0].split("/").at(-1) ?? "") &&
    (argv[1] === "-c" || argv[1] === "-lc")
  )
}

type ReadAttribution = "both" | "success-only" | "unattributed"
type AttributedRead = { name: string; attribution: ReadAttribution }

function readSetupAttribution(
  segment: string,
  operator: string
): ReadAttribution {
  const [command, ...args] = shellTokens(segment, true)
  if (
    command === "set" &&
    args.length === 1 &&
    args[0] === "-e" &&
    (operator === "&&" || operator === ";" || operator === "\n")
  )
    return "both"
  if (operator !== "&&") return "unattributed"
  const knownSetup =
    command === "cd"
      ? args.length === 1 && LITERAL_SHELL_WORD.test(args[0])
      : (command === "true" || command === ":") && args.length === 0
  return knownSetup ? "success-only" : "unattributed"
}

function singleReadArgv(
  argv: string[],
  allowShellWrapper = true
): AttributedRead | null {
  const [executable, ...operands] = argv
  const program = executable?.split("/").at(-1) ?? ""
  if (allowShellWrapper && isSingleReadShellWrapper(argv)) {
    return singleReadCommand(operands[1], false)
  }

  let paths = operands
  if (program === "head" || program === "tail") {
    const attached = ATTACHED_COUNT.exec(operands[0] ?? "")
    if (HEAD_TAIL_OPTIONS.has(operands[0] ?? "")) {
      const count = operands[1] ?? ""
      if (!/^[+-]?\d+$/.test(count) || ZERO_COUNT.test(count)) return null
      paths = operands.slice(2)
    } else if (operands.length > 1 && attached) {
      if (ZERO_COUNT.test(attached[1] ?? attached[2])) return null
      paths = operands.slice(1)
    } else if (
      operands.length > 1 &&
      !(operands.length === 2 && operands[0] === "--")
    ) {
      return null
    }
    if (paths[0] === "--") paths = paths.slice(1)
  } else if (program === "sed") {
    if (operands[0] !== "-n" || !/^[0-9,$]*p$/.test(operands[1] ?? ""))
      return null
    paths = operands.slice(2)
    if (paths[0] === "--") paths = paths.slice(1)
  } else if (program === "cat") {
    const optionEnd = operands.indexOf("--")
    if (
      operands.some(
        (operand, index) =>
          (optionEnd === -1 || index < optionEnd) &&
          operand.startsWith("-") &&
          operand !== "-" &&
          !/^-[AbEnstTuv]+$|^--(?:show-all|number-nonblank|show-ends|number|squeeze-blank|show-tabs|show-nonprinting)$/.test(
            operand
          )
      )
    )
      return null
    paths = operands.filter(
      (operand, index) =>
        operand === "-" ||
        !operand.startsWith("-") ||
        (optionEnd !== -1 && index > optionEnd)
    )
  } else {
    return null
  }
  const path = paths[0]
  if (paths.length !== 1 || !path || path.startsWith("#")) return null
  const name = matchSkillEntryPath(path)?.name
  return name ? { name, attribution: "both" } : null
}

function singleReadCommand(
  command: string,
  allowShellWrapper = true
): AttributedRead | null {
  const segments = splitUnquotedOperators(command.trim()).filter(
    ({ segment, operator }) =>
      segment.trim() || (operator !== "\n" && operator !== "")
  )
  const last = segments.pop()
  if (!last?.segment.trim() || !["", ";", "\n"].includes(last.operator))
    return null
  let attribution: ReadAttribution = "both"
  for (const { segment, operator } of segments) {
    const setup = readSetupAttribution(segment, operator)
    if (setup === "unattributed") return null
    if (setup === "success-only") attribution = setup
  }
  const reader = last.segment.replace(/\s+2>[ \t]*\/dev\/null\s*$/, "")
  const tokens = shellTokens(reader, true)
  const argv = tokens.map(unquote)
  if (isSingleReadShellWrapper(argv)) {
    if (!tokens.every((token) => LITERAL_SHELL_WORD.test(token))) return null
  } else if (/[;|&<>\r\n`]|\$\(/.test(reader)) {
    return null
  }
  const read = singleReadArgv(argv, allowShellWrapper)
  return read && attribution === "success-only"
    ? { ...read, attribution }
    : read
}

/** Decoded argument payloads: an envelope object, argv, or raw text. */
function argumentValues(attrs: Record<string, unknown>): unknown[] {
  return readArgumentValues(attrs).map((value) => {
    let payload: unknown = value
    for (let depth = 0; depth < 2; depth += 1) {
      if (
        typeof payload !== "string" ||
        !/^(?:\{|\[|")/.test(payload.trimStart())
      )
        break
      try {
        payload = JSON.parse(payload)
      } catch {
        break
      }
    }
    return payload
  })
}

/** The shell command text an argument payload carries, if any. */
function shellCommand(
  payload: unknown,
  attrs: Record<string, unknown>
): unknown {
  if (Array.isArray(payload)) return payload
  if (typeof payload === "string" && rawToolName(attrs) === "exec") {
    return staticExecCommand(payload)
  }
  if (!payload || typeof payload !== "object") return payload
  const fields = payload as Record<string, unknown>
  if ("command" in fields || "cmd" in fields)
    return fields.command ?? fields.cmd ?? null
  return null
}

function rawToolName(attrs: Record<string, unknown>): string | undefined {
  return (
    text(attrs, "agentic.tool.raw_name") ??
    text(attrs, "gen_ai.tool.call.name") ??
    text(attrs, "gen_ai.tool.name")
  )?.toLowerCase()
}

function isSkillToolSpan(attrs: Record<string, unknown>): boolean {
  const kind = text(attrs, "gen_ai.span.kind")
  return kind
    ? kind.toUpperCase() === "TOOL"
    : text(attrs, "gen_ai.operation.name")?.toLowerCase() === "execute_tool"
}

function pathReaderEntry(
  payload: unknown,
  attrs: Record<string, unknown>
): SkillEntryMatch | null {
  const tool =
    rawToolName(attrs) ?? text(attrs, "agentic.tool.name")?.toLowerCase()
  return tool && SKILL_PATH_READER_TOOLS.has(tool)
    ? matchSkillEntryPath(filePathArgument(payload) ?? "")
    : null
}

function carriesShellCommand(attrs: Record<string, unknown>): boolean {
  // The arguments are a shell command rather than a reader tool's path; a
  // native Skill call never carries one.
  for (const payload of argumentValues(attrs)) {
    const command = shellCommand(payload, attrs)
    if (Array.isArray(command)) return true
    if (typeof command !== "string") continue
    if (rawToolName(attrs) === "exec" || command !== payload) return true
    const tokens = shellTokens(command.trim())
    const program = tokens[0]?.split("/").at(-1)
    if (
      program &&
      (SKILL_READER_PROGRAMS.has(program) ||
        SKILL_WRAPPER_PROGRAMS.has(program))
    )
      return true
  }
  return false
}

function singleReadPayload(
  payload: unknown,
  attrs: Record<string, unknown>
): AttributedRead | null {
  // The skill read alone: a single direct SKILL.md operand of a shell reader,
  // or a reader tool's pure SKILL.md path argument.
  const command = shellCommand(payload, attrs)
  if (command === null) {
    const name = pathReaderEntry(payload, attrs)?.name
    return name ? { name, attribution: "both" } : null
  }
  if (typeof command === "string") return singleReadCommand(command)
  if (
    Array.isArray(command) &&
    command.every((arg): arg is string => typeof arg === "string")
  )
    return singleReadArgv(command)
  return null
}

function readOutcomeAttribution(
  attrs: Record<string, unknown>,
  name: string
): ReadAttribution {
  let attribution: ReadAttribution = "unattributed"
  for (const payload of argumentValues(attrs)) {
    const read = singleReadPayload(payload, attrs)
    if (!read || read.name !== name) continue
    if (read.attribution === "both") return "both"
    attribution = read.attribution
  }
  return attribution
}

function readErrorPattern(name: string): RegExp {
  // A stderr line naming this skill's SKILL.md as the file a reader could not
  // open: `cat: /skills/<name>/SKILL.md: No such file or directory`, `head:
  // cannot open '<path>' for reading: ...`, `bash: line 1: <path>: ...`.
  return new RegExp(
    `^[^\\n:]{1,64}:(?: \\d+:| line \\d+:)? (?:cannot open |can't read |can't open (?:file )?)?['"]?(?:[^\\n'"]*/)?skills/(?:\\.system/)?${escapeRegExp(
      name
    )}/SKILL\\.md['"]?(?: for reading)?: (?:No such file or directory|Permission denied|Operation not permitted|Not a directory|Is a directory|Input/output error|Too many levels of symbolic links)`,
    "m"
  )
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function errorTexts(value: unknown, depth = 0, allowPlain = true): string[] {
  if (depth >= 4) return []
  if (typeof value === "string") {
    if (depth < 2 && /^[{["]/.test(value.trimStart())) {
      try {
        return errorTexts(JSON.parse(value), depth + 1, allowPlain)
      } catch {
        // Plain text
      }
    }
    return allowPlain ? [value] : []
  }
  if (!value || typeof value !== "object") return []
  if (Array.isArray(value))
    return value.flatMap((item) => errorTexts(item, depth + 1, allowPlain))
  const fields = value as Record<string, unknown>
  const keys =
    allowPlain && !Object.hasOwn(fields, "stderr")
      ? ["error", "message", "output", "result"]
      : ["stderr", "error", "message"]
  return keys.flatMap((key) => errorTexts(fields[key], depth + 1))
}

function errorNamesSkillRead(
  span: SkillOutcomeSpan,
  output: unknown,
  name: string,
  allowCombined: boolean,
  codexShell: boolean
): boolean {
  // The tool's error output names this skill's SKILL.md as the file the
  // reader failed on, so a compound command's failure belongs to the read.
  const attrs = span.attributes ?? {}
  const texts = [
    output,
    attrs["gen_ai.tool.call.result"],
    attrs["langfuse.observation.output"],
    attrs["output.value"],
  ]
  const pattern = readErrorPattern(name)
  return (
    errorTexts(span.status?.message).some((text) => pattern.test(text)) ||
    texts.some((value) =>
      errorTexts(
        (codexShell ? codexShellText(value) : null) ?? value,
        0,
        allowCombined
      ).some((text) => pattern.test(text))
    )
  )
}

/**
 * Single recognition entry for skill spans, shared by the tree chip, the
 * trace summary and the span card. Native attributes are authoritative; the
 * shape branch only reads this span's own arguments, never its result (tool
 * output may be a mere excerpt — e.g. `cat SKILL.md >/tmp/x` printing just a
 * line count).
 */
export function resolveSkillSpanInfo(
  attrs: Record<string, unknown>
): SkillSpanInfo | null {
  // Native: plugin-reported classification (codex/claudecode/pi/openclaw/...).
  // gen_ai.skill.name backs the logical name; physical spans attributed to a
  // loaded Skill carry it too, but their tool type stays builtin, so they never
  // enter here and are listed as related files instead.
  if (text(attrs, "agentic.tool.type")?.toLowerCase() === "skill") {
    if (isFallbackInvocation(attrs)) return null
    return {
      name: reportedSkillName(attrs),
      id: text(attrs, "agentic.tool.id"),
      derived: isTrue(attrs["agentic.tool.derived"]),
    }
  }
  const reportedName = reportedSkillName(attrs)
  if (reportedName) {
    if (isFallbackInvocation(attrs)) return null
    return {
      name: reportedName,
      id: text(attrs, "agentic.skill.id"),
      derived: false,
    }
  }

  // Derived shape: a tool whose arguments reference a SKILL.md path. Gated
  // to tool spans so middleware narration text never matches, and by the
  // reader gate so printf/echo strings, comments, and script paths never
  // count as usage.
  const name = inferredSkillEntry(attrs)?.name
  return name ? { name, id: null, derived: true } : null
}

function inferredSkillEntry(
  attrs: Record<string, unknown>
): SkillEntryMatch | null {
  if (!isSkillToolSpan(attrs)) return null
  if (
    typeof attrs["agentic.skill.file.action"] === "string" ||
    isHermesSkillView(attrs)
  ) {
    return null
  }
  const toolName = (
    text(attrs, "gen_ai.tool.call.name") ??
    text(attrs, "agentic.tool.raw_name") ??
    text(attrs, "agentic.tool.name") ??
    text(attrs, "gen_ai.tool.name") ??
    ""
  ).toLowerCase()
  if (
    SKILL_WRITER_TOOL_NAMES.has(toolName) ||
    SKILL_WRITER_TOOL_NAMES.has(rawToolName(attrs) ?? "")
  )
    return null
  let possible: SkillEntryMatch | null = null
  for (const payload of argumentValues(attrs)) {
    const command = shellCommand(payload, attrs)
    const entry =
      typeof command === "string"
        ? shellSkillEntry(command)
        : Array.isArray(command) &&
            command.every((arg): arg is string => typeof arg === "string")
          ? argvSkillEntry(command, 0)
          : pathReaderEntry(payload, attrs)
    if (entry && !entry.conditional) return entry
    possible ??= entry
  }
  return possible
}

export function conflictingSkillName(
  attrs: Record<string, unknown>,
  name: string | null
): string | null {
  if (!name) return null
  for (const key of ["gen_ai.skill.name", "agentic.skill.name"]) {
    const reportedName = text(attrs, key)
    if (reportedName && reportedName !== name) return reportedName
  }
  const inferredName = inferredSkillEntry(attrs)?.name ?? null
  return inferredName !== name ? inferredName : null
}

// Plugin-inferred invocations write no command text into their arguments
// JSON (only {skill, invocation, source, byte_range}), so the platform
// cannot re-judge them; the same event re-enters through the gated shape
// branch on the exec TOOL span instead.
const SKILL_FALLBACK_SOURCES = new Set(["command_path_fallback"])

function isFallbackInvocation(attrs: Record<string, unknown>): boolean {
  const source = text(attrs, "agentic.skill.invocation.source")
  if (source) return SKILL_FALLBACK_SOURCES.has(source)
  if (otelSkillLoadName(attrs)) return false
  for (const key of ARGUMENT_KEYS) {
    const value = attrs[key]
    if (typeof value !== "string" || !value.trim()) continue
    try {
      const parsed = JSON.parse(value) as { source?: unknown } | null
      if (parsed && SKILL_FALLBACK_SOURCES.has(String(parsed.source))) {
        return true
      }
    } catch {
      // Plain command text or a redacted payload — not a fallback marker.
    }
  }
  return false
}

/**
 * Name from an explicit Skill report, including OpenTelemetry loads.
 * Native records are authoritative — except command-path fallbacks, whose
 * arguments carry no command text to re-judge; they re-enter through the
 * gated shape branch on the exec TOOL span instead. Never consult the
 * `agentic.tool.derived` flag here, a future native fallback span may
 * carry that flag too.
 */
export function nativeSkillName(
  attrs: Record<string, unknown> | undefined
): string | null {
  if (!attrs) return null
  const name = reportedSkillName(attrs)
  if (!name || isFallbackInvocation(attrs)) return null
  return name
}

function reportedSkillName(attrs: Record<string, unknown>): string | null {
  if (text(attrs, "agentic.tool.type")?.toLowerCase() === "skill") {
    return (
      text(attrs, "agentic.tool.name") ??
      text(attrs, "gen_ai.skill.name") ??
      text(attrs, "agentic.skill.name")
    )
  }
  return text(attrs, "agentic.skill.name") ?? otelSkillLoadName(attrs)
}

function otelSkillLoadName(attrs: Record<string, unknown>): string | null {
  if (
    attrs["gen_ai.operation.name"] === "execute_tool" &&
    attrs["gen_ai.tool.name"] === "load_skill"
  )
    return text(attrs, "gen_ai.skill.name")
  return null
}

type SkillOutcomeSpan = Pick<OTelSpan, "attributes" | "resource" | "status">

export function isOpenCodeSkillCommandWithoutResult(
  span: SkillOutcomeSpan,
  output: SpanIOValue | undefined
): boolean {
  const attrs = span.attributes ?? {}
  const resource = span.resource ?? {}
  const name = text(attrs, "agentic.tool.name")
  const isEmpty = (value: unknown) =>
    value === undefined || value === null || value === ""
  if (
    name === null ||
    !["ant.agent.type", "ant.agent.product", "aivision.agent.product"].some(
      (key) => text(resource, key)?.toLowerCase() === "opencode"
    ) ||
    !isSkillToolSpan(attrs) ||
    text(attrs, "agentic.tool.type") !== "skill" ||
    attrs["gen_ai.tool.name"] !== `skill ${name}` ||
    attrs["agentic.tool.id"] !== `skill__${name}` ||
    !text(attrs, "gen_ai.tool.call.id")?.startsWith("skill__") ||
    !isEmpty(attrs["agentic.skill.output"])
  )
    return false

  return (
    isEmpty(output?.value) ||
    (output?.attributeKey === "gen_ai.tool.call.result" &&
      output.value === "[REDACTED]" &&
      resource["agentic.collection.mode"] === "privacy")
  )
}

function isCodexShell(span: SkillOutcomeSpan, attrs: Record<string, unknown>) {
  const tool = rawToolName(attrs)
  if (tool === "exec_command") return true
  if (tool === "exec") return true
  if (tool !== "bash" && tool !== "shell_command") return false

  const resource = span.resource ?? {}
  return [
    "aivision.agent.product",
    "ant.agent.product",
    "ant.agent.type",
    "agentic.runtime.name",
  ].some((key) =>
    [resource[key], attrs[key]].some(
      (value) => typeof value === "string" && /^codex$/i.test(value.trim())
    )
  )
}

function isSkillShell(span: SkillOutcomeSpan, attrs: Record<string, unknown>) {
  const tool = rawToolName(attrs)
  return (
    tool === "bash" ||
    tool === "shell_command" ||
    isCodexShell(span, attrs) ||
    carriesShellCommand(attrs)
  )
}

function codexShellText(output: unknown): string | null {
  let result = output
  for (
    let depth = 0;
    depth < 2 && typeof result === "string" && /^["[]/.test(result.trimStart());
    depth++
  ) {
    try {
      result = JSON.parse(result)
    } catch {
      break
    }
  }
  if (Array.isArray(result) && result.length === 1) {
    const block = result[0]
    if (block?.type === "input_text") result = block.text
  }
  return typeof result === "string" ? result : null
}

function codexShellOutcome(output: unknown): "error" | "ok" | "unknown" {
  const result = codexShellText(output)
  if (result === null) return "unknown"
  // Only inspect the transport header, never the command's displayed output.
  const exitCode =
    /^Chunk ID: [A-Za-z0-9_-]+\r?\nWall time: [0-9]+(?:\.[0-9]+)?[ \t]+(?:seconds?|s)\r?\nProcess exited with code (-?[0-9]{1,20})(?:\r?\n|$)/.exec(
      result
    )?.[1] ??
    /^Exit code: (-?[0-9]{1,20})\r?\nOutput:(?:\r?\n|$)/.exec(result)?.[1]
  if (exitCode === undefined) return "unknown"
  return /^-?0+$/.test(exitCode) ? "ok" : "error"
}

function skillToolOutcome(
  span: SkillOutcomeSpan,
  output: unknown,
  requireExitForSuccess = false
) {
  const outcome = resolveToolSpanOutcome(span, output, requireExitForSuccess)
  const sdkOutcome = resolveSdkToolMessageOutcome(
    span.attributes ?? {},
    requireExitForSuccess
  )
  if (outcome === "error" || sdkOutcome === "error") return "error"
  if (isCodexShell(span, span.attributes ?? {})) {
    const shellOutcome = codexShellOutcome(output)
    if (shellOutcome !== "unknown") return shellOutcome
  }
  if (sdkOutcome === "ok") return "ok"
  return outcome
}

function skillReadOutput(attrs: Record<string, unknown>): unknown {
  return (
    attrs["gen_ai.tool.call.result"] ??
    attrs["langfuse.observation.output"] ??
    attrs["output.value"] ??
    attrs["agentic.skill.output"]
  )
}

function skillReadOutcome(
  span: SkillOutcomeSpan,
  name: string,
  output: unknown
): "ok" | "error" | "unknown" | null {
  const attrs = span.attributes ?? {}
  if (otelSkillLoadName(attrs) || !isSkillToolSpan(attrs)) return null
  const codexShell = isCodexShell(span, attrs)
  const shell = isSkillShell(span, attrs)
  const reported = nativeSkillName(attrs)
  if (reported && isHermesSkillView(attrs))
    return skillToolOutcome(span, output)
  const entry = inferredSkillEntry(attrs)
  const derived = isTrue(attrs["agentic.tool.derived"])
  if (reported && entry?.name !== name && !shell) return null
  const attribution = readOutcomeAttribution(attrs, name)
  const outcome = skillToolOutcome(span, output, shell)
  const confirmed = outcome === "ok" && attribution !== "unattributed"
  if (errorNamesSkillRead(span, output, name, !confirmed, codexShell))
    return "error"
  if (confirmed) return "ok"
  if (outcome === "error" && attribution === "both") return "error"
  const reportedWithoutArguments =
    shell &&
    reported &&
    derived &&
    ARGUMENT_KEYS.every((key) => {
      const value = attrs[key]
      return (
        value === undefined ||
        value === null ||
        (typeof value === "string" &&
          (!value.trim() ||
            /^(?:\[(?:REDACTED|TRUNCATED)\]|"\[(?:REDACTED|TRUNCATED)\]")$/.test(
              value.trim()
            )))
      )
    })
  return reportedWithoutArguments ? skillToolOutcome(span, output) : "unknown"
}

export function resolveSkillUsage(
  span: SkillOutcomeSpan,
  name: string
): "counted" | "failedRead" | "unconfirmed" {
  const read = skillReadOutcome(
    span,
    name,
    skillReadOutput(span.attributes ?? {})
  )
  return read === "error"
    ? "failedRead"
    : read === "unknown"
      ? "unconfirmed"
      : "counted"
}

export function failedSkillReadName(span: SkillOutcomeSpan): string | null {
  const attrs = span.attributes ?? {}
  const name = resolveSkillSpanInfo(attrs)?.name
  return name && resolveSkillUsage(span, name) === "failedRead" ? name : null
}

export function resolveSkillReadEvidence(
  span: SkillOutcomeSpan,
  linkedEntryName: string | null = null
) {
  const attrs = span.attributes ?? {}
  const value = skillReadOutput(attrs)
  const call = skillToolOutcome(span, value)
  const entry = inferredSkillEntry(attrs)
  const name = nativeSkillName(attrs) ?? entry?.name ?? linkedEntryName
  const read = name ? skillReadOutcome(span, name, value) : null
  const linkedDirectRead = linkedEntryName && !isSkillShell(span, attrs)
  return {
    call,
    read:
      linkedDirectRead && (read === null || read === "unknown")
        ? call
        : (read ?? "unknown"),
  } as const
}

/** Parsed numeric token usage (aicoder columns); null when nothing is set. */
export interface SkillTokenUsage {
  input: number | null
  output: number | null
  total: number | null
}

/** Keep host filesystem prefixes out of the enhanced view. */
function safeSkillFilePath(path: string | null): string | null {
  if (!path) return null
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "")
  if (
    normalized.length > 1024 ||
    /^(?:\/|~)|[:\p{Cc}]/u.test(normalized) ||
    normalized.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    return null
  }
  return normalized
}

/** Imported SKILL.md front matter `version`, when the import carried one.
 * Manifest imports keep the entry one level down. */
export function skillConfigVersion(
  config: { raw?: Record<string, unknown> } | null | undefined
): string | null {
  const raw = config?.raw
  if (!raw || typeof raw !== "object") return null
  const entry = raw.entry
  const nested =
    entry && typeof entry === "object"
      ? (entry as Record<string, unknown>).version
      : undefined
  const value = raw.version ?? nested
  if (typeof value !== "string") return null
  const version = value.trim()
  return version && version.length <= 256 ? version : null
}

/** Detail fields for the span card; every row renders only when non-null. */
export interface SkillDetailFields {
  info: SkillSpanInfo
  rawName: string | null
  callId: string | null
  description: string | null
  version: string | null
  entryPath: string | null
  entryReadPath: string | null
  /** `sha256:` prefix plus 12 hex digits; a file identity, never a version. */
  fingerprint: string | null
  invocation: string | null
  source: string | null
  byteRange: string | null
  input: string | null
  output: string | null
  errorType: string | null
  owner: string | null
  provider: string | null
  tags: string[] | null
  phase: string | null
  tokens: SkillTokenUsage | null
  rawArguments: string | null
}

function parseNumber(
  attrs: Record<string, unknown>,
  key: string
): number | null {
  const value = attrs[key]
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function parseTags(attrs: Record<string, unknown>): string[] | null {
  const value = attrs["agentic.skill.tags"]
  if (typeof value === "string" && value.trim()) {
    return value
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean)
  }
  if (Array.isArray(value)) {
    const tags = value.filter(
      (tag): tag is string => typeof tag === "string" && !!tag.trim()
    )
    return tags.length ? tags : null
  }
  return null
}

function parseTokens(attrs: Record<string, unknown>): SkillTokenUsage | null {
  const tokens = {
    input: parseNumber(attrs, "agentic.skill.input_tokens"),
    output: parseNumber(attrs, "agentic.skill.output_tokens"),
    total: parseNumber(attrs, "agentic.skill.total_tokens"),
  }
  return tokens.input === null &&
    tokens.output === null &&
    tokens.total === null
    ? null
    : tokens
}

/** `sha256:` plus 12 hex digits, or null: a file identity for Skills
 * that declare no version, never rendered as a version. */
function skillFingerprint(attrs: Record<string, unknown>): string | null {
  const value = text(attrs, "agentic.skill.fingerprint")
  return value && /^sha256:[0-9a-f]{12}$/.test(value) ? value : null
}

/** Per-call detail rows for the span card; keys stay null when absent so the
 * card can hide missing rows instead of showing placeholder dashes. */
export function resolveSkillDetailFields(
  attrs: Record<string, unknown>,
  linkedSkillName?: string
): SkillDetailFields | null {
  const own = resolveSkillSpanInfo(attrs)
  const info = linkedSkillName
    ? { name: linkedSkillName, id: own?.id ?? null, derived: true }
    : own
  if (!info) return null
  const matchedEntry = info.derived ? inferredSkillEntry(attrs) : null
  const entryReadPath =
    matchedEntry && (linkedSkillName || matchedEntry.name === info.name)
      ? safeSkillFilePath(matchedEntry.path)
      : linkedSkillName
        ? "SKILL.md"
        : null
  const rawArguments = joinArguments(attrs) || null
  let invocation: string | null = null
  let source: string | null = null
  let byteRange: string | null = null
  for (const key of ARGUMENT_JSON_KEYS) {
    const raw = attrs[key]
    if (typeof raw !== "string") continue
    try {
      const parsed = JSON.parse(decodeEmbeddedPayload(raw)) as Record<
        string,
        unknown
      >
      invocation =
        typeof parsed.invocation === "string" ? parsed.invocation : invocation
      source = typeof parsed.source === "string" ? parsed.source : source
      byteRange =
        typeof parsed.byte_range === "string" ? parsed.byte_range : byteRange
    } catch {
      // Plain command text (exec shape) carries no structured fields.
    }
  }
  return {
    info,
    rawName:
      text(attrs, "agentic.tool.raw_name") ??
      text(attrs, "gen_ai.tool.call.name") ??
      text(attrs, "gen_ai.tool.name"),
    callId: text(attrs, "gen_ai.tool.call.id") ?? info.id,
    description: text(attrs, "gen_ai.skill.description"),
    version: text(attrs, "gen_ai.skill.version"),
    fingerprint: skillFingerprint(attrs),
    entryPath:
      safeSkillFilePath(text(attrs, "agentic.skill.entry_path")) ??
      entryReadPath,
    entryReadPath,
    invocation,
    source,
    byteRange,
    input: text(attrs, "agentic.skill.input"),
    output: text(attrs, "agentic.skill.output"),
    errorType: text(attrs, "error.type"),
    owner: text(attrs, "agentic.skill.owner"),
    provider: text(attrs, "agentic.skill.provider"),
    tags: parseTags(attrs),
    phase: text(attrs, "agentic.skill.phase"),
    tokens: parseTokens(attrs),
    rawArguments,
  }
}

/** A file operation linked to a Skill call; paths are relative to the Skill
 * directory so the detail rows read like the Skill's own layout. */
export interface SkillRelatedFile {
  span: OTelSpan
  path: string
  action: "read" | "execute"
  result: "ok" | "error" | "unknown"
  /** The entry file, SKILL.md. */
  entry: boolean
  /** The span currently shown, rendered as its own row without a link. */
  current: boolean
}

interface SkillRelatedSpans {
  files: SkillRelatedFile[]
  /** The reported Skill call explicitly linked to the entry-file read shown. */
  call: OTelSpan | null
  /** The entry-file read explicitly linked to the Skill call shown. */
  read: OTelSpan | null
}

function spansLinked(first: OTelSpan, second: OTelSpan): boolean {
  return (
    first.trace_id === second.trace_id &&
    (skillLinkTargetIds(first).has(second.span_id) ||
      skillLinkTargetIds(second).has(first.span_id))
  )
}

function linkedSkillSpans(span: OTelSpan, traceSpans: OTelSpan[]) {
  return traceSpans.filter(
    (candidate) =>
      candidate.trace_id === span.trace_id &&
      candidate.span_id !== span.span_id &&
      spansLinked(span, candidate)
  )
}

function reportedFileOwner(attrs: Record<string, unknown>) {
  return text(attrs, "gen_ai.skill.name") ?? text(attrs, "agentic.skill.name")
}

function isHermesSkillView(attrs: Record<string, unknown>) {
  return attrs["agentic.skill.invocation.source"] === HERMES_RELAY_SKILL_VIEW
}

function hermesSkillLoadNames(span: OTelSpan) {
  const attrs = span.attributes ?? {}
  const name = nativeSkillName(attrs)
  if (
    !name ||
    !isHermesSkillView(attrs) ||
    skillToolOutcome(span, skillReadOutput(attrs)) !== "ok"
  ) {
    return []
  }
  const requestedName = text(attrs, "agentic.skill.requested_name")
  return requestedName && requestedName !== name
    ? [name, requestedName]
    : [name]
}

function producerLinksRead(
  span: OTelSpan,
  call: OTelSpan,
  traceSpans: OTelSpan[],
  sourceCallId: string
) {
  return (
    span.trace_id === call.trace_id &&
    resolveProducerRead(call, sourceCallId, (id) =>
      id === span.span_id
        ? span
        : traceSpans.find(
            (candidate) =>
              candidate.span_id === id && candidate.trace_id === call.trace_id
          )
    ) === span
  )
}

// An oversized sibling can lose its tool attributes and have a display name
// like "execute_tool skill_view". Its name alone cannot rule out a second load.
function unresolvedHermesSibling(item: OTelSpan) {
  if (item.contentUnavailableReason !== "span_payload_limit") return false
  const attrs = item.attributes ?? {}
  const tool = rawToolName(attrs)
  return !tool || tool === "skill_view" || isHermesSkillView(attrs)
}

export function hermesSkillRelationCandidates(
  span: OTelSpan,
  outline: OTelSpan[]
): OTelSpan[] {
  if (!span.parent_span_id || !hermesSkillLoadNames(span).length) return []
  const candidates: OTelSpan[] = []
  for (const item of outline) {
    if (
      item.span_id === span.span_id ||
      item.trace_id !== span.trace_id ||
      item.parent_span_id !== span.parent_span_id
    )
      continue
    if (unresolvedHermesSibling(item)) return []
    if (
      (rawToolName(item.attributes ?? {}) ?? item.name.toLowerCase()) !==
      "skill_view"
    )
      continue
    candidates.push(item)
    if (
      candidates.length >
      HERMES_SKILL_RELATION_BATCH_SIZE * MAX_HERMES_SKILL_RELATION_BATCHES
    )
      return []
  }
  return candidates
}

function linkedEntryRead(
  span: OTelSpan,
  call: OTelSpan,
  name: string,
  traceSpans: OTelSpan[]
) {
  const sourceCallId = producerReadCallId(call.attributes ?? {})
  if (sourceCallId && producerLinksRead(span, call, traceSpans, sourceCallId))
    return true
  const attrs = span.attributes ?? {}
  const owner = reportedFileOwner(attrs)
  const action = attrs["agentic.skill.file.action"]
  const resource = attrs["gen_ai.skill.resource.name"]
  if (
    !isSkillToolSpan(attrs) ||
    (owner && owner !== name) ||
    (action !== undefined && action !== "read") ||
    (resource !== undefined && resource !== "SKILL.md")
  )
    return false
  const inferred = inferredSkillEntry(attrs)
  if (inferred) return inferred.name === name
  if (action === "read" && resource === "SKILL.md" && !nativeSkillName(attrs))
    return true
  if (sourceCallId) return false

  const callAttrs = call.attributes ?? {}
  const loadId = text(callAttrs, "gen_ai.tool.call.id")
  const sourceId = text(attrs, "gen_ai.tool.call.id")
  return (
    isTrue(callAttrs["agentic.tool.derived"]) &&
    Boolean(
      loadId?.startsWith("skill-load-") &&
      (!sourceId || loadId === `skill-load-${sourceId}`)
    ) &&
    SKILL_PATH_READER_TOOLS.has(
      rawToolName(attrs) ?? span.name.toLowerCase()
    ) &&
    argumentValues(attrs).some((payload) =>
      /(?:^|\/)SKILL\.md$/.test(filePathArgument(payload) ?? "")
    )
  )
}

export function resolveSkillSpanDetail(
  span: OTelSpan,
  traceSpans: OTelSpan[] = []
) {
  const attrs = span.attributes ?? {}
  const own = resolveSkillDetailFields(attrs)
  const sourceCallId = text(attrs, "gen_ai.tool.call.id")
  if (sourceCallId && isProducerRead(span, sourceCallId)) {
    const catalogNames = new Set<string>()
    for (const call of linkedSkillSpans(span, traceSpans)) {
      const name = nativeSkillName(call.attributes)
      if (
        name &&
        producerReadCallId(call.attributes ?? {}) === sourceCallId &&
        producerLinksRead(span, call, traceSpans, sourceCallId)
      ) {
        catalogNames.add(name)
      }
    }
    if (catalogNames.size === 1)
      return resolveSkillDetailFields(attrs, [...catalogNames][0])
  }
  if (own) return own
  const names = new Set<string>()
  for (const call of linkedSkillSpans(span, traceSpans)) {
    const name = nativeSkillName(call.attributes)
    if (
      name &&
      !resolveSkillDetailFields(call.attributes ?? {})?.entryReadPath &&
      linkedEntryRead(span, call, name, traceSpans)
    ) {
      names.add(name)
    }
  }
  return names.size === 1
    ? resolveSkillDetailFields(attrs, [...names][0])
    : null
}

/**
 * Prefer a direct span link and a reported or shape-derived path. Hermes
 * reports the file's owning Skill, not a link: expose that read only when
 * there is one matching successful Skill load under the same parent.
 */
export function resolveSkillRelatedSpans(
  span: OTelSpan,
  traceSpans: OTelSpan[]
): SkillRelatedSpans {
  const fields = resolveSkillSpanDetail(span, traceSpans)
  const name = fields?.info.name ?? null
  const isEntryRead = Boolean(fields?.entryReadPath)
  const linked = linkedSkillSpans(span, traceSpans)
  const call =
    isEntryRead && name
      ? (linked.find(
          (candidate) =>
            nativeSkillName(candidate.attributes) === name &&
            !resolveSkillDetailFields(candidate.attributes ?? {})
              ?.entryReadPath &&
            linkedEntryRead(span, candidate, name, traceSpans)
        ) ?? null)
      : null
  const read =
    !isEntryRead && name
      ? (linked.find(
          (candidate) =>
            linkedEntryRead(candidate, span, name, traceSpans) &&
            resolveSkillSpanDetail(candidate, traceSpans)?.info.name === name
        ) ?? null)
      : null
  const files = new Map<string, SkillRelatedFile>()
  const linkedIds = new Set(linked.map((candidate) => candidate.span_id))
  const hermesOwners = new Set(hermesSkillLoadNames(span))
  if (span.parent_span_id && hermesOwners.size) {
    for (const candidate of traceSpans) {
      if (
        candidate.trace_id === span.trace_id &&
        candidate.span_id !== span.span_id &&
        candidate.parent_span_id === span.parent_span_id
      ) {
        if (unresolvedHermesSibling(candidate)) {
          hermesOwners.clear()
          break
        }
        for (const owner of hermesSkillLoadNames(candidate)) {
          hermesOwners.delete(owner)
        }
      }
    }
  }
  for (const candidate of traceSpans) {
    const candidateAttrs = candidate.attributes ?? {}
    const owner = reportedFileOwner(candidateAttrs)
    const hermesOwner =
      owner &&
      hermesOwners.has(owner) &&
      span.parent_span_id &&
      candidate.parent_span_id === span.parent_span_id &&
      isHermesSkillView(candidateAttrs) &&
      candidateAttrs["agentic.skill.file.action"] === "read"
        ? owner
        : null
    if (
      candidate.trace_id !== span.trace_id ||
      candidate.span_id === span.span_id ||
      files.has(candidate.span_id) ||
      candidate === call ||
      (!linkedIds.has(candidate.span_id) &&
        !hermesOwner &&
        !(call && spansLinked(call, candidate)))
    ) {
      continue
    }
    const file = skillFileCandidate(
      candidate,
      hermesOwner ?? name,
      candidate === read
    )
    if (file) files.set(candidate.span_id, file)
  }
  if (isEntryRead) {
    files.set(span.span_id, {
      span,
      path: "SKILL.md",
      action: "read",
      result: resolveSkillReadEvidence(span, call ? name : null).read,
      entry: true,
      current: true,
    })
  }
  const ordered = [...files.values()].sort(
    (first, second) =>
      Number(second.entry) - Number(first.entry) ||
      first.path.localeCompare(second.path)
  )
  return { files: ordered, call, read }
}

function skillFileCandidate(
  candidate: OTelSpan,
  name: string | null,
  linkedRead: boolean
): SkillRelatedFile | null {
  const attrs = candidate.attributes ?? {}
  const owner = reportedFileOwner(attrs)
  if (owner && owner !== name) return null
  // gen_ai.skill.resource.name is already relative to the Skill directory.
  const reportedPath = attrs["gen_ai.skill.resource.name"]
  const reportedAction = attrs["agentic.skill.file.action"]
  const detail = resolveSkillDetailFields(attrs)
  // A shape-derived entry read carries its own path; no report is needed.
  const isEntryRead =
    linkedRead || Boolean(detail?.entryReadPath && detail.info.name === name)
  const path =
    typeof reportedPath === "string"
      ? safeSkillFilePath(reportedPath)
      : isEntryRead
        ? "SKILL.md"
        : null
  if (!path) return null
  const action =
    reportedAction === "read" || reportedAction === "execute"
      ? reportedAction
      : isEntryRead
        ? "read"
        : null
  if (!action) return null
  const entryRead = path === "SKILL.md" && action === "read"
  const evidence = resolveSkillReadEvidence(candidate, entryRead ? name : null)
  return {
    span: candidate,
    path,
    action,
    result: entryRead ? evidence.read : evidence.call,
    entry: path === "SKILL.md",
    current: false,
  }
}

export interface CountedSkillSpans<T> {
  /** Skill spans that carry the usage count, in input order. */
  counted: T[]
  linkedNames: Map<T, string>
  /** Failed reads kept as evidence outside usage metrics. */
  failedReads: T[]
  /** Skill names with a native, non-derived report anywhere in the window. */
  nativeSeen: Set<string>
}

/** Best-effort [start, end] ms interval for the usage merge; the reported
 * tool duration backs the end when no usable end timestamp is present. */
function spanIntervalMs(span: {
  start_time_unix_nano?: string | null
  end_time_unix_nano?: string | null
  attributes?: Record<string, unknown>
}): [number, number] {
  const start = span.start_time_unix_nano
    ? (parseTimestampMs(span.start_time_unix_nano) ?? 0)
    : 0
  let end = span.end_time_unix_nano
    ? (parseTimestampMs(span.end_time_unix_nano) ?? 0)
    : 0
  if (end <= start) {
    const duration = span.attributes
      ? parseNumber(span.attributes, "agentic.tool.duration_ms")
      : null
    end = duration !== null ? start + duration : start
  }
  return [start, Math.max(start, end)]
}

function intervalsOverlap(
  first: [number, number],
  second: [number, number]
): boolean {
  const [aStart, aEnd] = first
  const [bStart, bEnd] = second
  return aStart <= bEnd && bStart <= aEnd
}

function producerReadCallId(attrs: Record<string, unknown>): string | null {
  const callId = text(attrs, "gen_ai.tool.call.id")
  const prefix = "skill-load-"
  return attrs["gen_ai.tool.name"] === "Skill" &&
    attrs["agentic.tool.raw_name"] === "read" &&
    callId?.startsWith(prefix)
    ? callId.slice(prefix.length) || null
    : null
}

function hasSuccessfulOutcome(span: SkillOutcomeSpan) {
  return (
    resolveToolSpanOutcome(
      span,
      span.attributes?.["gen_ai.tool.call.result"] ??
        span.attributes?.["langfuse.observation.output"]
    ) === "ok"
  )
}

function isProducerRead(span: SkillOutcomeSpan, sourceCallId: string) {
  const attrs = span.attributes
  return (
    attrs?.["gen_ai.span.kind"] === "TOOL" &&
    attrs["gen_ai.tool.name"] === "read" &&
    attrs["agentic.tool.type"] === "builtin" &&
    attrs["gen_ai.tool.call.id"] === sourceCallId &&
    hasSuccessfulOutcome(span)
  )
}

type SkillLinkedSpan = SkillOutcomeSpan &
  Partial<Pick<OTelSpan, "trace_id" | "span_id" | "links">>

function skillLinkTargetIds(marker: SkillLinkedSpan): Set<string> {
  const targets = new Set<string>()
  if (!marker.trace_id || !Array.isArray(marker.links)) return targets
  for (const link of marker.links) {
    if (!link || typeof link !== "object") continue
    const value = link as Record<string, unknown>
    const id = value.span_id || value.spanId
    if (
      (value.trace_id || value.traceId) === marker.trace_id &&
      typeof id === "string" &&
      id &&
      id !== marker.span_id
    ) {
      targets.add(id)
    }
  }
  return targets
}

function resolveProducerRead<T extends SkillLinkedSpan>(
  marker: T,
  sourceCallId: string,
  find: (id: string) => T | undefined
): T | null {
  if (
    !isTrue(marker.attributes?.["agentic.tool.derived"]) ||
    !hasSuccessfulOutcome(marker)
  )
    return null
  let read: T | null = null
  for (const id of skillLinkTargetIds(marker)) {
    const candidate = find(id)
    if (!candidate || !isProducerRead(candidate, sourceCallId)) continue
    if (read) return null
    read = candidate
  }
  return read
}

/**
 * Usage merge mirrors the backend scan without modifying either source span.
 */
export function resolveCountedSkillSpans<
  T extends SkillLinkedSpan & {
    start_time_unix_nano?: string | null
    end_time_unix_nano?: string | null
  },
>(spans: T[]): CountedSkillSpans<T> {
  const failedReads: T[] = []
  const derivedIntervals = new Map<string, [number, number][]>()
  const spansByTrace = new Map<string, Map<string, T>>()
  const namedLoads = new Set<T>()
  const recognized = new Map<
    T,
    { name: string; derived: boolean; native: boolean }
  >()
  for (const span of spans) {
    if (span.trace_id && span.span_id) {
      const byId = spansByTrace.get(span.trace_id) ?? new Map<string, T>()
      byId.set(span.span_id, span)
      spansByTrace.set(span.trace_id, byId)
    }
    const attrs = span.attributes
    if (!attrs) continue
    const info = resolveSkillSpanInfo(attrs)
    if (!info?.name) continue
    const usage = resolveSkillUsage(span, info.name)
    if (usage === "failedRead") {
      failedReads.push(span)
      continue
    }
    if (usage === "unconfirmed") continue
    const native = Boolean(nativeSkillName(attrs))
    recognized.set(span, { name: info.name, derived: info.derived, native })
    if (native && otelSkillLoadName(attrs) === info.name) namedLoads.add(span)
  }

  const mergedMarkers = new Set<T>()
  const linkedNames = new Map<T, string>()
  for (const [marker, { name, derived, native }] of recognized) {
    if (
      !native ||
      !derived ||
      namedLoads.has(marker) ||
      !marker.trace_id ||
      !Array.isArray(marker.links)
    )
      continue
    const byId = spansByTrace.get(marker.trace_id)
    const sourceCallId = producerReadCallId(marker.attributes ?? {})
    if (sourceCallId) {
      const read = resolveProducerRead(marker, sourceCallId, (id) =>
        byId?.get(id)
      )
      if (read) {
        mergedMarkers.add(marker)
        linkedNames.set(read, name)
      }
      continue
    }
    const matches = new Set<T>()
    for (const id of skillLinkTargetIds(marker)) {
      const read = byId?.get(id)
      if (!read) continue
      const info = recognized.get(read)
      if (
        info &&
        !info.native &&
        info.name === name &&
        hasSuccessfulOutcome(read)
      )
        matches.add(read)
    }
    if (matches.size === 1) mergedMarkers.add(marker)
  }

  for (const [read, name] of linkedNames) {
    recognized.set(read, { name, derived: true, native: false })
  }
  const ownedEntries = new Set<T>()
  for (const load of namedLoads) {
    if (!load.trace_id) continue
    const byId = spansByTrace.get(load.trace_id)
    const name = recognized.get(load)?.name
    for (const id of skillLinkTargetIds(load)) {
      const entry = byId?.get(id)
      const info = entry && recognized.get(entry)
      if (entry && info && !info.native && info.name === name)
        ownedEntries.add(entry)
    }
  }
  for (const [span, { name, native }] of recognized) {
    if (native) continue
    const byId = span.trace_id && spansByTrace.get(span.trace_id)
    if (byId && namedLoads.size && !ownedEntries.has(span)) {
      for (const id of skillLinkTargetIds(span)) {
        const load = byId.get(id)
        if (
          load &&
          namedLoads.has(load) &&
          recognized.get(load)?.name === name
        ) {
          ownedEntries.add(span)
          break
        }
      }
    }
    if (ownedEntries.has(span)) continue
    const intervals = derivedIntervals.get(name) ?? []
    intervals.push(spanIntervalMs(span))
    derivedIntervals.set(name, intervals)
  }
  const counted: T[] = []
  const nativeSeen = new Set<string>()
  for (const span of spans) {
    const info = recognized.get(span)
    if (!info || mergedMarkers.has(span) || ownedEntries.has(span)) continue
    const { name, derived, native } = info
    if (native) {
      if (!derived) nativeSeen.add(name)
      if (
        !namedLoads.has(span) &&
        !(derived && Array.isArray(span.links) && span.links.length)
      ) {
        const interval = spanIntervalMs(span)
        if (
          (derivedIntervals.get(name) ?? []).some((readInterval) =>
            intervalsOverlap(interval, readInterval)
          )
        )
          continue
      }
    }
    counted.push(span)
  }
  return { counted, linkedNames, failedReads, nativeSeen }
}

export interface SkillMarkdownParts {
  /** Parsed `key: value` pairs from the YAML frontmatter block. */
  meta: Array<{ key: string; value: string }>
  /** Markdown body after the frontmatter block. */
  body: string
}

/** Splits the `---` frontmatter block into simple key/value pairs and the
 * Markdown body. Block scalars (`>` folded, `|` literal) collect their
 * more-indented lines; other nested YAML structures are skipped; a doc
 * without frontmatter yields an empty meta list. */
export function splitSkillFrontmatter(content: string): SkillMarkdownParts {
  const trimmed = content.trimStart()
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(trimmed)
  if (!match) return { meta: [], body: trimmed }
  const meta: SkillMarkdownParts["meta"] = []
  const lines = match[1].split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[index])
    if (!pair) continue
    const value = pair[2].trim()
    // A bare `>`/`|` indicator carries the value in the following
    // more-indented lines; join them so the card shows the real text.
    const block = /^([>|])[+-]?$/.exec(value)
    if (block) {
      const indent = lines[index].length - lines[index].trimStart().length
      const collected: string[] = []
      let step = index + 1
      while (step < lines.length) {
        const line = lines[step]
        const lineIndent = line.length - line.trimStart().length
        if (line.trim() && lineIndent <= indent) break
        collected.push(line.trim())
        step += 1
      }
      index = step - 1
      meta.push({
        key: pair[1],
        value:
          block[1] === "|"
            ? collected.join("\n").trimEnd()
            : collected.filter(Boolean).join(" ").trimEnd(),
      })
      continue
    }
    meta.push({
      key: pair[1],
      value: /^"[\s\S]*"$|^'[\s\S]*'$/.test(value) ? value.slice(1, -1) : value,
    })
  }
  return { meta, body: trimmed.slice(match[0].length).trimStart() }
}

/** Drops a leading `# <name>` heading that merely repeats the skill name the
 * drawer already surfaces in its title and the metadata card. */
export function stripRepeatedTitleHeading(body: string, name: string): string {
  const target = name.trim().toLowerCase()
  if (!target) return body
  const match = /^#[ \t]+([^\r\n]*)(?:\r?\n|$)/.exec(body)
  if (!match || match[1].trim().toLowerCase() !== target) return body
  return body.slice(match[0].length).trimStart()
}

/** Only complete counters establish the source split; recentCalls is bounded. */
export function skillProvenanceCounts(value: {
  calls: number
  derived?: boolean
  provenance?: { inferred: number; reported: number }
}): { inferred: number; reported: number } | null {
  const counts = value.provenance
  if (
    counts &&
    Number.isInteger(counts.inferred) &&
    counts.inferred >= 0 &&
    Number.isInteger(counts.reported) &&
    counts.reported >= 0 &&
    counts.inferred + counts.reported === value.calls
  )
    return counts
  // The legacy all-derived flag is proof for this case only. False can mean mixed.
  return value.derived === true ? { inferred: value.calls, reported: 0 } : null
}

/** Preserve list/detail context while discarding an instance filter from another product. */
export function skillTraceHref(
  search: string,
  call: {
    traceId: string
    spanId: string
    agentProduct?: string
    sourceSystem?: string
  },
  currentProduct?: string
): string {
  const current = new URLSearchParams(search)
  const next = new URLSearchParams()
  for (const key of [
    "spaceId",
    "range",
    "from",
    "to",
    "trace_from",
    "trace_to",
  ]) {
    const value = current.get(key)
    if (value) next.set(key, value)
  }
  const product =
    call.agentProduct || currentProduct || current.get("agent") || ""
  if (product) next.set("agent", product)
  const originalProduct = currentProduct || current.get("agent")
  if (originalProduct === product && current.has("agent_uuid"))
    next.set("agent_uuid", current.get("agent_uuid")!)
  const source =
    call.sourceSystem || current.get("source_system") || current.get("source")
  if (source) next.set("source_system", source)
  if (current.get("from") && current.get("to")) {
    next.set("trace_from", current.get("from")!)
    next.set("trace_to", current.get("to")!)
  } else if (current.get("traceId") !== call.traceId) {
    next.delete("trace_from")
    next.delete("trace_to")
  }
  next.set("traceId", call.traceId)
  next.set("focus_span", call.spanId)
  return `/trace?${next.toString()}`
}

export function skillQueryErrorCode(error: unknown): number | null {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "number"
  )
    return error.code
  return null
}
