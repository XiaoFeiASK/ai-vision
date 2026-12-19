import assert from "node:assert/strict"
import test from "node:test"
import { nativeTraces } from "../src/components/traces/assistant/evidence.ts"
import {
  comparePeriods,
  previousRange,
  type PeriodRequest,
} from "../src/components/traces/assistant/period.ts"

const current = {
  from: "2026-03-08T01:30:00-05:00",
  to: "2026-03-08T03:30:00-04:00",
}
const previous = { from: "2026-03-08T05:30:00.000Z", to: current.from }
const meta = { page: 2, limit: 20, totalItems: 23, totalPages: 2 }

test("the adjacent window preserves elapsed time across DST and rejects invalid bounds", () => {
  assert.deepEqual(previousRange(current), previous)
  for (const to of ["", "invalid", current.from, previous.from]) {
    assert.equal(previousRange({ ...current, to }), null)
  }
})

test("framework links accept epoch milliseconds on either boundary", () => {
  const from = "1792108800000"
  const to = "1792112400000"
  const expected = {
    from: "2026-10-15T23:00:00.000Z",
    to: "2026-10-16T00:00:00.000Z",
  }
  assert.deepEqual(previousRange({ from, to }), expected)
  assert.deepEqual(
    previousRange({ from, to: "2026-10-16T03:00:00+02:00" }),
    expected
  )
  assert.deepEqual(previousRange({ from: expected.to, to }), expected)
  assert.equal(previousRange({ from: to, to: from }), null)
  assert.equal(previousRange({ from: "8640000000000001", to }), null)
})

test("AVA compares only reported measurements and keeps previous IO out of the result", async () => {
  const controller = new AbortController()
  const request: PeriodRequest = {
    ...current,
    source: "signoz",
    meta,
    async load(range, signal) {
      assert.deepEqual(range, previous)
      assert.equal(signal, controller.signal)
      return {
        data: {
          data: [
            {
              trace_id: "private-previous",
              "attributes.gen_ai.input.messages": "private-prompt",
              status_code: 1,
              start_time_unix_nano: previous.from,
              end_time_unix_nano: "2026-03-08T05:30:01.500Z",
            },
          ],
          meta: { ...meta, totalItems: 21 },
        },
      }
    },
  }
  const rows = nativeTraces([
    { trace_id: "private-a", status_code: 2, usage: { total: 100 } },
    { trace_id: "private-b", status_code: 1, usage: { total: 0 } },
    { trace_id: "private-c", status_code: 0 },
  ])
  const result = await comparePeriods(
    request,
    rows,
    previous,
    controller.signal
  )
  assert.deepEqual(result.current.errors, { value: 50, count: 2 })
  assert.deepEqual(result.current.tokens, { value: 50, count: 2 })
  assert.deepEqual(result.current.latency, { value: null, count: 0 })
  assert.deepEqual(result.previous.tokens, { value: null, count: 0 })
  assert.deepEqual(result.previous.errors, { value: 0, count: 1 })
  assert.deepEqual(result.previous.p95, { value: 1500, count: 1 })
  assert.doesNotMatch(JSON.stringify(result), /private/)
})

test("an empty page from an incomplete scan is not a zero rate or an exact count", async () => {
  const result = await comparePeriods(
    {
      ...current,
      source: "langfuse",
      meta,
      load: async () => ({
        data: { data: [], meta: { ...meta, complete: false, totalItems: 18 } },
      }),
    },
    [],
    previous,
    new AbortController().signal
  )
  assert.equal(result.previous.lowerBound, true)
  assert.equal(result.previous.size, 0)
  assert.equal(result.previous.total, 18)
  assert.deepEqual(result.previous.errors, { value: null, count: 0 })
  assert.deepEqual(result.previous.p95, { value: null, count: 0 })
})

test("changing scope or receiving the wrong page prevents stale comparisons", async () => {
  const controller = new AbortController()
  const request: PeriodRequest = {
    ...current,
    meta,
    source: "signoz",
    load: async () => ({ data: { data: [], meta: { ...meta, page: 1 } } }),
  }
  await assert.rejects(
    comparePeriods(request, [], previous, controller.signal),
    /Mismatched/
  )
  const pending = comparePeriods(request, [], previous, controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: "AbortError" })
})

test("calendar selections use the displayed zone, relative durations use fixed instants", async () => {
  const { questionTime } =
    await import("../src/components/traces/assistant/questionTime.ts")
  const range = { from: "2026-12-17T06:00:00Z", to: "2026-12-17T09:00:00Z" }
  const now = Date.parse("2026-12-18T10:00:00Z")
  const parse = (q: string) => questionTime(q, range, now, "Asia/Shanghai")
  const november = {
    from: "2026-10-31T16:00:00.000Z",
    to: "2026-11-30T16:00:00.000Z",
  }
  for (const q of [
    "11 月 o3 的费用",
    "How much in November?",
    "2026年十一月",
    "先月の料金",
    "上个月",
    "last month",
    "November 2026",
  ])
    assert.deepEqual(parse(q)?.options, [november], q)
  const dated = "api/test-2026-10-17"
  assert.equal(parse(dated), null)
  assert.equal(parse("11月 " + dated)?.question, dated)
  for (const q of ["过去24h", "直近24時間", "last 24 hours", "最近一天"]) {
    assert.deepEqual(
      parse(q)?.options.map((x) => x.from),
      ["2026-12-17T10:00:00.000Z", "2026-12-16T09:00:00.000Z"],
      q
    )
  }
  for (const q of ["0月", "13月", "11月和12月", "November 15", "近0天"])
    assert.deepEqual(parse(q)?.options, [], q)
  const ny = (date: string, q: string) =>
    questionTime(q, range, Date.parse(date), "America/New_York")!.options[0]
  const hours = (x: typeof range) =>
    (Date.parse(x.to) - Date.parse(x.from)) / 3600000
  assert.equal(hours(ny("2026-03-09T12:00Z", "yesterday")), 23)
  assert.equal(hours(ny("2026-11-02T12:00Z", "昨日")), 25)
  assert.equal(hours(ny("2026-01-01T12:00Z", "2024年2月")), 29 * 24)
  assert.equal(
    ny("2026-01-01T12:00Z", "上个月").from,
    "2025-12-01T05:00:00.000Z"
  )
})
