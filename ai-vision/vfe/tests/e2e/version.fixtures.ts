import type { VersionObservation } from "../../src/features/version-updates/versionInfo"

// The workbench reads local build metadata even when the administrator disables release checks.
export const localVersionObservation: VersionObservation = {
  backend: {
    schema_version: 1,
    component: "aivision-be",
    product_version: null,
    component_version: null,
    source_sha: null,
    build_id: null,
    built_at: null,
    target_channel: "unknown",
    dirty: null,
  },
  observed_at: "2026-10-16T08:00:00Z",
  scope: "responding_instance",
  expected: null,
  update_check_enabled: false,
}
