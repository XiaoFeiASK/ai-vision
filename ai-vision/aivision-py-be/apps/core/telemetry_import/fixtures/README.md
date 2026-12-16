# Self-Hosted Langfuse v3 Historical Import Fixtures

This directory contains the reproducible synthetic Langfuse v3 sample dataset, expected ID/usage manifest generator, and pure-Python local Langfuse v3 read-only REST server used to validate RFC 0005 / issue #309.

## Included Scenarios

1. **Multi-turn high-token Session (`sess-high-token-01`)**: two turns spanning two adjacent windows (`trace-high-turn-1`, `trace-high-turn-2`) totaling 11,500 known tokens (`> 10,000`), with a root `ERROR` and a failing `TOOL` span (`tool_error`).
2. **Missing-usage Trace (`trace-missing-usage`)**: a `GENERATION` observation without `usageDetails` verifying unknown usage remains `null` rather than `0`.
3. **Boundary-crossing Trace (`trace-boundary-crossing`)**: trace timestamp inside `[window_from, window_to)` with a child observation starting after `window_to`, proving observations are fetched unclipped by `traceId`.
4. **Missing-parent Trace (`trace-missing-parent`)**: dangling `parentObservationId` mapped deterministically and classified as `missing_parent`.
5. **Zero-observation Trace (`trace-zero-observations`)**: classified as `trace_without_observations` only after the final page succeeds, emitting no synthetic root span.
6. **Degraded timing Trace (`trace-degraded-timing`)**: missing `endTime` (`end_time_missing`) and `endTime < startTime` (`end_time_before_start` + `end_time_clamped`).
7. **Billing metadata, long metadata, and media references (`trace-billing-and-media`)**: `aivisionBillingMode` / `aivisionBillingProvider` promotion through `normalize_langfuse_otlp_payload`, `>200`-character metadata preservation, legacy v3 trace-level I/O placement, and verbatim `@@@langfuseMedia:...@@@` retention.
8. **Two-project `session-1` isolation pair**: Project A (`proj-alpha-v3`, `session-1`, root error, 4,000 tokens) and Project B (`proj-beta-v3`, `session-1`, success, 7,000 tokens).
9. **Window-bounded Scores**: scores inside and outside the primary window, plus a score on an unimported trace, for `audit_left_behind`.

## CLI Usage

Run from `ai-vision/aivision-py-be`:

```bash
# Print deterministic expected mapped Trace/Span/Session IDs and token totals
uv run python -m apps.core.telemetry_import.fixtures.langfuse_v3_sample manifest \
  --origin https://langfuse.example.internal \
  --project-id proj-alpha-v3 \
  --agent-uuid 00000000-0000-4000-8000-000000000309

# Seed a real self-hosted Langfuse v3 instance and print its expected manifest
uv run python -m apps.core.telemetry_import.fixtures.langfuse_v3_sample seed \
  --host http://127.0.0.1:3000 \
  --public-key pk-lf-example \
  --secret-key sk-lf-example
```
