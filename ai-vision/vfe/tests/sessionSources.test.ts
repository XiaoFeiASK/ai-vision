import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import { act, createElement, type ComponentType } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { JSDOM } from "jsdom"
import { nativeUiHarness } from "./nativeUiHarness.ts"

const require = createRequire(import.meta.url)
const source = {
  traceId: "trace-0123456789-abcdef",
  spanId: "span-0123456789-abcdef",
  rule: "trace_root:explicit",
}

function documentFor(
  inputSource: unknown,
  outputSource: unknown,
  onNavigate?: (source: typeof source) => void
) {
  const { SessionIOSources } = nativeUiHarness({
    "lucide-react": require("lucide-react"),
  }).load<{ SessionIOSources: ComponentType<Record<string, unknown>> }>(
    "components/traces-otel/SessionIOSources.tsx"
  )
  const html = renderToStaticMarkup(
    createElement(SessionIOSources, { inputSource, outputSource, onNavigate })
  )
  return new JSDOM(html).window.document
}

test("identical input and output provenance share one compact source node with full inspectable values", () => {
  const before = structuredClone(source)
  const doc = documentFor(source, { ...source })
  const details = doc.querySelectorAll("details")
  assert.equal(details.length, 1)
  const summary = details[0].querySelector("summary")!
  assert.ok(summary.textContent!.includes("…"))
  assert.ok(!summary.textContent!.includes(source.traceId))
  assert.ok(!details[0].open)
  summary.click()
  assert.ok(details[0].open)
  for (const value of Object.values(source))
    assert.ok(details[0].querySelector("dl")!.textContent!.includes(value))
  assert.deepEqual(source, before)
})

for (const field of ["traceId", "spanId", "rule"] as const) {
  test(`different ${field} remains separately labeled input and output evidence`, () => {
    const doc = documentFor(source, { ...source, [field]: "different-value" })
    assert.equal(doc.querySelectorAll("details").length, 2)
    const labels = [...doc.querySelectorAll("summary")].map(
      (summary) => summary.textContent
    )
    assert.ok(labels[0]!.includes("nativeSpanUsage.input"))
    assert.ok(labels[1]!.includes("nativeSpanUsage.output"))
    assert.ok(doc.body.textContent!.includes("different-value"))
  })
}

test("one missing source stays unknown and does not borrow the other source", () => {
  for (const [input, output, missingLabel] of [
    [source, null, "nativeSpanUsage.output"],
    [null, source, "nativeSpanUsage.input"],
  ] as const) {
    const doc = documentFor(input, output)
    assert.equal(doc.querySelectorAll("details").length, 1)
    const unknown = doc.querySelector("[data-source-unknown]")!
    assert.ok(unknown.textContent!.includes(missingLabel))
    assert.ok(unknown.textContent!.includes("traceLabels.sourceUnknown"))
  }
})

test("two missing sources have one quiet unknown label", () => {
  const doc = documentFor(null, undefined)
  assert.equal(doc.querySelectorAll("details").length, 0)
  assert.equal(doc.querySelectorAll("[data-source-unknown]").length, 1)
})

test("malformed non-string source fields remain safe and cannot create navigation links", () => {
  const before = structuredClone(source)
  for (const malformed of [
    { ...source, traceId: 7 },
    { ...source, spanId: { id: "nested" } },
    { ...source, rule: null },
    "not-an-object",
    7,
  ]) {
    const doc = documentFor(malformed, source, () => {})
    assert.equal(doc.querySelectorAll("[data-session-source-link]").length, 1)
    assert.equal(doc.querySelectorAll("[data-source-unknown]").length, 1)
    assert.ok(doc.body.textContent!.includes("traceLabels.sourceUnknown"))
  }
  assert.deepEqual(source, before)
})

test("source navigation receives only validated complete provenance", async () => {
  const output = { ...source, rule: "session_last_trace/rule" }
  const dom = new JSDOM("<div id='root'></div>")
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const [name, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value,
    })
  }
  const calls: unknown[] = []
  const { SessionIOSources } = nativeUiHarness({
    "lucide-react": require("lucide-react"),
  }).load<{ SessionIOSources: ComponentType<Record<string, unknown>> }>(
    "components/traces-otel/SessionIOSources.tsx"
  )
  const root = createRoot(dom.window.document.getElementById("root")!)
  try {
    await act(async () =>
      root.render(
        createElement(SessionIOSources, {
          inputSource: source,
          outputSource: output,
          onNavigate: (next: unknown) => calls.push(next),
        })
      )
    )
    const links = [
      ...dom.window.document.querySelectorAll<HTMLButtonElement>(
        "[data-session-source-link]"
      ),
    ]
    assert.equal(links.length, 2)
    await act(async () => links[0].click())
    await act(async () => links[1].click())
    assert.deepEqual(calls, [source, output])
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})
