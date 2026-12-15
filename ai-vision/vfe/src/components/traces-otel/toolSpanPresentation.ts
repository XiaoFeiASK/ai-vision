import { resolvePowerContextSpan } from "@/labs/memory/powerContextSpans"
import { resolveSpanKind } from "./spanKind"
import type { OTelSpan } from "./types"

const GENERIC_TOOL_TITLES = new Set(["execute_tool", "tool"])

/** A tool name is evidence only on a declared tool call, not a wrapper or decision. */
export function reportedToolName(span: OTelSpan): string | null {
  const attrs = span.attributes ?? {}
  const value = attrs["gen_ai.tool.name"]
  if (typeof value !== "string" || !value.trim()) return null
  const kind = resolveSpanKind(span)
  if (kind !== "tool" && kind !== "mcp" && kind !== "skill") return null
  const text = (key: string) =>
    typeof attrs[key] === "string" ? attrs[key].trim().toLowerCase() : ""
  const operation = text("gen_ai.operation.name")
  if (operation) {
    if (operation !== "execute_tool" && operation !== "tool") return null
  } else {
    const declaredKind =
      text("gen_ai.span.kind") || text("langfuse.observation.type")
    if (declaredKind !== "tool" && declaredKind !== "mcp") return null
  }
  return value.trim()
}

export interface ToolSpanTitleFallback {
  displayName: string
  originalName: string
}

/**
 * Add the reported tool name only when a plain tool call still uses a generic
 * operation title. Model, MCP, Skill, memory and decision labels keep their
 * existing precedence.
 */
export function getToolSpanTitleFallback(
  span: OTelSpan
): ToolSpanTitleFallback | null {
  if (resolveSpanKind(span) !== "tool" || resolvePowerContextSpan(span)) {
    return null
  }
  const title = typeof span.name === "string" ? span.name.trim() : ""
  if (!GENERIC_TOOL_TITLES.has(title.toLowerCase())) return null
  const toolName = reportedToolName(span)
  if (!toolName) return null
  return {
    displayName: `${title} ${toolName}`,
    originalName: span.name,
  }
}
