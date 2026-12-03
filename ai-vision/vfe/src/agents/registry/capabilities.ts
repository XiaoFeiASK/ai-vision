/**
 * Agent capabilities — resolves feature flags from backend AgentType data.
 *
 * Reads `AgentType.capabilities` (a JSON dict populated in the backend
 * `AgentTypeConfig` model) and provides typed, defaulted access.
 * Older catalog entries may omit capabilities. Keep registered views
 * available while respecting runtimes with trace-only support.
 */

import type { AgentType } from "@/contexts/AgentContext"

export interface AgentCapabilities {
  supportsDashboard: boolean
  supportsTrace: boolean
  traceDisabledTip?: string
}

/**
 * A service identity is an OTLP credential for a shared service (for example
 * a memory server), not an Agent runtime that produces turns. It is shown in
 * the selector so its data can be viewed, but it is grouped separately from
 * Agent products in the market and fleet views.
 */
export function isServiceIdentity(
  capabilities: Record<string, unknown> | null | undefined,
): boolean {
  return capabilities?.service_identity === true
}

export function supportsAgentDashboard(
  agentProduct: string,
  caps?: Record<string, unknown> | null,
) {
  // Older MiniMax catalog entries predate the explicit trace-only capability.
  return typeof caps?.supports_dashboard === "boolean"
    ? caps.supports_dashboard
    : agentProduct !== "MiniMaxCode"
}

export function resolveCapabilities(
  agentProduct: string,
  agentTypes: AgentType[],
): AgentCapabilities {
  const agentType = agentTypes.find(
    (t) => t.agent_product === agentProduct || t.agent_name === agentProduct,
  )
  const caps = (agentType?.capabilities ?? {}) as Record<string, unknown>
  return {
    supportsDashboard: supportsAgentDashboard(agentProduct, caps),
    supportsTrace: caps.supports_trace !== false,
    traceDisabledTip: typeof caps.trace_disabled_tip === "string"
      ? caps.trace_disabled_tip
      : undefined,
  }
}
