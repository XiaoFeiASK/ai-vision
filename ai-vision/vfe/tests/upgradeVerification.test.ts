import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { verificationCommands } from "../src/pages/about/upgradeVerification.ts"

const shellAvailable = ["bash", "jq"].every(
  (tool) => spawnSync(tool, ["--version"]).status === 0
)

test(
  "copied checks bind reused components to the independently prepared release",
  { skip: !shellAvailable },
  (t) => {
    const directory = mkdtempSync(join(tmpdir(), "aiv verified kit "))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const target = "0.6.1"
    const backend = {
      schema_version: 1,
      component: "aivision-be",
      product_version: "0.6.0",
      component_version: null,
      source_sha: "a".repeat(40),
      build_id: "older.1",
      built_at: "2026-11-25T00:00:00Z",
      target_channel: "stable",
      dirty: false,
    }
    const frontend = {
      ...backend,
      component: "aivision-fe",
      product_version: target,
    }
    const components = { "aivision-be": backend, "aivision-fe": frontend }
    const expected = {
      product_version: target,
      channel: "stable",
      source_sha: "b".repeat(40),
      build_id: "target.2",
      components,
    }
    const { components: builds, ...identity } = expected
    const manifest = {
      ...identity,
      source_repository: "antgroup/ai-vision",
      release_tag: "v" + target,
      component_builds: builds,
    }
    const file = join(directory, "release-manifest.json")
    writeFileSync(file, JSON.stringify(manifest))
    function verify(
      reported: unknown,
      actual: unknown = backend,
      personal = false
    ) {
      const response = {
        code: 0,
        data: {
          scope: "responding_instance",
          backend: actual,
          expected: reported,
        },
      }
      return spawnSync(
        "bash",
        [
          "-c",
          'curl() { printf "%s\\n" "$FIXTURE"; }\n' +
            verificationCommands(target, "v" + target, personal),
        ],
        {
          input: (personal ? file + "\n" : "") + "http://localhost\n",
          encoding: "utf8",
          env: {
            ...process.env,
            AIV_RELEASE_DIR: directory,
            FIXTURE: JSON.stringify(response),
          },
        }
      )
    }
    const otherBuild = verify({
      ...expected,
      source_sha: "c".repeat(40),
      build_id: "same-label.1",
    })
    assert.notEqual(otherBuild.status, 0)
    assert.doesNotMatch(otherBuild.stdout, /manifest: OK/)
    assert.notEqual(
      verify({
        ...expected,
        components: {
          ...components,
          "aivision-fe": { ...frontend, build_id: "different" },
        },
      }).status,
      0
    )
    const ok = verify(expected)
    assert.equal(ok.status, 0, ok.stderr)
    assert.match(ok.stdout, /manifest: OK 0\.6\.1\nbackend: OK older\.1/)
    assert.equal(verify(expected, backend, true).status, 0)
    const mixed = verify(expected, { ...backend, build_id: "other.2" })
    assert.notEqual(mixed.status, 0)
    assert.match(mixed.stdout, /manifest: OK/)
    assert.match(mixed.stderr, /backend: responding build/)
    assert.notEqual(verify({ ...expected, product_version: "0.6.0" }).status, 0)
    assert.notEqual(verify(null, null).status, 0)
    writeFileSync(file, JSON.stringify({ ...manifest, release_tag: "v0.6.2" }))
    assert.notEqual(verify(expected).status, 0)
    rmSync(file)
    assert.notEqual(verify(expected).status, 0)
  }
)
