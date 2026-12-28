import assert from "node:assert/strict"
import test from "node:test"
import { JSDOM } from "jsdom"
import * as React from "react"
import * as timeFilter from "../src/lib/timeFilter.ts"
import { nativeUiHarness, uiElements, uiText } from "./nativeUiHarness.ts"

test("operation logs refresh presets on applied filters and pin pagination and custom ranges", async (context) => {
  const dom = new JSDOM("<main></main>")
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import("react-dom/client")
  const root = createRoot(dom.window.document.querySelector("main")!)
  context.after(() => {
    React.act(() => root.unmount())
    dom.window.close()
    Reflect.deleteProperty(globalThis, "document")
    Reflect.deleteProperty(globalThis, "window")
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT")
  })
  context.mock.timers.enable({
    apis: ["Date", "setTimeout"],
    now: Date.UTC(2026, 0, 2),
  })
  const tick = (ms: number) => React.act(() => context.mock.timers.tick(ms))
  let params = new URLSearchParams()
  const harness = nativeUiHarness({
    react: React,
    "@/lib/timeFilter": timeFilter,
    "@/contexts/SpaceContext": {
      useSpace: () => ({ currentSpace: { id: "space-a" } }),
    },
    "@/lib/api": {
      api: {
        get: (url: string) => {
          params = new URL(url, "https://example.test").searchParams
        },
      },
    },
    "@tanstack/react-query": {
      useQuery: ({ queryFn }: { queryFn: () => void }) => {
        queryFn()
        return {
          data: {
            code: 0,
            data: { items: [{ id: 1 }], pagination: { totalPages: 2 } },
          },
        }
      },
    },
    "./OperationLogsTimeFilter": { OperationLogsTimeFilter: "TimeFilter" },
  })
  const { default: OperationLogs } = harness.load<{
    default: () => React.ReactElement
  }>("pages/settings/OperationLogs.tsx")
  let tree: React.ReactElement
  function Fixture() {
    tree = OperationLogs()
    return null
  }
  React.act(() => root.render(React.createElement(Fixture)))
  function trigger(name: string, event: string, value?: unknown) {
    const control = uiElements(tree, name).find(
      (node) => name !== "Button" || uiText(node) === "common.next"
    )
    const handler = control?.props[event]
    assert.equal(typeof handler, "function")
    React.act(() => {
      ;(handler as (arg: unknown) => void)(value)
    })
  }
  const bounds = () => [params.get("from"), params.get("to")]
  const lastThreeHours = () => [
    new Date(Date.now() - 3 * 3600000).toISOString(),
    new Date().toISOString(),
  ]
  const initial = bounds()
  tick(5000)
  trigger("Input", "onChange", { target: { value: " Alice " } })
  tick(349)
  assert.deepEqual(bounds(), initial)
  tick(1)
  assert.equal(params.get("keyword"), "Alice")
  assert.deepEqual(bounds(), lastThreeHours())

  const applied = bounds()
  tick(5000)
  trigger("Button", "onClick")
  assert.equal(params.get("page"), "2")
  assert.deepEqual(bounds(), applied)
  trigger("Select", "onValueChange", "member_change")
  assert.equal(params.get("page"), "1")
  assert.equal(params.get("category"), "member_change")
  assert.deepEqual(bounds(), lastThreeHours())

  const custom = {
    timeRange: "custom",
    isCustom: true,
    fromTimestamp: "2026-01-01T03:00:00.000Z",
    toTimestamp: "2026-01-01T04:00:00.000Z",
  }
  trigger("TimeFilter", "onChange", custom)
  tick(5000)
  trigger("Input", "onChange", { target: { value: "" } })
  tick(350)
  assert.equal(params.has("keyword"), false)
  assert.deepEqual(bounds(), [custom.fromTimestamp, custom.toTimestamp])
  trigger("Select", "onValueChange", "all")
  assert.deepEqual(bounds(), [custom.fromTimestamp, custom.toTimestamp])
})
