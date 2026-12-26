import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { createInstance } from "i18next"
import type { LangfuseObservation } from "../src/agents/types/langfuse.ts"
import {
  answerLocally,
  filteredAnswer,
  topics,
} from "../src/components/traces/assistant/local.ts"
import {
  analyze,
  matchingRefs,
  type CallFilters,
  localTopic,
  modelRows,
} from "../src/components/traces/assistant/analysis.ts"
import {
  langfuseSpans,
  nativeSpans,
  type EvidenceRow,
} from "../src/components/traces/assistant/evidence.ts"
import { nativeUiHarness } from "./nativeUiHarness.ts"
import { usageAnswer } from "../src/components/traces/assistant/tokenSummary.ts"

const empty: EvidenceRow = {
  id: "raw",
  name: "run",
  status: "unknown",
  startMs: null,
  durationMs: null,
  tokens: null,
  model: null,
  parentId: null,
}
const run = (rows: EvidenceRow[]) => analyze(rows, new AbortController().signal)

test("AVA preserves zero, ignores missing measurements and uses nearest rank", async () => {
  const unknown = await run([empty])
  assert.equal(unknown.summary.duration_p95_ms, null)
  assert.equal(unknown.meanMs, null)
  assert.deepEqual(unknown.latency, [])
  const analysis = await run([
    empty,
    ...Array.from({ length: 20 }, (_, i) => ({
      ...empty,
      durationMs: i,
      tokens: i === 0 ? 0 : null,
      status: i === 1 ? ("error" as const) : ("unknown" as const),
    })),
  ])
  assert.deepEqual(analysis.summary, {
    duration_count: 20,
    duration_p95_ms: 18,
    tokens_count: 1,
    media_count: 0,
    skill_count: 0,
    status_count: 1,
    error_count: 1,
  })
  assert.equal(analysis.meanMs, 9.5)
  assert.deepEqual(analysis.latency, [21, 20, 19, 18, 17])
  assert.deepEqual(analysis.errors, [3])
  assert.deepEqual(analysis.tokens, [2])
})

test("span snapshots distinguish a missing parent from a root without sending IDs", async () => {
  const model = { ...empty, callType: "model" as const, tokens: 15 }
  const rows = [
    { ...empty, id: "root-id" },
    { ...model, id: "first-id", parentId: "root-id" },
    { ...model, id: "second-id", parentId: "root-id" },
  ]
  const question = "How many tokens were recorded?"
  const snapshot = async (data: EvidenceRow[], prompt = question) =>
    modelRows(data, await run(data), prompt, [], "spans")

  const siblings = await snapshot(rows)
  assert.deepEqual(
    siblings.map((row) => row.parent_ref),
    [null, 1, 1]
  )
  assert.ok(siblings.every((row) => !("parent_missing" in row)))

  const broken = [rows[0], rows[1], { ...rows[2], parentId: "unloaded-id" }]
  const orphan = await snapshot(broken)
  assert.deepEqual(orphan[2], {
    ...siblings[2],
    parent_ref: null,
    parent_missing: true,
  })
  assert.doesNotMatch(JSON.stringify(orphan), /-id/)
  const latency = await snapshot(broken, "Which call was slowest?")
  assert.ok(!("parent_missing" in latency[2]))
  const single = await snapshot([rows[0], broken[2]])
  assert.ok(!("parent_missing" in single[1]))
  const fractional = await snapshot([...broken, { ...empty, tokens: 0.5 }])
  assert.ok(!("parent_missing" in fractional[2]))
})

test("native spans distinguish empty parent IDs from unresolved links", async () => {
  const rows = nativeSpans(
    ["   ", " 0000 ", " first ", "unloaded"].map((parent_span_id, i) => ({
      trace_id: "trace",
      span_id: i === 0 ? "first" : String(i),
      parent_span_id,
      name: "inference",
      attributes: {
        "gen_ai.span.kind": "LLM",
        "gen_ai.usage.total_tokens": 15,
      },
    }))
  )
  const stats = await run(rows)
  for (const [question, missing] of [
    ["How many tokens?", [4]],
    ["Which call failed?", []],
  ] as const) {
    const snapshot = modelRows(rows, stats, question, [], "spans")
    assert.deepEqual(
      snapshot.filter((row) => row.parent_missing).map((row) => row.ref),
      missing
    )
    assert.deepEqual(
      snapshot.map((row) => row.parent_ref),
      [null, null, 1, null]
    )
  }
})

async function captureAsk(rows: EvidenceRow[], summary?: unknown) {
  const requests: {
    rows: ReturnType<typeof modelRows>
    total_rows: number
    summary: { tokens_count: number }
  }[] = []
  const { askModel } = nativeUiHarness({
    "./analysis": { modelRows },
    "./tokenSummary": { usageAnswer },
    "@/lib/api": {
      fetchWithAuth: async (_url: string, options: { body: string }) => {
        requests.push(JSON.parse(options.body))
        return Response.json({
          data: {
            answer: "Recorded usage",
            supported: true,
            token_summary: summary,
          },
        })
      },
      throwOnApiError: (body: unknown) => body,
    },
  }).load<typeof import("../src/components/traces/assistant/answers.ts")>(
    "components/traces/assistant/answers.ts"
  )
  const args = {
    spaceId: "space",
    connection: { uuid: "model", modelName: "model" },
    scope: "spans" as const,
    question: "How many tokens were recorded?",
    t: (key: string) => key,
    rows,
    stats: await run(rows),
    signal: new AbortController().signal,
    answers: [],
    excerpts: {},
  }
  const first = await askModel(args)
  return { askModel, args, first, requests }
}

test("only a matching token summary can replace model prose and citations", async () => {
  const rows = [15, 792].map((tokens) => ({
    ...empty,
    callType: "model" as const,
    tokens,
  }))
  const summary = {
    scope: "loaded",
    total_rows: 2,
    measured_rows: 2,
    reported_model_calls: 2,
    model_calls: 2,
    unknown_call_types: 0,
    missing_model_calls: 0,
    reported_model_tokens: 807,
    subtotal_status: "available",
  }
  const { first, askModel, args } = await captureAsk(rows, summary)
  assert.equal(first.verifiedUsage, true)
  assert.deepEqual(first.refs, [2, 1])
  for (const change of [
    { question: "How many tokens did [1] use?" },
    { answers: [first] },
    { excerpts: { input: "private" } },
    { scope: "traces" as const },
  ]) {
    const answer = await askModel({ ...args, ...change })
    assert.equal(answer.text, "Recorded usage")
    assert.deepEqual(answer.refs, [])
  }
  for (const invalid of [
    { ...summary, reported_model_tokens: -1 },
    { ...summary, subtotal_status: "overlap" },
    { ...summary, model_calls: 3 },
    { ...summary, missing_model_calls: 1 },
    { ...summary, total_rows: 101 },
    { scope: "call", ref: 1, tokens: 15 },
  ]) {
    assert.equal(
      usageAnswer(
        invalid,
        args.question,
        modelRows(rows, args.stats, args.question, [], "spans"),
        args.stats,
        args.t
      ),
      undefined
    )
  }
})

test("verified usage cites only reporting calls and labels a partial source list", async () => {
  const translation = JSON.parse(
    readFileSync(
      new URL("../src/i18n/locales/en-US.json", import.meta.url),
      "utf8"
    )
  )
  const t = await createInstance().init({
    lng: "en",
    resources: { en: { translation } },
  })
  for (const [reported, subtotal, refs] of [
    [0, null, []],
    [1, 0, [2]],
    [2, 1, [3, 2]],
    [5, 10, [6, 5, 4, 3, 2]],
    [6, 15, [7, 6, 5, 4, 3]],
  ] as const) {
    const rows = Array.from({ length: reported + 1 }, (_, i) => ({
      ...empty,
      id: `private-${i}`,
      callType: "model" as const,
      tokens: i === 0 ? null : i - 1,
    }))
    const stats = await run(rows)
    const question = "How many tokens were recorded?"
    const answer = usageAnswer(
      {
        scope: "loaded",
        total_rows: rows.length,
        measured_rows: reported,
        model_calls: rows.length,
        reported_model_calls: reported,
        missing_model_calls: 1,
        unknown_call_types: 0,
        reported_model_tokens: subtotal,
        subtotal_status: reported ? "available" : "unreported",
      },
      question,
      modelRows(rows, stats, question, [], "spans"),
      stats,
      t
    )
    assert.ok(answer)
    assert.deepEqual(answer.refs, refs)
    assert.deepEqual(
      answer.text.match(/\[\d+\]/g) ?? [],
      refs.map((ref) => `[${ref}]`)
    )
    if (reported === 6)
      assert.match(answer.text, /Showing 5 of 6 reporting calls/)
    else assert.doesNotMatch(answer.text, /Showing/)
    assert.doesNotMatch(answer.text, /private-/)
  }
})

test("a bounded token sample answers a submitted citation by ref, never by position", async () => {
  const rows = Array.from({ length: 101 }, (_, i) => ({
    ...empty,
    id: String(i),
    callType: "model" as const,
    tokens: i === 100 ? 15 : 0,
  }))
  const { args } = await captureAsk(rows)
  const question = "How many tokens did [101] use?"
  const sample = modelRows(rows, args.stats, question, [], "spans")
  const present = (value: unknown, q = question) =>
    usageAnswer(value, q, sample, args.stats, args.t)
  assert.equal(sample.length, 100)
  assert.deepEqual(
    present({ scope: "call", ref: 101, tokens: 15 })?.refs,
    [101]
  )
  assert.equal(present({ scope: "call", ref: 101, tokens: 807 }), undefined)
  assert.equal(present({ scope: "call", ref: 1, tokens: 0 }), undefined)
  const bounded = { scope: "sample", sampled_rows: 100, total_rows: 101 }
  assert.equal(present(bounded), undefined)
  assert.deepEqual(present(bounded, args.question), {
    text: "traceAssistant.tokenSummary.sample",
    refs: [],
  })
})

test("Ask preserves canonical native totals with and without cache buckets", async () => {
  const root = {
    trace_id: "trace",
    span_id: "root",
    name: "workflow",
    attributes: { "gen_ai.span.kind": "WORKFLOW" },
  }
  const chat = {
    trace_id: root.trace_id,
    name: "chat",
    parent_span_id: root.span_id,
    attributes: { "gen_ai.span.kind": "LLM", "gen_ai.usage.total_tokens": 15 },
  }
  const cached = {
    "langfuse.observation.usage_details":
      '{"input":474,"output":62,"total":792,"input_cache_read":256}',
    "gen_ai.usage.input_tokens": 474,
    "gen_ai.usage.output_tokens": 62,
    "aivision.normalization.sources": JSON.stringify({
      "gen_ai.usage.input_tokens": "langfuse.exclusive_input_plus_cache",
      "gen_ai.usage.output_tokens": "langfuse.exclusive_output_plus_reasoning",
    }),
  }
  const direct = { "gen_ai.usage.total_tokens": 792 }
  const decision = {
    "gen_ai.span.kind": "DECISION",
    "agentic.decision.type": "model_routing",
    "agentic.decision.model": "router-a",
  }
  for (const attrs of [
    { "gen_ai.span.kind": "LLM", ...direct },
    { "gen_ai.span.kind": "LLM", ...cached },
    { ...decision, ...direct },
    { ...decision, ...cached },
  ]) {
    const rows = nativeSpans([
      root,
      { ...chat, span_id: "a", usage: { total: 15 } },
      {
        ...chat,
        span_id: "b",
        attributes: attrs,
        usage: { total: 792, cost: { total: "7.77" } },
      },
    ])
    const {
      requests: [body],
      args: { stats },
    } = await captureAsk(rows)
    assert.deepEqual(
      body.rows.map((row) => [row.call_type, row.parent_ref, row.tokens]),
      [
        ["other", null, null],
        ["model", 1, 15],
        ["model", 1, 792],
      ]
    )
    const models = stats.byType.model
    assert.deepEqual([models.summary.tokens_count, models.total], [2, 2])
    assert.deepEqual([body.summary.tokens_count, body.total_rows], [2, 3])
    assert.doesNotMatch(
      JSON.stringify(body),
      /7\.77|input_cache_read|usage_details/
    )
  }
})

test("native decisions distinguish a canonical zero from missing usage", () => {
  const decision = {
    trace_id: "trace",
    name: "decision",
    attributes: {
      "agentic.decision.type": "tool_approval",
      "agentic.decision.model": "judge",
    },
  }
  const rows = nativeSpans([
    { ...decision, span_id: "a", usage: { total: 0 } },
    { ...decision, span_id: "b", usage: { total: null } },
    {
      ...decision,
      span_id: "c",
      attributes: { ...decision.attributes, "agentic.decision.type": "policy" },
      usage: { total: 0 },
    },
  ])
  assert.deepEqual(
    rows.map((row) => [row.callType, row.tokens]),
    [
      ["model", 0],
      ["unknown", null],
      ["unknown", 0],
    ]
  )
})

test("native totals preserve zero and null and fall back only for absent fields", () => {
  const rows = nativeSpans(
    [{ total: 0 }, { total: null }, {}, undefined].map((usage, i) => ({
      trace_id: "trace",
      span_id: String(i),
      name: "chat",
      attributes: { "gen_ai.span.kind": "LLM", "gen_ai.usage.total_tokens": 9 },
      usage,
    }))
  )
  assert.deepEqual(
    rows.map((row) => row.tokens),
    [0, null, 9, 9]
  )
})

test("Ask marks unresolved Langfuse parents only for standalone token questions", async () => {
  const root = {
    id: "root-id",
    type: "GENERATION",
    parentObservationId: null,
    startTime: "2026-01-01T00:00:00Z",
    usage: { total: 15 },
  } as LangfuseObservation
  const rows = langfuseSpans([
    root,
    { ...root, id: "orphan-id", parentMissing: true },
  ])
  const { askModel, args, first, requests } = await captureAsk(rows)
  await askModel({ ...args, answers: [first] })
  await askModel({ ...args, excerpts: { input: "selected" } })
  const [standalone, history, excerpt] = requests
  assert.ok(!("parent_missing" in standalone.rows[0]))
  assert.equal(standalone.rows[1].parent_ref, null)
  assert.equal(standalone.rows[1].parent_missing, true)
  for (const request of [history, excerpt]) {
    assert.ok(request.rows.every((row) => !("parent_missing" in row)))
  }
  assert.doesNotMatch(JSON.stringify(requests), /-id|parentMissing/)
})

test("conflicting Langfuse links only obscure the parent for token aggregation", async () => {
  const call = {
    id: "A",
    type: "GENERATION",
    parentObservationId: null,
    startTime: "2026-01-01T00:00:00Z",
    usage: { total: 15 },
  } as LangfuseObservation
  for (const conflict of [false, true]) {
    const rows = langfuseSpans([
      call,
      { ...call, id: "C", type: "SPAN", usage: null },
      { ...call, id: "B", parentObservationId: "C", parentMissing: conflict },
    ])
    const { askModel, args, requests } = await captureAsk(rows)
    await askModel({ ...args, question: "Which call failed?" })
    const [tokens, other] = requests
    assert.equal(tokens.rows[2].parent_ref, conflict ? null : 2)
    assert.equal(tokens.rows[2].parent_missing, conflict ? true : undefined)
    assert.equal(other.rows[2].parent_ref, 2)
    assert.ok(!("parent_missing" in other.rows[2]))
    assert.equal(rows[2].parentId, "C")
  }
})

test("large traces retain sparse, stable source references without leaking IDs", async () => {
  const data = Array.from({ length: 500 }, (_, i) => ({
    ...empty,
    name: "a".repeat(200),
    id: `raw-${i}`,
    durationMs: i,
    parentId: i ? "raw-0" : null,
    startMs: i,
  }))
  data[324].status = "error"
  const stats = await run(data)
  const rows = modelRows(data, stats)
  assert.equal(rows.length, 100)
  assert.equal(rows.at(-1)?.ref, 500)
  assert.equal(rows.find((r) => r.ref === 325)?.parent_ref, 1)
  assert.equal(rows[0].name.length, 120)
  assert.doesNotMatch(JSON.stringify(rows), /raw-/)
  assert.equal(stats.summary.duration_count, 500)
  assert.deepEqual(stats.sequence, [1, 2, 3, 4, 5])
})

test("AVA follows the precise call order across epoch and RFC3339 timestamps", async () => {
  const call = (id: string, start?: string) => ({
    trace_id: "trace",
    span_id: id,
    name: id,
    start_time_unix_nano: start,
  })
  const rows = nativeSpans([
    call("invalid", "not-a-time"),
    call("late", "2026-10-16T14:36:12.021429Z"),
    call("second", "1792161372021374002"),
    call("first", "1792161372021374001"),
    call("same", "2026-10-16T22:36:12.021374001+08:00"),
  ])
  const stats = await run(rows)
  assert.equal(stats.timed, 4)
  assert.deepEqual(stats.sequence, [1, 2, 3, 4])
  assert.deepEqual(
    stats.sequence.map((ref) => rows[ref - 1].id),
    ["first", "same", "second", "late"]
  )
})

test("local questions cover supported topics and refuse unknown requests", () => {
  assert.equal(localTopic("哪些调用最耗时？", "spans"), "latency")
  assert.equal(localTopic("Which steps failed?", "spans"), "errors")
  assert.equal(localTopic("トークンの使用量", "traces"), "tokens")
  assert.equal(localTopic("调用顺序", "spans"), "sequence")
  assert.equal(localTopic("what caused this?", "traces"), null)
})

test("type-specific failures use all calls before capping citations and preserve unknown kinds", async () => {
  const rows = nativeSpans(
    Array.from({ length: 6 }, (_, i) => ({
      trace_id: "trace",
      span_id: String(i + 1),
      name: i === 5 ? "lookup" : "chat",
      status_code: i === 5 ? 1 : 2,
      attributes:
        i === 5
          ? {
              "gen_ai.operation.name": "execute_tool",
              "gen_ai.tool.call.result": {
                status: "error",
                message: "private",
              },
            }
          : { "gen_ai.span.kind": "LLM" },
    }))
  )
  const stats = await run(rows)
  const ask = (question: string, snapshot = stats) =>
    answerLocally({
      question,
      rows,
      stats: snapshot,
      scope: "spans",
      t: (key, values) => key + JSON.stringify(values),
    })
  assert.equal(stats.summary.error_count, 6)
  assert.deepEqual(ask("Which calls failed?").refs, [1, 2, 3, 4, 5])
  assert.deepEqual(ask("哪些模型调用失败了？").refs, [1, 2, 3, 4, 5])
  for (const question of [
    "Which tool failed?",
    "哪个工具出错了？",
    "失敗したツールは？",
  ]) {
    const result = ask(question)
    assert.deepEqual(result.refs, [6])
    assert.match(result.text, /"total":1,"measured":1,"errors":1/)
    assert.equal(result.supported, true)
  }
  assert.equal(ask("Did tool [1] fail?").supported, false)
  const sample = modelRows(rows, stats, "Which tool failed?")
  assert.equal(sample[0].call_type, "model")
  assert.equal(sample[5].call_type, "tool")
  assert.equal(sample[5].status, "error")
  assert.doesNotMatch(JSON.stringify(sample), /private/)
  rows[5].callType = "unknown"
  const unknown = ask("Which tool failed?", await run(rows))
  assert.equal(unknown.supported, false)
  assert.deepEqual(unknown.refs, [])
  assert.match(unknown.text, /unknownCallTypes.*"unknown":1/)
})

test("duration follow-ups keep a single failed call and never expand an ambiguous reference", async () => {
  const rows: EvidenceRow[] = [
    { ...empty, callType: "other", status: "error", durationMs: 9000 },
    { ...empty, callType: "model", status: "error", durationMs: 4000 },
    { ...empty, callType: "tool", status: "ok", durationMs: 100 },
    { ...empty, callType: "tool", status: "error", durationMs: 2000 },
  ]
  const stats = await run(rows)
  const ask = (question: string, previous?: ReturnType<typeof answerLocally>) =>
    answerLocally({
      question,
      rows,
      stats,
      scope: "spans",
      previous,
      t: (key, values) => key + JSON.stringify(values),
    })
  const tool = ask("Which tool failed?")
  assert.deepEqual(tool.refs, [4])
  const all = ask("Which calls failed?")
  for (const [question, duration] of [
    ["How many milliseconds did it take?", "2000ms"],
    ["What was its latency?", "2.00s"],
    ["它用了多少毫秒？", "2000ms"],
  ]) {
    const result = ask(question, tool)
    assert.deepEqual(result.refs, [4])
    assert.equal(result.supported, true)
    assert.ok(result.text.includes('"duration":"' + duration + '"'))
    for (const previous of [all, undefined]) {
      const ambiguous = ask(question, previous)
      assert.equal(ambiguous.supported, false)
      assert.deepEqual(ambiguous.refs, [])
      assert.match(ambiguous.text, /ambiguous/)
    }
  }
})

test("a question selecting a failed call resolves its own subject before the previous turn", async () => {
  const rows: EvidenceRow[] = [
    { ...empty, callType: "other", status: "ok", durationMs: 7000 },
    { ...empty, callType: "tool", status: "ok", durationMs: 4000 },
    { ...empty, callType: "tool", status: "error", durationMs: 2000 },
  ]
  const stats = await run(rows)
  const ask = (question: string, previous?: ReturnType<typeof answerLocally>) =>
    answerLocally({
      question,
      rows,
      stats,
      scope: "spans",
      previous,
      t: (key, values) => key + JSON.stringify(values),
    })
  const success = ask("Status of [2]?")
  assert.deepEqual(success.refs, [2])
  for (const followUp of [
    "What was its latency?",
    "What error did it report?",
    "Which status did it report?",
    "Did it fail, and what was its latency?",
    "它失败了吗？",
    "そのツールは失敗しましたか？",
  ]) {
    const result = ask(followUp, success)
    assert.deepEqual(result.refs, [2], followUp)
    assert.match(result.text, /4\.00s/)
  }
  for (const question of [
    "Which tool failed and what was its latency?",
    "Which of the tools failed and what was its latency?",
    "What one of the available tools failed and how long did it take?",
    "Which one failed and what was its latency?",
    "Which failed and how long did it take?",
    "Identify the failed tool and give its latency.",
    "The failed tool — what was its latency?",
    "Which tool failed and how long did it take?",
    "哪个工具失败了？它的延迟是多少？",
    "哪几个工具失败了？它们的延迟是多少？",
    "哪一个工具失败了？它用了多久？",
    "どのツールが失敗し、その呼び出しの所要時間は？",
    "失敗したツールはどちらですか？その呼び出しの所要時間は？",
    "どれが失敗しましたか？それに何秒かかりましたか？",
  ]) {
    for (const previous of [success, undefined]) {
      const result = ask(question, previous)
      assert.deepEqual(result.refs, [3], question)
      assert.match(result.text, /2\.00s/)
      assert.equal(result.supported, true)
    }
  }
  assert.deepEqual(
    ask("Which of the tools failed and what was its latency? [2]", success)
      .refs,
    [2]
  )
  const question = "Which of the tools failed and what was its latency?"
  for (const [failures, refs, supported] of [
    [[], [], true],
    [[{ ...rows[2], durationMs: null }], [3], false],
    [[rows[2], { ...rows[2], id: "other failure" }], [3, 4], true],
  ] as const) {
    const sample = [...rows.slice(0, 2), ...failures]
    const answer = answerLocally({
      question,
      rows: sample,
      stats: await run(sample),
      scope: "spans",
      previous: success,
      t: (key) => key,
    })
    assert.deepEqual(answer.refs, refs)
    assert.equal(answer.supported, supported)
  }
})

test("rank before checking status, preserving the winning record even if status is unknown", async () => {
  const rows: EvidenceRow[] = [
    {
      ...empty,
      callType: "other",
      status: "error",
      durationMs: 9000,
      tokens: 900,
    },
    { ...empty, callType: "tool", status: "ok", durationMs: 4000, tokens: 12 },
    {
      ...empty,
      callType: "tool",
      status: "error",
      durationMs: 2000,
      tokens: 8,
    },
    { ...empty, callType: "tool", status: "ok", durationMs: 100, tokens: 235 },
  ]
  const ask = async (question: string, sample = rows) =>
    answerLocally({
      question,
      rows: sample,
      scope: "spans",
      stats: await run(sample),
      previous: {
        question: "Status of [3]?",
        topic: null,
        refs: [3],
        text: "",
      },
      t: (key, values) => key + JSON.stringify(values),
    })
  for (const [question, ref] of [
    ["Which tool was slowest and did it fail?", 2],
    ["Did the slowest tool fail?", 2],
    ["Which tool took the longest and did it succeed?", 2],
    ["Which tool used the most tokens and did it fail?", 4],
    ["哪个工具耗时最长？它失败了吗？", 2],
    ["消耗 Token 最多的工具有没有报错？", 4],
    ["最も遅いツールは失敗しましたか？", 2],
    ["トークンを最も多く使ったツールは失敗しましたか？", 4],
  ] as const) {
    const answer = await ask(question)
    assert.deepEqual(answer.refs, [ref], question)
    assert.match(answer.text, /status\.ok/)
    assert.equal(answer.supported, true)
  }
  const question = "Which tool was slowest and did it fail?"
  const unknown = await ask(
    question,
    rows.map((r, i) => (i === 1 ? { ...r, status: "unknown" } : r))
  )
  assert.deepEqual(unknown.refs, [2])
  assert.equal(unknown.supported, false)
  const missing = await ask(
    question,
    rows.map((r) => ({ ...r, durationMs: null }))
  )
  assert.deepEqual(missing.refs, [])
  assert.equal(missing.supported, false)
  const tie = await ask(question, [
    ...rows,
    { ...rows[1], id: "tie", status: "error" },
  ])
  assert.deepEqual(tie.refs, [])
  assert.equal(tie.supported, false)
  assert.deepEqual((await ask("Which failed tool was slowest?")).refs, [3])
  for (const question of [
    "Did the slowest tool succeed?",
    "最慢的工具成功了吗？",
    "最も遅いツールは成功しましたか？",
  ]) {
    const answer = await ask(question, [
      ...rows,
      { ...rows[2], durationMs: 8000 },
    ])
    assert.deepEqual(answer.refs, [5], question)
    assert.match(answer.text, /status\.error/)
  }
  const moreFailures = [
    ...rows,
    { ...rows[2], id: "later", durationMs: 3000, tokens: 5 },
  ]
  assert.deepEqual(
    (await ask("Which failed tool was slowest?", moreFailures)).refs,
    [5]
  )
  assert.deepEqual(
    (await ask("Which failed tool used the most tokens?", moreFailures)).refs,
    [3]
  )
  assert.deepEqual(
    (await ask("Which tool failed and how long did it take?")).refs,
    [3]
  )
})

test("successful rankings use explicit statuses before the citation and model sample limits", async () => {
  const rows: EvidenceRow[] = Array.from({ length: 120 }, (_, i) => ({
    ...empty,
    id: String(i),
    callType: "tool",
    status: i < 5 ? "unknown" : "error",
    durationMs: 2000,
    tokens: 50,
  }))
  Object.assign(rows[5], { callType: "model", status: "ok" })
  Object.assign(rows[106], { status: "ok", durationMs: 1500, tokens: 0 })
  Object.assign(rows[110], { status: "ok", durationMs: 0, tokens: 25 })
  const stats = await run(rows)
  const ask = (question: string) =>
    answerLocally({ question, rows, stats, scope: "spans", t: (k) => k })
  for (const [question, ref] of [
    ["Which successful tool was slowest?", 107],
    ["Which tool that succeeded took the longest?", 107],
    ["成功的工具里哪个最慢？", 107],
    ["成功したツールで最も遅いのは？", 107],
    ["Which successful tool used the most tokens?", 111],
    ["成功的工具调用中，哪个消耗 Token 最多？", 111],
    ["成功したツールでトークンを最も多く使ったのは？", 111],
  ] as const) {
    const answer = ask(question)
    assert.equal(answer.supported, true, question)
    assert.deepEqual(answer.refs, [ref], question)
    const sample = modelRows(rows, stats, question)
    assert.equal(sample.length, 100)
    assert.equal(sample.find((r) => r.ref === ref)?.status, "ok", question)
  }
  for (const subset of [rows.slice(0, 105), [...rows, rows[106]]]) {
    const answer = answerLocally({
      question: "Which successful tool was slowest?",
      rows: subset,
      stats: await run(subset),
      scope: "spans",
      t: (k) => k,
    })
    assert.equal(answer.supported, false)
    assert.deepEqual(answer.refs, [])
  }
})

test("media and outcome criteria select the same calls before limiting citations or sampling", async () => {
  const rows: EvidenceRow[] = Array.from({ length: 120 }, (_, i) => ({
    ...empty,
    id: String(i),
    status: i < 5 ? "ok" : "error",
    callType: "tool",
    media: i < 5 ? ["image"] : undefined,
  }))
  Object.assign(rows[5], { media: ["image"], callType: "model" })
  Object.assign(rows[7], { media: ["audio"] })
  Object.assign(rows[108], { media: ["image"], status: "unknown" })
  Object.assign(rows[111], { media: ["image"] })
  const stats = await run(rows)
  const ask = (question: string) =>
    answerLocally({
      question,
      rows,
      stats,
      scope: "spans",
      t: (key, values) => key + JSON.stringify(values),
    })
  for (const question of [
    "Which tool calls with images failed?",
    "哪些带图片的工具调用失败了？",
    "画像付きのツール呼び出しのうち失敗したのは？",
  ]) {
    const answer = ask(question)
    assert.deepEqual(answer.refs, [112], question)
    assert.equal(answer.supported, true)
    assert.match(answer.text, /"matched":1/)
    assert.match(answer.text, /status.error/)
    assert.equal(
      modelRows(rows, stats, question).find((r) => r.ref === 112)?.status,
      "error"
    )
  }
  assert.deepEqual(
    ask("Which tool calls with images succeeded?").refs,
    [1, 2, 3, 4, 5]
  )
  assert.deepEqual(ask("哪些带附件的工具调用失败了？").refs, [8, 112])
  assert.deepEqual(
    ask("Which tools with images or audio failed?").refs,
    [8, 112]
  )
  for (const q of [
    "Which tool calls with videos failed?",
    "Which failed tool with images was slowest?",
    "Which tool calls with images succeeded or failed?",
    "Which tool calls with images did not fail?",
    "Which tool calls with images didn't fail?",
    "Which tools with audio weren’t successful?",
    "Which tools handled images without errors?",
    "哪些带图片的工具调用没有失败？",
    "哪些带图片的工具调用未成功？",
    "画像付きのツール呼び出しのうち失敗しなかったのは？",
    "画像付きのツール呼び出しのうち成功していないのは？",
  ]) {
    const missing = ask(q)
    assert.deepEqual(missing.refs, [], q)
    assert.equal(missing.supported, false, q)
  }
})

test("failed Skill reads stay separate from successful loads and unrelated tool failures", async () => {
  const rows: EvidenceRow[] = Array.from({ length: 120 }, (_, i) => ({
    ...empty,
    id: String(i),
    callType: "tool",
    status: i === 1 ? "ok" : "error",
    skill: i === 1 ? "code-review" : null,
    failedSkillRead: i === 106,
  }))
  const stats = await run(rows)
  const ask = (question: string) =>
    answerLocally({ question, rows, stats, scope: "spans", t: (key) => key })
  for (const question of [
    "Which SKILL.md read failed?",
    "哪个技能文件读取失败？",
    "SKILL.md の読み取りに失敗したのは？",
  ]) {
    const answer = ask(question)
    assert.deepEqual(answer.refs, [107], question)
    assert.equal(answer.supported, true)
    const sample = modelRows(rows, stats, question)
    assert.equal(sample.find((r) => r.ref === 107)?.status, "error")
    assert.doesNotMatch(JSON.stringify(sample), /failedSkillRead/)
  }
  assert.deepEqual(ask("Which skills were loaded?").refs, [2])
  assert.equal(stats.summary.skill_count, 1)
  const noReads = rows.slice(0, 10)
  const none = answerLocally({
    question: "Which SKILL.md read failed?",
    scope: "spans",
    rows: noReads,
    stats: await run(noReads),
    t: (key) => key,
  })
  assert.deepEqual(none.refs, [])
  assert.equal(none.supported, false)
})

test("success context alone does not turn a failure lookup into a comparison", async () => {
  const rows: EvidenceRow[] = [
    { ...empty, callType: "other", status: "ok", durationMs: 3000 },
    { ...empty, callType: "tool", status: "error", durationMs: 2000 },
  ]
  const stats = await run(rows)
  for (const question of [
    "根调用正常，哪些工具报错了？",
    "根调用正常，哪些工具报错了？平均耗时是多少？",
    "The root succeeded. Which tools failed?",
    "ルートは成功。失敗したツールは？",
  ]) {
    const result = answerLocally({
      question,
      rows,
      stats,
      scope: "spans",
      t: (key) => key,
    })
    assert.equal(result.topic, "errors", question)
    assert.deepEqual(result.refs, [2])
    assert.equal(result.supported, true)
  }
  for (const question of [
    "Compare latency for successful and failed records",
    "Were failed calls slower than successful calls?",
    "Mean duration of successful and failed calls?",
    "对比成功和失败的平均耗时",
    "成功和失败调用哪个更慢？",
    "成功と失敗の平均所要時間を比較",
  ]) {
    assert.equal(localTopic(question, "spans"), "compare", question)
  }
})

test("combined tool and model questions exclude root, other and unknown calls", async () => {
  const rows: EvidenceRow[] = [
    { ...empty, callType: "other", status: "error", durationMs: 9000 },
    { ...empty, callType: "model", status: "error", durationMs: 2000 },
    { ...empty, callType: "tool", status: "error", durationMs: 3000 },
    { ...empty, callType: "unknown", status: "error", durationMs: 8000 },
    { ...empty, callType: "model", status: "ok" },
  ]
  const stats = await run(rows)
  const ask = (question: string, scope: "spans" | "session" = "spans") =>
    answerLocally({
      question,
      rows,
      stats,
      scope,
      t: (key, v) => key + JSON.stringify(v),
    })
  for (const question of [
    "Which tool and model calls failed?",
    "哪些工具和模型调用失败了？",
    "失敗したツールとモデルは？",
  ]) {
    const result = ask(question)
    assert.deepEqual(result.refs, [2, 3])
    assert.match(result.text, /"total":3,"measured":3,"errors":2/)
    assert.match(result.text, /unknownCallTypes.*"unknown":1/)
    assert.equal(ask(question, "session").supported, false)
  }
  assert.deepEqual(ask("Which tools and LLMs were slowest?").refs, [3, 2])
  assert.equal(ask("Did tool or model [1] fail?").supported, false)
  assert.equal(ask("Did tool or model [2] fail?").supported, true)
  assert.deepEqual(ask("Which calls failed?").refs, [1, 2, 3, 4])
})

test("typed rankings use matching measurements before the citation limit", async () => {
  const rows: EvidenceRow[] = [
    ...Array.from({ length: 5 }, (_, i) => ({
      ...empty,
      callType: "other" as const,
      durationMs: 9000 + i,
      tokens: 900 + i,
    })),
    { ...empty, callType: "tool", durationMs: 0 },
    { ...empty, callType: "model", durationMs: 7000, tokens: 20 },
    { ...empty, callType: "tool", durationMs: 2000, tokens: 80 },
    { ...empty, callType: "model", tokens: 0 },
    { ...empty, callType: "unknown", durationMs: 8000, tokens: 500 },
    { ...empty, callType: "tool" },
    { ...empty, callType: "model" },
  ]
  const stats = await run(rows)
  const ask = (question: string, previous?: ReturnType<typeof answerLocally>) =>
    answerLocally({
      question,
      rows,
      stats,
      scope: "spans",
      previous,
      t: (key, values) => key + JSON.stringify(values),
    })
  assert.deepEqual(ask("Which calls were slowest?").refs, [5, 4, 3, 2, 1])
  const tools = ask("Which tool was slowest?")
  assert.deepEqual(tools.refs, [8, 6])
  assert.match(tools.text, /"measured":2,"total":3/)
  assert.match(tools.text, /"p95":"2.00s","mean":"1.00s"/)
  assert.match(tools.text, /unknownCallTypes.*"unknown":1/)
  const models = ask("Which model used the most tokens?")
  assert.deepEqual(models.refs, [7, 9])
  assert.match(models.text, /"measured":2,"total":3/)
  assert.match(models.text, /unknownCallTypes.*"unknown":1/)
  assert.deepEqual(ask("哪个模型耗时最长？").refs, [7])
  assert.deepEqual(ask("ツールのトークン数は？").refs, [8])
  assert.deepEqual(ask("How long did tool [8] take?").refs, [8])
  assert.equal(ask("Tokens for LLM [9]?").supported, true)
  for (const question of [
    "How long did tool [7] take?",
    "Tokens for model [8]?",
    "Status of tool [7]?",
    "Details for model [10]",
  ]) {
    const answer = ask(question)
    assert.deepEqual(answer.refs, [])
    assert.equal(answer.supported, false)
    assert.match(answer.text, /callTypeMismatch/)
  }
  assert.equal(
    ask("Was it a slow tool?", ask("Slowest model?")).supported,
    false
  )
})

test("comparison, order, overview and evidence use the same typed calls", async () => {
  const event = {
    ...empty,
    startMs: 0,
    media: ["audio" as const],
    skill: "review",
  }
  const rows: EvidenceRow[] = [
    { ...event, callType: "model", status: "error", durationMs: 9000 },
    { ...event, callType: "tool", status: "error", durationMs: 150 },
    { ...event, callType: "tool", status: "ok", durationMs: 200 },
    { ...event, callType: "unknown", status: "ok", durationMs: 7000 },
  ]
  const stats = await run(rows)
  const ask = (question: string) =>
    answerLocally({
      question,
      scope: "spans",
      rows,
      stats,
      t: (key, values) => key + JSON.stringify(values),
    })
  const comparison = ask("Compare successful and failed tool calls")
  assert.deepEqual(comparison.refs, [2, 3])
  assert.match(
    comparison.text,
    /"ok":1,"failed":1,"okMean":"200ms","failedMean":"150ms"/
  )
  const missing = ask("Compare successful and failed models")
  assert.equal(missing.supported, false)
  assert.deepEqual(missing.refs, [])
  assert.deepEqual(ask("工具调用顺序").refs, [2, 3])
  assert.deepEqual(ask("Which model calls read a skill?").refs, [1])
  assert.match(ask("Tool call overview").text, /"p95":"200ms","mean":"175ms"/)
  const audio = ask("Which tool calls have audio?")
  assert.deepEqual(audio.refs, [2, 3])
  assert.match(audio.text, /"matched":2/)
  assert.match(audio.text, /unknownCallTypes.*"unknown":1/)
})

test("unmeasured calls never borrow another type's metrics", async () => {
  const rows: EvidenceRow[] = [
    { ...empty, callType: "tool" },
    { ...empty, callType: "model", durationMs: 100, tokens: 70 },
    { ...empty, durationMs: 500, tokens: 90 },
  ]
  const stats = await run(rows)
  for (const question of ["Slowest tool?", "Tool tokens?"]) {
    for (const scope of ["spans", "traces", "session"] as const) {
      const answer = answerLocally({
        question,
        scope,
        rows,
        stats,
        t: (key) => key,
      })
      assert.equal(answer.supported, false)
      assert.deepEqual(answer.refs, [])
      if (scope === "spans") assert.match(answer.text, /unknownCallTypes/)
    }
  }
})

test("long model samples retain the requested type's extremes and original refs", async () => {
  const rows: EvidenceRow[] = Array.from({ length: 120 }, (_, i) => ({
    ...empty,
    id: String(i),
    callType: "other",
    durationMs: 6000,
    tokens: 400,
  }))
  Object.assign(rows[106], { callType: "tool", durationMs: 100, tokens: null })
  Object.assign(rows[107], { callType: "model", durationMs: null, tokens: 0 })
  for (const i of [1, 2, 3, 4, 5, 111]) rows[i].media = ["audio"]
  rows[111].callType = "tool"
  const stats = await run(rows)
  for (const [question, ref] of [
    ["Which tool was slowest?", 107],
    ["Which model used the most tokens?", 108],
    ["Which tool calls have audio?", 112],
  ] as const) {
    const sample = modelRows(rows, stats, question, [], "spans")
    assert.equal(sample.length, 100)
    assert.ok(sample.some((row) => row.ref === ref))
  }
  assert.equal(stats.summary.duration_count, 119)
  assert.equal(stats.summary.tokens_count, 119)
})

test("requested media and tool errors survive unrelated early matches in a 100-row model sample", async () => {
  const rows: EvidenceRow[] = Array.from({ length: 120 }, (_, i) => ({
    ...empty,
    id: String(i + 1),
    status: "error",
    callType: i === 110 ? "tool" : "model",
    media: i >= 1 && i <= 5 ? ["image"] : i === 106 ? ["audio"] : undefined,
  }))
  const stats = await run(rows)
  assert.deepEqual(stats.media, [2, 3, 4, 5, 6])
  const question = "Which call included audio?"
  const answer = answerLocally({
    question,
    rows,
    stats,
    scope: "spans",
    t: (k) => k,
  })
  assert.deepEqual(answer.refs, [107])
  for (const prompt of [
    question,
    "哪些调用包含图片或音频？",
    "音声のある呼び出しは？",
  ]) {
    const sample = modelRows(rows, stats, prompt)
    assert.equal(sample.length, 100)
    assert.deepEqual(sample.find((r) => r.ref === 107)?.media, ["audio"])
  }
  for (const prompt of [
    "Which tool failed?",
    "Which tool and model calls failed?",
  ]) {
    const tools = modelRows(rows, stats, prompt)
    assert.equal(tools.length, 100)
    assert.equal(tools.find((r) => r.ref === 111)?.call_type, "tool")
  }
})

test("session status, latency cohorts and follow-ups do not conflate unknown and zero", async () => {
  const rows: EvidenceRow[] = [
    { ...empty, id: "a", durationMs: 6000, startMs: 0, status: "error" },
    { ...empty, id: "b", durationMs: 92000, startMs: 10 },
    {
      ...empty,
      id: "c",
      durationMs: 1000,
      startMs: 20,
      tokens: 0,
      status: "ok",
    },
    { ...empty, id: "d", startMs: 30, status: "ok" },
    { ...empty, id: "e", durationMs: 3000, startMs: 40, status: "ok" },
  ]
  const stats = await run(rows)
  assert.equal(stats.okMean, 2000)
  assert.equal(stats.errorMean, 6000)
  assert.deepEqual(stats.recovery, [1, 3])
  assert.deepEqual(stats.compare, [1, 5, 3])
  assert.equal(stats.okMeasured, 2)
  assert.equal(stats.errorMeasured, 1)
  const scope = "session" as const
  const t = (key: string, args?: Record<string, unknown>) =>
    key + JSON.stringify(args ?? {})
  const ask = (question: string, previous?: ReturnType<typeof answerLocally>) =>
    answerLocally({ question, rows, scope, stats, previous, t })
  const failure = ask("哪一轮失败了？")
  assert.deepEqual(failure.refs, [1])
  const follow = ask("它耗时多久？", failure)
  assert.deepEqual(follow.refs, [1])
  assert.match(follow.text, /6.00s/)
  assert.equal(ask("它用了多少 Token？", failure).supported, false)
  const zero = ask("第 3 轮用了多少 Token？")
  assert.equal(zero.supported, true)
  assert.match(zero.text, /"tokens":"0"/)
  assert.deepEqual(ask("Which turn recovered after failure?").refs, [1, 3])
  assert.deepEqual(ask("3ターン目の所要時間は？").refs, [3])
  assert.deepEqual(
    ask("How long did it take?", ask("Which were slow?")).refs,
    []
  )
  assert.equal(ask("第 21 轮耗时？").supported, false)
  assert.equal(ask("[3] 的结论正确吗？").supported, false)
  assert.equal(ask("第 2 轮的状态如何？").supported, false)
  assert.equal(ask("比较第 1 轮与 [2] 的耗时").supported, false)
  assert.deepEqual(ask("第 3 轮 [3] 的状态如何？").refs, [3])
})

test("unknown status, missing times and equal starts do not establish recovery", async () => {
  const rows: EvidenceRow[] = [
    { ...empty, id: "p", startMs: 12, status: "error", durationMs: 30 },
    { ...empty, id: "q", startMs: 12, status: "ok" },
    { ...empty, id: "r", durationMs: 1 },
  ]
  const stats = await run(rows)
  assert.deepEqual(stats.recovery, [])
  assert.ok(!topics(rows, "session").includes("compare"))
  const result = answerLocally({
    question: "对比成功和失败的平均耗时",
    scope: "session",
    rows,
    stats,
    t: (k) => k,
  })
  assert.equal(result.supported, false)
  assert.deepEqual(result.refs, [])
})

test("500-call sample retains cited late rows, skills, media and previous anchors", async () => {
  const rows: EvidenceRow[] = Array.from({ length: 500 }, (_, i) => ({
    ...empty,
    id: String(i),
    startMs: i,
  }))
  rows[425].skill = "check"
  rows[426].media = ["document", "video"]
  const stats = await run(rows)
  assert.deepEqual(stats.media, [427])
  assert.deepEqual(stats.skills, [426])
  assert.equal(stats.summary.media_count, 1)
  const sample = modelRows(rows, stats, "[450] and [460]", [439])
  assert.equal(sample.length, 100)
  for (const ref of [426, 427, 439, 450, 460, 500])
    assert.ok(sample.some((r) => r.ref === ref))
  assert.ok(!topics(rows, "spans").includes("latency"))
  assert.equal(localTopic("读取了哪些技能？", "spans"), "skills")
  assert.equal(localTopic("Where was the PDF attached?", "spans"), "media")
  assert.equal(
    localTopic("Compare failed and successful calls", "spans"),
    "compare"
  )
  assert.equal(localTopic("どの呼び出しに画像がありますか？", "spans"), "media")
})

test("sparse session follow-ups keep original neighbors and measured P95", async () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({
    ...empty,
    id: String(i),
    startMs: i * 20,
    durationMs: i + 1,
  }))
  const sample = modelRows(
    rows,
    await run(rows),
    "After turn 275?",
    [350],
    "session"
  )
  assert.equal(sample.length, 100)
  assert.deepEqual(
    sample.filter((r) => r.ref >= 274 && r.ref <= 351).map((r) => r.ref),
    [274, 275, 276, 349, 350, 351]
  )
  assert.ok(sample.some((r) => r.ref === 475 && r.duration_ms === 475))
})

test("explicit late session turns in all supported languages keep both neighbors", async () => {
  const rows = Array.from({ length: 120 }, (_, i) => ({
    ...empty,
    id: String(i + 1),
    startMs: i,
    durationMs: i + 1,
  }))
  const stats = await run(rows)
  for (const question of [
    "110ターン目の所要時間は？",
    "第 110 轮耗时？",
    "Duration of turn #110?",
    "Latency of [110]?",
  ]) {
    const local = answerLocally({
      question,
      rows,
      stats,
      scope: "session",
      t: (key) => key,
    })
    assert.deepEqual(local.refs, [110])
    const sample = modelRows(rows, stats, question, [], "session")
    assert.equal(sample.length, 100)
    assert.deepEqual(
      sample.filter((r) => r.ref >= 109 && r.ref <= 111).map((r) => r.ref),
      [109, 110, 111]
    )
  }
})

test("type-specific media questions and causal follow-ups stay within the evidence", async () => {
  const rows: EvidenceRow[] = [
    { ...empty, id: "image", media: ["image"] },
    { ...empty, id: "audio", media: ["audio", "document"], status: "error" },
  ]
  const stats = await run(rows)
  const ask = (question: string) =>
    answerLocally({ question, rows, stats, scope: "spans", t: (key) => key })
  assert.deepEqual(ask("哪些调用有音频？").refs, [2])
  assert.deepEqual(ask("which calls contain photos?").refs, [1])
  assert.equal(ask("動画はありますか？").supported, false)
  assert.equal(ask("为什么失败了？").supported, false)
  assert.equal(ask("为什么 [2] 失败了？").supported, false)
  assert.equal(ask("调用 [1] 有 PDF 吗？").supported, false)
  assert.equal(ask("[1] のスキルは？").supported, false)
  assert.deepEqual(ask("Compare the latency of [1] and [2]").refs, [])
})

test("local evidence filters refine the full trace and reset for independent questions", async () => {
  const rows: EvidenceRow[] = Array.from({ length: 8 }, (_, i) => ({
    ...empty,
    id: "r" + i,
    callType: "tool",
    tool: "render",
    media: ["image"],
    status: "ok",
    durationMs: i,
  }))
  Object.assign(rows[5], {
    status: "error",
    media: ["image", "audio"],
    tokens: 0,
  })
  Object.assign(rows[6], { status: "unknown", media: ["audio"] })
  Object.assign(rows[7], { media: ["audio"], tool: "play" })
  rows.push({ ...rows[5], callType: "model", tool: undefined, durationMs: 999 })
  const stats = await run(rows)
  const ask = (question: string, previous?: ReturnType<typeof answerLocally>) =>
    answerLocally({
      question,
      previous,
      rows,
      stats,
      scope: "spans",
      t: (key) => key,
    })
  const start = ask("Which tool calls have images?")
  assert.deepEqual(start.refs, [1, 2, 3, 4, 5])
  assert.equal(start.selection?.total, 6)
  const failed = ask("Only failed ones", start)
  assert.deepEqual(failed.refs, [6])
  for (const q of [
    "Which ones failed?",
    "Which of those failed?",
    "Which one failed?",
    "Show only failed calls",
    "Just failures",
    "Among those, which failed?",
    "Which of the above failed?",
    "其中哪些失败了？",
    "只显示失败的",
    "仅限失败的",
    "そのうち失敗したのは？",
    "失敗だけ",
  ])
    assert.deepEqual(ask(q, start).refs, [6], q)
  assert.deepEqual(ask("改成音频", failed).refs, [6])
  assert.equal(ask("这些调用中多少个成功？", start).selection?.total, 5)
  assert.deepEqual(ask("What about unknown audio calls?", failed).refs, [7])
  assert.deepEqual(ask("Which audio calls have unknown outcomes?").refs, [7])
  assert.deepEqual(ask("Which tool calls did not fail?").refs, [])
  assert.deepEqual(ask("Which tool calls succeeded or failed?").refs, [])
  assert.equal(ask("Compare successful and failed tools").topic, "compare")
  assert.deepEqual(ask("Did the slowest tool fail?").refs, [8])
  assert.deepEqual(ask("哪些工具调用没有报错？").refs, [])
  assert.deepEqual(ask("失敗しなかったツールは？").refs, [])
  assert.deepEqual(ask("Which tools have unknown or failed outcomes?").refs, [])
  const followUp = answerLocally({
    question: "Which ones reported errors?",
    suggestion: "errors",
    previous: start,
    rows,
    stats,
    scope: "spans",
    t: (key) => key,
  })
  assert.deepEqual(followUp.refs, [6])
  const ranked = ask("Which successful tool was slowest?")
  assert.deepEqual(ranked.refs, [8])
  assert.equal(ranked.selection?.total, 6)
  assert.deepEqual(ask("What about images?", ranked).refs, [5, 4, 3, 2, 1])
  assert.deepEqual(
    ask("Compare successful and failed tools with images").refs,
    []
  )
  assert.deepEqual(ask("What about successful audio?", failed).refs, [8])
  assert.deepEqual(
    ask("Only unknown", ask("What about audio?", failed)).refs,
    [7]
  )
  assert.deepEqual(ask("Which tool calls have an unknown status?").refs, [7])
  assert.deepEqual(ask("Did the slowest image tool fail?").refs, [6])
  assert.equal(ask("Why did image tools fail?").supported, false)
  assert.equal(ask("Show all tool calls").selection?.total, 8)
  assert.equal(ask("Which calls were successful?").selection?.total, 6)
  assert.deepEqual(ask("那状态未知的音频呢？", failed).refs, [7])
  assert.deepEqual(ask("では音声は？", failed).refs, [6])
  assert.deepEqual(ask("What about models?", failed).refs, [9])
  assert.deepEqual(ask("And ones that did not fail?", start).refs, [])
  assert.deepEqual(ask("Which calls have audio?", failed).refs, [6, 7, 8, 9])
  assert.deepEqual(ask("What about videos?", failed).refs, [])
  assert.deepEqual(ask("How long did it take?", failed).refs, [6])
  assert.deepEqual(
    ask("Which were the slowest image tools?", start).refs,
    [6, 5, 4, 3, 2]
  )
  assert.deepEqual(ask("Which failed tool with images was slowest?").refs, [6])
  const filters: CallFilters = {
    type: "tool",
    media: ["image", "audio"],
    tool: "render",
  }
  assert.deepEqual(matchingRefs(rows, filters), [1, 2, 3, 4, 5, 6, 7])
  assert.deepEqual(matchingRefs(rows, filters, 0), [])
  assert.deepEqual(matchingRefs(rows, { ...filters, order: "tokens" }), [6])
  assert.deepEqual(
    matchingRefs(rows, { type: "tool", order: "durationMs" }, 2),
    [8, 7]
  )
})

test("sorting and counting retain the requested outcome and named tool", async () => {
  const call = (
    id: string,
    status: EvidenceRow["status"],
    durationMs: number,
    tokens: number,
    tool = "run"
  ): EvidenceRow => ({
    ...empty,
    id,
    callType: "tool",
    tool,
    status,
    media: ["audio"],
    durationMs,
    tokens,
  })
  const rows = [
    call("a", "unknown", 2, 0),
    call("b", "ok", 11, 5),
    call("c", "unknown", 1, 3),
    call("d", "ok", 50, 100, "other"),
    call("e", "ok", 12, 1),
  ]
  const stats = await run(rows)
  const t = (key: string) => key
  const ask = (question: string, previous?: ReturnType<typeof answerLocally>) =>
    answerLocally({ question, previous, rows, stats, scope: "spans", t })
  assert.deepEqual(
    ask("Which tool calls with unknown status were slowest?").refs,
    [1, 3]
  )
  assert.deepEqual(
    ask("Which calls with unknown status used the most tokens?").refs,
    [3, 1]
  )
  assert.equal(ask("How many calls with unknown status?").selection?.total, 2)
  assert.deepEqual(ask("Was the slowest tool's status unknown?").refs, [4])
  const previous = filteredAnswer(
    "Show failed tools",
    rows,
    {
      type: "tool",
      tool: "run",
      outcome: "error",
      media: ["image"],
      order: "durationMs",
    },
    t
  )
  const audio = ask("What about successful audio tool calls?", previous)
  assert.deepEqual(audio.refs, [5, 2])
  const tokens = ask("What about successful audio sorted by tokens?", previous)
  assert.deepEqual(tokens.refs, [2, 5])
  assert.deepEqual(ask("Sort those by duration", tokens).refs, [5, 2])
  assert.deepEqual(ask("Order by duration", tokens).refs, [5, 2])
  assert.deepEqual(ask("What about all tools?", audio).refs, [4, 5, 2])
})

async function traceFromReview(equalDuration = false) {
  const call = (
    name: string,
    callType: EvidenceRow["callType"],
    media: EvidenceRow["media"],
    status: EvidenceRow["status"],
    durationMs: number,
    tokens: number | null
  ): EvidenceRow => ({
    ...empty,
    id: name,
    name,
    callType,
    tool: callType === "tool" ? name : undefined,
    media,
    status,
    durationMs,
    tokens,
  })
  const rows = [
    call("root", undefined, [], "unknown", 13000, null),
    call("image.inspect", "tool", ["image"], "ok", 100, null),
    call("image.publish", "tool", ["image"], "error", 2100, 80),
    call(
      "image.outline",
      "tool",
      ["image"],
      "unknown",
      equalDuration ? 2100 : 700,
      10
    ),
    call("vision", "model", ["image"], "ok", 4000, 900),
    call("audio.play", "tool", ["audio"], "ok", 3000, 400),
  ]
  const t = (key: string, args?: Record<string, unknown>) =>
    key + (args ? ":" + JSON.stringify(args) : "")
  const stats = await run(rows)
  const ask = (question: string, previous?: ReturnType<typeof answerLocally>) =>
    answerLocally({ question, rows, stats, scope: "spans", previous, t })
  return { rows, t, ask }
}

test("image tool ranking reports the winner's status without treating it as a filter", async () => {
  const { ask } = await traceFromReview()
  const successLookup = ask(
    "Which image tool was the slowest, was it successful?"
  )
  assert.deepEqual(successLookup.refs, [3])
  assert.match(successLookup.text, /traceAssistant\.status\.error/)
  assert.equal(successLookup.selection, undefined)
  for (const question of [
    "Did the slowest image tool fail?",
    "Which image tool was slowest, and was it successful?",
    "Which image tool was the slowest—did it succeed?",
    "Which image tool was the slowest?Was it successful?",
    "Which image tool was slowest and whether it succeeded?",
    "What was the slowest image tool's status?",
    "In this trace, which image tool was slowest? Did it succeed?",
    "What was the status of the slowest image tool?",
    "Do you know if the slowest image tool succeeded?",
    "最慢的图片工具，成功了吗？",
    "哪个图片工具最慢？它成功了没有？",
    "最も遅い画像ツールは成功しましたか？",
    "一番遅かった画像ツールのステータスは成功ですか？",
  ])
    assert.deepEqual(ask(question).refs, [3], question)
  assert.deepEqual(
    ask("Which successful image tool was slowest, did it fail?").refs,
    [2]
  )
  for (const question of [
    "Did the slowest image tool that succeeded report an error?",
    "Did the slowest image tool with successful status fail?",
  ])
    assert.deepEqual(ask(question).refs, [2], question)
  assert.deepEqual(
    ask("Did the slowest image tool with unknown status fail?").refs,
    [4]
  )
  assert.deepEqual(
    ask("Did the slowest image tool that did not fail succeed?").refs,
    []
  )
  assert.deepEqual(
    ask(
      "What about the slowest, did it fail?",
      ask("Which tools contained images?")
    ).refs,
    [3]
  )
  assert.deepEqual(
    ask("Which image tools were slowest, did they all succeed?").refs,
    []
  )
  for (const question of [
    "Which successful image tool was slowest?",
    "What is the slowest successful image tool?",
    "What was the slowest image tool that succeeded?",
  ]) {
    const filter = ask(question)
    assert.deepEqual(filter.refs, [2], question)
    assert.equal(filter.selection?.filters.outcome, "ok", question)
  }
  const unknown = ask("What was the slowest image tool with unknown status?")
  assert.deepEqual(unknown.refs, [4])
  assert.equal(unknown.selection?.filters.outcome, "unknown")
  assert.deepEqual(ask("Did the slowest image tool that succeeded?").refs, [])
  for (const question of [
    "Did the slowest image tool pass or fail?",
    "Did the slowest image tool fail or pass?",
    "Did the slowest image tool succeed or did it report a failure?",
    "Did the slowest image tool succeed, or return a failure?",
    "Was the slowest image tool successful, or did it report an error?",
  ])
    assert.deepEqual(ask(question).refs, [3], question)
  for (const question of [
    "Did the slowest image tool time out or succeed?",
    "Did the slowest image tool fail, or did the model succeed?",
    "Did either of the two slowest image tools succeed or fail?",
  ])
    assert.deepEqual(ask(question).refs, [], question)

  const tie = await traceFromReview(true)
  const ambiguous = tie.ask("Which image tool was slowest, did it fail?")
  assert.deepEqual(ambiguous.refs, [])
  assert.match(ambiguous.text, /traceAssistant\.ambiguous/)
})

test("unknown token usage does not select calls whose execution status is unknown", async () => {
  const { ask } = await traceFromReview()
  for (const question of [
    "Which image tools have unknown token usage?",
    "Which image tools have unknown input token counts?",
    "Which image tools have an unknown number of tokens?",
    "Which image tools did not report any tokens?",
    "哪些图片工具的 Token 用量未知？",
    "哪些图片工具的令牌计数未知？",
    "トークン使用量が不明な画像ツールは？",
  ]) {
    const unsupported = ask(question)
    assert.deepEqual(unsupported.refs, [], question)
    assert.equal(unsupported.supported, false, question)
    assert.match(
      unsupported.text,
      /traceAssistant\.filters\.unreportedTokens/,
      question
    )
  }
  assert.deepEqual(ask("Which image tools have unknown status?").refs, [4])
  assert.match(ask("How many tokens did [4] use?").text, /"tokens":"10"/)
  assert.deepEqual(ask("Which image tools have an unknown price?").refs, [])
  assert.deepEqual(ask("Which image tools have unknown duration?").refs, [])
})

test("all calls and regardless of status clear only their respective filters in follow-ups", async () => {
  const { ask } = await traceFromReview()
  const images = ask("Which tool calls contained images?")
  const allImages = ask("What about all calls with images?", images)
  assert.deepEqual(allImages.refs, [2, 3, 4, 5])
  assert.deepEqual(allImages.selection?.filters, {
    type: null,
    tool: undefined,
    outcome: undefined,
    media: ["image"],
    order: undefined,
  })
  assert.equal(allImages.selection?.total, 4)
})

test("regardless of status clears outcome without losing a name, order or media", async () => {
  const { ask, rows, t } = await traceFromReview()
  const failed = ask("Which tool calls with images failed?")
  const allOutcomes = ask(
    "What about image tools regardless of status?",
    failed
  )
  assert.deepEqual(allOutcomes.refs, [2, 3, 4])
  assert.equal(allOutcomes.selection?.total, 3)
  assert.equal(allOutcomes.selection?.filters.outcome, undefined)
  assert.equal(allOutcomes.selection?.filters.type, "tool")
  assert.deepEqual(allOutcomes.selection?.filters.media, ["image"])

  const named = filteredAnswer(
    "Local filter",
    rows,
    {
      type: "tool",
      tool: "image.publish",
      media: ["image"],
      outcome: "error",
      order: "durationMs",
    },
    t
  )
  const clearType = ask("What about all calls?", named)
  assert.equal(clearType.selection?.filters.type, null)
  assert.equal(clearType.selection?.filters.tool, undefined)
  assert.equal(clearType.selection?.filters.outcome, "error")
  assert.deepEqual(clearType.selection?.filters.media, ["image"])
  for (const question of [
    "What about all image calls?",
    "那所有图片调用呢？",
  ]) {
    const cleared = ask(question, named)
    assert.equal(cleared.selection?.filters.type, null, question)
    assert.equal(cleared.selection?.filters.tool, undefined, question)
    assert.equal(cleared.selection?.filters.outcome, "error", question)
    assert.equal(cleared.selection?.filters.order, "durationMs", question)
    assert.deepEqual(cleared.selection?.filters.media, ["image"], question)
  }
  const clearOutcome = ask("What about any outcome?", named)
  assert.deepEqual(clearOutcome.refs, [3])
  assert.equal(clearOutcome.selection?.filters.tool, "image.publish")
  assert.equal(clearOutcome.selection?.filters.outcome, undefined)
  assert.equal(clearOutcome.selection?.filters.order, "durationMs")
  const localizedClear = ask("画像ツールのステータスを問わず？", named)
  assert.equal(localizedClear.selection?.filters.tool, "image.publish")
  assert.equal(localizedClear.selection?.filters.outcome, undefined)
  assert.equal(localizedClear.selection?.filters.order, "durationMs")
  assert.deepEqual(localizedClear.refs, [3])
  const standalone = ask("Show all calls with audio.", named)
  assert.deepEqual(standalone.refs, [6])
  assert.equal(standalone.selection?.filters.outcome, undefined)
  assert.equal(standalone.selection?.filters.order, undefined)
  assert.deepEqual(ask("What about audio?", failed).refs, [])
})

for (const [question, expected] of [
  ["Did the slowest image tool succeed or fail?", 3],
  ["Did the slowest image tool fail or succeed?", 3],
  ["Was the slowest image tool successful or unsuccessful?", 3],
  ["Did the slowest successful image tool succeed, or fail?", 2],
] as const) {
  test(
    "rank the selector before reporting an outcome: " + question,
    async () => {
      const { ask } = await traceFromReview()
      const answer = ask(question)
      assert.deepEqual(answer.refs, [expected])
      assert.equal(answer.selection, undefined)
    }
  )
}
for (const [question, outcome, expected] of [
  ["哪个图片工具耗时最长且状态为成功？", "ok", 2],
  ["状态为成功且耗时最长的图片工具是哪一个？", "ok", 2],
  ["Which successful image tool was slowest?", "ok", 2],
] as const) {
  test("apply an explicit qualifier before ranking: " + question, async () => {
    const { ask } = await traceFromReview()
    const answer = ask(question)
    assert.deepEqual(answer.refs, [expected])
    assert.equal(answer.selection?.filters.outcome, outcome)
    assert.equal(answer.selection?.filters.order, "durationMs")
  })
}

for (const question of [
  "Which image tools have token usage marked as unknown?",
  "Which image tools have token usage that is unknown?",
  "Which image tools have token counts recorded as missing?",
  "Which image tools have token usage set to unknown?",
  "Which image tools have token usage status marked as unknown?",
  "Which image tools have total token usage that was reported as unreported?",
]) {
  test("bind a missing value to token usage: " + question, async () => {
    const { ask } = await traceFromReview()
    const answer = ask(question)
    assert.deepEqual(answer.refs, [])
    assert.equal(answer.selection, undefined)
    assert.match(answer.text, /traceAssistant\.filters\.unreportedTokens/)
    assert.match(ask("How many tokens did [4] use?").text, /"tokens":"10"/)
  })
}
test("unknown status is explicit, or a short refinement of a call selection", async () => {
  const { ask } = await traceFromReview()
  assert.deepEqual(
    ask("Which image tools have status marked as unknown?").refs,
    [4]
  )
  assert.deepEqual(
    ask("Which image tools have a duration marked as unknown?").refs,
    []
  )
  const images = ask("Which tool calls contained images?")
  assert.deepEqual(ask("Unknown", images).refs, [4])
  assert.deepEqual(ask("What about unknown image calls?", images).refs, [4])
  assert.deepEqual(
    ask("What about a duration marked as unknown?", images).refs,
    []
  )
  assert.deepEqual(
    ask("What about unknown image tool token usage?", images).refs,
    []
  )
})

for (const question of [
  "What about all successful calls with images?",
  "What about all calls with images that succeeded?",
  "What about all successful image calls?",
]) {
  test(
    "all matching calls can include tools and models: " + question,
    async () => {
      const { ask } = await traceFromReview()
      const failed = ask("Which tool calls with images failed?")
      assert.deepEqual(failed.refs, [3])
      const next = ask(question, failed)
      assert.deepEqual(next.refs, [2, 5])
      assert.equal(next.selection?.total, 2)
      assert.equal(next.selection?.filters.type, null)
      assert.equal(next.selection?.filters.outcome, "ok")
    }
  )
}
test("an independent all-calls request drops an old metric order but honors a new order", async () => {
  const { ask } = await traceFromReview()
  const ordered = ask("Which image tool used the most tokens?")
  assert.equal(ordered.selection?.filters.order, "tokens")
  const standalone = "Show all calls with images regardless of status."
  assert.deepEqual(ask(standalone, ordered).refs, [2, 3, 4, 5])
  assert.deepEqual(ask(standalone).refs, [2, 3, 4, 5])
  const result = ask(standalone, ordered)
  assert.equal(result.selection?.filters.type, null)
  assert.equal(result.selection?.filters.outcome, undefined)
  assert.equal(result.selection?.filters.order, undefined)
  assert.equal(result.selection?.total, 4)

  const tools = ask("Show all image tools regardless of status.", ordered)
  assert.deepEqual(tools.refs, [2, 3, 4])
  assert.equal(tools.selection?.filters.type, "tool")
  assert.equal(tools.selection?.filters.order, undefined)

  const explicit = ask(
    "Show all calls with images regardless of status, sorted by tokens.",
    ordered
  )
  assert.deepEqual(explicit.refs, [5, 3, 4])
  assert.equal(explicit.selection?.filters.order, "tokens")
})

for (const particle of ["", "吗"]) {
  const question = "最慢的图片工具真的成功了" + particle + "？"
  test(
    "a Chinese question particle does not change the ranked call: " + question,
    async () => {
      const { ask } = await traceFromReview()
      const result = ask(question)
      assert.deepEqual(result.refs, [3])
      assert.equal(result.selection, undefined)
      assert.match(result.text, /traceAssistant\.status\.error/)
      assert.match(result.text, /2\.10s/)
    }
  )
}

test("ranked Chinese questions still distinguish an outcome from a success requirement", async () => {
  const { ask } = await traceFromReview()
  const filter = ask("哪个图片工具耗时最长且状态为成功？")
  assert.deepEqual(filter.refs, [2])
  assert.equal(filter.selection?.filters.outcome, "ok")
  assert.equal(filter.selection?.filters.order, "durationMs")
  const winner = ask("最慢的图片工具，真的失败了？")
  assert.deepEqual(winner.refs, [3])
  assert.equal(winner.selection, undefined)
  const tie = await traceFromReview(true)
  const ambiguous = tie.ask("最慢的图片工具真的成功了？")
  assert.deepEqual(ambiguous.refs, [])
  assert.match(ambiguous.text, /traceAssistant\.ambiguous/)
})

for (const [ranking, completeScope, refinement] of [
  [
    "Which image tool used the most tokens?",
    "Show all the calls with images regardless of status.",
    "What about image tools regardless of status?",
  ],
  [
    "哪些图片工具的 Token 用量最多？",
    "显示所有带图片的调用，不限状态。",
    "那图片工具不限状态呢？",
  ],
]) {
  test(
    "a complete image-call scope does not inherit filters: " + completeScope,
    async () => {
      const { ask } = await traceFromReview()
      const ordered = ask(ranking)
      assert.deepEqual(ordered.refs, [3, 4])
      assert.equal(ordered.selection?.filters.order, "tokens")
      for (const previous of [undefined, ordered]) {
        const full = ask(completeScope, previous)
        assert.deepEqual(full.refs, [2, 3, 4, 5])
        assert.deepEqual(full.selection, {
          total: 4,
          filters: {
            type: null,
            tool: undefined,
            outcome: undefined,
            media: ["image"],
            order: undefined,
          },
        })
      }
      const reduced = ask(refinement, ordered)
      assert.deepEqual(reduced.refs, [3, 4])
      assert.equal(reduced.selection?.filters.type, "tool")
      assert.equal(reduced.selection?.filters.order, "tokens")
    }
  )
}

test("a complete scope stays complete even with a follow-up lead-in", async () => {
  const { ask } = await traceFromReview()
  const ordered = ask("Which image tool used the most tokens?")
  assert.deepEqual(
    ask("What about all the image calls regardless of their status?", ordered)
      .refs,
    [2, 3, 4, 5]
  )
  assert.deepEqual(
    ask(
      "What about all the image calls regardless of status, sorted by tokens?",
      ordered
    ).refs,
    [5, 3, 4]
  )
})

test("a ranked Chinese outcome stays a lookup across clause shapes", async () => {
  const { ask } = await traceFromReview()
  for (const question of [
    "最慢的图片工具最后成功了？",
    "最慢的图片工具实际执行成功了？",
    "哪个图片工具耗时最长，那个真的成功了？",
    "图片工具里最慢的那个真的成功了？",
    "最慢的图片工具到底成功与否？",
    "最慢的图片工具成功了没",
  ]) {
    const result = ask(question)
    assert.deepEqual(result.refs, [3], question)
    assert.equal(result.selection, undefined, question)
    assert.match(result.text, /traceAssistant\.status\.error/, question)
  }
})

test("an ambiguous Chinese status question does not cite a different call", async () => {
  const { ask } = await traceFromReview()
  for (const question of [
    "最慢的图片工具真的成功了",
    "图片工具里最慢的成功了？",
    "最慢的两个图片工具都成功了吗？",
    "最慢的图片工具和最慢的图片模型都成功了吗？",
    "最慢的图片工具成功了？最慢的图片模型失败了？",
  ]) {
    const result = ask(question)
    assert.deepEqual(result.refs, [], question)
    assert.match(result.text, /traceAssistant\.ambiguous/, question)
  }
})

test("full scopes do not depend on a media modifier or the number of named media types", async () => {
  const { ask } = await traceFromReview()
  const ranked = ask("Which image tool used the most tokens?")
  for (const [question, refs, media] of [
    ["显示所有附带图片的调用，不限状态。", [2, 3, 4, 5], ["image"]],
    ["显示所有有图片的调用，不限状态。", [2, 3, 4, 5], ["image"]],
    [
      "显示所有包含图片或音频的调用，不限状态。",
      [2, 3, 4, 5, 6],
      ["image", "audio"],
    ],
    [
      "Show all the image and audio calls regardless of status.",
      [2, 3, 4, 5, 6],
      ["image", "audio"],
    ],
  ] as const) {
    for (const prior of [undefined, ranked]) {
      const result = ask(question, prior)
      assert.deepEqual(result.refs, refs, question)
      assert.deepEqual(result.selection?.filters.media, media, question)
      assert.equal(result.selection?.filters.type, null, question)
      assert.equal(result.selection?.filters.order, undefined, question)
      assert.equal(result.selection?.filters.outcome, undefined, question)
    }
  }
})

test("rank and outcome conditions commute before selecting eligible calls", async () => {
  const { ask } = await traceFromReview()
  for (const [scope, outcome, outcomeControl, expected] of [
    ["图片", "成功", "ok", [2]],
    ["图片", "失败", "error", [3]],
    ["音频", "成功", "ok", [6]],
    ["音频", "失败", "error", []],
  ] as const) {
    for (const [open, join] of [
      ["", "且"],
      ["", "并且"],
      ["", "而"],
      ["既", "又"],
      ["", "又"],
    ] as const) {
      for (const conditions of [
        open + "耗时最长" + join + "调用" + outcome,
        open + "调用" + outcome + join + "耗时最长",
      ]) {
        const question = "哪个" + scope + "工具" + conditions + "？"
        const result = ask(question)
        assert.deepEqual(result.refs, expected, question)
        assert.equal(
          result.selection?.filters.outcome,
          outcomeControl,
          question
        )
        assert.equal(result.selection?.filters.order, "durationMs", question)
        assert.equal(result.selection?.total, expected.length, question)
      }
    }
  }
  for (const question of [
    "在图片工具里找出耗时最长并调用成功的。",
    "图片工具里耗时最长并调用成功的有谁？",
    "耗时最长、调用成功的图片工具是哪一个？",
  ]) {
    const result = ask(question)
    assert.deepEqual(result.refs, [2], question)
    assert.equal(result.selection?.filters.outcome, "ok", question)
  }
  for (const question of [
    "最慢的图片工具真的成功了？",
    "最慢的图片工具真的成功了吗？",
    "哪个图片工具耗时最长，调用成功了吗？",
    "最慢的图片工具又调用成功了？",
    "最慢的图片工具又成功了？",
    "最慢的图片工具反而调用成功了？",
  ]) {
    const result = ask(question)
    assert.deepEqual(result.refs, [3], question)
    assert.equal(result.selection, undefined, question)
    assert.match(result.text, /traceAssistant\.status\.error/, question)
  }
})

test("quantified call scopes use their own criteria regardless of modifier or history", async () => {
  const { ask, rows, t } = await traceFromReview()
  const prior = [
    ask("哪些图片工具的 Token 用量最多？"),
    ask("Which image model used the most tokens?"),
    filteredAnswer(
      "Previous selected tool",
      rows,
      {
        type: "tool",
        tool: "audio.play",
        outcome: "ok",
        media: ["audio"],
        order: "tokens",
      },
      t
    ),
  ]
  for (const question of [
    ...["带", "携带", "附有", "内嵌", "包含了", "附带"].map(
      (modifier) => "显示所有" + modifier + "图片的调用，不限状态。"
    ),
    "显示携带图片的调用，不限状态。",
    "能否返回带图片的调用，不限状态？",
    "Could you show the image calls regardless of status?",
    "Every call with images regardless of status.",
    "What about every call with images regardless of status?",
    "Show all of the image-bearing calls regardless of status.",
    "List all calls that contained an image, regardless of status.",
  ]) {
    const fresh = ask(question)
    assert.deepEqual(fresh.refs, [2, 3, 4, 5], question)
    assert.deepEqual(
      fresh.selection,
      {
        total: 4,
        filters: {
          type: null,
          tool: undefined,
          outcome: undefined,
          media: ["image"],
          order: undefined,
        },
      },
      question
    )
    for (const earlier of prior) {
      const after = ask(question, earlier)
      assert.deepEqual(after.refs, fresh.refs, question)
      assert.deepEqual(after.selection, fresh.selection, question)
    }
  }

  for (const earlier of prior) {
    for (const question of [
      "What about all successful image calls?",
      "What about all successful calls containing images?",
    ]) {
      const successful = ask(question, earlier)
      assert.deepEqual(successful.refs, [2, 5], question)
      assert.equal(successful.selection?.filters.outcome, "ok", question)
      assert.equal(successful.selection?.filters.order, undefined, question)
    }
    const typed = ask("显示所有携带图片的模型调用，不限状态。", earlier)
    assert.deepEqual(typed.refs, [5])
    assert.equal(typed.selection?.filters.type, "model")
    assert.equal(typed.selection?.filters.order, undefined)
  }
})

test("a refinement still preserves the selected tool, attachment and order", async () => {
  const { ask, rows, t } = await traceFromReview()
  const earlier = filteredAnswer(
    "Previous selected tool",
    rows,
    {
      type: "tool",
      tool: "image.publish",
      outcome: "error",
      media: ["image"],
      order: "tokens",
    },
    t
  )
  for (const question of [
    "What about image tools regardless of status?",
    "What about all outcomes?",
    "Regardless of status.",
    "Show me only image tools regardless of status.",
    "那图片工具不限状态呢？",
  ]) {
    const result = ask(question, earlier)
    assert.deepEqual(result.refs, [3], question)
    assert.deepEqual(
      result.selection?.filters,
      {
        type: "tool",
        tool: "image.publish",
        outcome: undefined,
        media: ["image"],
        order: "tokens",
      },
      question
    )
  }
})

test("a reference is resolved inside the previous selection with or without a quantifier", async () => {
  const { ask, rows, t } = await traceFromReview()
  const named = filteredAnswer(
    "previous selection",
    rows,
    {
      type: "tool",
      tool: "image.publish",
      outcome: "error",
      media: ["image"],
      order: "tokens",
    },
    t
  )
  for (const question of [
    "Show all those calls with images regardless of status.",
    "Show all of these calls with images regardless of status.",
    "Show those image calls regardless of status.",
    "List the previously selected image calls regardless of status.",
    "Show the same image calls regardless of status.",
    "显示所有这些带图片的调用，不限状态。",
    "显示所有刚才带图片的调用，不限状态。",
    "显示刚才的图片工具，不限状态。",
  ]) {
    const result = ask(question, named)
    assert.deepEqual(result.refs, [3], question)
    assert.deepEqual(
      result.selection?.filters,
      {
        type: "tool",
        tool: "image.publish",
        outcome: undefined,
        media: ["image"],
        order: "tokens",
      },
      question
    )
    const withoutSelection = ask(question)
    assert.deepEqual(withoutSelection.refs, [], question)
    assert.match(withoutSelection.text, /traceAssistant\.ambiguous/, question)
  }
})
