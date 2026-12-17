import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import test from "node:test"
import { createInstance } from "i18next"
import { JSDOM } from "jsdom"
import {
  act,
  createElement,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
} from "react"
import { nativeUiHarness } from "./nativeUiHarness.ts"

const require = createRequire(import.meta.url)
const i18n = createInstance()
await i18n.init({
  lng: "en-US",
  resources: {
    "en-US": {
      translation: JSON.parse(
        readFileSync(
          new URL("../src/i18n/locales/en-US.json", import.meta.url),
          "utf8"
        )
      ),
    },
  },
  interpolation: { escapeValue: false },
})

type TraceDetailProps = Record<string, unknown>
type TraceRange = { from: string; to: string }

async function setup(
  options: {
    timeZone?: string
    fromTimestamp?: string
    toTimestamp?: string
    sessionTimeRange?: TraceRange
    successRange?: TraceRange
    successTrace?: Record<string, unknown>
  } = {}
) {
  const dom = new JSDOM("<div id='root'></div>", {
    url: "https://test.invalid",
    pretendToBeVisual: true,
  })
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, value })
  }
  const previousTimeZone = process.env.TZ
  process.env.TZ = options.timeZone ?? "America/New_York"
  const react = require("react")
  const { createRoot } = require("react-dom/client")
  const requestedQueries = new Set<string>()
  const requests: Array<{ from?: string; to?: string }> = []
  const adjustments: TraceRange[] = []
  const sessionNavigation: unknown[][] = []
  const h = nativeUiHarness({
    react: { ...react, default: react },
    "react-i18next": {
      useTranslation: () => ({ t: i18n.t.bind(i18n), i18n }),
    },
    "@tanstack/react-query": {
      useQueryClient: () => ({
        getQueryData: () => undefined,
        removeQueries() {},
      }),
      useQuery: (query: {
        queryKey: unknown[]
        enabled?: boolean
        queryFn: (context: { signal?: AbortSignal }) => Promise<unknown>
      }) => {
        if (query.queryKey[0] === "nativeTraceDetail") {
          if (
            options.successRange &&
            options.successTrace &&
            query.queryKey[7] === options.successRange.from &&
            query.queryKey[8] === options.successRange.to
          ) {
            return {
              data: { code: 0, message: "success", data: options.successTrace },
              dataUpdatedAt: 1,
              isLoading: false,
              isFetching: false,
              isError: false,
              error: null,
              refetch() {},
            }
          }
          if (query.enabled !== false) {
            const key = JSON.stringify(query.queryKey)
            if (!requestedQueries.has(key)) {
              requestedQueries.add(key)
              void query.queryFn({})
            }
          }
          return {
            data: { code: 3019, message: "Telemetry record not found" },
            dataUpdatedAt: 1,
            isLoading: false,
            isFetching: false,
            isError: false,
            error: null,
            refetch() {},
          }
        }
        return {
          data: undefined,
          dataUpdatedAt: 0,
          isLoading: false,
          isFetching: false,
          isError: false,
          error: null,
          refetch() {},
        }
      },
    },
    "./api": {
      fetchNativeTraceDetail: (
        _spaceId: string,
        _traceId: string,
        params: { from?: string; to?: string }
      ) => {
        requests.push(params)
        return new Promise<never>(() => {})
      },
      fetchNativeTraceList: () => new Promise<never>(() => {}),
    },
    "@/components/ui/sheet": {
      Sheet: ({ children }: { children?: ReactNode }) =>
        react.createElement("div", null, children),
      SheetContent: ({ children }: { children?: ReactNode }) =>
        react.createElement("div", null, children),
      SheetTitle: ({ children }: { children?: ReactNode }) =>
        react.createElement("div", null, children),
    },
    "@/components/ui/button": {
      Button: (props: Record<string, unknown>) => {
        const buttonProps = { ...props, type: props.type ?? "button" }
        delete buttonProps.variant
        delete buttonProps.size
        return react.createElement("button", buttonProps)
      },
    },
    "@/components/ui/input": {
      Input: (props: ComponentProps<"input">) =>
        react.createElement("input", props),
    },
  })
  const { NativeTraceDetail } = h.load<{
    NativeTraceDetail: ComponentType<TraceDetailProps>
  }>("components/traces-otel/NativeTraceDetail.tsx")
  const root = createRoot(dom.window.document.getElementById("root")!)
  const detail = {
    spaceId: "space-a",
    traceId: "trace",
    sourceSystem: "signoz",
    fromTimestamp: options.fromTimestamp ?? "2026-11-01T06:30:00.000Z",
    toTimestamp: options.toTimestamp ?? "2026-11-01T08:30:00.000Z",
    sessionTimeRange: options.sessionTimeRange,
    onClose() {},
    onAdjustTimeRange: (range: TraceRange) => adjustments.push(range),
    onNavigateToSession: (...args: unknown[]) => sessionNavigation.push(args),
  } satisfies TraceDetailProps

  async function click(testId: string) {
    const element = dom.window.document.querySelector<HTMLElement>(
      `[data-testid="${testId}"]`
    )
    assert.ok(element, `Expected ${testId}`)
    await act(async () => element.click())
  }

  async function changeInput(testId: string, value: string) {
    const input = dom.window.document.querySelector<HTMLInputElement>(
      `[data-testid="${testId}"]`
    )
    assert.ok(input, `Expected ${testId}`)
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value"
      )?.set?.call(input, value)
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }))
      input.dispatchEvent(new dom.window.Event("change", { bubbles: true }))
    })
  }

  async function changeSelect(testId: string, value: string) {
    const select = dom.window.document.querySelector<HTMLSelectElement>(
      `[data-testid="${testId}"]`
    )
    assert.ok(select, `Expected ${testId}`)
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        dom.window.HTMLSelectElement.prototype,
        "value"
      )?.set?.call(select, value)
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }))
    })
  }

  async function submit() {
    const form = dom.window.document.querySelector<HTMLFormElement>(
      '[data-testid="trace-adjust-form"]'
    )
    assert.ok(form, "Expected the adjusted range form")
    await act(async () => {
      form.dispatchEvent(
        new dom.window.Event("submit", { bubbles: true, cancelable: true })
      )
    })
  }

  return {
    dom,
    detail,
    requests,
    adjustments,
    sessionNavigation,
    async render() {
      await act(async () =>
        root.render(createElement(NativeTraceDetail, detail))
      )
    },
    click,
    changeInput,
    changeSelect,
    submit,
    async close() {
      await act(async () => root.unmount())
      dom.window.close()
      if (previousTimeZone === undefined) delete process.env.TZ
      else process.env.TZ = previousTimeZone
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else Reflect.deleteProperty(globalThis, key)
      }
    },
  }
}

test("offset-free legacy bounds display and retry with the provider's UTC meaning", async () => {
  const ui = await setup({
    timeZone: "Asia/Shanghai",
    fromTimestamp: "2026-12-15T10:00:00",
    toTimestamp: "2026-12-15T11:00:00",
  })
  try {
    await ui.render()
    await ui.click("trace-adjust-range")

    const from = ui.dom.window.document.querySelector<HTMLInputElement>(
      '[data-testid="trace-adjust-from"]'
    )
    const to = ui.dom.window.document.querySelector<HTMLInputElement>(
      '[data-testid="trace-adjust-to"]'
    )
    assert.equal(from?.value.slice(0, 16), "2026-12-15T18:00")
    assert.equal(to?.value.slice(0, 16), "2026-12-15T19:00")

    await ui.changeInput("trace-adjust-to", "2026-12-15T19:30:00")
    await ui.submit()

    const expected = {
      from: "2026-12-15T10:00:00.000Z",
      to: "2026-12-15T11:30:00.000Z",
    }
    assert.deepEqual(ui.adjustments.at(-1), expected)
    assert.equal(ui.requests.at(-1)?.from, expected.from)
    assert.equal(ui.requests.at(-1)?.to, expected.to)
    const searched = ui.dom.window.document.querySelector<HTMLElement>(
      '[data-testid="trace-searched-window"]'
    )
    assert.equal(searched?.dataset.from, expected.from)
    assert.equal(searched?.dataset.to, expected.to)
  } finally {
    await ui.close()
  }
})

test("View Session uses the drawer's adjusted detail window", async () => {
  const adjusted = {
    from: "2026-11-16T08:00:00.000Z",
    to: "2026-11-16T08:06:00.000Z",
  }
  const listWindow = {
    from: "2026-11-15T23:00:00.000Z",
    to: "2026-11-16T01:00:00.000Z",
  }
  const ui = await setup({
    timeZone: "UTC",
    sessionTimeRange: listWindow,
    successRange: adjusted,
    successTrace: {
      traceId: "trace",
      sessionId: "session-from-adjusted-window",
      spans: [
        {
          trace_id: "trace",
          span_id: "root",
          name: "Adjusted trace",
          start_time_unix_nano: adjusted.from,
          end_time_unix_nano: adjusted.to,
          attributes: {
            "gen_ai.conversation.id": "session-from-adjusted-window",
          },
          status: { code: "OK", message: "" },
        },
      ],
    },
  })
  try {
    await ui.render()
    await ui.click("trace-adjust-range")
    await ui.changeInput("trace-adjust-from", "2026-11-16T08:00:00")
    await ui.changeInput("trace-adjust-to", "2026-11-16T08:06:00")
    await ui.submit()

    const viewSession = [
      ...ui.dom.window.document.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.trim() === "View Session")
    assert.ok(
      viewSession,
      "Expected View Session after the adjusted read succeeds"
    )
    await act(async () => viewSession.click())

    assert.deepEqual(ui.sessionNavigation.at(-1), [
      "session-from-adjusted-window",
      "trace",
      adjusted,
    ])
  } finally {
    await ui.close()
  }
})

test("editing only the end bound preserves an untouched fall-back start instant", async () => {
  const ui = await setup()
  try {
    await ui.render()
    await ui.click("trace-adjust-range")

    const from = ui.dom.window.document.querySelector<HTMLInputElement>(
      '[data-testid="trace-adjust-from"]'
    )
    const to = ui.dom.window.document.querySelector<HTMLInputElement>(
      '[data-testid="trace-adjust-to"]'
    )
    const fromOffset = ui.dom.window.document.querySelector<HTMLSelectElement>(
      '[data-testid="trace-adjust-from-offset"]'
    )
    assert.equal(from?.value.slice(0, 16), "2026-11-01T01:30")
    assert.equal(to?.value.slice(0, 16), "2026-11-01T03:30")
    assert.ok(
      fromOffset,
      "The repeated local start time exposes offset choices"
    )
    assert.equal(fromOffset.value, "2026-11-01T06:30:00.000Z")
    assert.deepEqual(
      [...fromOffset.options].map((option) => [
        option.value,
        option.textContent,
      ]),
      [
        ["", "Choose UTC offset"],
        ["2026-11-01T05:30:00.000Z", "UTC-04:00"],
        ["2026-11-01T06:30:00.000Z", "UTC-05:00"],
      ]
    )
    assert.equal(
      ui.dom.window.document.querySelector(
        '[data-testid="trace-adjust-to-offset"]'
      ),
      null
    )

    await ui.changeInput("trace-adjust-to", "2026-11-01T04:00:00")
    await ui.submit()

    const expected = {
      from: "2026-11-01T06:30:00.000Z",
      to: "2026-11-01T09:00:00.000Z",
    }
    assert.deepEqual(ui.adjustments.at(-1), expected)
    assert.equal(ui.requests.at(-1)?.from, expected.from)
    assert.equal(ui.requests.at(-1)?.to, expected.to)
    const searched = ui.dom.window.document.querySelector<HTMLElement>(
      '[data-testid="trace-searched-window"]'
    )
    assert.equal(searched?.dataset.from, expected.from)
    assert.equal(searched?.dataset.to, expected.to)
  } finally {
    await ui.close()
  }
})

test("a changed repeated local time requires an explicit UTC offset", async () => {
  const ui = await setup()
  try {
    await ui.render()
    await ui.click("trace-adjust-range")
    await ui.changeInput("trace-adjust-from", "2026-11-01T01:45:00")

    const offsetSelect =
      ui.dom.window.document.querySelector<HTMLSelectElement>(
        '[data-testid="trace-adjust-from-offset"]'
      )
    assert.ok(offsetSelect)
    assert.equal(offsetSelect.value, "")
    await ui.submit()
    assert.equal(ui.adjustments.length, 0)
    assert.equal(
      ui.dom.window.document.querySelector('[role="alert"]')?.textContent,
      "Enter a valid start and end time. The end must be after the start."
    )

    await ui.changeSelect(
      "trace-adjust-from-offset",
      "2026-11-01T05:45:00.000Z"
    )
    assert.equal(ui.dom.window.document.querySelector('[role="alert"]'), null)
    await ui.submit()

    const expected = {
      from: "2026-11-01T05:45:00.000Z",
      to: "2026-11-01T08:30:00.000Z",
    }
    assert.deepEqual(ui.adjustments.at(-1), expected)
    assert.equal(ui.requests.at(-1)?.from, expected.from)
    assert.equal(ui.requests.at(-1)?.to, expected.to)
  } finally {
    await ui.close()
  }
})
