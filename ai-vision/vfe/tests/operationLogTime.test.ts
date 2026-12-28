import assert from "node:assert/strict"
import test from "node:test"

import { formatOperationLogTime } from "../src/pages/settings/operationLogTime.ts"

test("operation times follow the local filter zone across midnight", (t) => {
  const previous = process.env.TZ
  t.after(() => {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  })
  const rows = [
    { time: "2026-12-28 17:39:27", time_iso: "2026-12-28T17:39:27+08:00" },
    { time: "2026-12-28 23:59:59", time_iso: "2026-12-28T23:59:59+08:00" },
    { time: "2026-12-29 00:00:01", time_iso: "2026-12-28T16:00:01Z" },
  ]
  process.env.TZ = "UTC"
  assert.deepEqual(rows.map(formatOperationLogTime), [
    "2026-12-28 09:39:27 UTC+00:00",
    "2026-12-28 15:59:59 UTC+00:00",
    "2026-12-28 16:00:01 UTC+00:00",
  ])
  process.env.TZ = "Asia/Shanghai"
  assert.deepEqual(rows.map(formatOperationLogTime), [
    "2026-12-28 17:39:27 UTC+08:00",
    "2026-12-28 23:59:59 UTC+08:00",
    "2026-12-29 00:00:01 UTC+08:00",
  ])
})

test("legacy timestamps retain their original text without an inferred zone", () => {
  const time = "2026-12-28 17:39:27"
  assert.equal(formatOperationLogTime({ time }), time)
  for (const time_iso of [null, "invalidZ", "2026-12-28T17:39:27"]) {
    assert.equal(formatOperationLogTime({ time, time_iso }), time)
  }
})
