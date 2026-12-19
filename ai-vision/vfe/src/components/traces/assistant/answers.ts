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
    scope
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
    data: { answer: string; supported: boolean }
  } = await response.json()
  const { answer, supported } = throwOnApiError(result).data
  if (!answer?.trim()) throw new Error("Missing trace answer")
  const valid = new Set(sample.map((row) => row.ref))
  const cited = Array.from(answer.matchAll(/\[(\d+)\]/g), (m) => Number(m[1]))
  return {
    question,
    text: answer,
    attached,
    topic: null,
    model: connection.modelName,
    connection: connection.uuid,
    refs: [...new Set(cited.filter((ref) => valid.has(ref)))],
    sampled: sample.length,
    supported,
  }
}
