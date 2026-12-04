import {
  isBuildTimestamp,
  isProductVersion,
  type InstalledRelease,
} from "./versionInfo.ts"

export const RELEASES_URL = "https://github.com/antgroup/ai-vision/releases"
export type ReleaseChannel = "daily" | "rc" | "stable"

export interface ReleaseInfo {
  version: string
  tag_name: string
  name: string
  body: string
  body_truncated?: boolean
  url: string
  published_at: string
  channel?: ReleaseChannel
  assets?: string[]
}

export interface ReleaseState {
  status:
    | "idle"
    | "loading"
    | "unavailable"
    | "no_release"
    | "disabled"
    | "available"
  latest: ReleaseInfo | null
  checked_at: string | null
  // Absent on older stable-only backends.
  releases?: ReleaseInfo[]
  truncated?: boolean
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function versionChannel(version: string): ReleaseChannel | null {
  if (version.length > 64 || !isProductVersion(version)) return null
  const separator = version.indexOf("-")
  if (separator === -1) return "stable"
  const suffix = version.slice(separator + 1)
  const family = suffix.split(/[.-]/, 1)[0]
  if (family === "dev") return null
  if (family !== "daily") return "rc"
  const daily = suffix.match(
    /^daily\.(\d{4})(\d{2})(\d{2})(?:\.(?:[2-9]|[1-9]\d+))?$/
  )
  return daily &&
    isBuildTimestamp(daily[1] + "-" + daily[2] + "-" + daily[3] + "T00:00:00Z")
    ? "daily"
    : null
}

export function releaseChannel(release: ReleaseInfo): ReleaseChannel {
  return release.channel ?? "stable"
}

function parseEntry(value: unknown, stableOnly: boolean): ReleaseInfo {
  const item = record(value)
  const channel =
    typeof item?.version === "string" ? versionChannel(item.version) : null
  if (
    !item ||
    !channel ||
    typeof item.version !== "string" ||
    (stableOnly && channel !== "stable") ||
    (item.channel !== undefined && item.channel !== channel) ||
    (item.tag_name !== item.version && item.tag_name !== "v" + item.version) ||
    item.url !== RELEASES_URL + "/tag/" + item.tag_name ||
    typeof item.name !== "string" ||
    item.name.length > 512 ||
    typeof item.body !== "string" ||
    item.body.length > 131_072 ||
    (item.body_truncated !== undefined &&
      typeof item.body_truncated !== "boolean") ||
    !isBuildTimestamp(item.published_at) ||
    (item.assets !== undefined &&
      (!Array.isArray(item.assets) ||
        item.assets.length > 256 ||
        !item.assets.every(
          (name) =>
            typeof name === "string" &&
            /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/.test(name)
        )))
  )
    throw new Error("Invalid release entry")
  return {
    version: item.version,
    tag_name: item.tag_name as string,
    name: item.name,
    body: item.body,
    ...(item.body_truncated === true ? { body_truncated: true } : {}),
    url: item.url as string,
    published_at: item.published_at,
    channel,
    ...(Array.isArray(item.assets) ? { assets: item.assets as string[] } : {}),
  }
}

export function parseReleaseResponse(value: unknown): ReleaseState {
  const envelope = record(value)
  const data = record(envelope?.data)
  if (
    envelope?.code !== 0 ||
    !data ||
    !(data.checked_at === null || isBuildTimestamp(data.checked_at))
  )
    throw new Error("Invalid release response")
  const checked_at = data.checked_at as string | null
  const status = data.status
  if (
    status === "no_release" ||
    status === "unavailable" ||
    status === "disabled"
  ) {
    if (data.latest !== null) throw new Error("Invalid release response")
    return { status, checked_at, latest: null }
  }
  if (status !== "available") throw new Error("Invalid release response")
  const latest = data.latest === null ? null : parseEntry(data.latest, true)
  if (data.releases === undefined && latest)
    return { status, checked_at, latest }
  if (
    !Array.isArray(data.releases) ||
    data.releases.length > 500 ||
    (data.truncated !== undefined && typeof data.truncated !== "boolean")
  )
    throw new Error("Invalid release history")
  const releases = data.releases.map((item) => parseEntry(item, false))
  if (!latest && !releases.length && !data.truncated)
    throw new Error("Empty release history")
  return {
    status,
    checked_at,
    latest,
    releases,
    truncated: data.truncated === true,
  }
}

// Only versions of the same channel reach this comparison. The base and
// numeric prerelease identifiers sort numerically, including Daily revisions.
function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.replace("-", ".").split(".")
  const left = parts(a)
  const right = parts(b)
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const x = left[i]
    const y = right[i]
    if (x === y) continue
    const xNumeric = /^\d+$/.test(x)
    const yNumeric = /^\d+$/.test(y)
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1
    if (!xNumeric) return x < y ? -1 : 1
    const delta = BigInt(x) - BigInt(y)
    if (delta !== 0n) return delta < 0n ? -1 : 1
  }
  return left.length - right.length
}

export function isNewerInInstalledChannel(
  installed: InstalledRelease | null,
  release: ReleaseInfo
) {
  if (!installed) return false
  const current = installed.product_version
  return (
    versionChannel(current) === installed.channel &&
    releaseChannel(release) === installed.channel &&
    (installed.channel !== "rc" ||
      release.version.split("-")[0] === current.split("-")[0]) &&
    compareVersions(release.version, current) > 0
  )
}

type UpdateStatus =
  | Exclude<ReleaseState["status"], "available">
  | "update"
  | "graduated"
  | "current"
  | "ahead"
  | "preview"
  | "insufficientHistory"
  | "unknown"
export function selectUpdate(
  installed: InstalledRelease | null,
  release: ReleaseState
): { status: UpdateStatus; target: ReleaseInfo | null } {
  const result = (status: UpdateStatus, target: ReleaseInfo | null = null) => ({
    status,
    target,
  })
  if (release.status !== "available") return result(release.status)
  if (!installed) return result("unknown")
  const current = installed.product_version
  const channel = installed.channel
  if (versionChannel(current) !== channel) return result("preview")
  if (channel === "stable") {
    if (!release.latest) return result("no_release")
    const delta = compareVersions(release.latest.version, current)
    return delta > 0
      ? result("update", release.latest)
      : result(delta < 0 ? "ahead" : "current")
  }
  if (!release.releases) return result("insufficientHistory")
  const base = current.split("-")[0]
  if (channel === "rc") {
    const stable = [release.latest, ...release.releases].find(
      (r) => r?.version === base
    )
    if (stable) return result("graduated", stable)
  }
  const candidates = release.releases.filter(
    (r) =>
      releaseChannel(r) === channel &&
      (channel !== "rc" || r.version.split("-")[0] === base)
  )
  const newest = candidates.reduce<ReleaseInfo | null>(
    (best, r) =>
      !best || compareVersions(r.version, best.version) > 0 ? r : best,
    null
  )
  if (newest && compareVersions(newest.version, current) > 0)
    return result("update", newest)
  if (release.truncated || !newest) return result("insufficientHistory")
  return result(
    compareVersions(current, newest.version) === 0 ? "current" : "ahead"
  )
}
