import assert from "node:assert/strict"
import test from "node:test"
import {
  buildTraceDetailHref,
  computeTraceSpansTimeWindow,
  computeTraceTimeWindow,
  extractTraceTimestampMs,
  formatTraceTimeRangeDisplay,
  getDateTimeLocalInputOptions,
  isSofaTraceId,
  isValidTraceTimeRange,
  normalizeTraceTimeBound,
  parseDateTimeLocalInputValue,
  resolveDateTimeLocalInputValue,
  resolveTraceDetailTimeWindow,
  setTraceDetailTimeRange,
  setTraceSessionTimeRange,
  toDateTimeLocalInputValue,
  traceSessionTimeRangeFromUrl,
} from "../src/agents/traces/sofaTraceTime.ts"

const sofaTraceId = "0ad1348f140316927500210031234"
const compositeSofaTraceId = `${sofaTraceId}_4_1783932020482`
const randomW3cTraceId = "019e39bc817e21b5f9370000051522ad"
const fallback = {
  from: "2026-10-16T00:00:00.000Z",
  to: "2026-10-16T01:00:00.000Z",
}

test("trace timestamp inference accepts only timestamp-bearing SOFA IDs", () => {
  assert.equal(isSofaTraceId(sofaTraceId), true)
  assert.equal(extractTraceTimestampMs(sofaTraceId), 1403169275002)
  assert.equal(extractTraceTimestampMs(compositeSofaTraceId), 1783932020482)
  assert.equal(extractTraceTimestampMs(randomW3cTraceId), null)
  assert.equal(extractTraceTimestampMs("0".repeat(32)), null)
  assert.deepEqual(
    computeTraceTimeWindow(randomW3cTraceId, fallback.from, fallback.to),
    fallback
  )
  assert.deepEqual(
    computeTraceTimeWindow(sofaTraceId, fallback.from, fallback.to),
    {
      from: new Date(1403169275002 - 30 * 60 * 1000).toISOString(),
      to: new Date(1403169275002 + 30 * 60 * 1000).toISOString(),
    }
  )
})

test("detail time-window resolution uses explicit, legacy, SOFA and bounded fallbacks in order", () => {
  const explicit = new URLSearchParams({
    trace_from: "2026-10-16T00:10:00Z",
    trace_to: "2026-10-16T00:20:00Z",
    from: "2026-10-01T00:00:00Z",
    to: "2026-10-02T00:00:00Z",
  })
  assert.deepEqual(
    resolveTraceDetailTimeWindow(explicit, sofaTraceId, fallback),
    {
      from: "2026-10-16T00:10:00Z",
      to: "2026-10-16T00:20:00Z",
      source: "explicit",
    }
  )

  const legacy = new URLSearchParams({
    from: "2026-10-15T23:50:00Z",
    to: "2026-10-16T00:10:00Z",
  })
  assert.deepEqual(
    resolveTraceDetailTimeWindow(legacy, randomW3cTraceId, fallback),
    {
      from: "2026-10-15T23:50:00Z",
      to: "2026-10-16T00:10:00Z",
      source: "legacy",
    }
  )
  legacy.set("range", "7d")
  assert.deepEqual(
    resolveTraceDetailTimeWindow(legacy, randomW3cTraceId, fallback),
    { ...fallback, source: "fallback" }
  )

  assert.deepEqual(
    resolveTraceDetailTimeWindow(
      new URLSearchParams(),
      compositeSofaTraceId,
      fallback
    ),
    {
      from: new Date(1783932020482 - 30 * 60 * 1000).toISOString(),
      to: new Date(1783932020482 + 30 * 60 * 1000).toISOString(),
      source: "trace-id",
    }
  )
  assert.deepEqual(
    resolveTraceDetailTimeWindow(
      new URLSearchParams(),
      randomW3cTraceId,
      fallback
    ),
    { ...fallback, source: "fallback" }
  )
})

test("offset-free detail bounds use the provider's UTC interpretation", () => {
  assert.equal(
    normalizeTraceTimeBound("2026-12-15T10:00:00"),
    "2026-12-15T10:00:00.000Z"
  )
  assert.equal(
    normalizeTraceTimeBound("2026-12-15 10:00:00.123"),
    "2026-12-15T10:00:00.123Z"
  )
  assert.equal(
    normalizeTraceTimeBound("2026-12-15T10:00:00+08:00"),
    "2026-12-15T10:00:00+08:00"
  )
  assert.equal(normalizeTraceTimeBound("1700000000000"), "1700000000000")
  assert.equal(normalizeTraceTimeBound("2026-02-31T10:00:00"), null)

  assert.deepEqual(
    resolveTraceDetailTimeWindow(
      new URLSearchParams("from=2026-12-15T10:00:00&to=2026-12-15T11:00:00"),
      randomW3cTraceId,
      fallback
    ),
    {
      from: "2026-12-15T10:00:00.000Z",
      to: "2026-12-15T11:00:00.000Z",
      source: "legacy",
    }
  )
})

test("detail bounds validate millisecond, nanosecond and ISO boundaries", () => {
  assert.equal(isValidTraceTimeRange("0", "1"), true)
  assert.equal(isValidTraceTimeRange("1000", "2000"), true)
  assert.equal(
    isValidTraceTimeRange("1000000000000000000", "1000000001000000000"),
    true
  )
  assert.equal(
    isValidTraceTimeRange("2026-10-16T00:00:00Z", "2026-10-16T00:01:00Z"),
    true
  )
  assert.equal(isValidTraceTimeRange("1000", "1000"), false)
  assert.equal(isValidTraceTimeRange("2000", "1000"), false)
  assert.equal(isValidTraceTimeRange("", "1000"), false)
  assert.equal(isValidTraceTimeRange("NaN", "1000"), false)

  const params = new URLSearchParams("trace_from=keep&trace_to=keep")
  setTraceDetailTimeRange(params, { from: "1000", to: "2000" })
  assert.equal(params.get("trace_from"), "1000")
  assert.equal(params.get("trace_to"), "2000")
  setTraceDetailTimeRange(params, { from: "2000", to: "1000" })
  assert.equal(params.has("trace_from"), false)
  assert.equal(params.has("trace_to"), false)
})

test("originating session bounds stay independent from explicit trace bounds", () => {
  const params = new URLSearchParams({
    trace_from: "2026-10-15T23:50:00Z",
    trace_to: "2026-10-16T00:10:06Z",
    trace_session_from: "2026-10-15T23:00:00Z",
    trace_session_to: "2026-10-16T01:00:00Z",
  })
  assert.deepEqual(traceSessionTimeRangeFromUrl(params), {
    from: "2026-10-15T23:00:00Z",
    to: "2026-10-16T01:00:00Z",
  })

  setTraceSessionTimeRange(params, null)
  assert.equal(params.get("trace_session_from"), null)
  assert.equal(params.get("trace_session_to"), null)
  assert.equal(params.get("trace_from"), "2026-10-15T23:50:00Z")
  assert.equal(params.get("trace_to"), "2026-10-16T00:10:06Z")
  assert.equal(traceSessionTimeRangeFromUrl(params), null)

  assert.equal(
    traceSessionTimeRangeFromUrl(
      new URLSearchParams({
        trace_session_from: "2026-10-16T01:00:00Z",
        trace_session_to: "2026-10-15T23:00:00Z",
      })
    ),
    null
  )
})

test("detail links preserve scope while replacing only explicit detail bounds", () => {
  const href = buildTraceDetailHref(
    new URLSearchParams({
      spaceId: "space-a",
      agent: "Codex",
      agent_uuid: "instance-a",
      focus_span: "old-span",
      trace_from: "old-from",
      trace_to: "old-to",
    }),
    randomW3cTraceId,
    { from: "1000", to: "2000" },
    "new-span"
  )
  const url = new URL(href, "https://vision.example")
  assert.equal(url.pathname, "/trace")
  assert.equal(url.searchParams.get("spaceId"), "space-a")
  assert.equal(url.searchParams.get("agent"), "Codex")
  assert.equal(url.searchParams.get("agent_uuid"), "instance-a")
  assert.equal(url.searchParams.get("traceId"), randomW3cTraceId)
  assert.equal(url.searchParams.get("focus_span"), "new-span")
  assert.equal(url.searchParams.get("trace_from"), "1000")
  assert.equal(url.searchParams.get("trace_to"), "2000")

  const unbounded = new URL(
    buildTraceDetailHref(
      new URLSearchParams({ spaceId: "space-a", trace_from: "old-from" }),
      randomW3cTraceId,
      null
    ),
    "https://vision.example"
  )
  assert.equal(unbounded.searchParams.has("trace_from"), false)
  assert.equal(unbounded.searchParams.has("trace_to"), false)
  assert.equal(unbounded.searchParams.has("focus_span"), false)
})

test("searched windows expose named zones, offsets and DST transitions", () => {
  const shanghai = formatTraceTimeRangeDisplay(
    "2026-10-16T00:00:00Z",
    "2026-10-16T01:00:00Z",
    { locale: "en-US", timeZone: "Asia/Shanghai" }
  )
  assert.equal(shanghai?.timeZone, "Asia/Shanghai")
  assert.equal(shanghai?.offset, "UTC+08:00")

  const dst = formatTraceTimeRangeDisplay(
    "2026-03-08T06:30:00Z",
    "2026-03-08T08:30:00Z",
    { locale: "en-US", timeZone: "America/New_York" }
  )
  assert.equal(dst?.offset, "UTC-05:00 → UTC-04:00")

  const milliseconds = formatTraceTimeRangeDisplay(
    "2026-12-15T01:02:03.123Z",
    "2026-12-15T01:02:04.456Z",
    { locale: "en-US", timeZone: "UTC" }
  )
  assert.equal(milliseconds?.offset, "UTC")
  assert.match(milliseconds?.start ?? "", /\.123$/)
  assert.match(milliseconds?.end ?? "", /\.456$/)
  assert.equal(formatTraceTimeRangeDisplay("bad", "also-bad"), null)
})

test("datetime-local adjustment round trips millisecond bounds", () => {
  for (const value of [
    "2026-12-15T01:02:03.000Z",
    "2026-12-15T01:02:03.456Z",
  ]) {
    const input = toDateTimeLocalInputValue(value)
    assert.equal(parseDateTimeLocalInputValue(input), value)
  }
  assert.equal(parseDateTimeLocalInputValue(""), null)
  assert.equal(toDateTimeLocalInputValue("bad"), "")
})

test("datetime-local adjustment exposes repeated fall-back times as offset choices", () => {
  const timeZone = "America/New_York"
  const repeated = "2026-11-01T01:30:00"
  const options = getDateTimeLocalInputOptions(repeated, { timeZone })
  assert.deepEqual(options, [
    { value: "2026-11-01T05:30:00.000Z", offset: "UTC-04:00" },
    { value: "2026-11-01T06:30:00.000Z", offset: "UTC-05:00" },
  ])
  assert.equal(
    resolveDateTimeLocalInputValue(repeated, { timeZone }),
    null,
    "an edited repeated time cannot silently choose its earlier instant"
  )
  assert.equal(
    resolveDateTimeLocalInputValue(repeated, {
      timeZone,
      selectedValue: "2026-11-01T06:30:00.000Z",
    }),
    "2026-11-01T06:30:00.000Z"
  )
  assert.equal(
    resolveDateTimeLocalInputValue(repeated, {
      timeZone,
      selectedValue: "2026-11-01T05:30:00.000Z",
    }),
    "2026-11-01T05:30:00.000Z"
  )
  assert.equal(
    resolveDateTimeLocalInputValue(repeated, {
      timeZone,
      selectedValue: "2026-11-01T07:30:00.000Z",
    }),
    null
  )
  assert.deepEqual(
    getDateTimeLocalInputOptions("2026-03-08T02:30:00", { timeZone }),
    []
  )
  assert.equal(
    resolveDateTimeLocalInputValue("2026-03-08T03:30:00", { timeZone }),
    "2026-03-08T07:30:00.000Z"
  )
})

test("verified onboarding spans produce a fixed detail window", () => {
  const startMs = Date.parse("2026-10-16T00:00:00Z")
  const endMs = Date.parse("2026-10-16T00:00:06Z")
  const window = computeTraceSpansTimeWindow([
    {
      start_time_unix_nano: `${startMs}000000`,
      end_time_unix_nano: `${endMs}000000`,
    },
    {
      start_time_unix_nano: `${startMs + 2000}000000`,
      end_time_unix_nano: `${endMs + 2000}000000`,
    },
  ])
  assert.deepEqual(window, {
    from: new Date(startMs - 10 * 60 * 1000).toISOString(),
    to: new Date(endMs + 2000 + 10 * 60 * 1000).toISOString(),
  })
  assert.equal(
    computeTraceSpansTimeWindow([{ start_time_unix_nano: "bad" }]),
    null
  )
})
