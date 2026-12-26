import { fetchWithAuth, throwOnApiError } from "@/lib/api"
import type { AssistantTrace, TraceReceipt } from "./execution"
import {
  modelRows,
  type CallFilters,
  type Analysis,
  type Topic,
  type Scope,
} from "./analysis"
import type { Breakdown } from "./insights"
import type { EvidenceRow } from "./evidence"
import { usageAnswer } from "./tokenSummary"

export type Excerpts = Partial<Record<"input" | "output", string>>

export type Answer = {
  // Local view only. History and model requests retain bounded citations.
  selection?: { filters: CallFilters; total: number }
  breakdown?: Breakdown
  coverage?: { duration: number; status: number; tokens: number }
  receipt?: TraceReceipt
  attached?: number
  question: string
  text: string
  topic: Topic | null
  refs: number[]
  connection?: string
  model?: string
  sampled?: number
  supported?: boolean
  verifiedUsage?: boolean
}

export async function askModel({
  spaceId,
  connection,
  question,
  scope,
  rows,
  stats,
  answers,
  excerpts,
  signal,
  trace,
  t,
}: {
  spaceId: string
  connection: { uuid: string; modelName: string }
  question: string
  scope: Scope
  rows: EvidenceRow[]
  stats: Analysis
  answers: Answer[]
  excerpts: Excerpts
  signal: AbortSignal
  trace?: AssistantTrace
  t: (key: string, values?: Record<string, unknown>) => string
}): Promise<Answer> {
  const attached = Object.keys(excerpts).length
  // Excerpt-based answers may quote private text. Never include them in history.
  const previous = answers
    .filter((a) => a.connection === connection.uuid && !a.attached)
    .slice(-3)
  const sample = modelRows(
    rows,
    stats,
    question,
    [...previous].reverse().flatMap((a) => a.refs),
    scope,
    !previous.length && !attached
  )
  const history = previous.map(({ question, text }) => ({
    question,
    answer: text,
  }))
  const body = JSON.stringify({
    connection_uuid: connection.uuid,
    question,
    scope,
    rows: sample,
    total_rows: rows.length,
    summary: stats.summary,
    history,
    ...(attached ? { excerpts } : {}),
  })
  trace?.next("model.request", sample.length)
  // Correlation belongs on the HTTP hop, outside the model input.
  const response = await fetchWithAuth(
    `/spaces/${encodeURIComponent(spaceId)}/trace-assistant/ask`,
    {
      method: "POST",
      body,
      headers: trace?.headers,
      signal,
    }
  )
  if (!response.ok) throw new Error("Trace assistant unavailable")
  const result: {
    code: number
    message: string
    data: { answer: string; supported: boolean; token_summary?: unknown }
  } = await response.json()
  const { answer, supported, token_summary } = throwOnApiError(result).data
  if (!answer?.trim()) throw new Error("Missing trace answer")
  // Select one answer before rendering, saving or passing it to a follow-up.
  // The verdict still belongs to the model's explanation.
  const usage =
    scope === "spans" && !previous.length && !attached && token_summary
      ? usageAnswer(token_summary, question, sample, stats, t)
      : undefined
  const valid = new Set(sample.map((row) => row.ref))
  const cited = Array.from(answer.matchAll(/\[(\d+)\]/g), (m) => Number(m[1]))
  return {
    question,
    text: usage?.text ?? answer,
    attached,
    topic: null,
    model: connection.modelName,
    connection: connection.uuid,
    refs: usage?.refs ?? [...new Set(cited.filter((ref) => valid.has(ref)))],
    ...(usage && { verifiedUsage: true }),
    sampled: sample.length,
    supported,
  }
}
