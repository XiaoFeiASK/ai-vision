import assert from "node:assert/strict"
import test from "node:test"
import {
  isNewerInInstalledChannel,
  parseReleaseResponse,
  selectUpdate,
  RELEASES_URL,
  type ReleaseChannel,
} from "../src/features/version-updates/releaseInfo.ts"
import type { InstalledRelease } from "../src/features/version-updates/versionInfo.ts"

function entry(version: string, channel: ReleaseChannel) {
  return {
    version,
    channel,
    tag_name: "v" + version,
    url: RELEASES_URL + "/tag/v" + version,
    name: version,
    body: "Release notes",
    published_at: "2026-12-01T00:00:00Z",
    assets: ["SHA256SUMS"],
  }
}
function install(
  product_version: string,
  channel: InstalledRelease["channel"]
) {
  return { product_version, channel } as InstalledRelease
}
function catalog(
  releases: ReturnType<typeof entry>[],
  latest: ReturnType<typeof entry> | null = null,
  truncated = false
) {
  return parseReleaseResponse({
    code: 0,
    data: {
      status: "available",
      releases,
      latest,
      checked_at: null,
      truncated,
    },
  })
}

test("historical guides only apply to newer installs on the same channel and RC line", () => {
  const rc = install("0.6.1-rc.2", "rc")
  assert.equal(isNewerInInstalledChannel(rc, entry("0.6.1-rc.10", "rc")), true)
  for (const target of [
    entry("0.6.1-rc.1", "rc"),
    entry("0.6.1-rc.2", "rc"),
    entry("0.6.2-rc.3", "rc"),
    entry("0.6.1", "stable"),
    entry("0.6.1-daily.20261201", "daily"),
  ])
    assert.equal(isNewerInInstalledChannel(rc, target), false)
  assert.equal(isNewerInInstalledChannel(null, entry("0.6.1", "stable")), false)
  assert.equal(
    isNewerInInstalledChannel(
      install("0.6.2", "stable"),
      entry("0.6.1", "stable")
    ),
    false
  )
})

test("Daily compares date and numeric revision across records, independent of publication order or Stable", () => {
  const n = "0.6.1-daily.20261201"
  const rows = [
    entry(n + ".2", "daily"),
    entry(n + ".10", "daily"),
    entry(n, "daily"),
    entry("0.6.1-daily.20261130.99", "daily"),
  ]
  const stable = entry("0.7.0", "stable")
  const history = catalog([...rows, stable], stable)
  assert.equal(
    selectUpdate(install(n, "daily"), history).target?.version,
    n + ".10"
  )
  assert.equal(
    selectUpdate(install(n + ".10", "daily"), history).status,
    "current"
  )
  assert.equal(
    selectUpdate(install(n + ".10", "daily"), { ...history, truncated: true })
      .status,
    "insufficientHistory"
  )
  assert.equal(selectUpdate(install(n, "stable"), history).target, null)
})

test("RC follows its own release line and graduates to that specific stable even after a later stable ships", () => {
  const rc = install("0.6.1-rc.2", "rc")
  const newer = entry("0.6.1-rc.12", "rc")
  const history = [entry("0.7.0-rc.20", "rc"), newer]
  assert.equal(
    selectUpdate(rc, catalog(history)).target?.version,
    newer.version
  )
  const stable = entry("0.6.1", "stable")
  const result = selectUpdate(
    rc,
    catalog([...history, stable], entry("0.7.0", "stable"))
  )
  assert.equal(result.target?.version, stable.version)
  assert.equal(result.status, "graduated")
})

test("Stable follows the designated latest, and unsupported or incomplete identities cannot recommend an upgrade", () => {
  const designated = entry("0.6.2", "stable")
  const history = catalog([entry("0.10.0", "stable"), designated], designated)
  assert.equal(
    selectUpdate(install("0.6.1", "stable"), history).target?.version,
    designated.version
  )
  assert.equal(
    selectUpdate(install("0.10.0", "stable"), history).status,
    "ahead"
  )
  assert.equal(selectUpdate(null, history).status, "unknown")
  assert.equal(
    selectUpdate(install("0.6.1-dev.9", "dev"), history).target,
    null
  )
  assert.equal(selectUpdate(install("0.6.1", "daily"), history).target, null)
  assert.equal(
    selectUpdate(install("0.6.1-rc.5", "rc"), history).status,
    "insufficientHistory"
  )
})

test("published previews follow prerelease precedence on the installed release line", () => {
  const beta = install("0.6.2-beta.2", "rc")
  const beta10 = entry("0.6.2-beta.10", "rc")
  const rc0 = entry("0.6.2-rc.0", "rc")
  const history = [entry("0.7.0-rc.1", "rc"), beta10]
  assert.equal(
    selectUpdate(beta, catalog(history)).target?.version,
    beta10.version
  )
  assert.equal(
    selectUpdate(beta, catalog([rc0, ...history])).target?.version,
    rc0.version
  )
  assert.equal(
    selectUpdate(beta, catalog([entry("0.6.2", "stable")])).status,
    "graduated"
  )
  assert.equal(
    selectUpdate(
      install("0.6.2-rc.2", "rc"),
      catalog([entry("0.6.2-rc.2-other", "rc")])
    ).status,
    "update"
  )
})

test("History rejects malformed release metadata before exposing links or building commands", () => {
  const original = entry("0.6.1-daily.20261201", "daily")
  for (const value of [
    { ...original, version: "0.6.1-daily.20261201\n" },
    entry("0.6.1-daily.20260230", "daily"),
    entry("0.6.1-daily.20261201.1", "daily"),
    entry("0.6.1-dev.20261201.2", "rc"),
    entry("0.6.1-rc..2", "rc"),
    { ...original, channel: "rc" as const },
    { ...original, url: RELEASES_URL + "/latest" },
    { ...original, tag_name: "v0.6.1;exit" },
    { ...original, assets: ["../release-manifest.json"] },
  ])
    assert.throws(() => catalog([value]))
})

test("The stable-only response of an earlier server cannot advertise a Daily upgrade", () => {
  const stable = entry("0.6.1", "stable")
  const legacy = parseReleaseResponse({
    code: 0,
    data: { latest: stable, status: "available", checked_at: null },
  })
  assert.equal(
    selectUpdate(install("0.6.0", "stable"), legacy).status,
    "update"
  )
  assert.equal(
    selectUpdate(install("0.6.0-daily.20261123.2", "daily"), legacy).status,
    "insufficientHistory"
  )
})
