import {
  collectTraceUserInput,
  resolveReportedInputKind,
} from "../traces/shared/traceUserInput.ts"
import { traceRecordedTextPart } from "../traces/shared/traceCodeTextParts.ts"
import type { OTelSpan } from "./types"

export interface ContentMessage {
  index: number
  value: unknown
}
export interface ContentField {
  key: string
  value: unknown
}
export interface RecordedChange {
  path: string
  diff?: string
  before?: string
  after?: string
}
export type SpanContentModel =
  | {
      kind: "conversation"
      user: (ContentMessage & { content: unknown }) | null
      inputHistory: ContentMessage[]
      latestOutput: ContentMessage | null
      outputHistory: ContentMessage[]
    }
  | {
      kind: "tool"
      input: unknown
      output: unknown
      fields: ContentField[]
      resultFields: ContentField[]
      otherArguments: ContentField[]
      otherResults: ContentField[]
      outcome: "error" | "ok" | "unknown"
      changes: RecordedChange[]
    }

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Decode transport envelopes only; nested message text and argument values stay intact. */
function decode(value: unknown): unknown {
  let decoded = value
  for (let depth = 0; depth < 2 && typeof decoded === "string"; depth++) {
    try {
      decoded = JSON.parse(decoded)
    } catch {
      break
    }
  }
  return decoded
}

/** Relay's reported Pydantic ToolMessage is a known transport DTO, not an arbitrary data object. */
function relayToolMessageData(value: unknown): Record<string, unknown> | null {
  if (!record(value)) return null
  if (
    value.__nv_pydantic__ === "langchain_core.messages.tool.ToolMessage" &&
    record(value.data)
  )
    return value.data
  if (
    value.lc === 1 &&
    value.type === "constructor" &&
    Array.isArray(value.id) &&
    value.id.join(".") === "langchain_core.messages.ToolMessage" &&
    record(value.kwargs)
  )
    return value.kwargs
  return null
}

function sequence(value: unknown, depth = 0): unknown[] | null {
  if (depth > 3) return null
  const parsed = decode(value)
  if (Array.isArray(parsed)) {
    return parsed.length === 1 && Array.isArray(parsed[0]) ? parsed[0] : parsed
  }
  if (!record(parsed)) return null
  if (Object.hasOwn(parsed, "messages"))
    return sequence(parsed.messages, depth + 1)
  if (
    Object.hasOwn(parsed, "role") ||
    Object.hasOwn(parsed, "type") ||
    messageRole(parsed) !== null
  )
    return [parsed]
  return null
}

function fields(value: unknown, keys: string[]): ContentField[] {
  if (!record(value)) return []
  return keys.flatMap((key) =>
    Object.hasOwn(value, key) ? [{ key, value: value[key] }] : []
  )
}

/** Remove only fields that were successfully projected; custom metadata stays inspectable. */
function changes(input: unknown): {
  changes: RecordedChange[]
  remaining: unknown
} {
  if (!record(input)) return { changes: [], remaining: input }
  let remaining = { ...input }
  const projected: RecordedChange[] = []
  const extract = (path: string, source: Record<string, unknown>) => {
    const rest = { ...source }
    const change: RecordedChange = { path }
    const pair = [
      ["old_text", "new_text"],
      ["before", "after"],
    ].find(
      ([before, after]) =>
        typeof source[before] === "string" && typeof source[after] === "string"
    )
    if (pair) {
      change.before = source[pair[0]] as string
      change.after = source[pair[1]] as string
      delete rest[pair[0]]
      delete rest[pair[1]]
    }
    if (typeof source.unified_diff === "string") {
      change.diff = source.unified_diff
      delete rest.unified_diff
    }
    if (!pair && change.diff === undefined) return null
    projected.push(change)
    return rest
  }
  const pathKey =
    typeof input.path === "string"
      ? "path"
      : typeof input.file_path === "string"
        ? "file_path"
        : null
  if (pathKey) {
    const rest = extract(input[pathKey] as string, input)
    if (rest) {
      delete rest[pathKey]
      remaining = rest
    }
  }
  if (record(input.changes)) {
    const rest = { ...input.changes }
    for (const [path, change] of Object.entries(input.changes)) {
      const unused = record(change) ? extract(path, change) : null
      if (unused === null) continue
      if (Object.keys(unused).length) rest[path] = unused
      else delete rest[path]
    }
    if (Object.keys(rest).length) remaining.changes = rest
    else delete remaining.changes
  }
  return { changes: projected, remaining }
}

/** Only explicit structured outcome fields are evidence; output text is not. */
function structuredToolOutcome(
  result: unknown,
  requireExitForSuccess: boolean
): "error" | "ok" | "unknown" {
  const exitCode = record(result) ? result.exit_code : undefined
  const failed =
    record(result) &&
    ((typeof result.error === "string" && result.error.length > 0) ||
      record(result.error) ||
      result.is_error === true ||
      result.isError === true ||
      result.status === "failed" ||
      result.status === "error" ||
      (typeof exitCode === "number" &&
        Number.isFinite(exitCode) &&
        exitCode !== 0))
  const succeeded =
    record(result) &&
    (exitCode === 0 ||
      (!requireExitForSuccess &&
        (result.status === "completed" || result.status === "success")))
  return failed ? "error" : succeeded ? "ok" : "unknown"
}

/**
 * Harnesses that render a tool result as one tool-role text message append the
 * process exit status as the last line, and prefix a failed MCP call with an
 * "Error: Error executing tool <name>:" wrapper. Both are transport text, so
 * only the closing line and the opening prefix are inspected.
 */
const TOOL_MESSAGE_EXIT = /(?:^|\r?\n)\[exit code: (-?[0-9]{1,20})\]$/
const TOOL_TRANSPORT_ERROR =
  /^Error: Error (?:calling|executing) tool (?:'[^'\n]+'|[\w.-]+):/
const CODEX_EXEC_FAILED = /^exec_command failed:/
const MCP_TOOL_ERROR =
  /^(?:Error:\s*)?Error (?:calling|executing) tool (?:'[^'\n]+'|[\w.-]+):/
const WALL_TIME_OUTPUT_HEADER =
  /^Wall time: [0-9]+(?:\.[0-9]+)?[ \t]+(?:seconds?|s)\r?\nOutput:[ \t]*(?:\r?\n)?/
const SCRIPT_OUTPUT_HEADER =
  /^Script completed\r?\nWall time:?[ \t]+[0-9]+(?:\.[0-9]+)?[ \t]+(?:seconds?|s)\r?\nOutput:[ \t]*(?:\r?\n)?/

function toolMessageText(result: unknown): string | null {
  if (!Array.isArray(result) || result.length !== 1) return null
  const message = result[0]
  if (!record(message) || message.role !== "tool") return null
  const parts = message.parts
  if (
    !Array.isArray(parts) ||
    parts.length !== 1 ||
    !record(parts[0]) ||
    parts[0].type !== "text"
  )
    return null
  return typeof parts[0].content === "string" ? parts[0].content : null
}

function transportTextOutcome(text: string): "error" | "ok" | "unknown" {
  if (TOOL_TRANSPORT_ERROR.test(text) || CODEX_EXEC_FAILED.test(text))
    return "error"
  const match = TOOL_MESSAGE_EXIT.exec(text)
  return match ? (Number(match[1]) ? "error" : "ok") : "unknown"
}

function transportArrayText(value: unknown): string | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) return null
  const texts: string[] = []
  for (const block of value) {
    if (
      !record(block) ||
      (block.type !== "text" && block.type !== "output_text")
    )
      return null
    const content =
      typeof block.content === "string" ? block.content : block.text
    if (typeof content !== "string") return null
    texts.push(content)
  }
  if (texts.length === 2) {
    if (
      !WALL_TIME_OUTPUT_HEADER.test(texts[0]) &&
      !SCRIPT_OUTPUT_HEADER.test(texts[0])
    )
      return null
    return texts[1]
  }
  const text = texts[0]
  for (const header of [WALL_TIME_OUTPUT_HEADER, SCRIPT_OUTPUT_HEADER]) {
    const match = header.exec(text)
    if (match) return text.slice(match[0].length)
  }
  return text
}

// Codex exec puts command metadata in the second block. Never interpret
// arbitrary stdout or a JSON fragment inside the command's output as status.
function codexExecOutcome(
  blocks: unknown,
  text: string | null
): "error" | "ok" | "unknown" {
  if (text === null || !Array.isArray(blocks) || blocks.length !== 2)
    return "unknown"
  const header = blocks[0].content ?? blocks[0].text
  if (
    typeof header !== "string" ||
    SCRIPT_OUTPUT_HEADER.exec(header)?.[0] !== header
  )
    return "unknown"

  let command: unknown
  try {
    command = JSON.parse(text)
  } catch {
    return "unknown"
  }
  if (
    !record(command) ||
    typeof command.chunk_id !== "string" ||
    !command.chunk_id ||
    !Number.isFinite(command.wall_time_seconds) ||
    !Number.isSafeInteger(command.exit_code) ||
    typeof command.output !== "string"
  )
    return "unknown"
  return structuredToolOutcome(command, true)
}

export function resolveToolOutcome(
  output: unknown,
  requireExitForSuccess = false
): "error" | "ok" | "unknown" {
  const result = decode(output)
  const wrappedText = transportArrayText(result)
  const transportFailure =
    (typeof result === "string" && CODEX_EXEC_FAILED.test(result)) ||
    (wrappedText !== null &&
      (CODEX_EXEC_FAILED.test(wrappedText) ||
        MCP_TOOL_ERROR.test(wrappedText)))
  const direct = structuredToolOutcome(result, requireExitForSuccess)
  const message = structuredToolOutcome(
    relayToolMessageData(result),
    requireExitForSuccess
  )
  const transportText = toolMessageText(result)
  const transport =
    transportText === null ? "unknown" : transportTextOutcome(transportText)
  const outcomes = [
    direct,
    message,
    transport,
    codexExecOutcome(result, wrappedText),
    transportFailure ? "error" : "unknown",
  ]
  return outcomes.includes("error")
    ? "error"
    : outcomes.includes("ok")
      ? "ok"
      : "unknown"
}

export function resolveSdkToolMessageOutcome(
  attrs: Record<string, unknown>,
  requireExitForSuccess = false
): "error" | "ok" | "unknown" {
  const outcomes = ["langfuse.observation.output", "output.value"].map(
    (key) => {
      const raw = decode(attrs[key])
      const legacy =
        record(raw) &&
        raw.type === "tool" &&
        record(raw.data) &&
        Object.hasOwn(raw.data, "content")
          ? raw.data
          : null
      return structuredToolOutcome(
        relayToolMessageData(raw) ?? legacy,
        requireExitForSuccess
      )
    }
  )
  return outcomes.includes("error")
    ? "error"
    : outcomes.includes("ok")
      ? "ok"
      : "unknown"
}

function completedFileRead(attrs: Record<string, unknown>, output: unknown) {
  if (
    !["read", "read_file", "readfile"].includes(
      String(attrs["gen_ai.tool.name"])
    )
  )
    return false
  const result = decode(output)
  if (
    !Array.isArray(result) ||
    result.length !== 1 ||
    result[0]?.role !== "tool"
  )
    return false
  const parts = result[0].parts
  if (!Array.isArray(parts) || parts.length !== 1 || parts[0]?.type !== "text")
    return false
  const content = parts[0].content
  if (typeof content !== "string") return false
  const receipt =
    /^<path>([^<>\r\n]+)<\/path>\r?\n<type>file<\/type>\r?\n<content>\r?\n[\s\S]+<\/content>$/.exec(
      content
    )
  const args = decode(attrs["gen_ai.tool.call.arguments"])
  if (!receipt || !record(args)) return false
  const path = args.file_path || args.filePath || args.path
  return (
    typeof path === "string" &&
    (receipt[1] === path ||
      (path.startsWith("/var/") && receipt[1] === "/private" + path))
  )
}

/** A missing error is not evidence of success; preserve explicit failures. */
export function resolveToolSpanOutcome(
  span: Pick<OTelSpan, "attributes" | "status">,
  output: unknown,
  requireExitForSuccess = false
): "error" | "ok" | "unknown" {
  const code = String(span.status?.code ?? "").toUpperCase()
  const reported = span.attributes?.["pilot.tool.outcome"]
  if (
    ["2", "ERROR", "STATUS_CODE_ERROR"].includes(code) ||
    span.attributes?.["langfuse.observation.level"] === "ERROR" ||
    reported === "error"
  )
    return "error"
  if (reported === "blocked" || reported === "cancelled") return "unknown"
  const reportedExit = span.attributes?.["code.tool.exit_code"]
  const exitCode =
    typeof reportedExit === "string" &&
    /^-?[0-9]{1,20}$(?![\s\S])/.test(reportedExit)
      ? Number(reportedExit)
      : reportedExit
  const outcome = resolveToolOutcome(output, requireExitForSuccess)
  if (
    outcome === "error" ||
    (typeof exitCode === "number" &&
      Number.isInteger(exitCode) &&
      exitCode !== 0)
  )
    return "error"
  if (reported === "ok") return "ok"
  return exitCode === 0 ||
    outcome === "ok" ||
    (!requireExitForSuccess &&
      (["1", "OK", "STATUS_CODE_OK"].includes(code) ||
        completedFileRead(span.attributes ?? {}, output)))
    ? "ok"
    : "unknown"
}

/** Compare decoded transport values, without rewriting source strings. */
export function sameContentValue(first: unknown, second: unknown): boolean {
  if (first === second) return true
  const a = decode(first)
  const b = decode(second)
  return a === b || JSON.stringify(a) === JSON.stringify(b)
}

/** Source-based excerpts only. The caller retains original IO and specialized cards. */
export function resolveSpanContent(
  span: OTelSpan,
  input: unknown,
  output: unknown,
  options: { tool?: boolean } = {}
): SpanContentModel | null {
  const attrs = span.attributes ?? {}
  const isTool = options.tool || resolveReportedInputKind(attrs) === "TOOL"
  if (isTool) {
    if (input === undefined && output === undefined) return null
    const args = decode(input)
    const receivedResult = decode(output)
    const messageData = relayToolMessageData(receivedResult)
    const result = messageData ?? receivedResult
    const projection = changes(args)
    const argumentFields = fields(projection.remaining, [
      "command",
      "cmd",
      "path",
      "file_path",
      "query",
      "pattern",
      "url",
      "offset",
      "limit",
      "description",
    ])
    const resultFields = fields(result, [
      "error",
      "exit_code",
      "status",
      "stderr",
      "stdout",
      "path",
      "offset",
      "limit",
      "total_lines",
      "content",
    ])
    const remaining = (value: unknown, selected: ContentField[]) =>
      record(value)
        ? Object.entries(value)
            .filter(([key]) => !selected.some((field) => field.key === key))
            .map(([key, value]) => ({ key, value }))
        : []
    return {
      kind: "tool",
      input,
      output,
      fields: argumentFields,
      resultFields,
      otherArguments: remaining(projection.remaining, argumentFields),
      otherResults: [
        ...remaining(result, resultFields),
        ...(messageData
          ? remaining(receivedResult, [{ key: "data", value: messageData }])
          : []),
      ],
      outcome: resolveToolOutcome(output),
      changes: projection.changes,
    }
  }
  const source = collectTraceUserInput([
    { id: span.span_id, name: span.name, attributes: attrs, resource: span.resource, input },
  ])[0]
  const user = source?.messages.at(-1)
  const inputs = sequence(input) ?? []
  // A derived message array can differ from its original source. Only attach
  // indices/history when the displayed payload itself carries the same user.
  const displayed = collectTraceUserInput([
    { id: span.span_id, name: span.name, resource: span.resource, input },
  ])[0]?.messages.at(-1)
  if (
    user &&
    (!displayed ||
      !Object.hasOwn(inputs, user.index) ||
      displayed.index !== user.index ||
      JSON.stringify(displayed.content) !== JSON.stringify(user.content))
  )
    return null
  const candidateOutputs = sequence(output)
  const outputs =
    candidateOutputs && isOutputMessageSequence(candidateOutputs)
      ? candidateOutputs
      : null
  if (!user && !outputs?.length) return null
  const latest = outputs?.at(-1)
  return {
    kind: "conversation",
    user: user
      ? {
          index: user.index,
          content: user.content,
          value: inputs[user.index],
        }
      : null,
    inputHistory: user
      ? inputs.flatMap((value, index) =>
          index === user.index ? [] : [{ index, value }]
        )
      : [],
    latestOutput: outputs?.length
      ? { index: outputs.length - 1, value: latest }
      : output !== undefined
        ? { index: 0, value: output }
        : null,
    outputHistory:
      outputs?.slice(0, -1).map((value, index) => ({ index, value })) ?? [],
  }
}

export function contentPreview(
  value: unknown,
  limit = 360
): { text: string; truncated: boolean } {
  const text =
    typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "")
  return { text: text.slice(0, limit), truncated: text.length > limit }
}

function messageBody(value: Record<string, unknown>) {
  return record(value.kwargs)
    ? value.kwargs
    : record(value.data)
      ? value.data
      : value
}

function emptyMessageContent(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === "" ||
    (Array.isArray(value) && value.length === 0)
  )
}

function hasMessageParts(value: unknown): boolean {
  return (
    value !== undefined &&
    value !== null &&
    value !== "" &&
    (!Array.isArray(value) || value.length > 0)
  )
}

/** Extract presentation content while leaving the full message available on expansion. */
export function messageContent(
  value: unknown,
  { includeToolCalls = true }: { includeToolCalls?: boolean } = {}
): unknown {
  if (!record(value)) return value
  const message = messageBody(value)
  const hasContent = Object.hasOwn(message, "content")
  const content = !hasContent
    ? message.parts
    : emptyMessageContent(message.content) && hasMessageParts(message.parts)
      ? message.parts
      : message.content
  const calls =
    message.tool_calls ??
    (record(message.additional_kwargs)
      ? message.additional_kwargs.tool_calls
      : undefined)
  if (includeToolCalls && calls !== undefined)
    return { content, tool_calls: calls }
  return content === undefined ? value : content
}

function recordedText(value: unknown): string | null {
  if (typeof value === "string") return value
  const parts = record(value) ? [value] : Array.isArray(value) ? value : null
  if (!parts?.length) return null
  const text: string[] = []
  for (const part of parts) {
    if (typeof part === "string") {
      text.push(part)
      continue
    }
    if (!record(part)) continue
    const kind = part.type
    if (
      kind !== undefined &&
      kind !== null &&
      !["text", "input_text", "output_text"].includes(String(kind))
    )
      continue
    const body =
      typeof part.text === "string"
        ? part.text
        : typeof part.content === "string"
          ? part.content
          : null
    if (body !== null) text.push(body)
  }
  return text.length ? text.join("\n") : null
}

/** Normalize supported message text with the same content used for presentation. */
export function messageText(value: unknown): string | null {
  return recordedText(messageContent(value, { includeToolCalls: false }))
}

const LANGCHAIN_MESSAGE_ROLES = new Set([
  "human",
  "chat",
  "ai",
  "tool",
  "function",
  "system",
  "developer",
  "user",
  "assistant",
])

function isEligibleMessageRecord(value: unknown): boolean {
  if (!record(value)) return false
  const message = messageBody(value)
  const type = message.type ?? value.type
  if (type === undefined || type === null || type === "message") return true
  return (
    typeof type === "string" &&
    LANGCHAIN_MESSAGE_ROLES.has(type.trim().toLowerCase())
  )
}

function isOutputMessageSequence(value: readonly unknown[]): boolean {
  return (
    isRecordedMessageSequence(value) ||
    value.some(
      (item) =>
        record(item) &&
        isEligibleMessageRecord(item) &&
        replyMessageRole(item) !== null &&
        (messageContent(item) !== item ||
          typeof messageBody(item).reasoning_content === "string")
    )
  )
}

/** Locate the recorded assistant message that supplied a canonical trace output. */
export function findAssistantOutputMessage(
  messages: readonly ContentMessage[],
  output: unknown
): ContentMessage | undefined {
  if (typeof output !== "string") return undefined
  for (let position = messages.length - 1; position >= 0; position--) {
    const message = messages[position]
    if (
      isEligibleMessageRecord(message.value) &&
      replyMessageRole(message.value) === "assistant" &&
      messageText(message.value) === output
    )
      return message
  }
  return undefined
}

const PROTOCOL_ROLES = new Set([
  "system",
  "developer",
  "user",
  "assistant",
  "tool",
])

function normalizeMessageRole(role: string): string {
  const normalized = role.trim().toLowerCase()
  return PROTOCOL_ROLES.has(normalized) ? normalized : role
}

/** Known protocol roles share the existing message labels; custom roles stay raw. */
function recordedMessageRole(
  value: unknown,
  includeNestedRole: boolean
): string | null {
  if (!record(value)) return null
  const message = messageBody(value)
  const reportedRole =
    typeof value.role === "string"
      ? value.role
      : includeNestedRole && typeof message.role === "string"
        ? message.role
        : null
  if (reportedRole !== null) return normalizeMessageRole(reportedRole)
  let type = message.type ?? value.type
  if (
    type === "constructor" &&
    value.lc === 1 &&
    Array.isArray(value.id) &&
    ["langchain", "langchain_core"].includes(String(value.id[0])) &&
    value.id.includes("messages")
  )
    type = value.id.at(-1)
  const roles: Record<string, string> = {
    human: "user",
    humanmessage: "user",
    ai: "assistant",
    aimessage: "assistant",
    system: "system",
    systemmessage: "system",
    tool: "tool",
    toolmessage: "tool",
  }
  const normalizedType =
    typeof type === "string" ? type.trim().toLowerCase() : ""
  return normalizedType ? (roles[normalizedType] ?? null) : null
}

export function messageRole(value: unknown): string | null {
  return recordedMessageRole(value, false)
}

function replyMessageRole(value: unknown): string | null {
  return recordedMessageRole(value, true)
}

export function isRecordedMessageSequence(value: readonly unknown[]): boolean {
  return (
    value.length > 0 &&
    value.every(
      (item) =>
        record(item) &&
        messageRole(item) !== null &&
        (messageContent(item) !== item ||
          typeof messageBody(item).reasoning_content === "string")
    )
  )
}

/** Typed message and content blocks retain their specialized rendering. */
export function isStructuredTraceValue(value: unknown): boolean {
  if (!record(value) && !Array.isArray(value)) return false
  if (!Array.isArray(value)) return true
  if (isRecordedMessageSequence(value)) return false
  const typedContent =
    value.every((item) => record(item) && typeof item.type === "string") &&
    value.some((item) => traceRecordedTextPart(item) !== null)
  return !typedContent
}
