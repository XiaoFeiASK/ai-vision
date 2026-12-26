import { z } from "zod"
import { requestedRefs, type Analysis, type modelRows } from "./analysis.ts"

const count = z.number().int().nonnegative()
const summary = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("call"), ref: count, tokens: count.nullable() }),
  z.object({ scope: z.literal("unavailable"), ref: count }),
  z.object({
    scope: z.literal("sample"),
    sampled_rows: count,
    total_rows: count,
  }),
  z.object({
    scope: z.literal("loaded"),
    total_rows: count,
    measured_rows: count,
    model_calls: count,
    reported_model_calls: count,
    missing_model_calls: count,
    unknown_call_types: count,
    reported_model_tokens: count.nullable(),
    subtotal_status: z.enum([
      "available",
      "unreported",
      "missing_parent",
      "overlap",
      "unknown",
    ]),
  }),
])

type Translate = (key: string, values?: Record<string, unknown>) => string

// Bind the response to the submitted population. Only the server decides
// whether the reporting calls can be summed without double counting.
export function usageAnswer(
  value: unknown,
  question: string,
  sample: ReturnType<typeof modelRows>,
  stats: Analysis,
  t: Translate
) {
  const parsed = summary.safeParse(value)
  if (!parsed.success) return
  const data = parsed.data
  const requested = requestedRefs(question, "spans")
  const tokens = (count: number) => t("traceLabels.tokenCountValue", { count })
  if (data.scope === "call" || data.scope === "unavailable") {
    const { ref } = data
    if (requested.size !== 1 || !requested.has(ref)) return
    const row = sample.find((r) => r.ref === ref)
    if (data.scope === "unavailable") {
      if (row) return
      return {
        text: t("traceAssistant.tokenSummary.absent", { ref }),
        refs: [],
      }
    }
    if (!row || data.tokens !== row.tokens) return
    return {
      text:
        data.tokens === null
          ? t("traceAssistant.tokenSummary.noReport", { ref })
          : t("traceAssistant.tokenSummary.call", {
              ref,
              value: tokens(data.tokens),
            }),
      refs: [ref],
    }
  }
  if (requested.size || data.total_rows !== stats.total) return
  if (data.scope === "sample") {
    if (data.sampled_rows !== sample.length || sample.length >= stats.total)
      return
    return {
      text: t("traceAssistant.tokenSummary.sample", {
        shown: sample.length,
        total: stats.total,
      }),
      refs: [],
    }
  }

  const model = stats.byType.model
  const { reported_model_tokens: subtotal, subtotal_status: status } = data
  if (
    sample.length !== stats.total ||
    data.measured_rows !== stats.summary.tokens_count ||
    data.unknown_call_types !== stats.unknownCallTypes ||
    data.model_calls !== model.total ||
    data.reported_model_calls !== model.summary.tokens_count ||
    data.reported_model_calls + data.missing_model_calls !== model.total ||
    (status === "available") !== (subtotal !== null) ||
    (status === "unreported") !== (data.reported_model_calls === 0)
  )
    return
  const lines = [
    subtotal === null
      ? t("traceAssistant.tokenSummary." + status)
      : t("traceAssistant.tokenSummary.subtotal", { value: tokens(subtotal) }),
    t("traceAssistant.tokenSummary.models", {
      reported: data.reported_model_calls,
      total: data.model_calls,
    }),
  ]
  if (data.missing_model_calls)
    lines.push(
      t("traceAssistant.tokenSummary.missing", {
        total: data.missing_model_calls,
      })
    )
  lines.push(
    t("traceAssistant.tokenSummary.records", {
      measured: data.measured_rows,
      total: data.total_rows,
    })
  )
  if (data.unknown_call_types)
    lines.push(
      t("traceAssistant.tokenSummary.unclassified", {
        total: data.unknown_call_types,
      })
    )
  lines.push(t("traceAssistant.tokenSummary.actual"))

  // Saved answers and follow-ups carry citations in the answer text.
  const refs = model.tokens
  if (refs.length) {
    const key =
      refs.length < data.reported_model_calls
        ? "traceAssistant.tokenSummary.partialSources"
        : "traceAssistant.tokenSummary.sources"
    lines.push(
      t(key, {
        refs: refs.map((ref) => `[${ref}]`).join(" "),
        shown: refs.length,
        total: data.reported_model_calls,
      })
    )
  }
  return { text: lines.join("\n"), refs }
}
