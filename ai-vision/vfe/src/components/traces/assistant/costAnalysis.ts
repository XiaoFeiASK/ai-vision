import { z } from "zod"
import type { CostCoverage } from "@/features/model-pricing/types"
import type { NativeTraceMetricsResponse } from "@/components/traces-otel/api"
import { loadWindowPair, type WindowMetrics } from "./windowAnalysis.ts"

// Only use server-issued amounts. No browser token pricing, addition of
// nested spans, or use of a subscription equivalent as a monetary total.
export type CostEvidence = {
  coverage?: CostCoverage | null
  total?: string | null
}
export type CostSource =
  | {
      kind: "window"
      range: { from: string; to: string }
      metrics: WindowMetrics
    }
  | { kind: "trace" | "session"; evidence: CostEvidence }
const count = z.number().int().nonnegative()
const decimal = z
  .string()
  .max(256)
  .regex(/^\d+(?:\.\d+)?$/)
const schema = z
  .object({
    billableCalls: count,
    knownCostCalls: count,
    unknownCalls: count,
    reportedCalls: count,
    manualCalls: count,
    aliasCalls: count,
    catalogCalls: count,
    referenceCalls: count,
    subscriptionCalls: count.optional(),
    knownSubtotal: decimal.nullable(),
    referenceSubtotal: decimal.nullable(),
    listPriceEquivalentSubtotal: decimal.nullable().optional(),
    currency: z.string().min(1),
    unknownReasons: z.record(z.string(), count),
    additive: z.boolean(),
  })
  .passthrough()

function measure({ coverage: raw, total }: CostEvidence, calls?: number) {
  const coverage: CostCoverage = schema.parse(raw)
  const {
    billableCalls,
    knownCostCalls,
    unknownCalls,
    subscriptionCalls = 0,
    additive,
  } = coverage
  if (
    (calls !== undefined && calls !== billableCalls) ||
    knownCostCalls + unknownCalls !== billableCalls ||
    subscriptionCalls > unknownCalls
  )
    throw new Error("Inconsistent cost coverage")
  const complete = additive && billableCalls > 0 && !unknownCalls
  return {
    coverage,
    total: complete ? decimal.nullable().parse(total ?? null) : null,
  }
}
type Measurement = ReturnType<typeof measure>

// Scale decimal strings as integers for comparisons only. Even a tiny
// non-zero cost may be lost when two amounts round to the same float.
export function scaledCosts(a: string, b: string) {
  const parts = [a, b].map((v) => v.split("."))
  const scale = Math.max(...parts.map((p) => p[1]?.length ?? 0))
  const [left, right] = parts.map(([whole, frac = ""]) =>
    BigInt(whole + frac.padEnd(scale, "0"))
  )
  return { left, right, scale }
}

export function costDelta(before: Measurement, now: Measurement) {
  const a = before.total,
    b = now.total
  if (
    a === null ||
    b === null ||
    before.coverage.currency !== "USD" ||
    now.coverage.currency !== "USD"
  )
    return null
  const { left, right, scale } = scaledCosts(a, b)
  const diff = right - left
  const text = (diff < 0n ? -diff : diff).toString().padStart(scale + 1, "0")
  return {
    sign: diff === 0n ? "" : diff < 0n ? "−" : "+",
    amount: scale ? text.slice(0, -scale) + "." + text.slice(-scale) : text,
  }
}

function readCosts(data: NativeTraceMetricsResponse) {
  if (data.costsIncluded === false) throw new Error("Pricing evidence missing")
  const measured = measure(
    {
      coverage: data.costCoverage ?? data.usage?.costCoverage,
      total: data.usage?.cost?.total,
    },
    data.coverage.billableCalls
  )
  const groups = new Map<
    string | null,
    { calls: number; known: number; price: Measurement | null }
  >()
  // Combine missing names for the call counts only. Their individual
  // subtotals are never added on the client.
  for (const { value, callCount, usage } of data.groups) {
    const label = value?.trim() ? value : null
    const price = measure(
      { coverage: usage.costCoverage, total: usage.cost?.total },
      callCount
    )
    const previous = groups.get(label)
    groups.set(label, {
      calls: (previous?.calls ?? 0) + callCount,
      known: (previous?.known ?? 0) + price.coverage.knownCostCalls,
      price: previous ? null : price,
    })
  }
  return {
    ...measured,
    from: data.meta.from,
    to: data.meta.to,
    count: data.traceCount,
    models: Array.from(groups, ([label, g]) => ({ label, ...g })),
  }
}

const QUERY = `
const result = data.map(r=>({
  id:r.id, percent:r.calls ? 100*r.known/r.calls : null,
  missing:r.calls-r.known
}));`
const rate = z.object({
  id: count,
  percent: z.number().min(0).max(100).nullable(),
  missing: count,
})
export async function analyzeCosts(
  source: CostSource,
  signal: AbortSignal,
  onFetched: (count: number) => void
) {
  signal.throwIfAborted()
  const pair =
    source.kind === "window"
      ? await loadWindowPair(
          source.range,
          source.metrics,
          signal,
          true,
          readCosts
        )
      : null
  if (pair) onFetched(pair.current.count)
  const periods = pair
    ? [pair.previous, pair.current]
    : [
        {
          ...measure(source.kind === "window" ? {} : source.evidence),
          models: [],
        },
      ]
  const models = periods.flatMap((p) => p.models)
  const data = [
    ...periods.map(({ coverage: c }) => ({
      calls: c.billableCalls,
      known: c.knownCostCalls,
    })),
    ...models.map(({ calls, known }) => ({ calls, known })),
  ].map((row, id) => ({ ...row, id }))
  signal.throwIfAborted()
  const { AVA } = await import("@antv/ava/browser")
  signal.throwIfAborted()
  const ava = new AVA({
    llm: { model: "local" },
    engine: { type: "javascript" },
  })
  try {
    await ava.source({ type: "json", options: { data } })
    const response = await ava.query(
      QUERY,
      { maxRows: data.length, maxResultBytes: 4096 + data.length * 256 },
      signal
    )
    signal.throwIfAborted()
    const rates = z.array(rate).parse(response.data)
    if (
      response.truncated ||
      rates.length !== data.length ||
      rates.some((r, i) => r.id !== i)
    )
      throw new Error("Incomplete cost analysis")
    // Keep every group available for follow-ups and cross-window attribution.
    // Only the summary limits the result to five models.
    let next = periods.length
    const analyzed = periods.map((period, i) => {
      const unpriced = period.models.some((g) => g.calls > g.known)
      const ranked = period.models
        .map((model) => ({
          ...model,
          missing: rates[next++].missing,
        }))
        .sort((a, b) => {
          if (unpriced) return b.missing - a.missing || b.calls - a.calls
          if (a.price && b.price) {
            const direction = costDelta(a.price, b.price)?.sign
            if (direction) return direction === "+" ? 1 : -1
          }
          return b.calls - a.calls
        })
      return { ...period, percent: rates[i].percent, models: ranked, unpriced }
    })
    const current = analyzed[analyzed.length - 1]
    return {
      kind: source.kind,
      currentTraceCount: pair?.current.count,
      totalRows: pair
        ? pair.previous.count + pair.current.count
        : periods[0].coverage.billableCalls,
      periods: analyzed,
      range: pair
        ? { from: pair.previous.from, to: pair.current.to }
        : undefined,
      // A price delta is meaningful only when both windows have complete totals.
      delta: pair ? costDelta(pair.previous, pair.current) : null,
      ranked: current.models.slice(0, 5),
      unpriced: current.unpriced,
    }
  } finally {
    await ava.dispose()
  }
}
export type CostAnalysis = Awaited<ReturnType<typeof analyzeCosts>>
