import type { ReleaseInfo } from "@/features/version-updates/releaseInfo"

export const cliPlatforms = [
  ["Linux/x86_64", "aiv-linux-x64.tar.gz"],
  ["Linux/aarch64|Linux/arm64", "aiv-linux-arm64.tar.gz"],
  ["Darwin/x86_64", "aiv-darwin-x64.tar.gz"],
  ["Darwin/arm64", "aiv-darwin-arm64.tar.gz"],
] as const

export function personalPlatforms(assets: Set<string>) {
  return ["amd64", "arm64"].filter((arch) =>
    [
      "install-all-in-one.py",
      arch === "amd64"
        ? "all-in-one-manifest.json"
        : "all-in-one-manifest-arm64.json",
      arch === "amd64" ? "aiv-linux-x64.tar.gz" : "aiv-linux-arm64.tar.gz",
      `aiv-all-in-one-linux-${arch}.tar.gz`,
    ].every((name) => assets.has(name))
  )
}

export function hasUpgradeAssets(release: ReleaseInfo) {
  const assets = new Set(release.assets)
  return (
    assets.has("SHA256SUMS") &&
    assets.has("release-manifest.json") &&
    (personalPlatforms(assets).length > 0 ||
      (cliPlatforms.some(([, archive]) => assets.has(archive)) &&
        ["release-images.vars.yaml", "release-seekdb.vars.yaml"].some((name) =>
          assets.has(name)
        )))
  )
}
