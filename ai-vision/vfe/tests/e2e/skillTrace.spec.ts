import { expect, test } from "@playwright/test"
import {
  mcpPage,
  prepare,
  publicTrace,
  trace,
  uiText,
} from "./traceLabs.fixtures"

const name = "deployment-helper"
const skillTrace = {
  ...trace,
  spans: trace.spans.map((span) =>
    span.span_id === "plain"
      ? {
          ...span,
          attributes: { ...span.attributes, "agentic.skill.name": name },
        }
      : span
  ),
}

for (const language of ["en-US", "zh-CN", "ja-JP"]) {
  for (const theme of ["light", "dark"]) {
    test(`${language} ${theme}: Skill summaries, search and public source navigation preserve the original span`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 1100, height: 900 })
      await prepare(page, language)
      await page.addInitScript(
        (theme) => localStorage.setItem("theme", theme),
        theme
      )
      const errors: string[] = []
      page.on("pageerror", (error) => errors.push(error.message))
      const unexpected = await publicTrace(page, skillTrace)
      const summary = page.locator("section").filter({
        has: page.getByRole("heading", {
          name: uiText(language, "labs.skill.trace.title"),
          exact: true,
        }),
      })
      await expect(summary).toBeVisible()
      await expect(page.locator("html")).toHaveClass(
        new RegExp(`\\b${theme}\\b`)
      )
      await expect(summary.getByRole("link")).toHaveAttribute(
        "href",
        `https://aivision.mintlify.site/${language === "zh-CN" ? "zh-CN" : language === "ja-JP" ? "ja" : "en"}/guides/skill-observability`
      )
      await page.getByRole("textbox").first().fill(name)
      const row = page
        .locator("div.cursor-pointer")
        .filter({ has: page.getByText(name, { exact: true }) })
      await expect(row).toHaveCount(1)
      await expect(row.getByText(name, { exact: true }).first()).toBeVisible()
      await summary.getByRole("cell", { name, exact: true }).click()
      const detail = page.getByTestId("native-span-detail")
      await expect(detail).toHaveAttribute("data-span-id", "plain")
      await expect(
        detail.getByRole("heading", { name: "ordinary-tool", exact: true })
      ).toBeVisible()
      await expect(
        detail.getByRole("heading", {
          name: uiText(language, "labs.skill.span.title"),
          exact: true,
        })
      ).toBeVisible()
      for (const key of [
        "eventType",
        "entryPath",
        "evidence",
        "versionsAndFiles",
      ]) {
        await expect(
          detail.getByText(uiText(language, `labs.skill.span.${key}`), {
            exact: true,
          })
        ).toHaveCount(0)
      }
      await page.screenshot({
        path: testInfo.outputPath(`skill-${language}-${theme}.png`),
      })
      await page
        .getByRole("button", {
          name: uiText(language, "labs.common.backToTrace"),
          exact: true,
        })
        .click()
      await expect(summary).toBeVisible()
      await expect(page.locator('[data-trace-panel="process"]')).toBeHidden()
      expect(errors).toEqual([])
      expect(unexpected).toEqual([])
    })
  }
}

test("Skill preview links to successful Codex, OpenCode and framework entry reads", async ({
  page,
}, testInfo) => {
  const source = trace.spans.find((span) => span.span_id === "plain")!
  const spans = [
    "direct-read",
    "final-read",
    "opencode-read",
    "opencode-bash",
    "framework-read",
    "wrapped-read",
    "destructured-read",
  ].map((id) => {
    const path = `skills/${id}/SKILL.md`
    const command = `cat ${path}`
    const diagnostic = `cat: ${path}: No such file or directory`
    const shellOutput = `Exit code: 0\nOutput:\n# Troubleshooting\n${diagnostic}`
    const outputs: Record<string, [string, unknown, string]> = {
      "direct-read": [
        "exec_command",
        { cmd: command },
        JSON.stringify({
          exit_code: 0,
          output: JSON.stringify({ message: diagnostic }),
        }),
      ],
      "final-read": [
        "exec_command",
        { cmd: `# prepare\ncd . && ${command} 2>/dev/null;\n# done` },
        shellOutput,
      ],
      "opencode-read": [
        "read",
        { filePath: `/project/.agents/${path}` },
        `# Troubleshooting\n3: cat: /project/.agents/${path}: No such file or directory`,
      ],
      "opencode-bash": [
        "bash",
        { command: `set -e; ${command}` },
        "# OpenCode Skill",
      ],
      "framework-read": ["read_file", { file_path: path }, "# Framework Skill"],
      "wrapped-read": [
        "exec",
        `// Read the entry.\nasync function main() {\n  return await tools.exec_command({cmd: "${command}"});\n}`,
        JSON.stringify([{ type: "input_text", text: shellOutput }]),
      ],
      "destructured-read": [
        "exec",
        `const {output} = await tools.exec_command({cmd: "${command}"}); text(output);`,
        shellOutput,
      ],
    }
    const [tool, args, output] = outputs[id]
    return {
      ...source,
      span_id: id,
      name: tool,
      status: { code: "OK", message: "" },
      attributes: {
        ...(tool === "read_file"
          ? { "gen_ai.operation.name": "execute_tool" }
          : { "gen_ai.span.kind": "TOOL" }),
        "gen_ai.tool.call.name": tool,
        "gen_ai.tool.call.arguments": JSON.stringify(args),
        "gen_ai.tool.call.result": output,
        ...(tool === "bash" ? { "code.tool.exit_code": 0 } : {}),
        ...(id === "destructured-read"
          ? {
              "agentic.tool.type": "skill",
              "agentic.tool.derived": true,
              "agentic.tool.name": id,
            }
          : {}),
      },
    }
  })
  await prepare(page)
  const unconfirmed = {
    ...source,
    span_id: "unconfirmed-read",
    name: "exec_command",
    attributes: {
      "gen_ai.span.kind": "TOOL",
      "gen_ai.tool.call.name": "exec_command",
      "gen_ai.tool.call.arguments": JSON.stringify({
        cmd: "cat skills/unconfirmed-read/SKILL.md 2>/dev/null; true",
      }),
      "gen_ai.tool.call.result": JSON.stringify({ exit_code: 0, stderr: "" }),
    },
  }
  const unexpected = await publicTrace(page, {
    ...trace,
    spans: [
      trace.spans[0],
      ...spans,
      unconfirmed,
      {
        ...source,
        span_id: "skipped-bash",
        name: "bash",
        status: { code: "OK", message: "" },
        attributes: {
          "gen_ai.span.kind": "TOOL",
          "gen_ai.tool.call.name": "bash",
          "gen_ai.tool.call.arguments":
            '{"command":"set -e; true || cat skills/skipped-bash/SKILL.md"}',
          "code.tool.exit_code": 0,
        },
      },
      {
        ...unconfirmed,
        span_id: "zero-read",
        attributes: {
          ...unconfirmed.attributes,
          "gen_ai.tool.call.arguments":
            '{"cmd":"tail -n 0 skills/zero-read/SKILL.md"}',
        },
      },
      {
        ...source,
        span_id: "redacted-fallback",
        attributes: {
          "gen_ai.span.kind": "TOOL",
          "agentic.tool.type": "skill",
          "agentic.tool.name": "redacted-fallback",
          "agentic.skill.invocation.source": "command_path_fallback",
          "gen_ai.tool.call.arguments": "[REDACTED]",
          "gen_ai.tool.call.result": "[REDACTED]",
        },
      },
    ],
  })
  const summary = page.locator("[data-trace-panel=preview] section").filter({
    has: page.getByRole("heading", {
      name: uiText("en-US", "labs.skill.trace.title"),
      exact: true,
    }),
  })
  await expect(summary).toBeVisible()
  const showAll = summary.getByRole("button", { name: "Show all", exact: true })
  await showAll.click()
  for (const name of [
    "unconfirmed-read",
    "skipped-bash",
    "zero-read",
    "redacted-fallback",
  ]) {
    await expect(summary.getByRole("cell", { name, exact: true })).toHaveCount(
      0
    )
  }
  const detail = page.getByTestId("native-span-detail")
  for (const { span_id: id } of spans) {
    await expect(summary).toBeVisible()
    if (await showAll.isVisible()) await showAll.click()
    await summary.getByRole("cell", { name: id, exact: true }).click()
    await expect(detail).toHaveAttribute("data-span-id", id)
    await expect(
      detail.getByText("Read succeeded", { exact: true })
    ).toBeVisible()
    await expect(
      detail.getByText(`skills/${id}/SKILL.md`, { exact: true }).first()
    ).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath(`skill-${id}.png`) })
    await page
      .getByRole("button", {
        name: uiText("en-US", "labs.common.backToTrace"),
        exact: true,
      })
      .click()
  }
  expect(unexpected).toEqual([])
})

test("named loads stay separate and their linked entry reads remain navigable without another count", async ({
  page,
}) => {
  const firstCall = {
    ...trace.spans.find((span) => span.span_id === "plain")!,
    name: `execute_tool load_skill ${name}`,
    attributes: {
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "load_skill",
      "gen_ai.skill.name": name,
    },
  }
  const secondCall = {
    ...firstCall,
    span_id: "retry",
    name: "retry-deployment-tool",
    start_time_unix_nano: "2026-10-16T00:00:03.000Z",
    end_time_unix_nano: "2026-10-16T00:00:03.100Z",
  }
  const entryRead = {
    ...firstCall,
    span_id: "linked-entry",
    parent_span_id: firstCall.span_id,
    name: "read_file",
    status: { code: "OK", message: "" },
    links: [{ trace_id: firstCall.trace_id, span_id: firstCall.span_id }],
    attributes: {
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "read_file",
      "gen_ai.tool.call.arguments": JSON.stringify({
        path: `skills/${name}/SKILL.md`,
      }),
    },
  }
  await prepare(page)
  const unexpected = await publicTrace(page, {
    ...trace,
    spans: [
      ...trace.spans.map((span) =>
        span.span_id === "plain" ? firstCall : span
      ),
      secondCall,
      entryRead,
    ],
  })
  const summary = page.locator("[data-trace-panel=preview] section").filter({
    has: page.getByRole("heading", {
      name: uiText("en-US", "labs.skill.trace.title"),
      exact: true,
    }),
  })
  const cell = summary.getByRole("cell", { name, exact: true })
  await cell.click()
  await expect(summary.locator("[data-skill-call]")).toHaveCount(2)
  const first = summary.getByRole("button", { name: /: plain$/ })
  await expect(first).toBeVisible()
  const retry = summary.getByRole("button", { name: /: retry$/ })
  await retry.click()
  const detail = page.getByTestId("native-span-detail")
  await expect(detail).toHaveAttribute("data-span-id", "retry")
  await expect(
    detail.getByRole("heading", { name: secondCall.name, exact: true })
  ).toBeVisible()
  await page
    .getByRole("button", {
      name: uiText("en-US", "labs.common.backToTrace"),
      exact: true,
    })
    .click()
  await expect(retry).toBeVisible()
  await expect(page.locator('[data-trace-panel="process"]')).toBeHidden()
  await first.click()
  await expect(detail).toHaveAttribute("data-span-id", firstCall.span_id)
  await detail.getByRole("button", { name: /^SKILL\.md ·/ }).click()
  await expect(detail).toHaveAttribute("data-span-id", entryRead.span_id)
  expect(unexpected).toEqual([])
})

test("a linked Skill load counts once and keeps both spans inspectable", async ({
  page,
}, testInfo) => {
  const read = {
    ...trace.spans.find((span) => span.span_id === "plain")!,
    name: "builtin read",
    attributes: {
      "gen_ai.span.kind": "TOOL",
      "gen_ai.tool.name": "read",
      "gen_ai.tool.call.arguments":
        '{"path":"/fixture/skills/weather/SKILL.md"}',
    },
  }
  const marker = {
    ...read,
    span_id: "skill-load",
    name: "skill weather",
    start_time_unix_nano: "2026-10-16T00:00:02.602Z",
    end_time_unix_nano: "2026-10-16T00:00:02.602Z",
    attributes: {
      "gen_ai.span.kind": "TOOL",
      "agentic.tool.type": "skill",
      "agentic.tool.name": "weather",
      "agentic.tool.derived": true,
    },
    links: [{ trace_id: read.trace_id, span_id: read.span_id }],
  }
  await prepare(page)
  const unexpected = await publicTrace(
    page,
    { ...trace, spans: [trace.spans[0], read, marker] },
    "OpenClaw"
  )
  const summary = page.locator("[data-trace-panel=preview] section").filter({
    has: page.getByRole("heading", {
      name: uiText("en-US", "labs.skill.trace.title"),
      exact: true,
    }),
  })
  const row = summary.getByRole("row").filter({ hasText: "weather" })
  await expect(row.getByRole("cell", { name: "1", exact: true })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath("linked-skill-load.png") })
  await row.getByRole("cell", { name: "weather", exact: true }).click()
  const detail = page.getByTestId("native-span-detail")
  await expect(detail).toHaveAttribute("data-span-id", read.span_id)
  await page
    .locator(`[data-testid=native-chain-span][data-span-id=${marker.span_id}]`)
    .click()
  await expect(detail).toHaveAttribute("data-span-id", marker.span_id)
  expect(unexpected).toEqual([])
})

for (const { name, args } of [
  { name: "atc", args: '{"path":"/fixture/skills/atc-cli/SKILL.md"}' },
  { name: "weather", args: "[REDACTED]" },
]) {
  test(`the ${name} catalog name opens its original OpenClaw read`, async ({
    page,
  }) => {
    const read = {
      ...trace.spans.find((span) => span.span_id === "plain")!,
      name: "builtin read",
      status: { code: "OK", message: "" },
      attributes: {
        "gen_ai.span.kind": "TOOL",
        "gen_ai.tool.name": "read",
        "gen_ai.tool.call.id": "call-1",
        "gen_ai.tool.call.arguments": args,
        "agentic.tool.type": "builtin",
        "agentic.tool.duration_ms": 12,
      },
    }
    const marker = {
      ...read,
      span_id: "skill-load",
      name: `skill ${name}`,
      attributes: {
        "gen_ai.span.kind": "TOOL",
        "gen_ai.tool.name": "Skill",
        "gen_ai.tool.call.id": "skill-load-call-1",
        "agentic.tool.type": "skill",
        "agentic.tool.name": name,
        "agentic.tool.raw_name": "read",
        "agentic.tool.derived": true,
        "agentic.tool.duration_ms": 0,
      },
      links: [{ trace_id: read.trace_id, span_id: read.span_id }],
    }
    await prepare(page)
    const linkedTrace = { ...trace, spans: [trace.spans[0], read, marker] }
    let unexpected: string[]
    if (name === "atc") {
      const fixture = await mcpPage(page, {
        traceDetail: true,
        navigate: false,
      })
      unexpected = fixture.unexpected
      await page.route(/\/signoz\/trace\/labs-trace\/detail(?:\?|$)/, (route) =>
        route.fulfill({ json: { code: 0, data: linkedTrace } })
      )
      await page.route("**/labs/skill/configs", (route) =>
        route.fulfill({
          json: {
            code: 0,
            data: [
              {
                name: "atc",
                description: "Imported ATC catalog description",
                path: "skills/atc-cli/SKILL.md",
                source: "skillmd",
                raw: {},
                allowedTools: [],
                license: "",
                compatibility: "",
                importedAt: "2026-10-16T00:00:00.000Z",
              },
            ],
          },
        })
      )
      await page.route("**/labs/skill/observations?*", (route) =>
        route.fulfill({ json: { code: 0, data: { calls: [], skills: [] } } })
      )
      await page.goto("/trace?spaceId=space-a&agent=Codex&traceId=labs-trace")
    } else {
      unexpected = await publicTrace(page, linkedTrace, "OpenClaw")
    }
    const summary = page.locator("[data-trace-panel=preview] section").filter({
      has: page.getByRole("heading", {
        name: uiText("en-US", "labs.skill.trace.title"),
        exact: true,
      }),
    })
    await expect(summary.getByRole("row")).toHaveCount(2)
    const row = summary.getByRole("row").filter({ hasText: name })
    await expect(
      row.getByRole("cell", { name: "1", exact: true })
    ).toBeVisible()
    await expect(
      row.getByRole("cell", { name: "12ms", exact: true })
    ).toBeVisible()
    await row.getByRole("cell", { name, exact: true }).click()
    const detail = page.getByTestId("native-span-detail")
    await expect(detail).toHaveAttribute("data-span-id", read.span_id)
    if (name === "atc") {
      await expect(
        detail.getByText("skills/atc-cli/SKILL.md").first()
      ).toBeVisible()
      await detail
        .getByRole("button", { name: "View config", exact: true })
        .click()
      const config = page.getByRole("dialog", { name: "atc", exact: true })
      await expect(
        config.getByText("Imported ATC catalog description", { exact: true })
      ).toBeVisible()
    }
    expect(unexpected).toEqual([])
  })
}

test("an empty version history stays hidden without suppressing conflicting Skill evidence", async ({
  page,
}) => {
  await prepare(page, "zh-CN")
  await mcpPage(page, { traceDetail: true, navigate: false })
  await page.route(/\/signoz\/trace\/labs-trace\/detail(?:\?|$)/, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          ...skillTrace,
          spans: skillTrace.spans.map((span) =>
            span.span_id === "plain"
              ? {
                  ...span,
                  attributes: {
                    ...span.attributes,
                    "gen_ai.skill.name": "other-skill",
                  },
                }
              : span
          ),
        },
      },
    })
  )
  await page.route(
    "**/labs/skill/observations?*history_versions=true*",
    (route) =>
      route.fulfill({ json: { code: 0, data: { calls: [], totalPages: 0 } } })
  )
  await page.goto("/trace?spaceId=space-a&agent=Codex&traceId=labs-trace")
  const history = page.waitForResponse((response) =>
    response.url().includes("history_versions=true")
  )
  await page.getByRole("cell", { name, exact: true }).click()
  await history
  const detail = page.getByTestId("native-span-detail")
  await expect(detail.getByText("版本与关联文件", { exact: true })).toHaveCount(
    0
  )
  await expect(detail.getByText("识别依据", { exact: true })).toBeVisible()
  await expect(
    detail.getByText(/名称不一致.*deployment-helper.*other-skill/)
  ).toBeVisible()
})

test("observed versions recover from failed requests and reopen page one after a window change", async ({
  page,
}, testInfo) => {
  await prepare(page)
  await mcpPage(page, { traceDetail: true, navigate: false })
  await page.route(/\/signoz\/trace\/labs-trace\/detail(?:\?|$)/, (route) =>
    route.fulfill({ json: { code: 0, data: skillTrace } })
  )
  const requestedPages: string[] = []
  let failFirstPage = true
  let failSecondPage = true
  await page.route(
    "**/labs/skill/observations?*history_versions=true*",
    (route) => {
      const params = new URL(route.request().url()).searchParams
      const pageNumber = params.get("page")!
      const windowMs =
        Date.parse(params.get("toTimestamp")!) -
        Date.parse(params.get("fromTimestamp")!)
      const narrowWindow = windowMs <= 24 * 60 * 60 * 1000
      if (narrowWindow) requestedPages.push(pageNumber)
      if (
        !narrowWindow &&
        (pageNumber === "1" ? failFirstPage : failSecondPage)
      ) {
        return route.fulfill({
          status: 503,
          json: { code: 3111, message: "Scan failed" },
        })
      }
      const allVersions = narrowWindow
        ? ["2.0.0"]
        : ["1.6.0", "1.5.0", "1.4.0", "1.3.0", "1.2.0", "1.1.0"]
      const start = (Number(pageNumber) - 1) * 5
      return route.fulfill({
        json: {
          code: 0,
          data: {
            totalPages: narrowWindow ? 1 : 2,
            calls: allVersions.slice(start, start + 5).map((version) => ({
              version,
              traceId: "labs-trace",
              spanId: "plain",
              timestamp: "2026-10-16T00:00:02.500Z",
            })),
          },
        },
      })
    }
  )
  await page.goto(
    "/trace?spaceId=space-a&agent=Codex&traceId=labs-trace&range=7d"
  )
  await page.getByRole("cell", { name, exact: true }).click()
  const detail = page.getByTestId("native-span-detail")
  const error = detail.getByText("Could not load observed versions.", {
    exact: true,
  })
  const retry = detail.getByRole("button", { name: "Retry", exact: true })
  const next = detail.getByRole("button", { name: "Next", exact: true })
  const previous = detail.getByRole("button", { name: "Previous", exact: true })
  const firstVersion = detail.getByRole("button", { name: /^1\.6\.0 · / })
  await expect(error).toBeVisible()
  await page.screenshot({
    path: testInfo.outputPath("skill-history-initial-request-failed.png"),
  })
  failFirstPage = false
  await retry.click()
  await expect(firstVersion).toBeVisible()

  await next.click()
  await expect(error).toBeVisible()
  await expect(retry).toBeEnabled()
  await expect(previous).toBeEnabled()
  await page.screenshot({
    path: testInfo.outputPath("skill-history-request-failed.png"),
  })
  await previous.click()
  await expect(firstVersion).toBeVisible()
  await expect(error).toBeHidden()

  failSecondPage = false
  await next.click()
  await expect(
    detail.getByRole("button", { name: /^1\.1\.0 · / })
  ).toBeVisible()
  await page.evaluate(() => {
    const url = new URL(window.location.href)
    url.searchParams.set("range", "24h")
    window.history.replaceState(window.history.state, "", url)
    window.dispatchEvent(
      new PopStateEvent("popstate", { state: window.history.state })
    )
  })
  await expect(
    detail.getByRole("button", { name: /^2\.0\.0 · / })
  ).toBeVisible()
  await expect(previous).toBeHidden()
  expect(requestedPages).toEqual(["1"])
})

test("a Hermes companion read with a leading dot slash opens its original span without adding a load", async ({
  page,
}) => {
  const source = trace.spans.find((span) => span.span_id === "plain")!
  const tool = {
    "gen_ai.span.kind": "TOOL",
    "gen_ai.tool.call.name": "skill_view",
    "gen_ai.tool.call.result": '{"status":"success"}',
    "agentic.skill.invocation.source": "hermes_relay_skill_view",
  }
  const load = {
    ...source,
    span_id: "hermes-load",
    name: "skill_view",
    attributes: {
      ...tool,
      "agentic.tool.type": "skill",
      "agentic.tool.name": name,
    },
  }
  const path = "references/weather.md"
  const file = {
    ...load,
    span_id: "hermes-companion-read",
    attributes: {
      ...tool,
      "input.value": JSON.stringify({ name, file_path: `./${path}` }),
      "gen_ai.skill.name": name,
      "gen_ai.skill.resource.name": path,
      "agentic.skill.file.action": "read",
    },
  }
  await prepare(page)
  const unexpected = await publicTrace(
    page,
    { ...trace, spans: [trace.spans[0], load, file] },
    "Hermes"
  )
  const summary = page.locator("section").filter({
    has: page.getByRole("heading", {
      name: uiText("en-US", "labs.skill.trace.title"),
      exact: true,
    }),
  })
  const row = summary.getByRole("row").filter({
    has: page.getByRole("cell", { name, exact: true }),
  })
  await expect(row.getByRole("cell", { name: "1", exact: true })).toBeVisible()
  await row.getByRole("cell", { name, exact: true }).click()
  const detail = page.getByTestId("native-span-detail")
  await expect(detail).toHaveAttribute("data-span-id", load.span_id)
  await detail.getByRole("button", { name: path }).click()
  await expect(detail).toHaveAttribute("data-span-id", file.span_id)
  expect(unexpected).toEqual([])
})

test("Skill details expose linked file evidence and preserve failed read status", async ({
  page,
}, testInfo) => {
  await prepare(page, "zh-CN")
  const call = skillTrace.spans.find((span) => span.span_id === "plain")!
  const read = {
    ...call,
    span_id: "entry-read",
    start_time_unix_nano: "2026-10-16T00:00:03.000Z",
    end_time_unix_nano: "2026-10-16T00:00:03.100Z",
    name: "exec_command",
    status: { code: "OK", message: "" },
    links: [{ trace_id: call.trace_id, span_id: call.span_id }],
    attributes: {
      "gen_ai.span.kind": "TOOL",
      "gen_ai.tool.call.name": "exec_command",
      "gen_ai.tool.call.arguments": JSON.stringify({
        cmd: "cat /home/example/.codex/skills/deployment-helper/SKILL.md || true",
      }),
      "gen_ai.tool.call.result": JSON.stringify({
        exit_code: 0,
        stderr:
          "cat: /home/example/.codex/skills/deployment-helper/SKILL.md: No such file or directory",
      }),
    },
  }
  const fileSpans = [
    { id: "doc-read", path: "references/retention-policy.md", action: "read" },
    { id: "script-run", path: "scripts/check-capacity.py", action: "execute" },
    { id: "unrelated", path: "references/unrelated.md", action: "read" },
    { id: "other-skill", path: "references/calendar.md", action: "read" },
    { id: "entry-exec", path: "SKILL.md", action: "execute" },
    { id: "unknown-read", path: "references/pending.md", action: "read" },
    { id: "unknown-exec", path: "scripts/pending.sh", action: "execute" },
  ].map(({ id, path, action }) => ({
    ...call,
    span_id: id,
    name: id,
    links: id === "unrelated" ? [] : read.links,
    status: id.startsWith("unknown-")
      ? { code: "UNSET", message: "" }
      : call.status,
    attributes: {
      "gen_ai.span.kind": "TOOL",
      "gen_ai.skill.name": id === "other-skill" ? "calendar" : name,
      "gen_ai.skill.resource.name": path,
      "agentic.skill.file.action": action,
      ...(id.startsWith("unknown-")
        ? {}
        : { "gen_ai.tool.call.result": JSON.stringify({ exit_code: 0 }) }),
    },
  }))
  const current = {
    ...skillTrace,
    spans: [
      ...skillTrace.spans.map((span) =>
        span !== call
          ? span
          : {
              ...span,
              attributes: {
                ...span.attributes,
                "gen_ai.skill.description": "Deployment checks",
                "gen_ai.skill.version": "1.4.0",
                "agentic.skill.entry_path":
                  ".codex/skills/deployment-helper/SKILL.md",
                "gen_ai.tool.call.id": "call-01",
                "gen_ai.tool.call.arguments": '{"environment":"staging"}',
                "gen_ai.tool.call.result":
                  '{"status":"completed","capacity_check":"pass"}',
              },
            }
      ),
      read,
      {
        ...read,
        span_id: "entry-skipped",
        attributes: {
          ...read.attributes,
          "gen_ai.skill.name": name,
          "gen_ai.skill.resource.name": "SKILL.md",
          "agentic.skill.file.action": "read",
          "gen_ai.tool.call.arguments":
            '{"cmd":"true || cat skills/deployment-helper/SKILL.md"}',
          "gen_ai.tool.call.result": '{"exit_code":0}',
        },
      },
      ...fileSpans,
    ],
  }
  const historyStart = "2026-10-15T00:00:00.000Z"
  const historyObservation = "2026-10-15T01:20:00.000Z"
  const historyTraceId = `${Date.parse(historyStart).toString(16).padStart(12, "0")}70008000000000000000`
  const searchFrom = "2026-10-15T01:00:00.000Z"
  const searchTo = "2026-10-16T06:00:00.000Z"
  const historical = {
    ...skillTrace,
    traceId: historyTraceId,
    spans: skillTrace.spans.map((span) => ({
      ...span,
      trace_id: historyTraceId,
      ...(span.span_id === "plain"
        ? {
            span_id: "historical-report",
            start_time_unix_nano: historyObservation,
            end_time_unix_nano: historyObservation,
          }
        : {}),
    })),
  }
  await mcpPage(page, { traceDetail: true, navigate: false })
  await page.route(
    new RegExp(`/signoz/trace/(labs-trace|${historyTraceId})/detail(?:\\?|$)`),
    (route) => {
      const url = new URL(route.request().url())
      const isHistory = url.pathname.includes(`/${historyTraceId}/`)
      const coversObservation =
        Date.parse(url.searchParams.get("from") ?? "") <=
          Date.parse(historyObservation) &&
        Date.parse(url.searchParams.get("to") ?? "") >
          Date.parse(historyObservation)
      return route.fulfill({
        json: {
          code: 0,
          data: isHistory
            ? coversObservation
              ? historical
              : {
                  ...historical,
                  spans: historical.spans.filter(
                    (span) => span.span_id !== "historical-report"
                  ),
                }
            : current,
        },
      })
    }
  )
  await page.route("**/labs/skill/observations?*", (route) => {
    const params = new URL(route.request().url()).searchParams
    expect(params.get("history_skill")).toBe(name)
    expect(params.get("history_versions")).toBe("true")
    expect(params.get("source_system")).toBe("signoz")
    return route.fulfill({
      json: {
        code: 0,
        data: {
          totalPages: 1,
          calls: [
            {
              version: "1.4.0",
              traceId: "labs-trace",
              spanId: "plain",
              timestamp: "2026-10-16T00:00:02.500Z",
            },
            {
              version: "1.3.0",
              traceId: historyTraceId,
              spanId: "historical-report",
              timestamp: historyObservation,
            },
          ],
        },
      },
    })
  })
  const search = new URLSearchParams({
    spaceId: "space-a",
    agent: "Codex",
    traceId: "labs-trace",
    range: "custom",
    from: searchFrom,
    to: searchTo,
  })
  await page.goto(`/trace?${search}`)
  const summary = page.locator("[data-trace-panel=preview] section").filter({
    has: page.getByRole("heading", {
      name: uiText("zh-CN", "labs.skill.trace.title"),
      exact: true,
    }),
  })
  await summary.getByRole("cell", { name, exact: true }).click()
  await summary.getByRole("button", { name: /: plain$/ }).click()
  const detail = page.getByTestId("native-span-detail")
  await expect(
    detail.getByText("Deployment checks", { exact: true })
  ).toBeVisible()
  await expect(detail.getByText("事件类型", { exact: true })).toHaveCount(0)
  await expect(detail.getByText("入口路径", { exact: true })).toBeVisible()
  await expect(detail.getByText("已完成", { exact: true })).toBeVisible()
  await expect(detail.getByText("call-01", { exact: true })).toBeVisible()
  // Call info and versions with related files are expanded by default.
  await expect(
    detail.getByText("1.4.0 · 运行时上报", { exact: true })
  ).toBeVisible()
  await expect(
    detail.getByRole("button", { name: "references/retention-policy.md" })
  ).toBeVisible()
  await expect(
    detail.getByRole("button", { name: "scripts/check-capacity.py" })
  ).toBeVisible()
  await expect(detail.getByText("references/unrelated.md")).toHaveCount(0)
  await expect(detail.getByText("references/calendar.md")).toHaveCount(0)
  await expect(
    detail.getByRole("button", { name: "SKILL.md · 执行成功" })
  ).toBeVisible()
  await expect(
    detail.getByRole("button", {
      name: "references/pending.md · 读取结果未上报",
    })
  ).toBeVisible()
  await expect(
    detail.getByRole("button", { name: "scripts/pending.sh · 执行结果未上报" })
  ).toBeVisible()
  // The entry read is listed relative to the Skill directory with its outcome.
  const readLink = detail.getByRole("button", {
    name: "SKILL.md · 入口读取失败",
  })
  await expect(readLink).toHaveText("SKILL.md · 入口读取失败")
  await detail
    .getByRole("button", { name: "SKILL.md · 入口读取结果未上报" })
    .click()
  await expect(detail).toHaveAttribute("data-span-id", "entry-skipped")
  await expect(detail.getByText("读取成功", { exact: true })).toHaveCount(0)
  await detail.getByRole("button", { name: "定位关联的 Skill 调用" }).click()
  await expect(detail).toHaveAttribute("data-span-id", "plain")
  await expect(detail.getByText("staging", { exact: true })).toBeVisible()
  await detail.getByText(/其它结果字段/).click()
  await expect(detail.getByText("pass", { exact: true })).toBeVisible()
  await expect(detail.getByText("识别依据", { exact: true })).toHaveCount(0)
  // Observed versions name the current run instead of its trace id.
  await expect(
    detail.getByRole("button", { name: /^1\.4\.0 · 本次运行 · / })
  ).toBeVisible()
  await expect(
    detail.getByRole("button", { name: /^1\.3\.0 · / })
  ).toBeVisible()
  await page.screenshot({
    path: testInfo.outputPath("skill-detail-full-zh-CN.png"),
  })
  const path = "skills/deployment-helper/SKILL.md"
  await readLink.click()
  await expect(detail).toHaveAttribute("data-span-id", "entry-read")
  await expect(detail.getByText("事件类型", { exact: true })).toHaveCount(0)
  await expect(detail.getByText("本次运行版本", { exact: true })).toHaveCount(0)
  await expect(detail.getByText("读取失败", { exact: true })).toBeVisible()
  await expect(detail.getByText(path, { exact: true }).first()).toBeVisible()
  // The description is borrowed from the linked call; the version is not.
  await expect(
    detail.getByText("Deployment checks", { exact: true })
  ).toBeVisible()
  await expect(
    detail.getByText(
      "入口路径匹配：读取工具和入口路径均命中规则，且结果为读取失败。",
      { exact: true }
    )
  ).toBeVisible()
  await detail.getByRole("button", { name: "定位关联的 Skill 调用" }).click()
  await expect(detail).toHaveAttribute("data-span-id", "plain")
  await detail
    .getByRole("button", { name: "scripts/check-capacity.py" })
    .click()
  await expect(detail).toHaveAttribute("data-span-id", "script-run")
  await page
    .locator('[data-testid="native-chain-span"][data-span-id="plain"]')
    .click()
  await detail.getByRole("button", { name: /^1\.3\.0 · / }).click()
  await expect(page).toHaveURL(new RegExp(`traceId=${historyTraceId}`))
  await expect(page).toHaveURL(/focus_span=historical-report/)
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get("trace_from") === searchFrom &&
      url.searchParams.get("trace_to") === searchTo
  )
  await expect(detail).toHaveAttribute("data-span-id", "historical-report")
  await expect(detail.getByText("本次运行版本", { exact: true })).toHaveCount(0)
  await expect(detail.getByText("本次关联文件", { exact: true })).toHaveCount(0)
  await expect(
    detail.getByRole("button", { name: /^1\.3\.0 · 本次运行 · / })
  ).toBeVisible()
  await page.reload()
  await expect(detail).toHaveAttribute("data-span-id", "historical-report")
})
