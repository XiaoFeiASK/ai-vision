import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import { JSDOM } from "jsdom"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { nativeUiHarness } from "./nativeUiHarness.ts"

const require = createRequire(import.meta.url)

type ApiBusinessErrorConstructor = new (
  code: number | string,
  message: string,
  statusCode?: number,
  data?: unknown,
  retryAfter?: string | null,
  retryAfterObservedAt?: number
) => Error & {
  code: number | string
  statusCode?: number
  retryAfter?: string | null
  retryAfterObservedAt?: number
}

function loadApi() {
  return nativeUiHarness({
    "@/lib/schemas/space": {
      spaceListResponseSchema: { parse: (value: unknown) => value },
      spaceDetailResponseSchema: { parse: (value: unknown) => value },
    },
  }).load<{
    ApiBusinessError: ApiBusinessErrorConstructor
    api: {
      get: <T>(path: string) => Promise<T>
    }
  }>("lib/api.ts")
}

function loadTraceModules(
  apiModule: ReturnType<typeof loadApi>,
  queryClient: Record<string, unknown>
) {
  const react = require("react")
  const harness = nativeUiHarness({
    react: { ...react, default: react },
    "@/lib/api": apiModule,
    "@tanstack/react-query": {
      useQueryClient: () => queryClient,
      useQuery: () => ({}),
    },
  })
  const retryAfter = harness.load<{
    parseTraceRetryAfter: (
      value: string | null | undefined,
      now?: number
    ) => {
      raw: string
      delayMs: number
      retryAt: number
      source: "delta-seconds" | "http-date"
    } | null
    parseTraceErrorRetryAfter: (
      error: unknown,
      fallbackNow?: number
    ) => {
      raw: string
      delayMs: number
      retryAt: number
      source: "delta-seconds" | "http-date"
    } | null
  }>("agents/traces/traceRetryAfter.ts")
  const preparation = harness.load<{
    traceListRetryPolicy: (
      queryClient: Record<string, unknown>,
      queryKey: readonly unknown[]
    ) => {
      retry: (failureCount: number, error: Error) => boolean
      retryDelay: (failureCount: number, error: Error) => number
    }
  }>("agents/traces/tracePreparation.ts")
  const refresh = harness.load<{
    useTraceListRetention: <T>(props: {
      queryKey: readonly unknown[]
      identity?: string
      data: T | undefined
      dataUpdatedAt?: number
      error?: Error | null
      failureReason?: Error | null
      isError: boolean
    }) => {
      selection: string
      staleData?: T
      staleUpdatedAt?: number
      retryAfter: {
        raw: string
        delayMs: number
        retryAt: number
        source: "delta-seconds" | "http-date"
      } | null
      cooldownUntil: number | null
      isStale: boolean
      busyError: Error | null
    }
    useTraceListRefresh: (props: {
      refresh?: {
        requestedTick: number
        manualTick: number
        timeSelectionKey: string
        admit: () => void
      }
      queryKey: readonly unknown[]
      fetchStatus: "idle" | "fetching" | "paused"
      localSort?: string
      error?: Error | null
      failureReason?: Error | null
      cooldownUntil?: number | null
      enabled: boolean
      suspendTimer?: boolean
    }) => void
  }>("agents/traces/useTraceListRefresh.ts")
  return {
    ...retryAfter,
    ...preparation,
    ...refresh,
  }
}

function loadRetryNotice() {
  const react = require("react")
  const labels: Record<string, string> = {
    "metrics.refreshFailedRetained": "Refresh failed; showing previous results",
    "metrics.lastQuerySuccess": "Last successful query: {{time}}",
    "metrics.errorDetails": "Error details",
    "traceLabels.listBusy": "This query could not be completed right now.",
    "traceLabels.retryAfterSeconds": "Retry in {{seconds}}s.",
    "traceLabels.retryAfterDate": "Retry after {{time}}.",
    "traceLabels.retryWhenReady": "Retry when you are ready.",
    "common.retry": "Retry",
  }
  const t = (key: string, values: Record<string, unknown> = {}) =>
    (labels[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, name) =>
      String(values[name] ?? "")
    )
  return nativeUiHarness({
    react: { ...react, default: react },
    "react-i18next": {
      useTranslation: () => ({
        t,
        i18n: { language: "en-US" },
      }),
    },
    "lucide-react": { RefreshCw: () => null },
    "@/components/ui/button": {
      Button: (props: Record<string, unknown>) =>
        react.createElement(
          "button",
          props,
          props.children as ReturnType<typeof react.createElement>
        ),
    },
  }).load<{
    TraceListRetryNotice: (props: {
      stale?: boolean
      updatedAt?: number
      retryAfter: {
        raw: string
        delayMs: number
        retryAt: number
        source: "delta-seconds" | "http-date"
      } | null
      cooldownUntil: number | null
      errorDetail?: string
      onRetry: () => void
    }) => unknown
  }>("agents/traces/TraceListRetryNotice.tsx")
}

function withDom() {
  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true })
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [name, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { value, configurable: true })
  }
  return {
    dom,
    close() {
      dom.window.close()
      for (const [name, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    },
  }
}

test("Retry-After parses delta-seconds and HTTP dates and rejects malformed waits", () => {
  const now = Date.UTC(2026, 11, 15, 0, 0, 0)
  const api = loadApi()
  const modules = loadTraceModules(api, {})

  assert.deepEqual(modules.parseTraceRetryAfter(" 12 ", now), {
    raw: "12",
    delayMs: 12_000,
    retryAt: now + 12_000,
    source: "delta-seconds",
  })
  assert.deepEqual(
    modules.parseTraceRetryAfter("Tue, 15 Dec 2026 00:01:05 GMT", now),
    {
      raw: "Tue, 15 Dec 2026 00:01:05 GMT",
      delayMs: 65_000,
      retryAt: now + 65_000,
      source: "http-date",
    }
  )
  assert.equal(
    modules.parseTraceRetryAfter("Tue, 15 Dec 2026 00:00:00 GMT", now)?.delayMs,
    0
  )

  for (const value of [
    "",
    " ",
    "-1",
    "1.5",
    "soon",
    "Tue, 15 Dec 2026 00:01:05 UTC",
    "Tue, 15 Dec 2026 25:01:05 GMT",
    "Tue, 99 Dec 2026 00:01:05 GMT",
    "9007199254740992",
    "999999999999999",
    null,
    undefined,
  ]) {
    assert.equal(modules.parseTraceRetryAfter(value, now), null)
  }
})

test("Retry-After preserves the response observation time across delayed renders", () => {
  const observedAt = Date.UTC(2026, 11, 15, 0, 0, 0)
  const error = new Error("busy") as Error & {
    retryAfter: string
    retryAfterObservedAt: number
  }
  error.retryAfter = "8"
  error.retryAfterObservedAt = observedAt
  const modules = loadTraceModules(loadApi(), {})

  assert.deepEqual(
    modules.parseTraceErrorRetryAfter(error, observedAt + 20_000),
    {
      raw: "8",
      delayMs: 8_000,
      retryAt: observedAt + 8_000,
      source: "delta-seconds",
    }
  )
})

test("retry notice marks stale rows, shows the supplied wait, and falls back to generic copy", async () => {
  const dom = withDom()
  const react = require("react")
  const { TraceListRetryNotice } = loadRetryNotice()
  const root = createRoot(dom.dom.window.document.getElementById("root")!)
  const observedAt = Date.now()
  const updatedAt = observedAt - 60_000
  let retries = 0
  const render = async (props: Record<string, unknown>) => {
    await act(async () =>
      root.render(react.createElement(TraceListRetryNotice, props))
    )
  }
  try {
    await render({
      stale: true,
      updatedAt,
      retryAfter: {
        raw: "12",
        delayMs: 12_000,
        retryAt: observedAt + 12_000,
        source: "delta-seconds",
      },
      cooldownUntil: observedAt + 12_000,
      onRetry: () => {
        retries += 1
      },
    })
    const host = dom.dom.window.document.getElementById("root")!
    assert.match(
      host.textContent ?? "",
      /Refresh failed; showing previous results/
    )
    assert.match(host.textContent ?? "", /Last successful query:/)
    assert.match(host.textContent ?? "", /Retry in 12s\./)
    assert.equal(
      host.querySelector("time")?.getAttribute("dateTime"),
      new Date(updatedAt).toISOString()
    )
    await act(async () => host.querySelector("button")!.click())
    assert.equal(retries, 1)

    await render({
      retryAfter: null,
      cooldownUntil: null,
      onRetry: () => {},
    })
    assert.match(
      host.textContent ?? "",
      /This query could not be completed right now\./
    )
    assert.match(host.textContent ?? "", /Retry when you are ready\./)
    assert.doesNotMatch(host.textContent ?? "", /Retry in \d+s\./)

    const retryAt = Date.now() + 65_000
    await render({
      retryAfter: {
        raw: "Tue, 15 Dec 2026 00:01:05 GMT",
        delayMs: 65_000,
        retryAt,
        source: "http-date",
      },
      cooldownUntil: retryAt,
      onRetry: () => {},
    })
    assert.match(host.textContent ?? "", /Retry in \d+s\./)
    assert.match(host.textContent ?? "", /Retry after /)
    assert.ok(
      Array.from(host.querySelectorAll("time")).some(
        (time) =>
          time.getAttribute("dateTime") === new Date(retryAt).toISOString()
      )
    )
  } finally {
    await act(async () => root.unmount())
    dom.close()
  }
})

test("API errors preserve Retry-After for JSON and plain HTTP failures", async () => {
  const dom = withDom()
  const previousFetch = globalThis.fetch
  try {
    const apiModule = loadApi()
    const requests: Array<{ url: string; headers: Headers }> = []
    globalThis.fetch = async (input, init) => {
      const url = String(input)
      requests.push({
        url,
        headers: new Headers(init?.headers),
      })
      if (url.endsWith("/json")) {
        return new Response(
          JSON.stringify({ code: 3037, message: "query busy" }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": "7",
            },
          }
        )
      }
      if (url.endsWith("/missing")) {
        return new Response(
          JSON.stringify({ code: 3037, message: "query busy" }),
          {
            status: 429,
            headers: { "Content-Type": "application/json" },
          }
        )
      }
      return new Response("busy", {
        status: 429,
        headers: { "Retry-After": "11" },
      })
    }

    for (const [path, retryAfter] of [
      ["/json", "7"],
      ["/plain", "11"],
    ] as const) {
      const before = Date.now()
      await assert.rejects(apiModule.api.get(path), (error: unknown) => {
        const failure = error as Error & {
          code?: number
          statusCode?: number
          retryAfter?: string
          retryAfterObservedAt?: number
        }
        assert.equal(failure.statusCode, 429)
        assert.equal(failure.retryAfter, retryAfter)
        assert.ok(
          failure.retryAfterObservedAt !== undefined &&
            failure.retryAfterObservedAt >= before
        )
        if (path === "/json") {
          assert.ok(failure instanceof apiModule.ApiBusinessError)
          assert.equal(failure.code, 3037)
        }
        return true
      })
    }
    await assert.rejects(apiModule.api.get("/missing"), (error: unknown) => {
      const failure = error as Error & {
        code?: number
        statusCode?: number
        retryAfter?: string | null
        retryAfterObservedAt?: number
      }
      assert.equal(failure.code, 3037)
      assert.equal(failure.statusCode, 429)
      assert.equal(failure.retryAfter, null)
      assert.equal(failure.retryAfterObservedAt, undefined)
      return true
    })
    assert.deepEqual(
      requests.map(({ url }) => url),
      ["/api/v1/json", "/api/v1/plain", "/api/v1/missing"]
    )
  } finally {
    globalThis.fetch = previousFetch
    dom.close()
  }
})

test("API errors anchor Retry-After to response arrival rather than body parsing", async () => {
  const dom = withDom()
  const previousFetch = globalThis.fetch
  const previousNow = Date.now
  let now = 10_000
  try {
    Date.now = () => now
    const apiModule = loadApi()
    globalThis.fetch = async () => {
      const response = new Response(
        JSON.stringify({ code: 3037, message: "query busy" }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "5",
          },
        }
      )
      const readBody = response.text.bind(response)
      response.text = async () => {
        now = 25_000
        return readBody()
      }
      return response
    }

    await assert.rejects(apiModule.api.get("/delayed"), (error: unknown) => {
      const failure = error as Error & {
        retryAfterObservedAt?: number
      }
      assert.equal(failure.retryAfterObservedAt, 10_000)
      return true
    })
  } finally {
    globalThis.fetch = previousFetch
    Date.now = previousNow
    dom.close()
  }
})

test("same-query busy refreshes retain the last confirmed rows and then clear on success", async () => {
  const dom = withDom()
  const apiModule = loadApi()
  const observedAt = Date.UTC(2026, 11, 15, 0, 0, 0)
  const busy = new apiModule.ApiBusinessError(
    3037,
    "query busy",
    429,
    undefined,
    "5"
  ) as Error & { retryAfterObservedAt?: number }
  busy.retryAfterObservedAt = observedAt
  const modules = loadTraceModules(apiModule, {})
  const root = createRoot(dom.dom.window.document.getElementById("root")!)
  let latest: ReturnType<typeof modules.useTraceListRetention<{ id: string }>>
  const queryKey = [
    "nativeTraceList",
    "space",
    "agent",
    "signoz",
    1,
    20,
    "time",
    "timestamp.desc",
    "env=prod",
    ["2026-12-15T00:00:00Z", "2026-12-16T00:00:00Z", 1],
  ] as const
  const first = { id: "trace-a" }
  const second = { id: "trace-b" }
  function Probe(props: Parameters<typeof modules.useTraceListRetention>[0]) {
    latest = modules.useTraceListRetention(props)
    return createElement("div")
  }
  const render = async (
    props: Parameters<typeof modules.useTraceListRetention>[0]
  ) => {
    await act(async () => root.render(createElement(Probe, props)))
  }
  try {
    await render({
      queryKey,
      data: first,
      dataUpdatedAt: 1_000,
      isError: false,
    })
    assert.equal(latest!.isStale, false)
    assert.equal(latest!.retryAfter, null)

    await render({
      queryKey,
      data: first,
      dataUpdatedAt: 1_000,
      error: busy,
      failureReason: busy,
      isError: true,
    })
    assert.equal(latest!.isStale, true)
    assert.equal(latest!.staleData, first)
    assert.equal(latest!.staleUpdatedAt, 1_000)
    assert.equal(latest!.cooldownUntil, observedAt + 5_000)
    assert.equal(latest!.retryAfter?.source, "delta-seconds")

    await render({
      queryKey,
      data: second,
      dataUpdatedAt: 2_000,
      isError: false,
    })
    assert.equal(latest!.isStale, false)
    assert.equal(latest!.staleData, undefined)
    assert.equal(latest!.retryAfter, null)

    await render({
      queryKey,
      data: second,
      dataUpdatedAt: 2_000,
      error: busy,
      failureReason: busy,
      isError: true,
    })
    assert.equal(latest!.staleData, second)
    assert.equal(latest!.staleUpdatedAt, 2_000)
  } finally {
    await act(async () => root.unmount())
    dom.close()
  }
})

test("HTTP-date waits derive a cooldown from the response observation time", async () => {
  const dom = withDom()
  const apiModule = loadApi()
  const observedAt = Date.UTC(2026, 11, 15, 0, 0, 0)
  const retryAt = observedAt + 65_000
  const busy = new apiModule.ApiBusinessError(
    3037,
    "query busy",
    429,
    undefined,
    "Tue, 15 Dec 2026 00:01:05 GMT",
    observedAt
  )
  const modules = loadTraceModules(apiModule, {})
  const root = createRoot(dom.dom.window.document.getElementById("root")!)
  let latest: ReturnType<typeof modules.useTraceListRetention<{ id: string }>>
  const queryKey = [
    "nativeTraceList",
    "space",
    "agent",
    "signoz",
    1,
    20,
    "time",
    "timestamp.desc",
    "env=prod",
    ["2026-12-15T00:00:00Z", "2026-12-16T00:00:00Z", 1],
  ] as const
  const data = { id: "trace-a" }
  function Probe(props: Parameters<typeof modules.useTraceListRetention>[0]) {
    latest = modules.useTraceListRetention(props)
    return createElement("div")
  }
  const render = async (
    props: Parameters<typeof modules.useTraceListRetention>[0]
  ) => {
    await act(async () => root.render(createElement(Probe, props)))
  }
  try {
    await render({
      queryKey,
      data,
      dataUpdatedAt: 1_000,
      isError: false,
    })
    await render({
      queryKey,
      data,
      dataUpdatedAt: 1_000,
      error: busy,
      failureReason: busy,
      isError: true,
    })
    assert.equal(latest!.isStale, true)
    assert.equal(latest!.staleData, data)
    assert.equal(latest!.retryAfter?.source, "http-date")
    assert.equal(latest!.retryAfter?.delayMs, 65_000)
    assert.equal(latest!.cooldownUntil, retryAt)
  } finally {
    await act(async () => root.unmount())
    dom.close()
  }
})

test("busy retention is scoped to the full query identity and excludes capacity errors", async () => {
  const dom = withDom()
  const apiModule = loadApi()
  const observedAt = Date.UTC(2026, 11, 15, 0, 0, 0)
  const busy = new apiModule.ApiBusinessError(
    3037,
    "query busy",
    429,
    undefined,
    "5"
  ) as Error & { retryAfterObservedAt?: number }
  busy.retryAfterObservedAt = observedAt
  const capacity = new apiModule.ApiBusinessError(3036, "too large", 413)
  const modules = loadTraceModules(apiModule, {})
  const root = createRoot(dom.dom.window.document.getElementById("root")!)
  type Props = Parameters<typeof modules.useTraceListRetention>[0]
  let latest: ReturnType<typeof modules.useTraceListRetention<{ id: string }>>
  const baseKey = [
    "nativeTraceList",
    "space",
    "agent",
    "signoz",
    1,
    20,
    "time-a",
    "timestamp.desc",
    "env=prod",
    ["from-a", "to-a", 1],
  ] as const
  const data = { id: "retained" }
  function Probe(props: Props) {
    latest = modules.useTraceListRetention(props)
    return createElement("div")
  }
  const render = async (props: Props) => {
    await act(async () => root.render(createElement(Probe, props)))
  }
  try {
    await render({
      queryKey: baseKey,
      data,
      dataUpdatedAt: 1_000,
      isError: false,
    })

    const variants: Array<{
      queryKey: readonly unknown[]
      identity?: string
    }> = [
      {
        queryKey: [...baseKey.slice(0, 8), "env=staging", baseKey[9]],
      },
      {
        queryKey: [...baseKey.slice(0, 4), 2, ...baseKey.slice(5)],
      },
      {
        queryKey: [...baseKey.slice(0, 6), "time-b", ...baseKey.slice(7)],
      },
      {
        queryKey: [...baseKey.slice(0, 9), ["from-b", "to-b", 2]],
      },
      {
        queryKey: [...baseKey.slice(0, 3), "other-source", ...baseKey.slice(4)],
      },
      {
        queryKey: [...baseKey.slice(0, 2), "other-agent", ...baseKey.slice(3)],
      },
      {
        queryKey: [...baseKey.slice(0, 1), "other-space", ...baseKey.slice(2)],
      },
      { queryKey: baseKey, identity: "timestamp.asc" },
    ]
    for (const variant of variants) {
      await render({
        ...variant,
        data,
        dataUpdatedAt: 1_000,
        error: busy,
        failureReason: busy,
        isError: true,
      })
      assert.equal(latest!.isStale, false)
      assert.equal(latest!.staleData, undefined)
    }

    await render({
      queryKey: [...baseKey.slice(0, 9), ["from-a", "to-a", 2]],
      data,
      dataUpdatedAt: 1_000,
      error: busy,
      failureReason: busy,
      isError: true,
    })
    assert.equal(latest!.isStale, true)
    assert.equal(latest!.staleData, data)

    // Returning to the same cached payload under a new client-side sort must
    // not relabel it as confirmed data for that new selection.
    await render({
      queryKey: baseKey,
      identity: "timestamp.asc",
      data,
      dataUpdatedAt: 1_000,
      isError: false,
    })
    await render({
      queryKey: baseKey,
      identity: "timestamp.asc",
      data,
      dataUpdatedAt: 1_000,
      error: busy,
      failureReason: busy,
      isError: true,
    })
    assert.equal(latest!.isStale, false)

    await render({
      queryKey: baseKey,
      data,
      dataUpdatedAt: 1_000,
      error: capacity,
      failureReason: capacity,
      isError: true,
    })
    assert.equal(latest!.isStale, false)
    assert.equal(latest!.busyError, null)

    const noWait = new apiModule.ApiBusinessError(3037, "busy", 429)
    await render({
      queryKey: baseKey,
      data,
      dataUpdatedAt: 1_000,
      error: noWait,
      failureReason: noWait,
      isError: true,
    })
    assert.equal(latest!.isStale, true)
    assert.equal(latest!.staleData, data)
    assert.equal(latest!.retryAfter, null)
    assert.equal(latest!.cooldownUntil, null)
  } finally {
    await act(async () => root.unmount())
    dom.close()
  }
})

test("missing waits use generic retry behavior while bounded busy retries honor Retry-After", () => {
  const apiModule = loadApi()
  const queryClient = {
    getQueryDefaults: () => ({}),
    getDefaultOptions: () => ({ queries: { retryDelay: 750 } }),
  }
  const modules = loadTraceModules(apiModule, queryClient)
  const observedAt = Date.UTC(2026, 11, 15, 0, 0, 0)
  const busyError = (retryAfter?: string, code = 3037, status = 429) => {
    const error = new apiModule.ApiBusinessError(
      code,
      "busy",
      status,
      undefined,
      retryAfter
    ) as Error & { retryAfterObservedAt?: number }
    if (retryAfter) error.retryAfterObservedAt = observedAt
    return error
  }

  const withWait = modules.traceListRetryPolicy(queryClient, [
    "nativeTraceList",
    "space",
  ])
  const delayed = busyError("12")
  assert.equal(withWait.retry(0, delayed), true)
  assert.equal(withWait.retryDelay(0, delayed), 12_000)
  assert.equal(withWait.retry(1, delayed), false)

  const dated = busyError("Tue, 15 Dec 2026 00:01:05 GMT")
  const datedPolicy = modules.traceListRetryPolicy(queryClient, [
    "nativeTraceList",
    "space",
  ])
  assert.equal(datedPolicy.retry(0, dated), true)
  assert.equal(datedPolicy.retryDelay(0, dated), 65_000)
  assert.equal(datedPolicy.retry(1, dated), false)

  const withoutWait = modules.traceListRetryPolicy(queryClient, [
    "nativeTraceList",
    "space",
  ])
  const generic = busyError()
  assert.equal(withoutWait.retry(0, generic), true)
  assert.equal(withoutWait.retryDelay(0, generic), 750)
  assert.equal(withoutWait.retry(1, generic), false)

  const malformed = modules.traceListRetryPolicy(queryClient, [
    "nativeTraceList",
    "space",
  ])
  assert.equal(malformed.retry(0, busyError("later")), true)

  const tooLong = modules.traceListRetryPolicy(queryClient, [
    "nativeTraceList",
    "space",
  ])
  assert.equal(tooLong.retry(0, busyError("2147484")), false)

  const capacity = modules.traceListRetryPolicy(queryClient, [
    "nativeTraceList",
    "space",
  ])
  assert.equal(capacity.retry(0, busyError(undefined, 3036, 413)), false)
  assert.equal(capacity.retry(0, busyError(undefined, 413, 413)), false)
  const plainCapacity = new Error("HTTP 413: too large") as Error & {
    statusCode: number
  }
  plainCapacity.statusCode = 413
  const plainCapacityPolicy = modules.traceListRetryPolicy(queryClient, [
    "nativeTraceList",
    "space",
  ])
  assert.equal(plainCapacityPolicy.retry(0, plainCapacity), false)

  const plainHttp = new Error("HTTP 429: busy") as Error & {
    statusCode: number
    retryAfter: string
    retryAfterObservedAt: number
  }
  plainHttp.statusCode = 429
  plainHttp.retryAfter = "9"
  plainHttp.retryAfterObservedAt = observedAt
  const httpPolicy = modules.traceListRetryPolicy(queryClient, [
    "nativeTraceList",
    "space",
  ])
  assert.equal(httpPolicy.retry(0, plainHttp), true)
  assert.equal(httpPolicy.retryDelay(0, plainHttp), 9_000)
})

test("busy cooldowns suppress rolling timers and manual retry replays the exact query", async () => {
  const dom = withDom()
  const apiModule = loadApi()
  const observedAt = Date.UTC(2026, 11, 15, 0, 0, 0)
  const busy = new apiModule.ApiBusinessError(
    3037,
    "query busy",
    429,
    undefined,
    "10"
  ) as Error & { retryAfterObservedAt?: number }
  busy.retryAfterObservedAt = observedAt
  const refetches: Array<{ queryKey: readonly unknown[]; exact?: boolean }> = []
  let admitted = 0
  const queryClient = {
    getQueryState: () => ({ fetchStatus: "idle" }),
    refetchQueries: async (filters: {
      queryKey: readonly unknown[]
      exact?: boolean
    }) => {
      refetches.push(filters)
    },
  }
  const modules = loadTraceModules(apiModule, queryClient)
  const queryKey = [
    "nativeTraceList",
    "space",
    "agent",
    "prod",
    1,
    "timestamp.desc",
    ["from", "to", 1],
  ] as const
  const refresh = {
    requestedTick: 0,
    manualTick: 0,
    timeSelectionKey: "fixed-time",
    admit: () => {
      admitted += 1
    },
  }
  function Probe(props: Parameters<typeof modules.useTraceListRefresh>[0]) {
    modules.useTraceListRefresh(props)
    return createElement("div")
  }
  const root = createRoot(dom.dom.window.document.getElementById("root")!)
  const render = async (
    props: Partial<Parameters<typeof modules.useTraceListRefresh>[0]>
  ) => {
    await act(async () =>
      root.render(
        createElement(Probe, {
          refresh,
          queryKey,
          fetchStatus: "idle",
          enabled: true,
          error: busy,
          failureReason: busy,
          cooldownUntil: observedAt + 10_000,
          ...props,
        })
      )
    )
  }
  try {
    await render({})
    await render({ refresh: { ...refresh, requestedTick: 1 } })
    assert.equal(admitted, 0)
    assert.deepEqual(refetches, [])

    await render({
      refresh: { ...refresh, requestedTick: 1, manualTick: 1 },
    })
    assert.equal(admitted, 0)
    assert.deepEqual(refetches, [{ queryKey, exact: true }])

    await render({
      refresh: { ...refresh, requestedTick: 2, manualTick: 1 },
      error: null,
      failureReason: null,
      cooldownUntil: null,
    })
    assert.equal(admitted, 1)
    assert.deepEqual(refetches, [{ queryKey, exact: true }])
  } finally {
    await act(async () => root.unmount())
    dom.close()
  }
})
