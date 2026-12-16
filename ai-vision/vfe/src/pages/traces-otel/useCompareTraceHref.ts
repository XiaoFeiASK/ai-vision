import { useSearchParams } from "react-router-dom"
import { buildTraceDetailHref } from "@/agents/traces/sofaTraceTime"

export function buildCompareTraceHref(
  searchParams: URLSearchParams,
  from: string,
  to: string,
  traceId: string,
  spanId?: string
) {
  const params = new URLSearchParams(searchParams)
  params.delete("a")
  params.delete("b")
  params.delete("showMcp")
  if (from && to) {
    params.set("from", from)
    params.set("to", to)
  }
  return buildTraceDetailHref(
    params,
    traceId,
    from && to ? { from, to } : null,
    spanId
  )
}

/** Keep the comparison's scope and time window when opening a source call. */
export function useCompareTraceHref(from: string, to: string) {
  const [searchParams] = useSearchParams()
  return (traceId: string, spanId?: string) =>
    buildCompareTraceHref(searchParams, from, to, traceId, spanId)
}
