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

export interface ToolSpanTreeLabel {
  displayName: string
  toolName: string
  originalName: string
}

function toolSpanParts(span: OTelSpan): {
  title: string
  toolName: string
  originalName: string
} | null {
  if (resolveSpanKind(span) !== "tool" || resolvePowerContextSpan(span)) {
    return null
  }
  const originalName = typeof span.name === "string" ? span.name : ""
  const title = originalName.trim()
  if (!GENERIC_TOOL_TITLES.has(title.toLowerCase())) return null
  const toolName = reportedToolName(span)
  if (!toolName) return null
  return { title, toolName, originalName }
}

/**
 * Add the reported tool name only when a plain tool call still uses a generic
 * operation title. Model, MCP, Skill, memory and decision labels keep their
 * existing precedence.
 */
export function getToolSpanTitleFallback(
  span: OTelSpan
): ToolSpanTitleFallback | null {
  const parts = toolSpanParts(span)
  if (!parts) return null
  return {
    displayName: `${parts.title} ${parts.toolName}`,
    originalName: parts.originalName,
  }
}

/**
 * Keep the generic operation title on the call tree's primary row so error and
 * duration evidence stay beside it, and expose the reported tool name as the
 * shared metadata label.
 */
export function getToolSpanTreeLabel(span: OTelSpan): ToolSpanTreeLabel | null {
  const parts = toolSpanParts(span)
  if (!parts) return null
  return {
    displayName: parts.title,
    toolName: parts.toolName,
    originalName: parts.originalName,
  }
}
