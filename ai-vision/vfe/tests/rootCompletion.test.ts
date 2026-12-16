import assert from "node:assert/strict"
import test from "node:test"
import { nativeUiHarness } from "./nativeUiHarness.ts"
import type {
  NativeSessionListItem,
  NativeTraceDetailResponse,
  OTelSpan,
} from "../src/components/traces-otel/types.ts"

const {
  childToolErrorBadge,
  isVerifiedCompleteSpanTree,
  rootCompletionBadge,
  rootCompletionEvidence,
  sessionRootsEndedWithoutError,
  summarizeChildToolErrors,
  verifiedSessionRootEvidence,
} = nativeUiHarness().load<
  typeof import("../src/components/traces-otel/rootCompletion.ts")
>("components/traces-otel/rootCompletion.ts")

const END = "2026-10-16T00:00:01Z"

const span = (id: string, overrides: Partial<OTelSpan> = {}): OTelSpan => ({
  trace_id: "trace",
  span_id: id,
  source_row_revision: "1",
  name: id,
  start_time_unix_nano: "2026-10-16T00:00:00Z",
  ...overrides,
})

const trace = (
  spans: OTelSpan[],
  meta: Partial<NonNullable<NativeTraceDetailResponse["meta"]>> = {}
): NativeTraceDetailResponse => ({
  traceId: "trace",
  spans,
  meta: {
    complete: true,
    expectedSpanCount: spans.length,
    ...meta,
  },
})

const session = (
  overrides: Partial<NativeSessionListItem> = {}
): NativeSessionListItem => ({
  session_id: "session",
  session_status: "unset",
  trace_count: 2,
  trace_status_counts: { unset: 2, ok: 0, error: 0 },
  root_status_counts: { unset: 2, ok: 0, error: 0, unknown: 0 },
  root_ended_counts: { ended: 2, unfinished: 0 },
  root_error_marked_count: 0,
  created_at: "2026-10-16T00:00:00Z",
  last_activity: null,
  scenes: [],
  ...overrides,
})

test("root evidence preserves UNSET and distinguishes completion, errors and missing status", () => {
  const cases = [
    {
      name: "ended unset",
      value: span("root", {
        status: { code: "UNSET", message: "" },
        end_time_unix_nano: END,
      }),
      expected: {
        state: "ended_unset",
        status: "unset",
        ended: true,
        errorMarked: false,
      },
    },
    {
      name: "minimum uint64 end",
      value: span("root", {
        status: { code: "UNSET", message: "" },
        start_time_unix_nano: "0",
        end_time_unix_nano: "0",
      }),
      expected: {
        state: "ended_unset",
        status: "unset",
        ended: true,
        errorMarked: false,
      },
    },
    {
      name: "maximum uint64 end",
      value: span("root", {
        status: { code: "UNSET", message: "" },
        end_time_unix_nano: "18446744073709551615",
      }),
      expected: {
        state: "ended_unset",
        status: "unset",
        ended: true,
        errorMarked: false,
      },
    },
    {
      name: "invalid end",
      value: span("root", {
        status: { code: "UNSET", message: "" },
        end_time_unix_nano: "invalid",
      }),
      expected: {
        state: "unfinished_unset",
        status: "unset",
        ended: false,
        errorMarked: false,
      },
    },
    {
      name: "negative end",
      value: span("root", {
        status: { code: "UNSET", message: "" },
        end_time_unix_nano: "-1",
      }),
      expected: {
        state: "unfinished_unset",
        status: "unset",
        ended: false,
        errorMarked: false,
      },
    },
    {
      name: "uint64 overflow end",
      value: span("root", {
        status: { code: "UNSET", message: "" },
        end_time_unix_nano: "18446744073709551616",
      }),
      expected: {
        state: "unfinished_unset",
        status: "unset",
        ended: false,
        errorMarked: false,
      },
    },
    {
      name: "unfinished unset",
      value: span("root", { status: { code: "0", message: "" } }),
      expected: {
        state: "unfinished_unset",
        status: "unset",
        ended: false,
        errorMarked: false,
      },
    },
    {
      name: "explicit ok",
      value: span("root", {
        status: { code: "STATUS_CODE_OK", message: "" },
        end_time_unix_nano: END,
      }),
      expected: { state: "ok", status: "ok", ended: true, errorMarked: false },
    },
    {
      name: "explicit error",
      value: span("root", {
        status: { code: "STATUS_CODE_ERROR", message: "" },
        end_time_unix_nano: END,
      }),
      expected: {
        state: "error",
        status: "error",
        ended: true,
        errorMarked: true,
      },
    },
    {
      name: "error marker on unset",
      value: span("root", {
        status: { code: "0", message: "" },
        attributes: { "langfuse.observation.level": "ERROR" },
        end_time_unix_nano: END,
      }),
      expected: {
        state: "error",
        status: "unset",
        ended: true,
        errorMarked: true,
      },
    },
    {
      name: "missing status with end time",
      value: span("root", { end_time_unix_nano: END }),
      expected: {
        state: "ended_missing",
        status: "unknown",
        ended: true,
        errorMarked: false,
      },
    },
    {
      name: "unrecognized status with end time",
      value: span("root", {
        status_code: "FUTURE",
        end_time_unix_nano: END,
      }),
      expected: {
        state: "ended_unrecognized",
        status: "unknown",
        ended: true,
        errorMarked: false,
      },
    },
    {
      name: "unknown ERROR suffix stays unrecognized",
      value: span("root", {
        status: { code: "NOT_ERROR", message: "" },
        end_time_unix_nano: END,
      }),
      expected: {
        state: "ended_unrecognized",
        status: "unknown",
        ended: true,
        errorMarked: false,
      },
    },
    {
      name: "end before start is not completion",
      value: span("root", {
        status: { code: "UNSET", message: "" },
        start_time_unix_nano: "2026-10-16T00:00:00Z",
        end_time_unix_nano: "2026-10-15T23:59:59Z",
      }),
      expected: {
        state: "unfinished_unset",
        status: "unset",
        ended: false,
        errorMarked: false,
      },
    },
    {
      name: "equal start and end is completion",
      value: span("root", {
        status: { code: "UNSET", message: "" },
        start_time_unix_nano: END,
        end_time_unix_nano: END,
      }),
      expected: {
        state: "ended_unset",
        status: "unset",
        ended: true,
        errorMarked: false,
      },
    },
    {
      name: "missing status and end time",
      value: span("root"),
      expected: {
        state: "unfinished_missing",
        status: "unknown",
        ended: false,
        errorMarked: false,
      },
    },
    {
      name: "unrecognized status without end time",
      value: span("root", { status_code: "FUTURE" }),
      expected: {
        state: "unfinished_unrecognized",
        status: "unknown",
        ended: false,
        errorMarked: false,
      },
    },
    {
      name: "status code fallback",
      value: span("root", { status_code: 2, end_time_unix_nano: END }),
      expected: {
        state: "error",
        status: "error",
        ended: true,
        errorMarked: true,
      },
    },
  ] as const
  for (const { name, value, expected } of cases) {
    assert.deepEqual(rootCompletionEvidence(value), expected, name)
  }
  assert.equal(rootCompletionEvidence(null), null)
})

test("root badge copy follows state without rewriting UNSET as OK", () => {
  const cases = [
    ["ended_unset", "unset", "traceLabels.rootStatusEndedUnset", "default"],
    [
      "unfinished_unset",
      "unset",
      "traceLabels.rootStatusUnfinishedUnset",
      "warning",
    ],
    ["ok", "ok", "traceLabels.rootStatusOk", "success"],
    ["error", "error", "traceLabels.rootStatusError", "error"],
    ["error", "unset", "traceLabels.rootStatusErrorMarked", "error"],
    [
      "ended_missing",
      "unknown",
      "traceLabels.rootStatusEndedMissing",
      "warning",
    ],
    [
      "unfinished_missing",
      "unknown",
      "traceLabels.rootStatusUnfinishedMissing",
      "warning",
    ],
    [
      "ended_unrecognized",
      "unknown",
      "traceLabels.rootStatusEndedUnrecognized",
      "warning",
    ],
    [
      "unfinished_unrecognized",
      "unknown",
      "traceLabels.rootStatusUnfinishedUnrecognized",
      "warning",
    ],
  ] as const
  for (const [state, status, key, tone] of cases) {
    assert.deepEqual(
      rootCompletionBadge({
        state,
        status,
        ended: state.startsWith("ended"),
        errorMarked: state === "error",
      }),
      { key, tone },
      `${state}/${status}`
    )
  }
})

test("complete span trees require exact count, unique IDs and source revisions", () => {
  const valid = trace([
    span("root", {
      status: { code: "UNSET", message: "" },
      end_time_unix_nano: END,
    }),
    span("child", { parent_span_id: "root", end_time_unix_nano: END }),
  ])
  assert.equal(isVerifiedCompleteSpanTree(valid, "trace"), true)
  for (const [name, candidate] of [
    ["incomplete", trace(valid.spans, { complete: false })],
    ["count mismatch", trace(valid.spans, { expectedSpanCount: 3 })],
    ["empty", trace([])],
    [
      "duplicate ID",
      trace([valid.spans[0], { ...valid.spans[1], span_id: "root" }]),
    ],
    [
      "missing revision",
      trace([valid.spans[0], { ...valid.spans[1], source_row_revision: "" }]),
    ],
    [
      "parent cycle",
      trace([{ ...valid.spans[0], parent_span_id: "child" }, valid.spans[1]]),
    ],
  ] as const) {
    assert.equal(isVerifiedCompleteSpanTree(candidate, "trace"), false, name)
  }
  assert.equal(isVerifiedCompleteSpanTree(valid, "other-trace"), false)
})

test("child tool errors become unavailable when parent membership is uncertain", () => {
  const root = span("root", {
    status: { code: "UNSET", message: "" },
    end_time_unix_nano: END,
  })
  const failedTool = span("failed-tool", {
    parent_span_id: "root",
    status: { code: "ERROR", message: "" },
    attributes: { "gen_ai.operation.name": "execute_tool" },
    end_time_unix_nano: END,
  })
  const connected = trace([root, failedTool])
  assert.deepEqual(summarizeChildToolErrors(connected, "root"), {
    state: "verified",
    count: 1,
    spanIds: ["failed-tool"],
  })

  const orphan = {
    ...failedTool,
    parent_span_id: "missing",
  }
  const uncertain = trace([root, orphan])
  uncertain.semantics = {
    missingParentIds: ["missing"],
  } as NativeTraceDetailResponse["semantics"]
  assert.deepEqual(summarizeChildToolErrors(uncertain, "root"), {
    state: "unavailable",
  })
  assert.deepEqual(summarizeChildToolErrors(trace([root, orphan]), "root"), {
    state: "unavailable",
  })
  assert.deepEqual(summarizeChildToolErrors(connected, "root"), {
    state: "verified",
    count: 1,
    spanIds: ["failed-tool"],
  })
  assert.deepEqual(
    summarizeChildToolErrors(
      trace([
        root,
        span("ok-tool", {
          parent_span_id: "root",
          status: { code: "OK", message: "" },
          attributes: { "gen_ai.operation.name": "execute_tool" },
          end_time_unix_nano: END,
        }),
      ]),
      "root"
    ),
    { state: "verified", count: 0, spanIds: [] }
  )
})

test("child tool errors count only verified root descendants and never clear earlier errors", () => {
  const root = span("root", {
    status: { code: "UNSET", message: "" },
    end_time_unix_nano: END,
  })
  const agent = span("agent", {
    parent_span_id: "root",
    status: { code: "UNSET", message: "" },
    end_time_unix_nano: END,
  })
  const failedTool = span("failed-tool", {
    parent_span_id: "agent",
    status: { code: "ERROR", message: "lookup failed" },
    attributes: {
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "lookup_hours",
    },
    end_time_unix_nano: END,
  })
  const retriedTool = span("retried-tool", {
    parent_span_id: "agent",
    status: { code: "OK", message: "" },
    attributes: {
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "lookup_hours",
    },
    end_time_unix_nano: END,
  })
  const finalAnswer = span("final-answer", {
    parent_span_id: "agent",
    status: { code: "OK", message: "" },
    attributes: { "gen_ai.operation.name": "chat" },
    end_time_unix_nano: END,
  })
  const failedModel = span("failed-model", {
    parent_span_id: "agent",
    status: { code: "ERROR", message: "" },
    attributes: { "gen_ai.operation.name": "chat" },
    end_time_unix_nano: END,
  })
  const statusOnlyTool = span("status-only-tool", {
    parent_span_id: "agent",
    status_code: 2,
    attributes: { "gen_ai.span.kind": "TOOL" },
    end_time_unix_nano: END,
  })
  const unknownErrorSuffixTool = span("unknown-error-suffix-tool", {
    parent_span_id: "agent",
    status: { code: "NOT_ERROR", message: "" },
    attributes: { "gen_ai.operation.name": "execute_tool" },
    end_time_unix_nano: END,
  })
  const levelErrorTool = span("level-error-tool", {
    parent_span_id: "agent",
    status: { code: "0", message: "" },
    attributes: {
      "gen_ai.operation.name": "execute_tool",
      "langfuse.observation.level": "ERROR",
    },
    end_time_unix_nano: END,
  })
  const outside = span("outside-tool", {
    parent_span_id: "other-root",
    status: { code: "ERROR", message: "" },
    attributes: { "gen_ai.operation.name": "execute_tool" },
    end_time_unix_nano: END,
  })
  const value = trace([
    root,
    agent,
    failedTool,
    retriedTool,
    finalAnswer,
    failedModel,
    statusOnlyTool,
    unknownErrorSuffixTool,
    levelErrorTool,
    span("other-root", {
      status: { code: "OK", message: "" },
      end_time_unix_nano: END,
    }),
    outside,
  ])
  assert.deepEqual(summarizeChildToolErrors(value, "root"), {
    state: "verified",
    count: 3,
    spanIds: ["failed-tool", "status-only-tool", "level-error-tool"],
  })
  assert.deepEqual(summarizeChildToolErrors(value, "root", { outline: true }), {
    state: "unavailable",
  })
  assert.deepEqual(summarizeChildToolErrors(value, "root", { loading: true }), {
    state: "unavailable",
  })
  assert.deepEqual(
    summarizeChildToolErrors(
      { ...value, meta: { ...value.meta, complete: false } },
      "root"
    ),
    { state: "unavailable" }
  )
  assert.deepEqual(
    summarizeChildToolErrors(
      trace([
        { ...root, parent_span_id: "not-a-root" },
        ...value.spans.slice(1),
      ]),
      "root"
    ),
    { state: "unavailable" }
  )
  assert.deepEqual(
    summarizeChildToolErrors(value, "root", { requestedTraceId: "other" }),
    { state: "unavailable" }
  )
  assert.deepEqual(summarizeChildToolErrors(value, "missing"), {
    state: "unavailable",
  })
})

test("child error presentation never reports zero without a verified tree", () => {
  assert.deepEqual(
    childToolErrorBadge({ state: "verified", count: 0, spanIds: [] }),
    {
      key: "traceLabels.childToolErrorsNone",
      tone: "default",
    }
  )
  assert.deepEqual(
    childToolErrorBadge({ state: "verified", count: 2, spanIds: ["a", "b"] }),
    {
      key: "traceLabels.childToolErrorsReported",
      tone: "error",
      count: 2,
    }
  )
  assert.deepEqual(
    childToolErrorBadge({ state: "unavailable" }, { loading: true }),
    { key: "traceLabels.childSpansNotLoaded", tone: "default" }
  )
  assert.deepEqual(
    childToolErrorBadge({ state: "unavailable" }, { outline: true }),
    { key: "traceLabels.childSpansNotLoaded", tone: "default" }
  )
  assert.deepEqual(childToolErrorBadge({ state: "unavailable" }), {
    key: "traceLabels.childToolErrorsUnavailable",
    tone: "default",
  })
})

test("session root evidence validates complete counts and only proves completed UNSET", () => {
  const completed = session()
  const evidence = verifiedSessionRootEvidence(completed)
  assert.ok(evidence)
  assert.equal(sessionRootsEndedWithoutError(completed, evidence), true)

  const unfinished = session({
    root_ended_counts: { ended: 1, unfinished: 1 },
  })
  assert.equal(
    sessionRootsEndedWithoutError(
      unfinished,
      verifiedSessionRootEvidence(unfinished)
    ),
    false
  )
  const missing = session({
    root_status_counts: { unset: 1, ok: 0, error: 0, unknown: 1 },
  })
  assert.equal(
    sessionRootsEndedWithoutError(
      missing,
      verifiedSessionRootEvidence(missing)
    ),
    false
  )
  const errorMarked = session({ root_error_marked_count: 1 })
  assert.equal(
    sessionRootsEndedWithoutError(
      errorMarked,
      verifiedSessionRootEvidence(errorMarked)
    ),
    false
  )
  const mixed = session({
    trace_status_counts: { unset: 1, ok: 1, error: 0 },
    root_status_counts: { unset: 1, ok: 1, error: 0, unknown: 0 },
  })
  const mixedEvidence = verifiedSessionRootEvidence(mixed)
  assert.ok(mixedEvidence)
  assert.equal(sessionRootsEndedWithoutError(mixed, mixedEvidence), false)

  const malformed = [
    session({ root_status_counts: undefined }),
    session({ root_ended_counts: undefined }),
    session({ root_error_marked_count: undefined }),
    session({ trace_status_counts: { unset: 1, ok: 0, error: 0 } }),
    session({ root_status_counts: { unset: 1, ok: 0, error: 0, unknown: 0 } }),
    session({ root_ended_counts: { ended: 1, unfinished: 0 } }),
    session({ root_status_counts: { unset: 3, ok: 0, error: 0, unknown: 0 } }),
    session({ root_error_marked_count: 3 }),
    session({
      session_status: "error",
      trace_status_counts: { unset: 1, ok: 0, error: 1 },
      root_status_counts: { unset: 1, ok: 0, error: 1, unknown: 0 },
      root_error_marked_count: 0,
    }),
  ]
  for (const value of malformed) {
    assert.equal(verifiedSessionRootEvidence(value), null)
  }
})
