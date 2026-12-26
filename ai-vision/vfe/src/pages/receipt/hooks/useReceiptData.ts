/**
 * Receipt data hook.
 *
 * Runs one dashboard.summary query per selected agent (in parallel through
 * the V2 query adapter), normalizes both Claude-family and Codex-family
 * payloads, and exposes aggregated totals plus per-agent shares.
 *
 * Time range and refresh ticks come straight from TimeFilterContext, so the
 * receipt re-fetches in lock-step with the global toolbar.
 */

import { startTransition, useEffect, useMemo, useRef, useState } from "react"

import { measurementNumber } from "@/components/bizcharts/helpers/measurements"
import { useSpace } from "@/contexts/SpaceContext"
import type { Agent } from "@/contexts/AgentContext"
import { useTimeFilter } from "@/contexts/TimeFilterContext"
import {
  clearResultCache,
  executeSectionQuery,
} from "@/agents/lib/dashboardQueryAdapter"
import type { QueryTimeRange, DashboardScope } from "@/agents/types"
import { getPresetTimeWindow } from "@/lib/timeFilter"
import { resolveAgentDisplayName } from "@/agents/lib/agent-display"
import { dashboardSummaryQuery as claudeSummaryQuery } from "@/agents/dashboards/claudecode/queries/summaryQueries"
import { dashboardSummaryQuery as codexSummaryQuery } from "@/agents/dashboards/codex/queries/summaryQueries"

import {
  aggregateTotals,
  getReceiptFamily,
  isReceiptRuntime,
  normalizeRow,
  withShares,
  type AgentShareRow,
  type NormalizedAgentRow,
  type ReceiptRuntimeFamily,
  type ReceiptTotals,
} from "../utils/normalize"

const EMPTY_TOTALS: ReceiptTotals = {
  nativeInput: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  totalTokens: 0,
  hitRate: 0,
}

const SUMMARY_BY_FAMILY: Record<ReceiptRuntimeFamily, { queryKey: string }> = {
  claude: claudeSummaryQuery,
  codex: codexSummaryQuery,
}

export interface ReceiptAgentDescriptor {
  agentProduct: string
  agentLabel: string
  family: ReceiptRuntimeFamily
}

export interface UseReceiptDataInput {
  /** Agents the user has selected (filtered to supported runtimes by the caller). */
  selectedAgents: ReceiptAgentDescriptor[]
  /** Retry all selected Agents with the same absolute bounds. */
  retryTick?: number
}

interface FailedAgent extends ReceiptAgentDescriptor {
  error: string
  retrying: boolean
}

type AgentResult =
  | { row: NormalizedAgentRow }
  | { unreported: ReceiptAgentDescriptor }
  | { failure: FailedAgent }

export interface UseReceiptDataReturn {
  unreportedAgents: ReceiptAgentDescriptor[]
  failedAgents: FailedAgent[]
  retryAgent: (product: string) => void
  rows: NormalizedAgentRow[]
  shares: AgentShareRow[]
  totals: ReceiptTotals
  loading: boolean
  errors: Record<string, string>
  spaceId: string
  timeRange: QueryTimeRange
  scope: DashboardScope
}

function buildQueryTimeRange(input: {
  isCustom: boolean
  fromTimestamp: string
  toTimestamp: string
  timeRange: string
}): QueryTimeRange {
  if (input.isCustom) {
    return {
      type: "absolute",
      from: new Date(input.fromTimestamp).getTime(),
      to: new Date(input.toTimestamp).getTime(),
    }
  }
  const window = getPresetTimeWindow(input.timeRange)
  return {
    type: "absolute",
    from: new Date(window.from).getTime(),
    to: new Date(window.to).getTime(),
  }
}

function timeRangeKey(range: QueryTimeRange): string {
  return range.type === "absolute" ? `${range.from}-${range.to}` : range.range
}

/**
 * Build receipt descriptors from the AgentContext: keep only agents whose
 * runtime is supported (claudecode / codex) and dedupe by agent_product so
 * the same backend product is never queried twice.
 */
export function buildReceiptAgents(
  agents: Agent[],
  agentTypes: {
    agent_product?: string
    agent_name?: string
    runtime_type?: string
    display_name?: string | null
  }[]
): ReceiptAgentDescriptor[] {
  const seen = new Set<string>()
  const result: ReceiptAgentDescriptor[] = []
  for (const agent of agents) {
    const runtimeType = agent.runtime_type
    if (!isReceiptRuntime(runtimeType)) continue

    const product = agent.agent_product || agent.agent_name
    if (!product || seen.has(product)) continue
    seen.add(product)

    const family = getReceiptFamily(runtimeType)
    if (!family) continue

    result.push({
      agentProduct: product,
      agentLabel: resolveAgentDisplayName(
        product,
        agentTypes as Parameters<typeof resolveAgentDisplayName>[1]
      ),
      family,
    })
  }
  const counts = new Map<string, number>()
  for (const { agentLabel } of result) {
    counts.set(agentLabel, (counts.get(agentLabel) ?? 0) + 1)
  }
  for (const agent of result) {
    const { agentLabel, agentProduct } = agent
    if (counts.get(agentLabel) !== 1 && agentLabel !== agentProduct) {
      agent.agentLabel = `${agentLabel} (${agentProduct})`
    }
  }
  return result
}

export function useReceiptData({
  selectedAgents,
  retryTick,
}: UseReceiptDataInput): UseReceiptDataReturn {
  const { currentSpace } = useSpace()
  const {
    isCustom,
    fromTimestamp,
    toTimestamp,
    timeRange,
    refreshTick,
    queryRefreshTick,
  } = useTimeFilter()

  const spaceId = currentSpace?.id ?? ""
  const scope: DashboardScope = "personal"

  const queryTimeRange = useMemo<QueryTimeRange>(
    () =>
      buildQueryTimeRange({
        isCustom,
        fromTimestamp,
        toTimestamp,
        timeRange,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isCustom, fromTimestamp, toTimestamp, timeRange, queryRefreshTick]
  )

  const [results, setResults] = useState<AgentResult[]>([])
  const [loading, setLoading] = useState(false)
  const controllerRef = useRef<AbortController | null>(null)
  const prevRefreshTickRef = useRef(refreshTick)

  const selectionKey = JSON.stringify(selectedAgents)
  const timeKey = timeRangeKey(queryTimeRange)

  // The picker can advance refreshTick before the new URL bounds arrive.
  // Invalidate cached results here and fetch when the range or query refresh changes.
  useEffect(() => {
    if (refreshTick !== prevRefreshTickRef.current) {
      prevRefreshTickRef.current = refreshTick
      clearResultCache()
    }
  }, [refreshTick])

  async function loadAgent(
    agent: ReceiptAgentDescriptor,
    signal: AbortSignal
  ): Promise<AgentResult> {
    try {
      const result = await executeSectionQuery({
        spaceId,
        agentProduct: agent.agentProduct,
        spec: SUMMARY_BY_FAMILY[agent.family],
        scope,
        timeRange: queryTimeRange,
        signal,
      })
      // A successful aggregate query may have no measurements. Check the
      // raw counters before normalization supplies arithmetic defaults.
      const row = result.rows[0]
      const codex = agent.family === "codex"
      const input = codex
        ? (row?.input_token_count ?? row?.input_tokens)
        : row?.input_tokens
      const output = codex
        ? (row?.output_token_count ?? row?.output_tokens)
        : row?.output_tokens
      if (
        measurementNumber(input) === null ||
        measurementNumber(output) === null
      ) {
        return { unreported: agent }
      }
      return { row: normalizeRow({ ...agent, row }) }
    } catch (err) {
      return {
        failure: {
          ...agent,
          error:
            err instanceof Error
              ? err.message || "Query failed"
              : "Query failed",
          retrying: false,
        },
      }
    }
  }

  useEffect(() => {
    if (!spaceId || selectedAgents.length === 0) {
      startTransition(() => {
        setResults([])
        setLoading(false)
      })
      return
    }

    const controller = new AbortController()
    controllerRef.current = controller
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true)
    const requests = selectedAgents.map((agent) =>
      loadAgent(agent, controller.signal)
    )
    void Promise.all(requests).then((settled) => {
      if (controller.signal.aborted) return
      startTransition(() => {
        setResults(settled)
        setLoading(false)
      })
    })
    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaceId, selectionKey, timeKey, queryRefreshTick, retryTick])

  const { rows, unreportedAgents, failedAgents, errors } = useMemo(() => {
    const rows: NormalizedAgentRow[] = []
    const unreportedAgents: ReceiptAgentDescriptor[] = []
    const failedAgents: FailedAgent[] = []
    for (const result of results) {
      if ("row" in result) rows.push(result.row)
      else if ("unreported" in result) unreportedAgents.push(result.unreported)
      else failedAgents.push(result.failure)
    }
    const errors = Object.fromEntries(
      failedAgents.map((agent) => [agent.agentProduct, agent.error])
    )
    return { rows, unreportedAgents, failedAgents, errors }
  }, [results])

  async function retryAgent(product: string) {
    const signal = controllerRef.current?.signal
    const agent = failedAgents.find((item) => item.agentProduct === product)
    if (!signal || signal.aborted || loading || !agent || agent.retrying) return

    // Merge by product so retries for different Agents can finish in either order.
    function replaceFailure(next: AgentResult) {
      setResults((current) =>
        current.map((item) =>
          "failure" in item && item.failure.agentProduct === product
            ? next
            : item
        )
      )
    }
    replaceFailure({ failure: { ...agent, retrying: true } })
    const result = await loadAgent(agent, signal)
    if (!signal.aborted) replaceFailure(result)
  }

  const totals = useMemo(
    () => (rows.length ? aggregateTotals(rows) : EMPTY_TOTALS),
    [rows]
  )
  const shares = useMemo(() => withShares(rows, totals), [rows, totals])

  return {
    rows,
    shares,
    totals,
    loading,
    errors,
    unreportedAgents,
    failedAgents,
    retryAgent,
    spaceId,
    timeRange: queryTimeRange,
    scope,
  }
}
