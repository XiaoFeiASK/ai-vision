# Telemetry Import Verification, Navigation & Report API Contract (#311)

This document defines the shared payload shapes produced by `verifier.py`, `reconciler.py`, and `report.py` under RFC 0005 (`docs/rfcs/0005-langfuse-history-migration.md`) for `#310` view integration and `#312` frontend UI development.

All JSON endpoints live under `/api/v1/spaces/<space_id>/telemetry-imports/<job_uuid>/…` and are wrapped in the platform's standard `{code: 0, message: "success", data: ...}` envelope by `#310` views (except `GET …/imported-trace-ids`, which streams `application/x-ndjson` on HTTP 200 and returns the standard JSON envelope on errors).

## 1. Progress & Delivery State Semantics

Every trace in a job transitions across explicit, non-overlapping delivery states (`DELIVERY_STATE_VALUES`):

| State | Meaning |
|---|---|
| `pending` | Discovered / queued, not yet accepted |
| `accepted_unverified` | All parts received clean OTLP `HTTP 200` (`rejected_spans == 0`); awaiting readback proof |
| `delivery_uncertain` | Partial acceptance, transport timeout, interrupted send, query capacity busy (`3037`), byte budget (`3036`), missing collector `aivision.ingest.key_id`, or cancelled before settled |
| `verified` | Full native readback proved exact Span ID set equality, trusted Space/Agent/`aivision.ingest.key_id`, canonical per-Span SHA-256 digests, root, session, and known usage |
| `already_present` | Pre-send readback proved exact expected IDs & canonical values already stored (never inferred retrospectively after a send or timeout) |
| `rejected` | Isolated partial acceptance with zero spans persisted after settling and bounded retries |
| `partially_rejected` | Isolated partial acceptance with only a subset of expected spans persisted |
| `verify_mismatch` | Confirmed discrepancy (unexpected/duplicate IDs, scope mismatch, wrong values with job key, or mismatch after clean acceptance); 5 consecutive mismatches trip `verify_mismatch_circuit_breaker` |
| `absent_after_write` | Independent RFC 0004 deletion marker or confirmed accepted write remaining absent after settling + bounded retries (never increments the 5-mismatch circuit breaker) |
| `source_changed` | Source content diverged from frozen `expectation.payload_digest` during recovery/retry |

### Progress during import

Use the [job detail response](API.md#job-detail-example) for progress. It uses
`uuid`, `state`, `counters`, and `delivery_breakdown`. The report uses
`job_uuid`, `job_state`, `counts`, and `delivery`. The report groups both
`discovered` and `pending_dispatch` under `pending`. A Trace with no source
assessment yet contributes to delivery counts only.

All three reads require Space Admin access and enforce Agent ownership in
Personal Spaces. They remain available when execution is disabled. They
read the authorized job and its journal without probing the source.

## 2. Verified Traces Navigation (`GET …/verified-traces`)

Produced by `list_verified_traces(job, store, cursor=..., limit=..., mapped_session_id=...)`.

- Query params:
  - `cursor` (optional string): opaque cursor returned as `next_cursor` by the previous page.
  - `limit` (optional int, default `50`, max `200`).
  - `mapped_session_id` (optional string): exact `imp1-<sha256>` filter derived client-side or via `derive_mapped_session_filter(namespace, raw_session_id)` so raw source session IDs never enter URLs.
- Navigation bounds (`navigation_from_ms`, `navigation_to_ms`) are rounded outward from nanosecond observations (`start` floored to ms, exclusive `to` set to `(observed_end_ns // 1_000_000) + 1` so `to_ms * 1_000_000 > observed_end_ns`, covering zero-duration spans even on exact millisecond boundaries).
- `status` distinguishes:
  - `verified_available` — at least one verified write exists in this job (enabled immediately during running imports as soon as the first eligible trace verifies).
  - `pending_verification` — the job is active and has no verified writes yet. This includes `cancelling` while in-flight requests settle. Pending rows on a cancelled or closed job cannot keep it waiting.
  - `unchanged_only` — successful replay (`execution_outcome == "completed"`, including after close) where all eligible traces were `already_present` pre-send (`already_present_count > 0`, `non_success_count == 0`, and zero pending/verified writes).
  - `no_verified_writes` — terminal job with zero verified writes that is not a pure successful unchanged replay (including `cancelled`, `failed`, `completed_with_errors`, and mixed `already_present` + failure/uncertainty jobs; inspect `already_present_count` and `non_success_count` alongside the compact report).

Invalid, repeated, or unknown filter parameters return HTTP 400. A verified
row with missing or inverted observed bounds returns HTTP 409
(`telemetry_import_bounds_unavailable`). Do not substitute the job window.

### Example `GET …/verified-traces?limit=2` Response

```json
{
  "code": 0,
  "message": "success",
  "data": {
    "job_uuid": "9c3a9f30-7a56-4d7c-9e42-111111111111",
    "space_uuid": "space-test-uuid",
    "target_agent_uuid": "00000000-0000-4000-8000-000000000309",
    "status": "verified_available",
    "already_present_count": 0,
    "non_success_count": 1,
    "items": [
      {
        "mapped_trace_id": "4e9a7e28a8f0c0519d3479a7f341b602",
        "mapped_session_id": "imp1-9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b",
        "navigation_from_ms": 1794297600000,
        "navigation_to_ms": 1794297604001,
        "observed_start_ns": 1794297600000000000,
        "observed_end_ns": 1794297604000000000,
        "expected_span_count": 3,
        "source_completeness": "complete",
        "incomplete_source_warning": false,
        "verified_at": "2026-11-12T10:00:05.120000Z"
      },
      {
        "mapped_trace_id": "7f112233445566778899aabbccddeeff",
        "mapped_session_id": null,
        "navigation_from_ms": 1794304800500,
        "navigation_to_ms": 1794304801501,
        "observed_start_ns": 1794304800500000000,
        "observed_end_ns": 1794304801500000000,
        "expected_span_count": 1,
        "source_completeness": "missing_parent",
        "incomplete_source_warning": true,
        "verified_at": "2026-11-12T10:00:06.250000Z"
      }
    ],
    "next_cursor": "2",
    "has_more": true
  }
}
```

## 3. Compact Audit Report (`GET …/report`)

Produced by `build_compact_report(job, store, non_success_id_cap=200)`.

- Strictly job-scoped over distinct `mapped_trace_id`s in this job's journal; unrelated live traffic and other jobs are completely excluded.
- Keeps `delivery`, `source_completeness`, and `verified_totals` independent.
- `verified_totals` sums spans and known tokens over **only** `verified` traces (never `already_present`, `accepted_unverified`, or failed traces), preserving `null` (unknown) vs `0` and explicit `usage_coverage`.
- Never includes succeeded trace IDs, credentials, or raw trace payloads.

The Django implementation reads the frozen usage fields in pages of 500.
`job_state` tracks the lifecycle. `execution_outcome` records `completed`,
`completed_with_errors`, `failed` or `cancelled`. It is null during execution
and for an untouched cancellation or unknown prior outcome. Close saves the outcome on the job
in the same transaction that sets `job_state` to `closed`. A successful
unchanged replay retains its navigation status until journal expiry.

`anomalies` includes the adapter's three Trace I/O placement counters when
recorded, with the prefix `trace_io_placement:` and suffix `single_parentless`,
`earliest_parentless` or `earliest_observation`.

Manual close saves a compact snapshot in `report_summary.compact_report`
after credential erasure commits. Closing an untouched draft does not
create a snapshot or trigger a replay warning.
A saved snapshot remains readable after journal expiry. Without a snapshot,
an expired journal returns HTTP 410, including while pruning is in progress.
A worker that closes jobs in bulk must save each job's prior state in
`report_summary.execution_outcome` when closing and call `persist_closed_report(job_id)`
after commit and before pruning. The helper retries one transient database
error. If the process exits during that callback or the retry fails, call
`apps.core.telemetry_import.journal.persist_closed_report(job_id)` again with
the internal job primary key during the retention period. The helper is
idempotent and never needs source credentials.

The current job schema does not record a worker start time or per-stage
batch counters. In that case `started_at` is null and `batch_audit.by_stage`
is empty. Job totals use recorded request, partial acceptance, timeout,
retry and backoff counters. The version identifies the build generating
the report. If no Scores audit is recorded, the count is null with reason
`scores_count_unavailable`.

### Example `GET …/report` Response

```json
{
  "code": 0,
  "message": "success",
  "data": {
    "job_uuid": "9c3a9f30-7a56-4d7c-9e42-111111111111",
    "space_uuid": "space-test-uuid",
    "target_agent_uuid": "00000000-0000-4000-8000-000000000309",
    "source_type": "langfuse",
    "source_namespace": {
      "source_type": "langfuse",
      "canonical_source_origin": "https://langfuse.example.internal",
      "source_project_id": "proj-alpha-v3",
      "target_agent_uuid": "00000000-0000-4000-8000-000000000309"
    },
    "mapping_version": 1,
    "id_scheme": 1,
    "job_state": "completed_with_errors",
    "execution_outcome": "completed_with_errors",
    "window": {
      "from": "2026-11-10T00:00:00Z",
      "to": "2026-11-11T00:00:00Z"
    },
    "started_at": "2026-11-12T10:00:00Z",
    "finished_at": "2026-11-12T10:02:15Z",
    "closed_at": null,
    "aivision_version": "0.8.0",
    "job_settings": {
      "rate_limit_rps": 5.0,
      "api_generation": "legacy"
    },
    "counts": {
      "discovered_traces": 8,
      "fetched_traces": 8,
      "accepted_unverified": 0,
      "verified": 6,
      "already_present": 1,
      "non_success": 1
    },
    "delivery": {
      "absent_after_write": 0,
      "accepted_unverified": 0,
      "already_present": 1,
      "delivery_uncertain": 0,
      "id_collision": 0,
      "partially_rejected": 0,
      "pending": 0,
      "rejected": 0,
      "source_changed": 0,
      "source_failed": 0,
      "span_too_large": 0,
      "trace_without_observations": 1,
      "verification_limit_exceeded": 0,
      "verified": 6,
      "verify_mismatch": 0
    },
    "source_completeness": {
      "bounded_unverified": 0,
      "complete": 6,
      "missing_parent": 1,
      "missing_parent_outside_window": 0,
      "possibly_truncated": 0,
      "trace_without_observations": 1
    },
    "verified_totals": {
      "traces": 6,
      "spans": 11,
      "known_usage": {
        "input": 6100,
        "output": 1500,
        "total": 7600,
        "cacheReadInput": 0,
        "cacheWriteInput": 0,
        "reasoning": 0
      },
      "usage_coverage": {
        "billable_calls": 4,
        "known_calls": 3,
        "complete": false,
        "unknown_reason": "usage_missing"
      }
    },
    "batch_audit": {
      "batches_sent": 3,
      "partial_acceptances": 1,
      "rejected_spans": 2,
      "timeouts": 0,
      "retries": 1,
      "backoff_events": 1,
      "by_stage": {
        "stage-1": {
          "batches_sent": 3,
          "partial_acceptances": 1,
          "rejected_spans": 2,
          "timeouts": 0,
          "retries": 1,
          "backoff_events": 1
        }
      }
    },
    "anomalies": {
      "end_time_missing": 1,
      "end_time_before_start": 1,
      "unresolved_media": 2
    },
    "left_behind": {
      "scores_left_behind": 2,
      "window_bounded": true
    },
    "non_success_source_trace_ids": {
      "trace_without_observations": {
        "count": 1,
        "source_trace_ids": ["trace-zero-observations"],
        "truncated": false
      }
    },
    "non_success_id_cap": 200,
    "non_success_ids_truncated": false
  }
}
```

## 4. Streaming Audit Export (`GET …/imported-trace-ids`)

Produced by `build_audit_export_response(job, store, chunk_size=500)`.

- HTTP 200 response headers:
  - `Content-Type: application/x-ndjson; charset=utf-8`
  - `Cache-Control: no-store`
  - `X-AIVision-Audit-Only: true`
  - `Content-Disposition: attachment; filename="telemetry-import-<job_uuid>-trace-ids.ndjson"`
- Streams only `verified` and `already_present` rows in bounded chunks (`O(chunk_size)` memory).
- Strictly audit-only; never confers deletion rights or represents a rollback plan.

### Example NDJSON Stream Body

```ndjson
{"source_trace_id":"trace-high-turn-1","mapped_trace_id":"4e9a7e28a8f0c0519d3479a7f341b602","outcome":"verified"}
{"source_trace_id":"trace-iso-alpha","mapped_trace_id":"1a2b3c4d5e6f708192a3b4c5d6e7f809","outcome":"already_present"}
```

## 5. Expired Journal Error (HTTP 410)

Both `GET …/verified-traces` and `GET …/imported-trace-ids` enforce the 30-day post-close retention deadline (`journal_pruned_at is not None` OR `now >= closed_at + 30 days`), even if physical cleanup is delayed. `JournalExpiredError` is raised before streaming begins and maps to HTTP 410:

```json
{
  "code": 410,
  "error_code": "telemetry_import_journal_expired",
  "message": "Telemetry import trace journal expired 30 days after job close",
  "data": {
    "job_uuid": "9c3a9f30-7a56-4d7c-9e42-111111111111",
    "expired_at": "2026-12-12T10:02:15Z"
  }
}
```
