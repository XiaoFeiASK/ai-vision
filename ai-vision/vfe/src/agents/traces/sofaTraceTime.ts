import type {
  TraceListFilters,
  TraceQueryTimeRange,
} from "@/agents/types/langfuse"
import type { TraceSearchValue } from "@/agents/types/trace"
import {
  parseTraceContentFilter,
  TRACE_CONTENT_PARAMS,
  traceContentQuery,
} from "./traceContentFilter.ts"

export const SOFA_TRACE_HALF_WINDOW_MS = 30 * 60 * 1000
const COMPOSITE_SOFA_TRACE_ID_PATTERN = /^([0-9a-fA-F]{25,31})_\d+_(\d{13})$/

export function traceViewFromUrl(params: URLSearchParams) {
  const view = params.get("view")
  return view === "session" || (!view && params.has("sessionId"))
    ? "session"
    : "trace"
}

export function sessionDetailFromUrl(
  params: URLSearchParams,
  fallback?: TraceQueryTimeRange
) {
  const id = params.get("sessionId")
  if (!id) return null
  const from = params.get("session_from")
  const to = params.get("session_to")
  const legacyFrom = params.get("from")
  const legacyTo = params.get("to")
  let timeRange = fallback
  if (from && to) timeRange = { from, to }
  else if (legacyFrom && legacyTo)
    timeRange = { from: legacyFrom, to: legacyTo }
  return { kind: "session" as const, id, timeRange }
}

// Browser history can change the drawer without changing the page or filters.
export function traceViewUrlKeys(params: URLSearchParams) {
  const list = JSON.stringify([
    traceViewFromUrl(params),
    ...[
      "query_traceid",
      "query_sessionid",
      "query_search_type",
      "query_search_keyword",
      "env",
      "scene",
      "username",
      "tags",
      "status",
      "min_duration_ms",
      "min_span_count",
      "min_trace_count",
      "min_total_tokens",
      ...TRACE_CONTENT_PARAMS,
    ].map((key) => params.get(key)),
  ])
  return { list, session: JSON.stringify(sessionDetailFromUrl(params)) }
}

export function createLatestSearchParams(prev: URLSearchParams) {
  if (typeof window === "undefined" || !window.location.search) {
    return new URLSearchParams(prev)
  }
  return new URLSearchParams(window.location.search)
}

export function isSofaTraceId(value: string): boolean {
  const traceId = value.trim()
  if (traceId.length < 25 || traceId.length > 31) return false
  if (!/^[0-9a-fA-F]+$/.test(traceId)) return false
  const tsRaw = traceId.slice(8, 21)
  if (tsRaw.length !== 13 || !/^\d+$/.test(tsRaw)) return false
  const ts = Number(tsRaw)
  if (ts < 1262304000000 || ts > 1924997999000) return false
  const seqRaw = traceId.slice(21, 25)
  if (seqRaw.length !== 4 || !/^\d+$/.test(seqRaw)) return false
  const seq = Number(seqRaw)
  if (seq < 1000 || seq > 9000) return false
  return true
}

export function extractSofaTimestampMs(value: string): number | null {
  if (!isSofaTraceId(value)) return null
  return Number(value.trim().slice(8, 21))
}

/**
 * 统一的 trace 时间戳出口。深链 ?traceId= 需要从 id 推导一个时间窗,
 * 否则 SigNoz detail 无 from/to 会 3012(列存扫描全表失败)。
 * 只识别可验证的 SOFATracer trace id(25~31 位,内嵌 13 位 ms 时间戳)
 * 以及后端支持的 composite SOFA id(<trace>_<round>_<13位ms>)。
 * W3C Trace Context trace id 是 32 位随机 hex,即使前 12 位碰巧落在
 * 合理时间范围内也不代表执行时间,不能据此推断时间窗。
 */
export function extractTraceTimestampMs(value: string): number | null {
  const sofaTs = extractSofaTimestampMs(value)
  if (sofaTs !== null) return sofaTs
  const composite = COMPOSITE_SOFA_TRACE_ID_PATTERN.exec(value.trim())
  if (!composite || !isSofaTraceId(composite[1])) return null
  const ts = Number(composite[2])
  return ts >= 1262304000000 && ts <= 1924997999000 ? ts : null
}

export function computeTraceTimeWindow(
  traceId: string,
  fallbackFrom: string,
  fallbackTo: string
): { from: string; to: string } {
  const ts = extractTraceTimestampMs(traceId)
  if (ts !== null) {
    return {
      from: new Date(ts - SOFA_TRACE_HALF_WINDOW_MS).toISOString(),
      to: new Date(ts + SOFA_TRACE_HALF_WINDOW_MS).toISOString(),
    }
  }
  return { from: fallbackFrom, to: fallbackTo }
}

export type TraceDetailTimeWindowSource =
  | "explicit"
  | "legacy"
  | "trace-id"
  | "fallback"

export interface ResolvedTraceDetailTimeWindow {
  from: string
  to: string
  source: TraceDetailTimeWindowSource
}

export function parseTraceTimeBoundMs(
  value: string | number | null | undefined
): number | null {
  if (value === null || value === undefined) return null
  if (typeof value === "string" && !value.trim()) return null
  const ms = parseNanoToMs(value)
  return ms !== null && Number.isFinite(ms) && ms >= 0 ? ms : null
}

const OFFSET_FREE_ISO_DATETIME =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/

/**
 * Match the provider: ISO datetimes without an explicit offset are UTC.
 * Strings with an offset, epoch values and malformed values keep their form.
 */
export function normalizeTraceTimeBound(
  value: string | null | undefined
): string | null {
  if (value === null || value === undefined) return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const match = OFFSET_FREE_ISO_DATETIME.exec(trimmed)
  if (!match) return trimmed
  const [, yearRaw, monthRaw, dayRaw, hourRaw, minuteRaw, secondRaw, msRaw] =
    match
  const year = Number(yearRaw)
  const month = Number(monthRaw)
  const day = Number(dayRaw)
  const hour = Number(hourRaw)
  const minute = Number(minuteRaw)
  const second = Number(secondRaw ?? 0)
  const millisecond = Number((msRaw ?? "").padEnd(3, "0").slice(0, 3) || 0)
  const parsed = new Date(0)
  parsed.setUTCFullYear(year, month - 1, day)
  parsed.setUTCHours(hour, minute, second, millisecond)
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day ||
    parsed.getUTCHours() !== hour ||
    parsed.getUTCMinutes() !== minute ||
    parsed.getUTCSeconds() !== second ||
    parsed.getUTCMilliseconds() !== millisecond
  ) {
    return null
  }
  return parsed.toISOString()
}

export function isValidTraceTimeRange(
  from: string | null | undefined,
  to: string | null | undefined
): boolean {
  const fromMs = parseTraceTimeBoundMs(from)
  const toMs = parseTraceTimeBoundMs(to)
  return fromMs !== null && toMs !== null && fromMs < toMs
}

export function setTraceDetailTimeRange(
  params: URLSearchParams,
  range: TraceQueryTimeRange | null | undefined
) {
  const from = range?.from
  const to = range?.to
  if (from && to && isValidTraceTimeRange(from, to)) {
    params.set("trace_from", from)
    params.set("trace_to", to)
  } else {
    params.delete("trace_from")
    params.delete("trace_to")
  }
  return params
}

export function traceSessionTimeRangeFromUrl(
  params: URLSearchParams
): Required<TraceQueryTimeRange> | null {
  const from = normalizeTraceTimeBound(params.get("trace_session_from"))
  const to = normalizeTraceTimeBound(params.get("trace_session_to"))
  return isValidTraceTimeRange(from, to) ? { from: from!, to: to! } : null
}

export function setTraceSessionTimeRange(
  params: URLSearchParams,
  range: TraceQueryTimeRange | null | undefined
) {
  const from = range?.from
  const to = range?.to
  if (from && to && isValidTraceTimeRange(from, to)) {
    params.set("trace_session_from", from)
    params.set("trace_session_to", to)
  } else {
    params.delete("trace_session_from")
    params.delete("trace_session_to")
  }
  return params
}

export function buildTraceDetailHref(
  base: URLSearchParams,
  traceId: string,
  range?: TraceQueryTimeRange | null,
  focusSpanId?: string | null
) {
  const params = new URLSearchParams(base)
  params.set("traceId", traceId)
  if (focusSpanId) params.set("focus_span", focusSpanId)
  else params.delete("focus_span")
  setTraceDetailTimeRange(params, range)
  return `/trace?${params.toString()}`
}

/**
 * Resolve the detail request window without ever guessing from a random W3C
 * trace id. Explicit detail bounds win; old detail links stored from/to when
 * no preset range was present; a verifiable SOFATracer id supplies its own
 * window; otherwise the current bounded list filter is the initial window.
 */
export function resolveTraceDetailTimeWindow(
  params: URLSearchParams,
  traceId: string,
  fallback: Required<TraceQueryTimeRange>
): ResolvedTraceDetailTimeWindow {
  const traceFrom = normalizeTraceTimeBound(params.get("trace_from"))
  const traceTo = normalizeTraceTimeBound(params.get("trace_to"))
  if (isValidTraceTimeRange(traceFrom, traceTo)) {
    return { from: traceFrom!, to: traceTo!, source: "explicit" }
  }

  const legacyFrom = normalizeTraceTimeBound(params.get("from"))
  const legacyTo = normalizeTraceTimeBound(params.get("to"))
  if (!params.has("range") && isValidTraceTimeRange(legacyFrom, legacyTo)) {
    return { from: legacyFrom!, to: legacyTo!, source: "legacy" }
  }

  const timestampMs = extractTraceTimestampMs(traceId)
  if (timestampMs !== null) {
    return {
      ...computeTraceTimeWindow(traceId, fallback.from, fallback.to),
      source: "trace-id",
    }
  }

  return { from: fallback.from, to: fallback.to, source: "fallback" }
}

export function computeTraceSpansTimeWindow(
  spans: ReadonlyArray<{
    start_time_unix_nano?: string
    end_time_unix_nano?: string
  }>
): Required<TraceQueryTimeRange> | null {
  let earliestStart: number | null = null
  let latestEnd: number | null = null
  for (const span of spans) {
    const start = parseNanoToMs(span.start_time_unix_nano)
    if (start === null || !Number.isFinite(start)) continue
    const parsedEnd = parseNanoToMs(span.end_time_unix_nano)
    const end = parsedEnd !== null && parsedEnd >= start ? parsedEnd : start
    earliestStart =
      earliestStart === null ? start : Math.min(earliestStart, start)
    latestEnd = latestEnd === null ? end : Math.max(latestEnd, end)
  }
  if (earliestStart === null || latestEnd === null) return null
  return computeTraceDetailTimeWindow(earliestStart, latestEnd)
}

export function syncTraceViewSearchParams(
  params: URLSearchParams,
  {
    view,
    selectedSessionId,
    sessionTimeRange,
    traceIdKeyword,
    sessionIdKeyword,
    contentSearch,
    fromTimestamp,
    toTimestamp,
    filters,
  }: {
    view: string
    selectedSessionId?: string | null
    sessionTimeRange?: TraceQueryTimeRange | null
    traceIdKeyword?: string | null
    sessionIdKeyword?: string | null
    contentSearch?: TraceSearchValue | null
    fromTimestamp: string
    toTimestamp: string
    filters?: TraceListFilters
  }
) {
  const isSessionView = view === "session"
  const hasExplicitTimeRange = params.has("from") && params.has("to")
  const hasPresetTimeRange = params.has("range")

  if (isSessionView) params.set("view", "session")
  else if (selectedSessionId) params.set("view", "trace")
  else params.delete("view")

  if (selectedSessionId) {
    params.set("sessionId", selectedSessionId)
  } else {
    params.delete("sessionId")
  }
  if (selectedSessionId && sessionTimeRange?.from && sessionTimeRange.to) {
    params.set("session_from", sessionTimeRange.from)
    params.set("session_to", sessionTimeRange.to)
  } else {
    params.delete("session_from")
    params.delete("session_to")
  }

  if (traceIdKeyword) {
    params.set("query_traceid", traceIdKeyword)
    if (!hasExplicitTimeRange && !hasPresetTimeRange && !selectedSessionId) {
      const { from, to } = computeTraceTimeWindow(
        traceIdKeyword,
        fromTimestamp,
        toTimestamp
      )
      params.delete("range")
      params.set("from", from)
      params.set("to", to)
    }
  } else {
    params.delete("query_traceid")
  }

  if (sessionIdKeyword) {
    params.set("query_sessionid", sessionIdKeyword)
  } else {
    params.delete("query_sessionid")
  }

  if (
    (contentSearch?.type === "input" || contentSearch?.type === "output") &&
    contentSearch.keyword
  ) {
    params.set("query_search_type", contentSearch.type)
    params.set("query_search_keyword", contentSearch.keyword)
  } else {
    params.delete("query_search_type")
    params.delete("query_search_keyword")
  }

  syncTraceListFilterParams(params, filters)
}

export function syncTraceListFilterParams(
  params: URLSearchParams,
  filters?: TraceListFilters
) {
  // 多维筛选同步：env / scene / username 单值，tags 逗号分隔多值
  // （tag 值内含 , 时逐值 encodeURIComponent 后再 join，避免分隔符歧义）。
  syncScalarFilter(params, "env", filters?.env)
  syncScalarFilter(params, "scene", filters?.scene)
  syncScalarFilter(params, "username", filters?.username)
  syncScalarFilter(params, "status", filters?.status)
  const content = traceContentQuery(filters?.content)
  for (const key of TRACE_CONTENT_PARAMS) {
    syncScalarFilter(params, key, content[key])
  }
  syncScalarFilter(
    params,
    "min_duration_ms",
    filters?.thresholdInputs?.minDurationMs ??
      filters?.minDurationMs?.toString()
  )
  syncScalarFilter(
    params,
    "min_span_count",
    filters?.thresholdInputs?.minSpanCount ?? filters?.minSpanCount?.toString()
  )
  syncScalarFilter(
    params,
    "min_trace_count",
    filters?.thresholdInputs?.minTraceCount ??
      filters?.minTraceCount?.toString()
  )
  syncScalarFilter(
    params,
    "min_total_tokens",
    filters?.thresholdInputs?.minTotalTokens ??
      filters?.minTotalTokens?.toString()
  )
  // An explicitly empty invalid URL predicate must remain distinguishable from no filter.
  for (const [field, key] of Object.entries({
    minDurationMs: "min_duration_ms",
    minSpanCount: "min_span_count",
    minTraceCount: "min_trace_count",
    minTotalTokens: "min_total_tokens",
  })) {
    const raw =
      filters?.thresholdInputs?.[
        field as keyof NonNullable<TraceListFilters["thresholdInputs"]>
      ]
    if (raw !== undefined) params.set(key, raw)
  }
  const tags = filters?.tags
  if (tags && tags.length > 0) {
    params.set("tags", tags.map(encodeURIComponent).join(","))
  } else {
    params.delete("tags")
  }
}

function syncScalarFilter(
  params: URLSearchParams,
  key: string,
  value: string | null | undefined
) {
  if (value) {
    params.set(key, value)
  } else {
    params.delete(key)
  }
}

/** 从 URL 解析多维筛选状态，用于首次挂载恢复筛选条件。 */
export function parseTraceListFilters(
  params: URLSearchParams
): TraceListFilters {
  const filters: TraceListFilters = {}
  const content = parseTraceContentFilter(params)
  if (content) filters.content = content
  const env = params.get("env")
  if (env) filters.env = env
  const scene = params.get("scene")
  if (scene) filters.scene = scene
  const username = params.get("username")
  if (username) filters.username = username
  const tagsRaw = params.get("tags")
  if (tagsRaw) {
    const tags = tagsRaw
      .split(",")
      .map((tag) => {
        try {
          return decodeURIComponent(tag)
        } catch {
          return tag
        }
      })
      .filter(Boolean)
    if (tags.length > 0) filters.tags = tags
  }
  const status = params.get("status")
  if (status === "error" || status === "ok" || status === "unset") {
    filters.status = status
  }
  const duration = parseNonnegativeNumber(params.get("min_duration_ms"))
  if (duration !== undefined) filters.minDurationMs = duration
  const count = parseNonnegativeNumber(params.get("min_span_count"))
  if (count !== undefined && Number.isSafeInteger(count))
    filters.minSpanCount = count
  const turns = parseNonnegativeNumber(params.get("min_trace_count"))
  if (turns !== undefined && Number.isSafeInteger(turns) && turns > 0)
    filters.minTraceCount = turns
  const tokens = parseNonnegativeNumber(params.get("min_total_tokens"))
  if (tokens !== undefined && Number.isSafeInteger(tokens))
    filters.minTotalTokens = tokens
  return filters
}

function parseNonnegativeNumber(value: string | null): number | undefined {
  if (!value?.trim()) return undefined
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : undefined
}

export function parseTraceSearch(
  params: URLSearchParams,
  fallbackTraceId = ""
): TraceSearchValue {
  const type = params.get("query_search_type")
  const keyword = params.get("query_search_keyword")?.trim()
  if ((type === "input" || type === "output") && keyword) {
    return { type, keyword }
  }
  return {
    type: "traceId",
    keyword: params.get("query_traceid") ?? fallbackTraceId,
  }
}

export function parseNanoToMs(
  value: number | string | null | undefined
): number | null {
  if (value === null || value === undefined) return null
  const n = Number(value)
  if (Number.isFinite(n)) {
    return n > 1e15 ? n / 1e6 : n
  }
  if (typeof value === "string") {
    const d = new Date(value)
    if (!isNaN(d.getTime())) return d.getTime()
  }
  return null
}

export const TRACE_DETAIL_PADDING_MS = 10 * 60 * 1000

export function computeTraceDetailTimeWindow(
  startMs: number,
  endMs: number | null | undefined,
  bounds?: Required<TraceQueryTimeRange>
): { from: string; to: string } {
  const effectiveEnd = endMs && Number.isFinite(endMs) ? endMs : startMs
  let from = startMs - TRACE_DETAIL_PADDING_MS
  let to = effectiveEnd + TRACE_DETAIL_PADDING_MS
  if (bounds) {
    const lower = parseNanoToMs(bounds.from)
    const upper = parseNanoToMs(bounds.to)
    if (lower !== null && upper !== null && lower < upper) {
      from = Math.max(from, lower)
      to = Math.min(to, upper)
      if (from >= to) return bounds
    }
  }
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() }
}

export interface TraceTimeRangeDisplay {
  start: string
  end: string
  timeZone: string
  offset: string
}

function resolvedTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  } catch {
    return "UTC"
  }
}

function zonedWallClockParts(ms: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms))
  const values: Record<string, number> = {}
  for (const part of parts) {
    if (part.type !== "literal") values[part.type] = Number(part.value)
  }
  return {
    year: values.year,
    month: values.month,
    day: values.day,
    hour: values.hour,
    minute: values.minute,
    second: values.second,
  }
}

function timeZoneOffsetMinutes(ms: number, timeZone: string): number {
  const parts = zonedWallClockParts(ms, timeZone)
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  )
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60_000)
}

function formatUtcOffset(minutes: number): string {
  if (minutes === 0) return "UTC"
  const sign = minutes > 0 ? "+" : "-"
  const absolute = Math.abs(minutes)
  const hours = Math.floor(absolute / 60)
  const remainder = absolute % 60
  return `UTC${sign}${String(hours).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
}

function appendMilliseconds(formatted: string, ms: number): string {
  const milliseconds = Math.abs(Math.trunc(ms)) % 1000
  return milliseconds === 0
    ? formatted
    : `${formatted}.${String(milliseconds).padStart(3, "0")}`
}

/** Format the exact request window with an explicit named zone and UTC offset. */
export function formatTraceTimeRangeDisplay(
  from: string | null | undefined,
  to: string | null | undefined,
  options: { locale?: string; timeZone?: string } = {}
): TraceTimeRangeDisplay | null {
  const fromMs = parseTraceTimeBoundMs(from)
  const toMs = parseTraceTimeBoundMs(to)
  if (fromMs === null || toMs === null) return null
  const timeZone = options.timeZone || resolvedTimeZone()
  try {
    const format = (ms: number) =>
      appendMilliseconds(
        new Intl.DateTimeFormat(options.locale || "en-US", {
          timeZone,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hourCycle: "h23",
        }).format(new Date(ms)),
        ms
      )
    const startOffset = formatUtcOffset(timeZoneOffsetMinutes(fromMs, timeZone))
    const endOffset = formatUtcOffset(timeZoneOffsetMinutes(toMs, timeZone))
    return {
      start: format(fromMs),
      end: format(toMs),
      timeZone,
      offset:
        startOffset === endOffset
          ? startOffset
          : `${startOffset} → ${endOffset}`,
    }
  } catch {
    return null
  }
}

/** Convert a bound to the browser-local value accepted by datetime-local. */
export function toDateTimeLocalInputValue(
  value: string | number | null | undefined
): string {
  const ms = parseTraceTimeBoundMs(value)
  if (ms === null) return ""
  const date = new Date(ms)
  const pad = (part: number) => String(part).padStart(2, "0")
  const base = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  const milliseconds = date.getMilliseconds()
  return milliseconds === 0
    ? base
    : `${base}.${String(milliseconds).padStart(3, "0")}`
}

export interface DateTimeLocalInputOption {
  value: string
  offset: string
}

interface DateTimeLocalInputParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  millisecond: number
  wallAsUtc: number
}

function parseDateTimeLocalInputParts(
  value: string
): DateTimeLocalInputParts | null {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(
      value.trim()
    )
  if (!match) return null
  const [, yearRaw, monthRaw, dayRaw, hourRaw, minuteRaw, secondRaw, msRaw] =
    match
  const year = Number(yearRaw)
  const month = Number(monthRaw)
  const day = Number(dayRaw)
  const hour = Number(hourRaw)
  const minute = Number(minuteRaw)
  const second = Number(secondRaw ?? 0)
  const millisecond = Number((msRaw ?? "").padEnd(3, "0") || 0)
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, millisecond)
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second ||
    date.getUTCMilliseconds() !== millisecond
  ) {
    return null
  }
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    millisecond,
    wallAsUtc: date.getTime(),
  }
}

function wallClockMatches(
  parts: DateTimeLocalInputParts,
  ms: number,
  timeZone: string
): boolean {
  const actual = zonedWallClockParts(ms, timeZone)
  return (
    actual.year === parts.year &&
    actual.month === parts.month &&
    actual.day === parts.day &&
    actual.hour === parts.hour &&
    actual.minute === parts.minute &&
    actual.second === parts.second
  )
}

/**
 * Resolve a datetime-local value to every instant it can represent in a zone.
 * A repeated fall-back wall time returns two offset-bearing candidates; a
 * skipped spring-forward wall time returns none.
 */
export function getDateTimeLocalInputOptions(
  value: string,
  options: { timeZone?: string } = {}
): DateTimeLocalInputOption[] {
  const parts = parseDateTimeLocalInputParts(value)
  if (!parts) return []
  const timeZone = options.timeZone || resolvedTimeZone()
  try {
    const offsets = new Set<number>()
    for (const deltaHours of [-48, 0, 48]) {
      offsets.add(
        timeZoneOffsetMinutes(
          parts.wallAsUtc + deltaHours * 60 * 60 * 1000,
          timeZone
        )
      )
    }
    const candidates = new Map<string, DateTimeLocalInputOption>()
    for (const offset of offsets) {
      const candidateMs = parts.wallAsUtc - offset * 60 * 1000
      if (
        timeZoneOffsetMinutes(candidateMs, timeZone) !== offset ||
        !wallClockMatches(parts, candidateMs, timeZone)
      ) {
        continue
      }
      const candidate = new Date(candidateMs).toISOString()
      candidates.set(candidate, {
        value: candidate,
        offset: formatUtcOffset(offset),
      })
    }
    return [...candidates.values()].sort((left, right) =>
      left.value.localeCompare(right.value)
    )
  } catch {
    return []
  }
}

/**
 * Parse a browser-local datetime-local value back to an explicit UTC ISO bound.
 * When a wall time is repeated, callers that edit the value must choose one of
 * its offset-bearing options explicitly.
 */
export function parseDateTimeLocalInputValue(
  value: string,
  options: { timeZone?: string } = {}
): string | null {
  return getDateTimeLocalInputOptions(value, options)[0]?.value ?? null
}

/** Resolve an edited datetime-local value, requiring an explicit repeated-time choice. */
export function resolveDateTimeLocalInputValue(
  value: string,
  options: { timeZone?: string; selectedValue?: string | null } = {}
): string | null {
  const candidates = getDateTimeLocalInputOptions(value, options)
  if (candidates.length === 1) return candidates[0].value
  if (candidates.length > 1 && options.selectedValue) {
    return (
      candidates.find((candidate) => candidate.value === options.selectedValue)
        ?.value ?? null
    )
  }
  return null
}
