import assert from "node:assert/strict"
import { readFileSync, existsSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import ts from "typescript"

// Pure-function module under test; reuse the loader pattern from
// decision.test.ts so bundler path aliases work under Node's test runner.
const nodeRequire = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const sourceRoot = resolve(here, "../src")

function load<T>(file: string, cache = new Map<string, unknown>()): T {
  const path = resolve(sourceRoot, file)
  if (cache.has(path)) return cache.get(path) as T
  const exports = {}
  cache.set(path, exports)
  const code = ts.transpileModule(readFileSync(path, "utf8"), {
    fileName: path,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText
  new Function("require", "exports", code)((name: string) => {
    if (name.startsWith("@/") || name.startsWith(".")) {
      const candidate = name.startsWith("@/")
        ? resolve(sourceRoot, name.slice(2))
        : resolve(dirname(path), name)
      const actual = [candidate, candidate + ".ts", candidate + ".tsx"].find(
        existsSync
      )
      if (!actual) throw Error(`Missing dependency ${name}`)
      return load(actual, cache)
    }
    return nodeRequire(name)
  }, exports)
  return exports as T
}

const {
  hermesSkillRelationCandidates,
  resolveSkillSpanInfo,
  resolveSkillDetailFields,
  nativeSkillName,
  resolveCountedSkillSpans,
  failedSkillReadName,
  skillConfigVersion,
  resolveSkillRelatedSpans,
  resolveSkillReadEvidence,
  resolveSkillSpanDetail,
  splitSkillFrontmatter,
  stripRepeatedTitleHeading,
} = load<typeof import("../src/labs/skill/skillDisplay.ts")>(
  "labs/skill/skillDisplay.ts"
)

const TOOL = { "gen_ai.span.kind": "TOOL" }

test("named OpenTelemetry loads are reported without an entry path or arguments", () => {
  const attrs = {
    "gen_ai.operation.name": "execute_tool",
    "gen_ai.tool.name": "load_skill",
    "gen_ai.skill.name": "code-review",
  }
  const first = {
    attributes: {
      ...attrs,
      "gen_ai.tool.call.arguments": '{"name":"code-review"}',
    },
  }
  const second = { attributes: attrs }
  const contextTools = ["read_skill_resource", "execute_command", "search"].map(
    (tool) => ({ attributes: { ...attrs, "gen_ai.tool.name": tool } })
  )
  const control = {
    attributes: {
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "read_file",
      "gen_ai.tool.call.arguments": '{"path":"/skills/code-review/SKILL.md"}',
    },
    status: { code: "OK" as const },
  }
  assert.deepEqual(resolveSkillSpanInfo(attrs), {
    name: "code-review",
    id: null,
    derived: false,
  })
  assert.equal(resolveSkillDetailFields(attrs)?.entryReadPath, null)
  assert.equal(
    resolveSkillSpanInfo({ ...attrs, "gen_ai.skill.name": " " }),
    null
  )
  assert.equal(
    resolveSkillSpanInfo({ ...attrs, "gen_ai.operation.name": "chat" }),
    null
  )
  const result = resolveCountedSkillSpans([
    first,
    ...contextTools,
    second,
    control,
  ])
  assert.deepEqual(result.counted, [first, second, control])
  assert.deepEqual([...result.nativeSeen], ["code-review"])
  const loadWithOpaqueArguments = {
    attributes: {
      ...attrs,
      "gen_ai.tool.call.arguments":
        '{"source":"command_path_fallback","command":"review"}',
    },
  }
  assert.deepEqual(
    resolveCountedSkillSpans([loadWithOpaqueArguments]).counted,
    [loadWithOpaqueArguments]
  )
})

test("a named OpenTelemetry load counts once and keeps its linked entry as evidence", () => {
  const load = {
    trace_id: "trace",
    span_id: "load",
    name: "load_skill",
    attributes: {
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "load_skill",
      "gen_ai.skill.name": "code-review",
    },
  }
  const entry = {
    trace_id: "trace",
    span_id: "entry",
    parent_span_id: "load",
    name: "read_file",
    attributes: {
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "read_file",
      "gen_ai.tool.call.arguments": '{"path":"/skills/code-review/SKILL.md"}',
    },
    status: { code: "OK", message: "" },
  }
  const linkedRead = {
    ...entry,
    links: [{ trace_id: "trace", span_id: "load" }],
  }
  const linkedLoad = { ...load, links: [{ traceId: "trace", spanId: "entry" }] }
  const classifiedLoad = {
    ...linkedLoad,
    attributes: {
      ...linkedLoad.attributes,
      "agentic.tool.type": "skill",
      "agentic.tool.derived": true,
    },
  }
  for (const [call, read] of [
    [load, linkedRead],
    [linkedLoad, entry],
    [classifiedLoad, entry],
  ] as const) {
    const spans = [read, call]
    assert.deepEqual(resolveCountedSkillSpans(spans).counted, [call])
    const related = resolveSkillRelatedSpans(call, spans)
    assert.equal(related.read, read)
    assert.equal(related.files[0]?.span, read)
  }
  const foreign = { ...linkedRead, trace_id: "other-trace" }
  assert.deepEqual(resolveCountedSkillSpans([load, foreign]).counted, [
    load,
    foreign,
  ])
  assert.deepEqual(resolveCountedSkillSpans([load, entry]).counted, [
    load,
    entry,
  ])
})

test("entry recognition uses complete reader operands, including argv payloads", () => {
  const path = "skills/.system/deploy/SKILL.md"
  for (const command of [
    `cat ${path}.bak`,
    `cat /tmp/not-${path}`,
    `cat /tmp/notes # ignored; cat ${path}`,
    `cat /tmp/notes >${path}`,
    `grep -F ${path} /tmp/notes`,
    `grep -e ${path} /tmp/notes`,
    `sed '${path}' /tmp/notes`,
    ["grep", "-F", path, "/tmp/notes"],
  ]) {
    assert.equal(
      resolveSkillSpanInfo({
        ...TOOL,
        "gen_ai.tool.call.arguments": JSON.stringify({ command }),
      }),
      null,
      JSON.stringify(command)
    )
  }
  for (const command of [`grep -F needle ${path}`, ["cat", path]]) {
    const fields = resolveSkillDetailFields({
      ...TOOL,
      "gen_ai.tool.call.arguments": JSON.stringify({ command }),
    })
    assert.equal(fields?.entryReadPath, path)
  }
})

test("the Codex static exec wrapper exposes a linked physical reader, not a logical load", () => {
  const { call, read } = linkedCallFixture()
  const command = `cmd: "sed -n '1,220p' /Users/test/.agents/skills/data-retention/SKILL.md"`
  const options = 'yield_time_ms: 10000, "workdir": "/tmp/a,b", tty: false'
  for (const source of [
    `const result = await tools.exec_command({${command}, ${options}}); text(result.output);`,
    `// Read the skill instructions.\n/* Load entry. */\nconst result = await tools.exec_command({${options}, ${command},}); text(result.output);`,
    `text((await tools.exec_command({${command}})).output);`,
    `async function main() {\n  return await tools.exec_command({${command}});\n}`,
    `const {output} = await tools.exec_command({${command}}); text(output);`,
    `let { output } = await tools.exec_command({${options}, ${command},})\ntext(output)`,
  ]) {
    const wrapped = {
      ...read,
      attributes: {
        ...TOOL,
        "agentic.tool.type": "skill",
        "agentic.tool.name": "data-retention",
        "agentic.tool.raw_name": "exec",
        "agentic.tool.derived": true,
        "gen_ai.tool.call.arguments": JSON.stringify(source),
        "gen_ai.tool.call.result": "Exit code: 0\nOutput:\n# Retention",
      },
    }
    assert.equal(
      resolveSkillDetailFields(wrapped.attributes)?.entryReadPath,
      "skills/data-retention/SKILL.md"
    )
    assert.deepEqual(resolveSkillReadEvidence(wrapped), {
      read: "ok",
      call: "ok",
    })
    assert.equal(resolveSkillRelatedSpans(call, [call, wrapped]).read, wrapped)
    assert.equal(resolveSkillRelatedSpans(wrapped, [call, wrapped]).call, call)
    assert.deepEqual(resolveCountedSkillSpans([wrapped]).counted, [wrapped])
    const failed = {
      ...wrapped,
      attributes: {
        ...wrapped.attributes,
        "gen_ai.tool.call.result": JSON.stringify([
          { type: "input_text", text: "Exit code: 1\nOutput:\n" },
        ]),
      },
    }
    assert.deepEqual(resolveSkillReadEvidence(failed), {
      call: "error",
      read: "error",
    })
    assert.deepEqual(resolveCountedSkillSpans([failed]).failedReads, [failed])
  }
  for (const source of [
    '// tools.exec_command({cmd: "cat skills/data-retention/SKILL.md"});',
    `/* tools.exec_command({${command}}); */`,
    `text((await tools.exec_command({${command} + suffix})).output);`,
    `async function main() { return await tools.exec_command({${command} + suffix}); }`,
    `async function main() { return\nawait tools.exec_command({${command}}); }`,
    `const {output} = await tools.exec_command({${command} + suffix}); text(output);`,
    `const {output} = await tools.exec_command({${command}}); await tools.exec_command({cmd: 'true'}); text(output);`,
    'tools.exec_command({cmd: "cat skills/data-retention/SKILL.md" + suffix});',
    `tools.exec_command({yield_time_ms: timeout, ${command}});`,
    `tools.exec_command({...options, ${command}});`,
    `tools.exec_command({${command}, command: "true"});`,
    String.raw`tools.exec_command({"c\u006dd": "true", ${command}});`,
  ]) {
    assert.equal(
      resolveSkillDetailFields({
        ...TOOL,
        "agentic.tool.raw_name": "exec",
        "gen_ai.tool.call.arguments": JSON.stringify(source),
      }),
      null
    )
  }
})

test("OpenCode native read records the observed file and counts as usage", () => {
  const span = {
    ...skillRead("opencode-read", "data-retention", 0, 30),
    name: "read",
    resource: { "ant.agent.product": "OpenCode" },
    attributes: {
      ...TOOL,
      "gen_ai.tool.call.name": "read",
      "gen_ai.tool.call.arguments": JSON.stringify({
        filePath: "/project/.agents/skills/data-retention/SKILL.md",
      }),
      "gen_ai.tool.call.result":
        "# Troubleshooting\n3: cat: /project/.agents/skills/data-retention/SKILL.md: No such file or directory",
    },
    status: { code: "OK", message: "" },
  }
  assert.equal(
    resolveSkillDetailFields(span.attributes)?.entryReadPath,
    "skills/data-retention/SKILL.md"
  )
  assert.deepEqual(resolveSkillReadEvidence(span), { call: "ok", read: "ok" })
  assert.deepEqual(resolveCountedSkillSpans([span]).counted, [span])
  const failed = { ...span, status: { code: "ERROR", message: "Denied" } }
  assert.deepEqual(resolveCountedSkillSpans([failed]).failedReads, [failed])
})

test("OpenCode Bash uses the reported exit code without trusting aggregate success", () => {
  const command = "cat skills/data-retention/SKILL.md"
  for (const [args, exitCode, status, read] of [
    [command, undefined, "OK", "unknown"],
    [command, 0, "OK", "ok"],
    [command, "0", "UNSET", "ok"],
    [command, false, "OK", "unknown"],
    [command, -1, "OK", "error"],
    [command, 0, "ERROR", "error"],
    [`set -e; ${command}`, 0, "OK", "ok"],
    [`set -e\n${command}`, 0, "OK", "ok"],
    [`set -e; ${command}`, undefined, "OK", "unknown"],
    [`set -e; ${command} || true`, 0, "OK", "unknown"],
    [`set -e; true || ${command}`, 0, "OK", "unknown"],
    [`set -e; ${command}; true`, 0, "OK", "unknown"],
    [`set --; ${command}`, 0, "OK", "unknown"],
    [`true || ${command}`, 0, "OK", "unknown"],
  ] as const) {
    const span = {
      ...skillRead("bash", "data-retention", 0, 30),
      status: { code: status, message: "" },
      attributes: {
        ...TOOL,
        "gen_ai.tool.name": "bash",
        "gen_ai.tool.call.arguments": JSON.stringify({ command: args }),
        "gen_ai.tool.call.result": "# Retention",
        "code.tool.exit_code": exitCode,
      },
    }
    assert.equal(resolveSkillReadEvidence(span).read, read)
    const { counted, failedReads } = resolveCountedSkillSpans([span])
    assert.deepEqual(counted, read === "ok" ? [span] : [])
    assert.deepEqual(failedReads, read === "error" ? [span] : [])
  }
})

test("OpenCode keeps redacted failures only when the result belongs to the entry reader", () => {
  const reader = "cat skills/data-retention/SKILL.md 2>/dev/null"
  for (const [command, read] of [
    [reader, "error"],
    [`set -e; ${reader}`, "error"],
    [`set -e\n${reader}`, "error"],
    [`set -e && ${reader}`, "error"],
    [`sh -c 'set -e; ${reader}'`, "error"],
    [`set -e; sh -c 'set -e; ${reader}'`, "error"],
    [`set -e; false; ${reader}`, "unknown"],
    [`cd /missing && ${reader}`, "unknown"],
    [`set -e; cd /missing && ${reader}`, "unknown"],
    [`cd /missing && sh -c 'set -e; ${reader}'`, "unknown"],
    [`set -e; ${reader} || false`, "unknown"],
    [`set -e; ${reader}; false`, "unknown"],
  ] as const) {
    const span = {
      ...skillRead("physical-read", "data-retention", 0, 30),
      status: { code: "ERROR", message: "" },
      attributes: {
        ...TOOL,
        "gen_ai.tool.name": "bash",
        "gen_ai.tool.call.arguments": JSON.stringify({ command }),
        "gen_ai.tool.call.result": "[REDACTED]",
        "code.tool.exit_code": 1,
      },
    }
    assert.equal(resolveSkillReadEvidence(span).read, read, command)
    const { counted, failedReads } = resolveCountedSkillSpans([span])
    assert.deepEqual(counted, [])
    assert.deepEqual(failedReads, read === "error" ? [span] : [])
  }
})

test("zero-line or zero-byte readers do not establish entry use", () => {
  const path = "skills/data-retention/SKILL.md"
  for (const [command, read] of [
    [`tail -n 0 ${path}`, "unknown"],
    [`tail -c0 ${path}`, "unknown"],
    [`cd . && head --bytes=00 ${path}`, "unknown"],
    [["tail", "-0", path], "unknown"],
    [`tail -n 1 ${path}`, "ok"],
  ] as const) {
    const span = {
      ...skillRead("reader", "data-retention", 0, 30),
      attributes: {
        ...TOOL,
        "gen_ai.tool.name": "exec_command",
        "gen_ai.tool.call.arguments": JSON.stringify({ command }),
        "gen_ai.tool.call.result": '{"exit_code":0}',
      },
    }
    assert.equal(resolveSkillReadEvidence(span).read, read)
    assert.deepEqual(
      resolveCountedSkillSpans([span]).counted,
      read === "ok" ? [span] : []
    )
  }
})

test("an exit-zero standalone or final && reader does not mistake file content for stderr", () => {
  const path = "skills/data-retention/SKILL.md"
  const diagnostic = `cat: ${path}: No such file or directory`
  const captured = `Chunk ID: test\nWall time: 0.01 seconds\nProcess exited with code 0\nFinal output:\n# Troubleshooting\n${diagnostic}`
  const span = {
    ...skillRead("read", "data-retention", 0, 30),
    status: { code: "UNSET", message: "" },
  }
  for (const [command, output, call, read] of [
    [`cat ${path}`, captured, "ok", "ok"],
    [
      `cat ${path}`,
      { exit_code: 0, output: JSON.stringify({ message: diagnostic }) },
      "ok",
      "ok",
    ],
    [`cd . && cat ${path}`, captured, "ok", "ok"],
    [`cd . && cat ${path};`, captured, "ok", "ok"],
    [`cat ${path};`, captured, "ok", "ok"],
    [`cd . && cat ${path}; # done`, captured, "ok", "ok"],
    [`# prepare\ncd . && cat ${path};\n# done`, captured, "ok", "ok"],
    [`cd . && cat ${path} 2>/dev/null`, captured, "ok", "ok"],
    [
      `cat ${path} 2>/dev/null; true`,
      { exit_code: 0, stdout: "", stderr: "" },
      "ok",
      "unknown",
    ],
    [`cat ${path} 2>/dev/null &`, { exit_code: 0 }, "ok", "unknown"],
    [`cat ${path}; true`, { exit_code: 0 }, "ok", "unknown"],
    [`cat ${path}`, { status: "completed" }, "ok", "unknown"],
    [`cd . && cat ${path};;`, { exit_code: 0 }, "ok", "unknown"],
    [`cd . && cat ${path}; true`, { exit_code: 0 }, "ok", "unknown"],
    [`cd '.' && cat ${path}`, captured, "ok", "ok"],
    [`cd "project with spaces" && cat ${path}`, captured, "ok", "ok"],
    [`cd . && cat ${path} # read entry`, captured, "ok", "ok"],
    [`bash -c 'cd . && cat ${path}'`, captured, "ok", "ok"],
    [`bash -c "cd . && cat ${path}"`, captured, "ok", "ok"],
    [`cd . && # read entry\n\ncat ${path}`, captured, "ok", "ok"],
    [["/bin/zsh", "-lc", `cd . && cat ${path}`], captured, "ok", "ok"],
    [`cd . && cat ${path}`, { exit_code: 0 }, "ok", "ok"],
    [`cd . && cat ${path}`, { status: "completed" }, "ok", "unknown"],
    [`cd . && cat ${path}`, { exit_code: 1 }, "error", "unknown"],
    [`exit 0 && cat ${path}`, { exit_code: 0 }, "ok", "unknown"],
    [`cd . && cat ${path} || true`, { exit_code: 0 }, "ok", "unknown"],
    [`false && cat ${path}; true`, { exit_code: 0 }, "ok", "unknown"],
    [`cd . && cat ${path} | true`, { exit_code: 0 }, "ok", "unknown"],
    [`bash -c 'true || cat ${path}'`, { exit_code: 0 }, "ok", "unknown"],
    [`bash -c "cd . && cat ${path} $extra"`, { exit_code: 0 }, "ok", "unknown"],
    [
      `cat ${path} || true`,
      `Exit code: 0\nOutput:\n${diagnostic}`,
      "ok",
      "error",
    ],
    [
      `cat ${path} || true`,
      [{ type: "input_text", text: `Exit code: 0\nOutput:\n${diagnostic}` }],
      "ok",
      "error",
    ],
    [`cat ${path}`, [{ type: "input_text", text: captured }], "ok", "ok"],
    [
      `cd . && cat ${path}`,
      { exit_code: 0, stderr: diagnostic },
      "ok",
      "error",
    ],
  ] as const) {
    const physicalRead = {
      ...span,
      attributes: {
        ...TOOL,
        "agentic.tool.raw_name": "exec_command",
        "gen_ai.tool.call.arguments": JSON.stringify({ cmd: command }),
        "gen_ai.tool.call.result": JSON.stringify(output),
      },
    }
    assert.deepEqual(
      resolveSkillReadEvidence(physicalRead),
      { call, read },
      JSON.stringify(command)
    )
    const usage = resolveCountedSkillSpans([physicalRead])
    assert.deepEqual(usage.counted, read === "ok" ? [physicalRead] : [])
    assert.deepEqual(usage.failedReads, read === "error" ? [physicalRead] : [])
  }
})

test("a shell's successful exit cannot mask a file error or imply a conditional read ran", () => {
  const path = "/skills/deploy/SKILL.md"
  for (const [command, stderr, result] of [
    [`cat ${path} || true`, `cat: ${path}: No such file or directory`, "error"],
    [`cat ${path}; true`, `cat: ${path}: No such file or directory`, "error"],
    [`true || cat ${path}`, "", "unknown"],
    [`bash -lc 'false &&\ncat ${path}'`, "", "unknown"],
  ]) {
    const span = {
      ...skillRead("conditional", "deploy", 0, 30),
      status: { code: "OK", message: "" },
      attributes: {
        ...TOOL,
        "agentic.tool.raw_name": "exec_command",
        "gen_ai.tool.call.arguments": JSON.stringify({ cmd: command }),
        "gen_ai.tool.call.result": JSON.stringify({ exit_code: 0, stderr }),
      },
    }
    assert.deepEqual(
      resolveSkillReadEvidence(span),
      { call: "ok", read: result },
      command
    )
    const usage = resolveCountedSkillSpans([span])
    assert.equal(usage.counted.length, 0, command)
    assert.equal(usage.failedReads.length, result === "error" ? 1 : 0, command)
  }
})

test("linked entry reads survive redaction and custom roots without creating another call", () => {
  const { call, read, reference } = linkedCallFixture()
  reference.attributes["gen_ai.skill.name"] = "calendar"
  const reported = {
    ...read,
    attributes: {
      ...read.attributes,
      "gen_ai.tool.call.arguments": "[REDACTED]",
    },
  }
  const syntheticCall = {
    ...call,
    attributes: {
      ...call.attributes,
      "agentic.tool.derived": true,
      "gen_ai.tool.call.id": "skill-load-call-02",
    },
  }
  const customRoot = {
    ...read,
    name: "read",
    attributes: {
      ...TOOL,
      "gen_ai.tool.name": "read",
      "gen_ai.tool.call.id": "call-02",
      "gen_ai.tool.call.arguments":
        '{"path":"/opt/team/automation/data-retention/SKILL.md"}',
    },
  }
  for (const [anchor, entry] of [
    [call, reported],
    [syntheticCall, customRoot],
  ] as const) {
    const spans = [anchor, entry, reference]
    assert.equal(
      resolveSkillSpanDetail(entry, spans)?.info.name,
      "data-retention"
    )
    assert.equal(resolveSkillRelatedSpans(entry, spans).call, anchor)
    assert.equal(resolveSkillRelatedSpans(anchor, spans).read, entry)
    assert.deepEqual(
      resolveSkillRelatedSpans(anchor, spans).files.map((file) => file.path),
      ["SKILL.md"]
    )
    assert.deepEqual(resolveCountedSkillSpans(spans).counted, [anchor])
  }
})

// --- Recognition: native, shape-derived and the negative space ------------

test("native plugin report wins (codex skill tool)", () => {
  const info = resolveSkillSpanInfo({
    ...TOOL,
    "agentic.tool.type": "skill",
    "agentic.tool.name": "visualize",
    "agentic.tool.id": "skill-visualize",
    "agentic.tool.call.arguments":
      '{"skill":"visualize","invocation":"cli","source":"file","byte_range":"0-271"}',
  })
  assert.deepEqual(info, {
    name: "visualize",
    id: "skill-visualize",
    derived: false,
  })
})

test("redaction retains Codex invocation source without counting fallback or shell attribution", () => {
  const { call } = linkedCallFixture()
  const redacted = {
    ...call,
    attributes: {
      ...call.attributes,
      ...TOOL,
      "agentic.tool.raw_name": "Skill",
      "gen_ai.tool.call.arguments": "[REDACTED]",
      "gen_ai.tool.call.result": "[REDACTED]",
    },
  }
  for (const [source, counted] of [
    ["command_path_fallback", false],
    ["codex_text_element", true],
  ] as const) {
    const span = {
      ...redacted,
      attributes: {
        ...redacted.attributes,
        "agentic.skill.invocation.source": source,
      },
    }
    assert.deepEqual(
      resolveCountedSkillSpans([span]).counted,
      counted ? [span] : []
    )
  }
  const shell = {
    ...redacted,
    attributes: { ...redacted.attributes, "agentic.tool.raw_name": "Bash" },
  }
  assert.deepEqual(resolveCountedSkillSpans([shell]).counted, [])
})

test("native report falls back to agentic.skill.name for the title", () => {
  const info = resolveSkillSpanInfo({
    "agentic.tool.type": "skill",
    "agentic.skill.name": "code-review",
  })
  assert.equal(info?.name, "code-review")
  assert.equal(info?.derived, false)
})

test("a native report reads gen_ai.skill.name before the legacy column", () => {
  const attrs = {
    ...TOOL,
    "agentic.tool.type": "skill",
    "gen_ai.skill.name": "code-review",
    "agentic.skill.name": "legacy-name",
  }
  assert.equal(resolveSkillSpanInfo(attrs)?.name, "code-review")
  assert.equal(nativeSkillName(attrs), "code-review")
})

test("a physical span attributed to a loaded Skill is a related file, not a call", () => {
  // File-attribution spans carry gen_ai.skill.name with a builtin tool type.
  const attrs = {
    ...TOOL,
    "gen_ai.skill.name": "data-retention",
    "gen_ai.skill.resource.name": "references/retention-policy.md",
    "agentic.skill.file.action": "read",
  }
  assert.equal(resolveSkillSpanInfo(attrs), null)
  assert.equal(nativeSkillName(attrs), null)
})

test("aicoder storage columns report natively without tool type", () => {
  const info = resolveSkillSpanInfo({
    "agentic.skill.name": "deploy",
    "agentic.skill.id": "s1",
  })
  assert.deepEqual(info, { name: "deploy", id: "s1", derived: false })
})

test("derived exec shape (codex cat SKILL.md) matches the path", () => {
  const info = resolveSkillSpanInfo({
    ...TOOL,
    "agentic.tool.call.arguments":
      'bash -lc "cat /root/.codex/skills/visualize/SKILL.md" >/tmp/skill.md; wc -l /tmp/skill.md',
  })
  assert.deepEqual(info, { name: "visualize", id: null, derived: true })
})

test("framework execute_tool spans support reads, failures and source links without a TOOL kind", () => {
  const { call, read } = linkedCallFixture()
  const frameworkRead = {
    ...read,
    attributes: {
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "read_file",
      "gen_ai.tool.call.arguments":
        '{"file_path":"/skills/data-retention/SKILL.md"}',
    },
  }
  assert.deepEqual(resolveSkillReadEvidence(frameworkRead), {
    call: "ok",
    read: "ok",
  })
  assert.deepEqual(resolveCountedSkillSpans([frameworkRead]).counted, [
    frameworkRead,
  ])
  assert.equal(
    resolveSkillRelatedSpans(call, [call, frameworkRead]).read,
    frameworkRead
  )
  assert.equal(
    resolveSkillRelatedSpans(frameworkRead, [call, frameworkRead]).call,
    call
  )
  const failed = {
    ...frameworkRead,
    status: { code: "ERROR", message: "Denied" },
  }
  assert.deepEqual(resolveCountedSkillSpans([failed]).failedReads, [failed])
  for (const status of ["success", "error"]) {
    const relay = {
      ...frameworkRead,
      status: { code: "UNSET", message: "" },
      attributes: {
        ...frameworkRead.attributes,
        "gen_ai.tool.call.result": JSON.stringify({
          __nv_pydantic__: "langchain_core.messages.tool.ToolMessage",
          data: { status, content: "# Data retention" },
        }),
      },
    }
    const outcome = status === "success" ? "ok" : "error"
    assert.deepEqual(resolveSkillReadEvidence(relay), {
      call: outcome,
      read: outcome,
    })
    const langfuse = {
      ...relay,
      attributes: {
        ...relay.attributes,
        "gen_ai.tool.call.result": "Raw content",
        "output.value": JSON.stringify({
          type: "tool",
          data: { status, content: "Raw content" },
        }),
      },
    }
    assert.deepEqual(resolveSkillReadEvidence(langfuse), {
      call: outcome,
      read: outcome,
    })
    const counts = resolveCountedSkillSpans([langfuse])
    assert.deepEqual(counts.counted, outcome === "ok" ? [langfuse] : [])
    assert.deepEqual(counts.failedReads, outcome === "error" ? [langfuse] : [])
  }
  const unconfirmed = {
    ...frameworkRead,
    status: { code: "UNSET", message: "" },
  }
  assert.deepEqual(resolveCountedSkillSpans([unconfirmed]).counted, [])
})

test("path arguments require a reader and a tool span, not metadata or middleware", () => {
  for (const attrs of [
    { ...TOOL, "gen_ai.tool.call.name": "stat" },
    { ...TOOL },
    {
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.call.name": "write_file",
    },
    {
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.call.name": "read_file",
      "agentic.skill.file.action": "execute",
    },
    { "gen_ai.tool.call.name": "read_file", "gen_ai.span.kind": "CHAIN" },
  ]) {
    assert.equal(
      resolveSkillSpanInfo({
        ...attrs,
        "gen_ai.tool.call.arguments":
          '{"filePath":"/skills/blog-post/SKILL.md"}',
      }),
      null
    )
  }
})

test("escaped path separators still match (double-encoded payloads)", () => {
  const info = resolveSkillSpanInfo({
    ...TOOL,
    "gen_ai.tool.call.name": "read_file",
    "gen_ai.tool.call.arguments": String.raw`{"file_path":"\/skills\/writer\/SKILL.md"}`,
  })
  assert.equal(info?.name, "writer")
  assert.equal(info?.derived, true)
})

test("plain reader commands retain escaped slash path recognition", () => {
  const info = resolveSkillSpanInfo({
    ...TOOL,
    "gen_ai.tool.call.arguments": String.raw`cat /root/skills\/deploy\/SKILL.md`,
  })
  assert.deepEqual(info, { name: "deploy", id: null, derived: true })
})

test("wrapped and compound reader commands still derive (real shapes)", () => {
  for (const [commandText, expected] of [
    [
      String.raw`{"cmd":"/bin/zsh -lc 'cat /root/.codex/skills/visualize/SKILL.md'"}`,
      "visualize",
    ],
    [
      String.raw`{"cmd":"bash -lc \"cat /root/.codex/skills/visualize/SKILL.md\" >/tmp/skill.md; wc -l /tmp/skill.md"}`,
      "visualize",
    ],
    ["cat /root/.codex/skills/visualize/SKILL.md | grep -n foo", "visualize"],
  ] as const) {
    const info = resolveSkillSpanInfo({
      ...TOOL,
      "agentic.tool.call.arguments": commandText,
    })
    assert.equal(info?.name, expected, commandText)
    assert.equal(info?.derived, true, commandText)
  }
})

test("non-reader shell text never derives a call", () => {
  for (const commandText of [
    String.raw`{"cmd":"printf '/skills/visualize/SKILL.md'"}`,
    String.raw`{"cmd":"node /skills/visualize/SKILL.md"}`,
    String.raw`{"cmd":"find /skills/visualize -name SKILL.md -print"}`,
    String.raw`{"cmd":"echo \"a; cat /skills/visualize/SKILL.md\""}`,
    'echo "a; cat /skills/visualize/SKILL.md"',
    "# cat /skills/visualize/SKILL.md",
  ]) {
    const info = resolveSkillSpanInfo({
      ...TOOL,
      "agentic.tool.call.arguments": commandText,
    })
    assert.equal(info, null, commandText)
  }
})

test("writer tool shapes never derive a call", () => {
  for (const toolName of ["write_file", "edit", "apply_patch"]) {
    const info = resolveSkillSpanInfo({
      ...TOOL,
      "gen_ai.tool.call.name": toolName,
      "gen_ai.tool.call.arguments":
        '{"file_path":"/skills/blog-post/SKILL.md"}',
    })
    assert.equal(info, null, toolName)
  }
})

test("producer tool-name aliases exclude skill file maintenance but retain reads", () => {
  for (const key of [
    "gen_ai.tool.name",
    "agentic.tool.raw_name",
    "agentic.tool.name",
  ]) {
    for (const toolName of ["write", "edit"]) {
      assert.equal(
        resolveSkillSpanInfo({
          ...TOOL,
          [key]: toolName,
          "agentic.tool.call.arguments": JSON.stringify({
            path: "/skills/deploy/SKILL.md",
            content: "updated instructions",
          }),
        }),
        null,
        `${key}=${toolName}`
      )
    }
    assert.deepEqual(
      resolveSkillSpanInfo({
        ...TOOL,
        [key]: "read",
        "agentic.tool.call.arguments": '{"path":"/skills/deploy/SKILL.md"}',
      }),
      { name: "deploy", id: null, derived: true },
      key
    )
  }
})

test("middleware narration never matches without the TOOL gate", () => {
  // The deepagents trace carries 112 SkillsMiddleware.* chain spans whose
  // narration mentions skills; only TOOL spans may derive a call.
  const chain = resolveSkillSpanInfo({
    "gen_ai.span.kind": "CHAIN",
    "gen_ai.tool.call.arguments":
      "SkillsMiddleware lists skills/blog-post/SKILL.md",
  })
  assert.equal(chain, null)
  const untyped = resolveSkillSpanInfo({
    "gen_ai.tool.call.arguments": "/skills/blog-post/SKILL.md",
  })
  assert.equal(untyped, null)
})

test("the TOOL gate is case-insensitive", () => {
  const info = resolveSkillSpanInfo({
    "gen_ai.span.kind": "tool",
    "gen_ai.tool.call.name": "read_file",
    "gen_ai.tool.call.arguments": '{"file_path":"/skills/t/SKILL.md"}',
  })
  assert.equal(info?.name, "t")
})

test("tool result is never evidence", () => {
  // codex `cat SKILL.md >/tmp/x` leaves a line count in the output; the
  // recognition must only read the arguments side.
  const info = resolveSkillSpanInfo({
    ...TOOL,
    "agentic.tool.call.result": "271",
    "agentic.skill.output": "/skills/blog-post/SKILL.md",
  })
  assert.equal(info, null)
})

test("a skills directory listing is not a call", () => {
  // deepagents root outputs carry skills_metadata with every available
  // skill; presence is not execution.
  const listing = resolveSkillSpanInfo({
    skills_metadata:
      '[{"name":"blog-post","description":"write","path":"/skills/blog-post"}]',
  })
  assert.equal(listing, null)
})

test("span names with Skills do not match on their own", () => {
  const info = resolveSkillSpanInfo({ "gen_ai.span.kind": "TOOL" })
  assert.equal(info, null)
})

test("native derived flag is surfaced as-is", () => {
  const info = resolveSkillSpanInfo({
    "agentic.tool.type": "skill",
    "agentic.tool.name": "x",
    "agentic.tool.derived": "true",
  })
  assert.equal(info?.derived, true)
})

// --- Native fallback rejection: plugin-inferred command-text reports -------

const FALLBACK_ARGUMENTS =
  '{"skill":"visualize","invocation":"$visualize","source":"command_path_fallback","byte_range":null}'

test("a fallback native span does not report a call", () => {
  // The plugin-inferred arguments JSON carries no command text, so the
  // platform cannot re-judge it; the exec TOOL span re-derives instead.
  for (const attrs of [
    {
      ...TOOL,
      "agentic.tool.type": "skill",
      "agentic.tool.name": "visualize",
      "agentic.tool.call.arguments": FALLBACK_ARGUMENTS,
    },
    {
      "agentic.skill.name": "visualize",
      "gen_ai.tool.call.arguments": FALLBACK_ARGUMENTS,
    },
  ]) {
    assert.equal(resolveSkillSpanInfo(attrs), null, "recognition rejection")
    assert.equal(nativeSkillName(attrs), null, "merge-side rejection")
  }
})

test("semantic native sources stay authoritative", () => {
  for (const payload of [
    '{"skill":"visualize","source":"codex_text_element"}',
    '{"skill":"visualize","source":"legacy_markdown"}',
    null, // no arguments at all — cchooks writes none
    "[REDACTED]", // privacy mode drops the payload
    "cat /root/.codex/skills/visualize/SKILL.md",
  ]) {
    const attrs = {
      ...TOOL,
      "agentic.tool.type": "skill",
      "agentic.tool.name": "visualize",
      ...(payload ? { "gen_ai.tool.call.arguments": payload } : {}),
    }
    const info = resolveSkillSpanInfo(attrs)
    assert.equal(info?.name, "visualize", payload ?? "no arguments")
    assert.equal(info?.derived, false, payload ?? "no arguments")
    assert.equal(nativeSkillName(attrs), "visualize", payload ?? "no arguments")
  }
})

test("maintaining a SKILL.md is not reading it", () => {
  // Redirection onto the path itself and in-place edits maintain the file;
  // only reads count as usage.
  for (const commandText of [
    '{"cmd":"cat > /root/.codex/skills/visualize/SKILL.md"}',
    '{"cmd":"cat >> /root/.codex/skills/visualize/SKILL.md"}',
    '{"cmd":"cat >\'/root/.codex/skills/visualize/SKILL.md\'"}',
    '{"cmd":"sed -i \'s/a/b/\' /root/.codex/skills/visualize/SKILL.md"}',
    '{"cmd":"echo x > /root/.codex/skills/visualize/SKILL.md"}',
  ]) {
    const info = resolveSkillSpanInfo({
      ...TOOL,
      "agentic.tool.call.arguments": commandText,
    })
    assert.equal(info, null, commandText)
  }
})

test("reading then redirecting elsewhere still counts", () => {
  for (const commandText of [
    '{"cmd":"cat /root/.codex/skills/visualize/SKILL.md > /tmp/copy.md"}',
    '{"cmd":"cat /root/.codex/skills/visualize/SKILL.md 2>/tmp/err.log"}',
    '{"cmd":"head -n 20 /root/.codex/skills/visualize/SKILL.md"}',
  ]) {
    const info = resolveSkillSpanInfo({
      ...TOOL,
      "agentic.tool.call.arguments": commandText,
    })
    assert.equal(info?.name, "visualize", commandText)
    assert.equal(info?.derived, true, commandText)
  }
})

test("a reader and SKILL.md mention in separate commands never imply a read", () => {
  for (const command of [
    "echo /skills/deploy/SKILL.md; cat README.md",
    "printf /skills/deploy/SKILL.md | head -n 1",
    "cat README.md; echo /skills/deploy/SKILL.md",
    "bash -lc 'echo /skills/deploy/SKILL.md; cat README.md'",
  ]) {
    assert.equal(
      resolveSkillSpanInfo({
        ...TOOL,
        "agentic.tool.call.arguments": JSON.stringify({ cmd: command }),
      }),
      null,
      command
    )
  }
})

test("the name comes from the command that reads the file", () => {
  for (const command of [
    "echo /skills/wrong/SKILL.md; cat /skills/real/SKILL.md",
    "bash -lc 'echo /skills/wrong/SKILL.md; cat /skills/real/SKILL.md'",
  ]) {
    assert.equal(
      resolveSkillSpanInfo({
        ...TOOL,
        "agentic.tool.call.arguments": JSON.stringify({ cmd: command }),
      })?.name,
      "real",
      command
    )
  }
})

// --- Conversation mentions are never calls --------------------------------

const INPUT_MESSAGES =
  '[{"role":"user","content":"[$visualize:visualize](/Users/sunchong/.codex/plugins/cache/openai-bundled/visualize/1.0.49/skills/visualize/SKILL.md) 做一个交互式数据可视化 demo"}]'

test("the host invocation link in LLM input messages is not a call", () => {
  // A chat turn is not a skill invocation: the user message merely carries
  // the host's skill badge link (appearance), while the SKILL.md read on a
  // TOOL span is the usage evidence (execution). Recognizing the turn would
  // double-count one @-mention beside its own read span.
  const info = resolveSkillSpanInfo({
    "gen_ai.span.kind": "LLM",
    "gen_ai.input.messages": INPUT_MESSAGES,
  })
  assert.equal(info, null)
})

// --- Detail fields --------------------------------------------------------

test("codex SkillInvocation fields are extracted from the arguments JSON", () => {
  const fields = resolveSkillDetailFields({
    ...TOOL,
    "agentic.tool.type": "skill",
    "agentic.tool.name": "visualize",
    "agentic.tool.id": "skill-visualize",
    "agentic.tool.call.arguments":
      '{"skill":"visualize","invocation":"cli","source":"file","byte_range":"0-271"}',
  })
  assert.equal(fields?.invocation, "cli")
  assert.equal(fields?.source, "file")
  assert.equal(fields?.byteRange, "0-271")
  assert.equal(fields?.info.name, "visualize")
})

test("plain command arguments keep no structured fields but stay readable", () => {
  const fields = resolveSkillDetailFields({
    ...TOOL,
    "agentic.tool.call.arguments": "cat /skills/visualize/SKILL.md",
  })
  assert.equal(fields?.invocation, null)
  assert.equal(fields?.source, null)
  assert.equal(fields?.rawArguments, "cat /skills/visualize/SKILL.md")
})

test("failure reason, tags and tokens render only when present", () => {
  const failed = resolveSkillDetailFields({
    ...TOOL,
    "agentic.tool.type": "skill",
    "agentic.tool.name": "x",
    "error.type": "skill_failed",
    "agentic.skill.tags": "writing, review",
    "agentic.skill.input_tokens": "123",
    "agentic.skill.output_tokens": "45",
    "agentic.skill.total_tokens": "168",
  })
  assert.equal(failed?.errorType, "skill_failed")
  assert.deepEqual(failed?.tags, ["writing", "review"])
  assert.deepEqual(failed?.tokens, { input: 123, output: 45, total: 168 })

  const bare = resolveSkillDetailFields({
    ...TOOL,
    "agentic.skill.name": "x",
  })
  assert.equal(bare?.errorType, null)
  assert.equal(bare?.tags, null)
  assert.equal(bare?.tokens, null)
})

test("tag arrays parse as-is", () => {
  const fields = resolveSkillDetailFields({
    ...TOOL,
    "agentic.skill.name": "x",
    "agentic.skill.tags": ["a", "b"],
  })
  assert.deepEqual(fields?.tags, ["a", "b"])
})

test("input and output text surface from the observed columns", () => {
  const fields = resolveSkillDetailFields({
    ...TOOL,
    "agentic.tool.type": "skill",
    "agentic.tool.name": "x",
    "agentic.skill.input": "---\nname: x\n---\nbody",
    "agentic.skill.output": "271",
  })
  assert.equal(fields?.input, "---\nname: x\n---\nbody")
  assert.equal(fields?.output, "271")
})

// --- Detail card relations: entry read, call, and the files both anchor ----

test("an imported configuration version is read from the front matter or manifest entry", () => {
  assert.equal(skillConfigVersion({ raw: { version: " 1.3.0 " } }), "1.3.0")
  assert.equal(
    skillConfigVersion({ raw: { entry: { version: "2.0.0" } } }),
    "2.0.0"
  )
  assert.equal(skillConfigVersion({ raw: { version: 3 } }), null)
  assert.equal(skillConfigVersion({ raw: { version: "   " } }), null)
  assert.equal(skillConfigVersion({ raw: null }), null)
  assert.equal(skillConfigVersion(null), null)
})

// The issue #77 mockup: a reported call, its entry-file read, a reference
// read and a script run, all linked from the call.
function linkedCallFixture() {
  const call = {
    trace_id: "trace-a",
    span_id: "span-call-02",
    name: "Skill",
    status: { code: "OK", message: "" },
    attributes: {
      "agentic.tool.type": "skill",
      "agentic.tool.name": "data-retention",
      "gen_ai.skill.name": "data-retention",
      "gen_ai.tool.call.id": "call-02",
      "gen_ai.skill.description": "Apply the retention policy.",
      "agentic.skill.entry_path": "skills/data-retention/SKILL.md",
      "gen_ai.skill.version": "1.4.0",
    },
    links: [
      { trace_id: "trace-a", span_id: "span-read-01" },
      { trace_id: "trace-a", span_id: "span-ref-03" },
      { trace_id: "trace-a", span_id: "span-run-04" },
    ],
  }
  const read = {
    trace_id: "trace-a",
    span_id: "span-read-01",
    name: "exec_command",
    status: { code: "OK", message: "" },
    attributes: {
      ...TOOL,
      "gen_ai.tool.name": "exec_command",
      "gen_ai.tool.call.id": "call-02",
      "gen_ai.tool.call.arguments": "cat skills/data-retention/SKILL.md",
      "gen_ai.tool.call.result": '{"exit_code":0}',
      "gen_ai.skill.name": "data-retention",
      "gen_ai.skill.resource.name": "SKILL.md",
      "agentic.skill.entry_path": "skills/data-retention/SKILL.md",
      "agentic.skill.file.action": "read",
    },
    links: [{ trace_id: "trace-a", span_id: "span-call-02" }],
  }
  const reference = {
    trace_id: "trace-a",
    span_id: "span-ref-03",
    name: "read_file",
    status: { code: "OK", message: "" },
    attributes: {
      ...TOOL,
      "gen_ai.tool.name": "read_file",
      "gen_ai.skill.name": "data-retention",
      "gen_ai.skill.resource.name": "references/retention-policy.md",
      "agentic.skill.file.action": "read",
    },
  }
  const script = {
    trace_id: "trace-a",
    span_id: "span-run-04",
    name: "exec_command",
    status: { code: "ERROR", message: "exit 1" },
    attributes: {
      ...TOOL,
      "gen_ai.tool.name": "exec_command",
      "gen_ai.skill.name": "data-retention",
      "gen_ai.skill.resource.name": "scripts/check-capacity.py",
      "agentic.skill.file.action": "execute",
    },
  }
  const unlinked = {
    trace_id: "trace-a",
    span_id: "span-other-09",
    name: "read_file",
    status: { code: "OK", message: "" },
    attributes: {
      ...TOOL,
      "gen_ai.skill.name": "data-retention",
      "gen_ai.skill.resource.name": "references/encryption.md",
      "agentic.skill.file.action": "read",
    },
  }
  return { call, read, reference, script, unlinked }
}

test("Hermes links explicitly owned companion reads without counting them as loads", () => {
  const attributes = {
    ...TOOL,
    "agentic.skill.invocation.source": "hermes_relay_skill_view",
    "gen_ai.tool.name": "skill_view",
    "gen_ai.tool.call.result": '{"status":"success"}',
    "output.value": "Plain text exported by Relay",
  }
  const load = {
    trace_id: "trace-hermes",
    span_id: "load",
    parent_span_id: "turn",
    name: "skill_view",
    attributes: {
      ...attributes,
      "agentic.tool.type": "skill",
      "agentic.tool.name": "weather",
    },
  }
  const file = {
    ...load,
    span_id: "file",
    attributes: {
      ...attributes,
      "gen_ai.skill.name": "weather",
      "gen_ai.skill.resource.name": "references/weather.md",
      "agentic.skill.file.action": "read",
    },
  }
  const missing = {
    ...load,
    span_id: "missing",
    status: { code: "OK", message: "" },
    attributes: {
      ...load.attributes,
      "agentic.tool.name": "missing",
      "gen_ai.tool.call.result": '{"status":"error","error":"Skill not found"}',
    },
  }
  const otherTurn = { ...file, span_id: "other", parent_span_id: "other" }
  const noOwner = {
    ...file,
    span_id: "no-owner",
    attributes: { ...file.attributes, "gen_ai.skill.name": null },
  }
  const spans = [load, file, missing, otherTurn, noOwner]
  const clipped = {
    ...load,
    span_id: "clipped",
    name: "execute_tool skill_view",
    attributes: {},
    contentUnavailableReason: "span_payload_limit" as const,
  }
  for (const sibling of [
    clipped,
    { ...clipped, parent_span_id: otherTurn.parent_span_id },
    { ...clipped, trace_id: "other-trace" },
    { ...clipped, attributes: { "gen_ai.tool.name": "unrelated" } },
  ]) {
    const group = [load, file, sibling]
    const expected = sibling === clipped ? [] : [file]
    assert.deepEqual(hermesSkillRelationCandidates(load, group), expected)
    assert.deepEqual(
      resolveSkillRelatedSpans(load, group).files.map(({ span }) => span),
      expected
    )
  }
  assert.deepEqual(resolveCountedSkillSpans(spans).counted, [load])
  assert.deepEqual(resolveCountedSkillSpans(spans).failedReads, [missing])
  assert.deepEqual(
    resolveSkillRelatedSpans(load, spans).files.map(
      ({ span, path, result }) => [span.span_id, path, result]
    ),
    [["file", "references/weather.md", "ok"]]
  )
  assert.deepEqual(
    resolveSkillRelatedSpans(load, [
      ...spans,
      { ...load, span_id: "duplicate" },
    ]).files,
    []
  )
  const aliasLoad = {
    ...load,
    attributes: {
      ...load.attributes,
      "agentic.skill.requested_name": "category/weather",
    },
  }
  const aliasFile = {
    ...file,
    attributes: { ...file.attributes, "gen_ai.skill.name": "category/weather" },
  }
  assert.deepEqual(
    resolveSkillRelatedSpans(aliasLoad, [aliasLoad, aliasFile]).files.map(
      ({ span }) => span.span_id
    ),
    ["file"]
  )
  const conflictingLoad = {
    ...aliasLoad,
    span_id: "ambiguous-alias",
    attributes: { ...aliasLoad.attributes, "agentic.tool.name": "other" },
  }
  assert.deepEqual(
    resolveSkillRelatedSpans(aliasLoad, [aliasLoad, aliasFile, conflictingLoad])
      .files,
    []
  )
})

test("Hermes relation discovery skips oversized siblings and sets beyond four 24-span batches", () => {
  const load = {
    trace_id: "trace-hermes",
    span_id: "load",
    parent_span_id: "turn",
    name: "skill_view",
    attributes: {
      ...TOOL,
      "agentic.skill.invocation.source": "hermes_relay_skill_view",
      "gen_ai.tool.call.result": '{"status":"success"}',
      "agentic.tool.type": "skill",
      "agentic.tool.name": "weather",
    },
  }
  const candidates = Array.from({ length: 97 }, (_, index) => ({
    trace_id: load.trace_id,
    span_id: `candidate-${index}`,
    parent_span_id: load.parent_span_id,
    name: "skill_view",
  }))
  const withinBudget = candidates.slice(0, 96)
  const nested = { ...candidates[96], parent_span_id: load.span_id }
  assert.deepEqual(
    hermesSkillRelationCandidates(load, [load, ...withinBudget, nested]),
    withinBudget
  )
  assert.deepEqual(
    hermesSkillRelationCandidates(load, [load, ...candidates]),
    []
  )
  assert.deepEqual(
    hermesSkillRelationCandidates(load, [
      load,
      candidates[0],
      { ...candidates[1], contentUnavailableReason: "span_payload_limit" },
    ]),
    []
  )
})

test("detail rows read description, version and fingerprint from the gen_ai contract", () => {
  const { call } = linkedCallFixture()
  const fields = resolveSkillDetailFields(call.attributes)
  assert.equal(fields?.description, "Apply the retention policy.")
  assert.equal(fields?.version, "1.4.0")
  assert.equal(fields?.entryPath, "skills/data-retention/SKILL.md")
  assert.equal(fields?.fingerprint, null)
  // The fingerprint is a file identity for Skills without a declared version.
  const unversioned = resolveSkillDetailFields({
    ...TOOL,
    "agentic.tool.type": "skill",
    "agentic.tool.name": "data-retention",
    "agentic.skill.fingerprint": "sha256:9f2c1a7b4d6e",
  })
  assert.equal(unversioned?.version, null)
  assert.equal(unversioned?.fingerprint, "sha256:9f2c1a7b4d6e")
  // Malformed values are dropped rather than shown.
  for (const value of [
    "sha256:xyz",
    "9f2c1a7b4d6e",
    "sha256:9f2c1a7b4d6e12345",
  ]) {
    assert.equal(
      resolveSkillDetailFields({
        ...TOOL,
        "agentic.tool.type": "skill",
        "agentic.tool.name": "data-retention",
        "agentic.skill.fingerprint": value,
      })?.fingerprint,
      null,
      value
    )
  }
})

test("a reported Skill call lists its linked entry read and files with relative paths and outcomes", () => {
  const { call, read, reference, script, unlinked } = linkedCallFixture()
  const related = resolveSkillRelatedSpans(call, [
    call,
    read,
    reference,
    script,
    unlinked,
  ])
  assert.equal(related.call, null)
  assert.equal(related.read, read)
  assert.deepEqual(
    related.files.map((file) => [
      file.path,
      file.action,
      file.result,
      file.entry,
      file.current,
    ]),
    [
      ["SKILL.md", "read", "ok", true, false],
      ["references/retention-policy.md", "read", "ok", false, false],
      ["scripts/check-capacity.py", "execute", "error", false, false],
    ]
  )
})

test("a linked shell read keeps its navigation but needs evidence for its own outcome", () => {
  const { call, read } = linkedCallFixture()
  const path = "skills/data-retention/SKILL.md"
  const diagnostic = `cat: ${path}: No such file or directory`
  for (const [command, output, result] of [
    [`cat ${path}`, { exit_code: 0 }, "ok"],
    [`cat ${path}`, undefined, "unknown"],
    [`true || cat ${path}`, { exit_code: 0 }, "unknown"],
    [`cat ${path} || true`, { exit_code: 0, stderr: diagnostic }, "error"],
    ["[REDACTED]", { exit_code: 0 }, "unknown"],
  ] as const) {
    const linked = {
      ...read,
      attributes: {
        ...read.attributes,
        "gen_ai.tool.call.arguments": command,
        "gen_ai.tool.call.result": output,
      },
    }
    const spans = [call, linked]
    const related = resolveSkillRelatedSpans(call, spans)
    assert.equal(related.read, linked)
    assert.equal(related.files[0]?.result, result)
    const reverse = resolveSkillRelatedSpans(linked, spans)
    assert.equal(reverse.call, call)
    assert.equal(reverse.files[0]?.result, result)
    assert.deepEqual(resolveCountedSkillSpans(spans).counted, [call])
  }
})

test("a reported relative resource path keeps nested directories named like the Skill", () => {
  const { call, reference } = linkedCallFixture()
  reference.attributes["gen_ai.skill.resource.name"] =
    "references/data-retention/SKILL.md"
  const { files } = resolveSkillRelatedSpans(call, [call, reference])
  assert.deepEqual(
    files.map(({ path, action, entry, result }) => [
      path,
      action,
      entry,
      result,
    ]),
    [["references/data-retention/SKILL.md", "read", false, "ok"]]
  )
})

test("an entry-file read shows itself as the current file and borrows the linked call's files", () => {
  const { call, read, reference, script, unlinked } = linkedCallFixture()
  const related = resolveSkillRelatedSpans(read, [
    call,
    read,
    reference,
    script,
    unlinked,
  ])
  assert.equal(related.call, call)
  assert.equal(related.read, null)
  assert.deepEqual(
    related.files.map((file) => [
      file.span.span_id,
      file.path,
      file.entry,
      file.current,
    ]),
    [
      ["span-read-01", "SKILL.md", true, true],
      ["span-ref-03", "references/retention-policy.md", false, false],
      ["span-run-04", "scripts/check-capacity.py", false, false],
    ]
  )
})

test("legacy derived Skill reports link to the physical read without fabricating a file operation", () => {
  const fixture = linkedCallFixture()
  const read = {
    ...fixture.read,
    name: "read",
    links: [],
    attributes: {
      ...TOOL,
      "agentic.tool.type": "builtin",
      "gen_ai.tool.name": "read",
      "gen_ai.tool.call.id": "call-02",
      "gen_ai.tool.call.arguments":
        '{"path":"/home/user/.config/skills/data-retention/SKILL.md"}',
    },
  }
  const call = {
    ...fixture.call,
    links: [{ trace_id: read.trace_id, span_id: read.span_id }],
    attributes: {
      ...TOOL,
      "agentic.tool.type": "skill",
      "agentic.tool.name": "data-retention",
      "agentic.tool.derived": true,
      "gen_ai.tool.call.id": "skill-load-call-02",
      "agentic.tool.duration_ms": 0,
    },
  }
  const related = resolveSkillRelatedSpans(call, [call, read, fixture.unlinked])
  assert.equal(related.read, read)
  assert.deepEqual(
    related.files.map((file) => [file.span.span_id, file.path, file.current]),
    [[read.span_id, "SKILL.md", false]]
  )
  assert.equal(resolveSkillRelatedSpans(read, [call, read]).call, call)
  assert.deepEqual(
    resolveSkillRelatedSpans(
      {
        ...call,
        attributes: {
          ...call.attributes,
          "agentic.skill.entry_path": "skills/data-retention/SKILL.md",
        },
      },
      []
    ).files,
    []
  )
})

test("a file span without a reported or derivable path, or with an unsafe one, is not a related file", () => {
  const { call } = linkedCallFixture()
  const unpathed = {
    trace_id: "trace-a",
    span_id: "span-x",
    name: "read_file",
    attributes: { ...TOOL, "agentic.skill.file.action": "read" },
  }
  const absolute = {
    ...unpathed,
    span_id: "span-y",
    attributes: {
      ...TOOL,
      "gen_ai.skill.resource.name": "/home/me/skills/data-retention/SKILL.md",
      "agentic.skill.file.action": "read",
    },
  }
  const actionless = {
    ...unpathed,
    span_id: "span-z",
    attributes: {
      ...TOOL,
      "gen_ai.skill.resource.name": "skills/data-retention/SKILL.md",
    },
  }
  const anchored = {
    ...call,
    links: [
      { trace_id: "trace-a", span_id: "span-x" },
      { trace_id: "trace-a", span_id: "span-y" },
      { trace_id: "trace-a", span_id: "span-z" },
    ],
  }
  const related = resolveSkillRelatedSpans(anchored, [
    anchored,
    unpathed,
    absolute,
    actionless,
  ])
  assert.deepEqual(related.files, [])
})

test("spans of another trace, or merely sharing the trace, never relate", () => {
  const { call, read, reference } = linkedCallFixture()
  // Same span id in another trace: link targets must match the trace too.
  const foreignTrace = { ...read, trace_id: "trace-b", span_id: "span-foreign" }
  const anchored = {
    ...call,
    links: [
      { trace_id: "trace-b", span_id: "span-foreign" },
      { trace_id: "trace-a", span_id: "span-absent" },
    ],
  }
  // Present in the trace list but never linked: not evidence.
  assert.deepEqual(
    resolveSkillRelatedSpans(anchored, [anchored, foreignTrace, reference]),
    { files: [], call: null, read: null }
  )
})

// --- Usage merge: reads count, a covered native period does not ------------

const WINDOW_START = 1_792_108_800_000_000_000

function nativePeriod(
  spanId: string,
  name: string,
  durationMs: number,
  startMs = 0
) {
  return {
    span_id: spanId,
    start_time_unix_nano: String(WINDOW_START + startMs * 1_000_000),
    end_time_unix_nano: String(
      WINDOW_START + (startMs + durationMs) * 1_000_000
    ),
    attributes: {
      "agentic.tool.type": "skill",
      "agentic.tool.name": name,
    },
  }
}

function skillRead(
  spanId: string,
  name: string,
  startMs: number,
  durationMs: number
) {
  const start = WINDOW_START + startMs * 1_000_000
  return {
    span_id: spanId,
    start_time_unix_nano: String(start),
    end_time_unix_nano: String(start + durationMs * 1_000_000),
    status: { code: "OK", message: "" },
    attributes: {
      "gen_ai.span.kind": "TOOL",
      "gen_ai.tool.call.name": "read_file",
      "agentic.tool.call.arguments": `{"file_path":"/skills/${name}/SKILL.md"}`,
    },
  }
}

function fallbackNativePeriod(
  spanId: string,
  name: string,
  durationMs: number,
  startMs = 0
) {
  return {
    span_id: spanId,
    start_time_unix_nano: String(WINDOW_START + startMs * 1_000_000),
    end_time_unix_nano: String(
      WINDOW_START + (startMs + durationMs) * 1_000_000
    ),
    attributes: {
      "agentic.tool.type": "skill",
      "agentic.tool.name": name,
      "agentic.tool.call.arguments":
        '{"skill":"' + name + '","source":"command_path_fallback"}',
    },
  }
}

test("a native period overlapping its reads merges into them", () => {
  // The plugin derives its period span from the first read: 4 reads plus
  // the covering period count as 4 uses, not 5 (Test111 shape).
  const spans = [
    nativePeriod("native", "typesafe-ai", 500),
    skillRead("r1", "typesafe-ai", 50, 10),
    skillRead("r2", "typesafe-ai", 200, 10),
    skillRead("r3", "typesafe-ai", 400, 10),
    skillRead("r4", "typesafe-ai", 450, 0),
  ]
  const { counted, nativeSeen } = resolveCountedSkillSpans(spans)
  assert.deepEqual(
    counted.map((span) => span.span_id),
    ["r1", "r2", "r3", "r4"]
  )
  assert.deepEqual(nativeSeen, new Set(["typesafe-ai"]))
})

test("a derived Skill load merges with its linked read without time overlap", () => {
  const read = {
    ...skillRead("read", "weather", 0, 10),
    trace_id: "trace",
    status: { code: "OK", message: "" },
  }
  const independent = {
    ...read,
    ...skillRead("independent", "weather", 50, 10),
  }
  for (const [startMs, link] of [
    [12, { trace_id: "trace", span_id: "read" }],
    [10, { traceId: "trace", spanId: "read" }],
  ] as const) {
    const period = nativePeriod("load", "weather", 0, startMs)
    const marker = {
      ...period,
      trace_id: "trace",
      attributes: { ...period.attributes, "agentic.tool.derived": true },
      links: [link],
    }
    assert.deepEqual(
      resolveCountedSkillSpans([marker, read, independent]).counted,
      [read, independent]
    )
  }
})

test("a linked Skill load stays separate from unrelated or failed reads", () => {
  const read = {
    ...skillRead("read", "weather", 0, 10),
    trace_id: "trace",
    status: { code: "OK", message: "" },
  }
  const period = nativePeriod("load", "weather", 0, 9)
  const marker = {
    ...period,
    trace_id: "trace",
    attributes: { ...period.attributes, "agentic.tool.derived": true },
  }
  for (const link of [
    { trace_id: "other", span_id: "read" },
    { trace_id: "trace", span_id: "missing" },
  ]) {
    const load = { ...marker, links: [link] }
    assert.deepEqual(resolveCountedSkillSpans([read, load]).counted, [
      read,
      load,
    ])
  }
  const load = { ...marker, links: [{ trace_id: "trace", span_id: "read" }] }
  const other = { ...read, ...skillRead("read", "another-skill", 0, 10) }
  assert.deepEqual(resolveCountedSkillSpans([other, load]).counted, [
    other,
    load,
  ])
  const failed = { ...read, status: { code: "ERROR", message: "read failed" } }
  const result = resolveCountedSkillSpans([failed, load])
  assert.deepEqual(result.counted, [load])
  assert.deepEqual(result.failedReads, [failed])
})

test("an OpenClaw marker supplies the catalog name only for its verified source call", () => {
  for (const args of [
    '{"path":"/skills/atc-cli/SKILL.md"}',
    '{"path":"/workspace/playbooks/atc/SKILL.md"}',
    "[REDACTED]",
  ]) {
    const read = {
      ...skillRead("read", "atc-cli", 0, 12),
      trace_id: "trace",
      status: { code: "OK", message: "" },
      attributes: {
        ...TOOL,
        "gen_ai.tool.name": "read",
        "gen_ai.tool.call.id": "call-1",
        "gen_ai.tool.call.arguments": args,
        "agentic.tool.type": "builtin",
      },
    }
    const marker = {
      ...nativePeriod("load", "atc", 0, 12),
      trace_id: "trace",
      status: read.status,
      attributes: {
        ...TOOL,
        "agentic.tool.type": "skill",
        "agentic.tool.name": "atc",
        "agentic.tool.derived": true,
        "agentic.tool.raw_name": "read",
        "gen_ai.tool.name": "Skill",
        "gen_ai.tool.call.id": "skill-load-call-1",
      },
      links: [{ trace_id: "trace", span_id: "read" }],
    }
    const result = resolveCountedSkillSpans([marker, read])
    assert.deepEqual(result.counted, [read])
    assert.equal(result.linkedNames.get(read), "atc")
    assert.equal(read.attributes["gen_ai.tool.call.arguments"], args)
    const detail = resolveSkillSpanDetail(read, [marker, read])
    assert.equal(detail?.info.name, "atc")
    assert.equal(
      detail?.entryReadPath,
      args.includes("atc-cli") ? "skills/atc-cli/SKILL.md" : "SKILL.md"
    )

    for (const unrelated of [
      { ...read, trace_id: "other" },
      { ...read, status: { code: "ERROR", message: "read failed" } },
      {
        ...read,
        attributes: { ...read.attributes, "gen_ai.tool.call.id": "other" },
      },
    ]) {
      const separate = resolveCountedSkillSpans([marker, unrelated])
      assert.ok(separate.counted.includes(marker))
      assert.equal(separate.linkedNames.size, 0)
      assert.notEqual(
        resolveSkillSpanDetail(unrelated, [marker, unrelated])?.info.name,
        "atc"
      )
    }
  }
})

test("a native period without reads of its own counts once", () => {
  // openai-docs shape: the plugin reports the period but nothing read the
  // SKILL.md through a tool call.
  const spans = [nativePeriod("native", "openai-docs", 500)]
  const { counted, nativeSeen } = resolveCountedSkillSpans(spans)
  assert.deepEqual(
    counted.map((span) => span.span_id),
    ["native"]
  )
  assert.deepEqual(nativeSeen, new Set(["openai-docs"]))
})

test("failed file reads stay inspectable without replacing a reported Skill call", () => {
  const native = {
    ...nativePeriod("native", "review", 500),
    status: { code: "ERROR", message: "native invocation failed" },
  }
  const failed = {
    ...skillRead("failed", "review", 100, 30),
    status: { code: "ERROR", message: "missing file" },
  }
  const result = resolveCountedSkillSpans([native, failed])
  assert.deepEqual(
    result.counted.map((span) => span.span_id),
    ["native"]
  )
  assert.deepEqual(
    result.failedReads.map((span) => span.span_id),
    ["failed"]
  )
})

test("Codex exit evidence marks a legacy file read as failed", () => {
  const input = {
    ...skillRead("read", "missing", 0, 30),
    status: { code: "OK", message: "" },
  }
  const span = {
    ...input,
    attributes: {
      ...input.attributes,
      "agentic.tool.type": "skill",
      "agentic.tool.name": "missing",
      "agentic.tool.raw_name": "exec_command",
      "gen_ai.tool.call.arguments": '{"cmd":"cat /skills/missing/SKILL.md"}',
      "gen_ai.tool.call.result":
        "Chunk ID: test\nWall time: 0.01 seconds\nProcess exited with code 1\nFinal output:\ncat: No such file or directory",
    },
  }
  const result = resolveCountedSkillSpans([span])
  assert.deepEqual(result.counted, [])
  assert.deepEqual(result.failedReads, [span])
  const serialized = {
    ...span,
    attributes: {
      ...span.attributes,
      "gen_ai.tool.call.result": JSON.stringify(
        span.attributes["gen_ai.tool.call.result"]
      ),
    },
  }
  assert.deepEqual(resolveCountedSkillSpans([serialized]).failedReads, [
    serialized,
  ])
  const unrelated = {
    ...span,
    attributes: { ...span.attributes, "agentic.tool.name": "other-skill" },
  }
  assert.deepEqual(resolveCountedSkillSpans([unrelated]).counted, [])
  const successful = {
    ...span,
    attributes: {
      ...span.attributes,
      "gen_ai.tool.call.result":
        "Exit code: 0\nOutput:\nAn example: Process exited with code 1\nFinal output:",
    },
  }
  assert.deepEqual(resolveCountedSkillSpans([successful]).counted, [successful])
})

test("redacted reads need explicit Codex shell and derived evidence", () => {
  const marker = "[REDACTED]"
  const span = {
    ...nativePeriod("read", "review", 30),
    resource: { "ant.agent.product": "Codex" },
    status: { code: "ERROR", message: marker },
    attributes: {
      "gen_ai.span.kind": "TOOL",
      "agentic.tool.type": "skill",
      "agentic.tool.name": "review",
      "agentic.tool.raw_name": "Bash",
      "agentic.tool.derived": true,
      "gen_ai.tool.call.arguments": marker,
      "agentic.tool.call.arguments": JSON.stringify(marker),
      "gen_ai.tool.call.result": marker,
    },
  }
  assert.deepEqual(resolveCountedSkillSpans([span]).failedReads, [span])
  const native = {
    ...span,
    attributes: { ...span.attributes, "agentic.tool.raw_name": "Skill" },
  }
  assert.deepEqual(resolveCountedSkillSpans([native]).counted, [native])
})

test("an explicitly failed Codex read stays visible when its arguments were omitted", () => {
  const span = {
    ...nativePeriod("read", "review", 30),
    status: { code: "ERROR", message: "" },
    attributes: {
      "gen_ai.span.kind": "TOOL",
      "agentic.tool.type": "skill",
      "agentic.tool.name": "review",
      "agentic.tool.raw_name": "exec_command",
      "agentic.tool.derived": true,
    },
  }
  assert.deepEqual(resolveCountedSkillSpans([span]).failedReads, [span])
  for (const argumentsValue of ["[TRUNCATED]", '"[TRUNCATED]"']) {
    const truncated = {
      ...span,
      attributes: {
        ...span.attributes,
        "gen_ai.tool.call.arguments": argumentsValue,
      },
    }
    assert.deepEqual(resolveCountedSkillSpans([truncated]).failedReads, [
      truncated,
    ])
  }
  const otherSkill = { cmd: "cat skills/other/SKILL.md" }
  for (const argumentsValue of [JSON.stringify(otherSkill), otherSkill]) {
    const contradictory = {
      ...span,
      attributes: {
        ...span.attributes,
        "gen_ai.tool.call.arguments": argumentsValue,
      },
    }
    assert.deepEqual(resolveCountedSkillSpans([contradictory]).counted, [])
  }
})

test("a Codex command failure is not attributed to a Skill read with other operations", () => {
  for (const command of [
    "cat skills/review/SKILL.md; false",
    "cat skills/review/SKILL.md /tmp/missing.txt",
    "cat -- skills/review/SKILL.md -another-file",
    "cat skills/review/SKILL.md > /tmp/missing/out.txt",
    "cat '/tmp/skills/review/SKILL.md",
  ]) {
    const attributes = {
      "gen_ai.span.kind": "TOOL",
      "agentic.tool.raw_name": "exec_command",
      "gen_ai.tool.call.arguments": JSON.stringify({ cmd: command }),
    }
    const span = {
      ...skillRead("read", "review", 0, 30),
      status: { code: "ERROR", message: "command failed" },
      attributes,
    }
    const legacy = {
      ...span,
      attributes: {
        ...attributes,
        "agentic.tool.type": "skill",
        "agentic.tool.name": "review",
      },
    }
    for (const testSpan of [span, legacy]) {
      const result = resolveCountedSkillSpans([testSpan])
      assert.deepEqual(result.failedReads, [], command)
      assert.deepEqual(result.counted, [], command)
    }
  }
})

test("simple wrapped Codex file reads still carry their own failure", () => {
  const span = {
    ...skillRead("read", "review", 0, 30),
    status: { code: "ERROR", message: "missing file" },
    attributes: {
      "gen_ai.span.kind": "TOOL",
      "agentic.tool.raw_name": "exec_command",
      "gen_ai.tool.call.arguments": JSON.stringify({
        command: ["/bin/zsh", "-lc", "sed -n '1,80p' skills/review/SKILL.md"],
      }),
    },
  }
  assert.deepEqual(resolveCountedSkillSpans([span]).failedReads, [span])
})

test("attached head/tail counts and .system paths keep their read failure", () => {
  const path = "/Users/dev/.codex/skills/.system/demo/SKILL.md"
  for (const command of [
    `head -20 ${path}`,
    `head -n20 '${path}'`,
    `tail -c 5 ${path}`,
    `tail --bytes=5 ${path}`,
    ["/bin/zsh", "-c", `head -20 ${path}`],
  ]) {
    const span = {
      ...skillRead("read", "demo", 0, 30),
      status: { code: "ERROR", message: "" },
      attributes: {
        "gen_ai.span.kind": "TOOL",
        "agentic.tool.raw_name": "exec_command",
        "agentic.tool.call.arguments": JSON.stringify({ cmd: command }),
      },
    }
    const result = resolveCountedSkillSpans([span])
    assert.deepEqual(result.counted, [], JSON.stringify(command))
    assert.deepEqual(result.failedReads, [span], JSON.stringify(command))
    assert.equal(failedSkillReadName(span), "demo")
  }
  for (const command of [`head -q ${path}`, `head -20 ${path} /dev/null`]) {
    const span = {
      ...skillRead("read", "demo", 0, 30),
      status: { code: "ERROR", message: "" },
      attributes: {
        "gen_ai.span.kind": "TOOL",
        "agentic.tool.raw_name": "exec_command",
        "agentic.tool.call.arguments": JSON.stringify({ cmd: command }),
      },
    }
    assert.deepEqual(resolveCountedSkillSpans([span]).counted, [], command)
  }
})

test("a shell failure binds to the read only through the file, for any agent", () => {
  // Combined output does not establish which step succeeded or failed.
  const existing = "/skills/deploy/SKILL.md"
  const succeeded = {
    ...skillRead("succeeded", "deploy", 0, 30),
    status: { code: "ERROR", message: "command failed" },
    attributes: {
      "gen_ai.span.kind": "TOOL",
      "gen_ai.tool.call.name": "Bash",
      "gen_ai.tool.call.arguments": JSON.stringify({
        command: `cat ${existing}; false`,
      }),
      "gen_ai.tool.call.result": `# deploy\nNote: see ${existing} for details.`,
    },
  }
  assert.deepEqual(resolveCountedSkillSpans([succeeded]).counted, [])

  // A non-shell reader tool still fails as a whole read.
  const reader = {
    ...skillRead("reader", "deploy", 0, 30),
    status: { code: "ERROR", message: "File does not exist" },
    attributes: {
      "gen_ai.span.kind": "TOOL",
      "gen_ai.tool.call.name": "Read",
      "gen_ai.tool.call.arguments": JSON.stringify({
        file_path: "/skills/deploy/SKILL.md",
        limit: 10,
      }),
    },
  }
  assert.deepEqual(resolveCountedSkillSpans([reader]).failedReads, [reader])

  // Compound or multi-file Codex commands: stderr names the file that failed.
  const missing = "/skills/missing/SKILL.md"
  const noSuchFile = `cat: ${missing}: No such file or directory`
  for (const command of [
    `cat ${missing} && printf done`,
    `cat ${missing} /dev/null`,
  ]) {
    const span = {
      ...skillRead("compound", "missing", 0, 30),
      status: { code: "OK", message: "" },
      attributes: {
        "gen_ai.span.kind": "TOOL",
        "agentic.tool.type": "skill",
        "agentic.tool.name": "missing",
        "agentic.tool.raw_name": "exec_command",
        "agentic.tool.call.arguments": JSON.stringify({ cmd: command }),
        "gen_ai.tool.call.result": `Exit code: 1\nOutput:\n${noSuchFile}`,
      },
    }
    const result = resolveCountedSkillSpans([span])
    assert.deepEqual(result.counted, [], command)
    assert.deepEqual(result.failedReads, [span], command)
  }
  // The same evidence inside a structured shell result names the file too.
  const structured = {
    ...skillRead("structured", "missing", 0, 30),
    attributes: {
      "gen_ai.span.kind": "TOOL",
      "gen_ai.tool.call.name": "Bash",
      "gen_ai.tool.call.arguments": JSON.stringify({
        command: `cat ${missing} /dev/null`,
      }),
      "gen_ai.tool.call.result": JSON.stringify({
        stderr: noSuchFile,
        exit_code: 1,
      }),
    },
  }
  assert.deepEqual(resolveCountedSkillSpans([structured]).failedReads, [
    structured,
  ])
})

test("a native period never merges reads of a different skill", () => {
  // The merge is per skill: the dws read keeps its count and the
  // typesafe-ai period still counts once (no typesafe-ai reads exist).
  const spans = [
    nativePeriod("native", "typesafe-ai", 500),
    skillRead("dws", "dws", 200, 10),
  ]
  const { counted, nativeSeen } = resolveCountedSkillSpans(spans)
  assert.deepEqual(
    counted.map((span) => span.span_id),
    ["native", "dws"]
  )
  assert.deepEqual(nativeSeen, new Set(["typesafe-ai"]))
})

test("a native period outside its skill's reads counts independently", () => {
  const spans = [
    nativePeriod("early", "visualize", 100, -400),
    skillRead("r1", "visualize", 1000, 10),
  ]
  const { counted } = resolveCountedSkillSpans(spans)
  assert.deepEqual(
    counted.map((span) => span.span_id),
    ["early", "r1"]
  )
})

test("the reported duration backs the end when it is missing", () => {
  // A native period may report its duration instead of an end timestamp.
  const spans = [
    {
      span_id: "native",
      start_time_unix_nano: String(WINDOW_START),
      attributes: {
        "agentic.tool.type": "skill",
        "agentic.tool.name": "x",
        "agentic.tool.duration_ms": 500,
      },
    },
    skillRead("r1", "x", 200, 10),
  ]
  const { counted } = resolveCountedSkillSpans(spans)
  assert.deepEqual(
    counted.map((span) => span.span_id),
    ["r1"]
  )
})

test("a fallback native period neither counts nor merges", () => {
  // The plugin-inferred period is rejected as evidence: the read re-derives
  // from the exec TOOL span, so it counts and the skill keeps the derived
  // badge on.
  const spans = [
    fallbackNativePeriod("period", "visualize", 500),
    skillRead("r1", "visualize", 100, 10),
  ]
  const { counted, nativeSeen } = resolveCountedSkillSpans(spans)
  assert.deepEqual(
    counted.map((span) => span.span_id),
    ["r1"]
  )
  assert.deepEqual(nativeSeen, new Set())
})

test("a plugin-reported derived call retains its provenance in merged usage", () => {
  // Native classification still identifies the reported period for merging;
  // only a non-derived report can remove the skill's derived marker.
  const attrs = {
    "agentic.tool.type": "skill",
    "agentic.tool.name": "x",
    "agentic.tool.derived": "true",
  }
  assert.equal(nativeSkillName(attrs), "x")
  const { nativeSeen } = resolveCountedSkillSpans([
    { span_id: "fb", attributes: attrs },
  ])
  assert.deepEqual(nativeSeen, new Set())
})

test("SKILL.md frontmatter splits into metadata pairs and a markdown body", () => {
  const { meta, body } = splitSkillFrontmatter(
    '---\nname: visualize\nlicense: MIT\ndescription: "Create things"\n---\n\n# Visualize\n\n- item'
  )
  assert.deepEqual(meta, [
    { key: "name", value: "visualize" },
    { key: "license", value: "MIT" },
    { key: "description", value: "Create things" },
  ])
  assert.equal(body, "# Visualize\n\n- item")
})

test("a SKILL.md without frontmatter renders whole as the body", () => {
  const { meta, body } = splitSkillFrontmatter("# Just markdown\n- a")
  assert.deepEqual(meta, [])
  assert.equal(body, "# Just markdown\n- a")
})

test("frontmatter without a closing fence stays body text", () => {
  const { meta, body } = splitSkillFrontmatter("---\nname: x\nno close")
  assert.deepEqual(meta, [])
  assert.equal(body, "---\nname: x\nno close")
})

test("folded block scalar joins its indented lines", () => {
  const { meta } = splitSkillFrontmatter(
    "---\nname: x\ndescription: >\n  Build things.\n  Proactively use them.\nlicense: MIT\n---\n\nBody"
  )
  assert.deepEqual(meta, [
    { key: "name", value: "x" },
    {
      key: "description",
      value: "Build things. Proactively use them.",
    },
    { key: "license", value: "MIT" },
  ])
})

test("literal block scalar keeps line breaks and strip indicators", () => {
  const { meta } = splitSkillFrontmatter(
    "---\nnotes: |-\n  first\n  second\nname: x\n---\n\nBody"
  )
  assert.deepEqual(meta, [
    { key: "notes", value: "first\nsecond" },
    { key: "name", value: "x" },
  ])
})

test("a leading H1 repeating the skill name is dropped from the body", () => {
  // Case-insensitive: the drawer title already shows the name; an oversized
  // `# Visualize` under the metadata card would only repeat it.
  assert.equal(
    stripRepeatedTitleHeading("# Visualize\n\n- item", "visualize"),
    "- item"
  )
})

test("a leading H1 differing from the skill name stays", () => {
  assert.equal(
    stripRepeatedTitleHeading("# Charts\n\n- item", "visualize"),
    "# Charts\n\n- item"
  )
})

test("a body without a leading H1 passes through unchanged", () => {
  assert.equal(
    stripRepeatedTitleHeading("- item\n- other", "visualize"),
    "- item\n- other"
  )
})

test("native trace search finds the visible Skill name and original tool title", () => {
  const { getNativeSpanSearchFields } = load<
    typeof import("../src/components/traces-otel/spanSearch.ts")
  >("components/traces-otel/spanSearch.ts")
  for (const attributes of [
    { ...TOOL, "agentic.tool.type": "skill", "agentic.tool.name": "deploy" },
    {
      ...TOOL,
      "gen_ai.tool.call.name": "read_file",
      "agentic.tool.call.arguments": '{"file_path":"/skills/deploy/SKILL.md"}',
    },
  ]) {
    const span = {
      trace_id: "trace-a",
      span_id: "span-a",
      name: "read_file",
      attributes,
    }
    assert.deepEqual(getNativeSpanSearchFields(span, "deploy"), ["name"])
    assert.deepEqual(getNativeSpanSearchFields(span, "read_file"), ["name"])
    assert.deepEqual(getNativeSpanSearchFields(span, "other"), [])
  }
})

test("provenance totals use complete counters and never extrapolate from recent history", async () => {
  const { skillProvenanceCounts } = load<
    typeof import("../src/labs/skill/skillDisplay.ts")
  >("labs/skill/skillDisplay.ts")
  assert.deepEqual(
    skillProvenanceCounts({
      calls: 205,
      derived: false,
      provenance: { inferred: 201, reported: 4 },
    }),
    { inferred: 201, reported: 4 }
  )
  assert.deepEqual(skillProvenanceCounts({ calls: 205, derived: true }), {
    inferred: 205,
    reported: 0,
  })
  assert.equal(skillProvenanceCounts({ calls: 205, derived: false }), null)
  assert.equal(
    skillProvenanceCounts({
      calls: 205,
      derived: false,
      provenance: { inferred: 100, reported: 0 },
    }),
    null
  )
})

test("Skill trace exits retain source/window and only applicable Agent instance filters", () => {
  const { skillTraceHref } = load<{
    skillTraceHref: (
      search: string,
      call: {
        traceId: string
        spanId: string
        agentProduct: string
        sourceSystem?: string
      },
      product?: string
    ) => string
  }>("labs/skill/skillDisplay.ts")
  const search =
    "?spaceId=space-a&agent=Codex&agent_uuid=codex-instance&source_system=signoz&from=2026-10-26&to=2026-10-27&skill=deploy"
  const same = new URL(
    skillTraceHref(
      search,
      { traceId: "t", spanId: "s", agentProduct: "Codex" },
      "Codex"
    ),
    "https://test.invalid"
  ).searchParams
  assert.equal(same.get("agent_uuid"), "codex-instance")
  assert.equal(same.get("source_system"), "signoz")
  assert.equal(same.get("trace_from"), "2026-10-26")
  assert.equal(same.get("trace_to"), "2026-10-27")
  assert.equal(same.get("skill"), null)
  const other = new URL(
    skillTraceHref(
      search,
      { traceId: "other", spanId: "span", agentProduct: "ClaudeCode" },
      "Codex"
    ),
    "https://test.invalid"
  ).searchParams
  assert.equal(other.get("agent_uuid"), null)
  assert.equal(other.get("agent"), "ClaudeCode")
  assert.equal(other.get("spaceId"), "space-a")
})
