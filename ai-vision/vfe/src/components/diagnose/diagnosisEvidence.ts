import type { MetricAttribution, TrialResponse } from "./types"

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function readLabelProbability(value: unknown): number | null {
  const observation = asObject(value)
  const score = observation?.value
  return observation?.source === "llm" &&
    typeof score === "number" &&
    Number.isFinite(score) &&
    score >= 0 &&
    score <= 1
    ? score
    : null
}

export function formatVerdictProbability(value: number, locale?: string) {
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })
  // Only actual endpoints should look like absolute probabilities.
  if (value > 0 && value < 0.0005) return `<${percent.format(0.001)}`
  if (value < 1 && value >= 0.9995) return `>${percent.format(0.999)}`
  return percent.format(value === 0 ? 0 : value)
}

function readAttribution(value: unknown): MetricAttribution | undefined {
  const cause = asObject(value)
  switch (cause?.status) {
    case "invalid_input":
    case "invalid_response":
    case "judge_unavailable":
    case "budget_exhausted":
      return { status: cause.status }
    case "succeeded": {
      const { classification, classification_reason: reason } = cause
      if (
        typeof classification === "string" &&
        classification.trim() &&
        typeof reason === "string" &&
        reason.trim()
      ) {
        return {
          status: "succeeded",
          classification: classification.trim(),
          reason: reason.trim(),
        }
      }
    }
  }
}

/** Read the complete primary result before any UI filters out passing metrics. */
export function diagnosisEvidence(
  result: Pick<TrialResponse, "execution" | "metrics" | "verdict" | "skipped">
) {
  const attributions = new Map<string, MetricAttribution>()
  const { execution, metrics, verdict } = result
  if (
    execution.status !== "succeeded" ||
    result.skipped ||
    (verdict !== "bad" && verdict !== "good")
  ) {
    return { probability: null, attributions }
  }

  const probability =
    metrics.length === 1 && metrics[0].verdict === verdict
      ? readLabelProbability(execution.evidence?.label_probability)
      : null
  const causes = asObject(asObject(execution.evidence?.classification)?.metrics)
  if (causes && verdict === "bad") {
    const seen = new Set<string>()
    for (const { name, verdict: metricVerdict } of metrics) {
      if (typeof name !== "string" || !name.trim()) continue
      if (seen.has(name)) {
        // A duplicate metric name cannot identify a unique finding.
        attributions.delete(name)
        continue
      }
      seen.add(name)
      if (metricVerdict !== "bad" || !Object.hasOwn(causes, name)) continue
      const cause = readAttribution(causes[name])
      if (cause) attributions.set(name, cause)
    }
  }
  return { probability, attributions }
}
