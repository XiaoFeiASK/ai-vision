// /api/v1/version exposes the manifest's release identity, the frontend and
// backend component records, and the responding backend's observed build.
export function verificationCommands(
  version: string,
  tag = "v" + version,
  personal = false
): string {
  return [
    "(",
    "set -eo pipefail",
    personal
      ? "read -r -p 'Verified release-manifest.json path: ' manifest"
      : 'manifest="${AIV_RELEASE_DIR:?}/release-manifest.json"',
    '[[ -r "$manifest" ]] || { echo "Cannot read the verified target release manifest: $manifest" >&2; exit 1; }',
    "read -r -p 'AIV_BASE_URL: ' AIV_BASE_URL",
    ': "${AIV_BASE_URL:?}"',
    'curl -fsS "${AIV_BASE_URL%/}/api/v1/version" |',
    `jq -ser --slurpfile release "$manifest" --arg tag '${tag}' --arg target '${version}' '`,
    "  def identity: {product_version, channel, source_sha, build_id};",
    "  def build: {schema_version, component, product_version, component_version, source_sha, build_id, built_at, target_channel, dirty};",
    "  $release[0] as $r |",
    '  if ($release | length) != 1 or $r.source_repository != "antgroup/ai-vision" or $r.release_tag != $tag or $r.product_version != $target',
    '  then error("target file: expected official " + $tag) else . end |',
    '  if length != 1 or .[0].code != 0 or .[0].data.scope != "responding_instance"',
    '  then error("version endpoint: invalid response") else .[0].data end |',
    "  .expected as $installed |",
    "  if ($r | identity) != ($installed | identity) or",
    '     (["aivision-fe", "aivision-be"] | all(. as $name | $r.component_builds[$name].component == $name and',
    "       $r.component_builds[$name].dirty == false and ($r.component_builds[$name] | build) == ($installed.components[$name] | build)) | not)",
    '  then error("manifest: installed release differs from the verified target " + $tag) else',
    '    ("manifest: OK " + $target),',
    '    ($r.component_builds["aivision-be"] as $want |',
    '     if (.backend | build) == ($want | build) then "backend: OK " + $want.build_id',
    '     else error("backend: responding build does not match the verified target") end)',
    "  end'",
    ")",
  ].join("\n")
}
