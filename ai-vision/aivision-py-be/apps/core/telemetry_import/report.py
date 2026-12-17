"""Job-scoped reporting, verified-trace navigation, and streaming NDJSON audit export (RFC 0005 / #311).

All structures are source-agnostic and storage-backend-agnostic (`JournalStore`
Protocol) so #310 can back them with Django/OceanBase models with zero schema
coupling or migration conflicts.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Iterator, Mapping, Protocol, Sequence, runtime_checkable

from django.http import StreamingHttpResponse

from apps.core.trace_query.semantics.usage import FIELDS as USAGE_FIELDS

from .contracts import (
    DELIVERY_STATE_VALUES,
    SOURCE_COMPLETENESS_VALUES,
    KnownUsage,
    SourceNamespace,
    TelemetryImportError,
    UsageCoverage,
)
from .id_mapping import TelemetryIdMapper

JOURNAL_RETENTION_DAYS = 30
DEFAULT_VERIFIED_PAGE_LIMIT = 50
MAX_VERIFIED_PAGE_LIMIT = 200
DEFAULT_NON_SUCCESS_ID_CAP = 200
DEFAULT_NDJSON_CHUNK_SIZE = 500
JOURNAL_EXPIRED_ERROR_CODE = "telemetry_import_journal_expired"

_NS_PER_MS = 1_000_000
_SENSITIVE_KEY_TOKENS = (
    "secret",
    "password",
    "token",
    "credential",
    "api_key",
    "apikey",
    "private_key",
    "authorization",
    "cookie",
    "ciphertext",
    "public_key",
)
_SAFE_FILENAME_RE = re.compile(r"[^a-zA-Z0-9._-]+")

_NON_SUCCESS_DELIVERY_STATES = (
    "source_failed",
    "source_changed",
    "rejected",
    "partially_rejected",
    "delivery_uncertain",
    "span_too_large",
    "verification_limit_exceeded",
    "id_collision",
    "trace_without_observations",
    "absent_after_write",
    "verify_mismatch",
)
_NON_SUCCESS_DELIVERY_STATES_SET = frozenset(_NON_SUCCESS_DELIVERY_STATES)
_ACTIVE_JOB_STATES = frozenset(
    {"draft", "ready", "queued", "running", "pausing", "paused", "cancelling"}
)
_EXECUTION_OUTCOMES = frozenset(
    {"completed", "completed_with_errors", "failed", "cancelled"}
)
_AUDIT_EXPORT_STATES = frozenset({"verified", "already_present"})
PERSISTED_PRE_DISPATCH_STATES = frozenset({"discovered", "pending_dispatch"})


def normalize_persisted_delivery_state(raw_state: str) -> str:
    """Normalize persisted pre-dispatch aliases at the `JournalStore` boundary.

    Maps persisted orchestrator pre-dispatch states (`discovered`,
    `pending_dispatch`) to canonical `pending` while keeping all canonical
    `DELIVERY_STATE_VALUES` intact and rejecting unknown states.
    """
    if not isinstance(raw_state, str) or not raw_state:
        raise ValueError(f"Invalid delivery_state: {raw_state!r}")
    if raw_state in PERSISTED_PRE_DISPATCH_STATES:
        return "pending"
    if raw_state in DELIVERY_STATE_VALUES:
        return raw_state
    raise ValueError(f"Invalid delivery_state: {raw_state!r}")


class NavigationBoundsUnavailable(ValueError):
    """A verified row lacks a usable readback window."""


class JournalExpiredError(TelemetryImportError):
    """Raised when a job's Trace journal has been pruned or passed its 30-day expiry."""

    http_status: int = 410

    def __init__(
        self,
        message: str = "Telemetry import trace journal has expired and is no longer available",
        *,
        job_uuid: str | None = None,
        expired_at: datetime | None = None,
    ) -> None:
        details: dict[str, Any] = {}
        if job_uuid is not None:
            details["job_uuid"] = job_uuid
        if expired_at is not None:
            details["expired_at"] = _iso_utc(expired_at)
        super().__init__(JOURNAL_EXPIRED_ERROR_CODE, message, details=details)

    def to_api_error(self) -> dict[str, Any]:
        return {
            "code": self.http_status,
            "error_code": self.code,
            "message": self.message,
            "data": dict(self.details),
        }


def _to_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _iso_utc(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    return _to_utc(dt).isoformat().replace("+00:00", "Z")


def _is_sensitive_key(key: str) -> bool:
    lowered = key.lower()
    return any(token in lowered for token in _SENSITIVE_KEY_TOKENS)


def _sanitize_job_settings(settings_map: Mapping[str, Any]) -> dict[str, Any]:
    """Strip any credential-like keys so reports never leak secrets."""
    sanitized: dict[str, Any] = {}
    for key, value in settings_map.items():
        key_str = str(key)
        if _is_sensitive_key(key_str):
            continue
        if isinstance(value, Mapping):
            sanitized[key_str] = _sanitize_job_settings(value)
        elif isinstance(value, (list, tuple)):
            sanitized[key_str] = [
                _sanitize_job_settings(item) if isinstance(item, Mapping) else item
                for item in value
            ]
        else:
            sanitized[key_str] = value
    return sanitized


@dataclass(frozen=True)
class JobReportMetadata:
    """Source-agnostic metadata describing a telemetry import job."""

    job_uuid: str
    space_uuid: str
    target_agent_uuid: str
    source_type: str
    source_namespace: SourceNamespace
    mapping_version: int = 1
    id_scheme: int = 1
    job_state: str = "completed"
    window_from: datetime | None = None
    window_to: datetime | None = None
    started_at: datetime | None = None
    finished_at: datetime | None = None
    closed_at: datetime | None = None
    journal_pruned_at: datetime | None = None
    aivision_version: str = ""
    job_settings: Mapping[str, Any] = field(default_factory=dict)
    left_behind: Mapping[str, Any] = field(default_factory=dict)
    anomalies: Mapping[str, int] = field(default_factory=dict)
    closed_from: str | None = None

    @property
    def execution_outcome(self) -> str | None:
        state = self.closed_from if self.job_state == "closed" else self.job_state
        return state if state in _EXECUTION_OUTCOMES else None


@dataclass(frozen=True)
class TraceJournalRecord:
    """One persisted trace journal row scoped to a single import job."""

    id: int
    job_uuid: str
    source_trace_id: str
    mapped_trace_id: str
    delivery_state: str
    source_completeness: str | None = "complete"
    stage_id: str | None = None
    mapped_session_id: str | None = None
    expected_span_count: int = 0
    observed_start_ns: int | None = None
    observed_end_ns: int | None = None
    known_usage: KnownUsage | None = None
    usage_coverage: UsageCoverage | None = None
    verified_at: datetime | None = None
    fetched: bool = True
    attempts: int = 0
    error_category: str | None = None
    anomalies: Mapping[str, int] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.delivery_state not in DELIVERY_STATE_VALUES:
            raise ValueError(f"Invalid delivery_state: {self.delivery_state!r}")
        if (
            self.source_completeness is not None
            and self.source_completeness not in SOURCE_COMPLETENESS_VALUES
        ):
            raise ValueError(
                f"Invalid source_completeness: {self.source_completeness!r}"
            )
        if self.expected_span_count < 0:
            raise ValueError("expected_span_count must be >= 0")


@dataclass(frozen=True)
class BatchAuditStats:
    """Batch-level operational statistics for one stage or job."""

    stage_id: str | None = None
    batches_sent: int = 0
    partial_acceptances: int = 0
    rejected_spans: int = 0
    timeouts: int = 0
    retries: int = 0
    backoff_events: int = 0


@runtime_checkable
class JournalStore(Protocol):
    """Persistence-agnostic read contract for job-scoped trace journal queries."""

    def iter_trace_records(
        self,
        job_uuid: str,
        *,
        after_id: int = 0,
        limit: int | None = None,
        delivery_states: frozenset[str] | None = None,
        mapped_session_id: str | None = None,
    ) -> Sequence[TraceJournalRecord]: ...

    def count_by_delivery_state(self, job_uuid: str) -> dict[str, int]: ...

    def get_batch_stats(self, job_uuid: str) -> Sequence[BatchAuditStats]: ...


class InMemoryJournalStore:
    """Deterministic in-memory `JournalStore` implementation for tests and composition."""

    def __init__(self) -> None:
        self._records_by_job: dict[str, list[TraceJournalRecord]] = {}
        self._batch_stats_by_job: dict[str, list[BatchAuditStats]] = {}

    def add_trace_record(self, record: TraceJournalRecord) -> None:
        rows = self._records_by_job.setdefault(record.job_uuid, [])
        rows.append(record)
        if len(rows) > 1 and rows[-1].id < rows[-2].id:
            rows.sort(key=lambda item: item.id)

    def add_trace_records(self, records: Sequence[TraceJournalRecord]) -> None:
        for record in records:
            self.add_trace_record(record)

    def add_batch_stats(self, job_uuid: str, stats: BatchAuditStats) -> None:
        self._batch_stats_by_job.setdefault(job_uuid, []).append(stats)

    def iter_trace_records(
        self,
        job_uuid: str,
        *,
        after_id: int = 0,
        limit: int | None = None,
        delivery_states: frozenset[str] | None = None,
        mapped_session_id: str | None = None,
    ) -> list[TraceJournalRecord]:
        rows = self._records_by_job.get(job_uuid, [])
        matched: list[TraceJournalRecord] = []
        for row in rows:
            if row.id <= after_id:
                continue
            if delivery_states is not None and row.delivery_state not in delivery_states:
                continue
            if mapped_session_id is not None and row.mapped_session_id != mapped_session_id:
                continue
            matched.append(row)
            if limit is not None and len(matched) >= limit:
                break
        return matched

    def count_by_delivery_state(self, job_uuid: str) -> dict[str, int]:
        counts: dict[str, int] = {}
        seen_mapped: set[str] = set()
        for row in self._records_by_job.get(job_uuid, []):
            if row.mapped_trace_id in seen_mapped:
                continue
            seen_mapped.add(row.mapped_trace_id)
            counts[row.delivery_state] = counts.get(row.delivery_state, 0) + 1
        return counts

    def get_batch_stats(self, job_uuid: str) -> list[BatchAuditStats]:
        return list(self._batch_stats_by_job.get(job_uuid, []))


def ensure_journal_available(
    job: JobReportMetadata,
    *,
    now: datetime | None = None,
) -> None:
    """Enforce the 30-day post-close journal expiry even if physical pruning is delayed."""
    current = _to_utc(now) if now is not None else datetime.now(timezone.utc)
    if job.journal_pruned_at is not None:
        raise JournalExpiredError(
            "Telemetry import trace journal has been pruned",
            job_uuid=job.job_uuid,
            expired_at=job.journal_pruned_at,
        )
    if job.closed_at is not None:
        expiry = _to_utc(job.closed_at) + timedelta(days=JOURNAL_RETENTION_DAYS)
        if current >= expiry:
            raise JournalExpiredError(
                "Telemetry import trace journal expired 30 days after job close",
                job_uuid=job.job_uuid,
                expired_at=expiry,
            )


def navigation_bounds_ms(
    observed_start_ns: int,
    observed_end_ns: int,
    *,
    max_start_ns: int | None = None,
) -> tuple[int, int]:
    """Round observed nanosecond bounds outward to half-open UI `[from_ms, to_ms)`.

    Rounds `observed_start_ns` down to ms and `observed_end_ns` up to ms,
    advancing the exclusive upper bound by `+1 ms` whenever `to_ms <= from_ms`
    (covering zero-duration spans) or when an explicit `max_start_ns` equals
    the upper millisecond boundary.
    """
    if isinstance(observed_start_ns, bool) or isinstance(observed_end_ns, bool):
        raise ValueError("Observed nanosecond bounds must be integers")
    if max_start_ns is not None and isinstance(max_start_ns, bool):
        raise ValueError("max_start_ns must be an integer or None")
    if observed_start_ns > observed_end_ns:
        raise ValueError(
            f"observed_start_ns ({observed_start_ns}) must be <= observed_end_ns ({observed_end_ns})"
        )
    from_ms = observed_start_ns // _NS_PER_MS
    # Half-open `[from_ms, to_ms)` requires `to_ms * 1_000_000 > observed_end_ns`
    # so any span starting at `observed_end_ns` (including a zero-duration span
    # on an exact millisecond boundary at the tail of a multi-span trace) is covered.
    to_ms = (observed_end_ns // _NS_PER_MS) + 1
    if max_start_ns is not None and to_ms * _NS_PER_MS <= max_start_ns:
        to_ms = (max_start_ns // _NS_PER_MS) + 1
    return from_ms, to_ms


def derive_mapped_session_filter(
    namespace: SourceNamespace,
    raw_session_id: str | None,
) -> str | None:
    """Derive the exact `mapped_session_id` filter without exposing raw IDs in URLs."""
    return TelemetryIdMapper(namespace).map_session_id(raw_session_id)


def _parse_cursor(cursor: str | None) -> int:
    if cursor is None or cursor == "":
        return 0
    if not isinstance(cursor, str) or not cursor.isdigit():
        raise ValueError(f"Invalid pagination cursor: {cursor!r}")
    value = int(cursor)
    if value < 0:
        raise ValueError(f"Invalid pagination cursor: {cursor!r}")
    return value


def list_verified_traces(
    job: JobReportMetadata,
    store: JournalStore,
    *,
    cursor: str | None = None,
    limit: int = DEFAULT_VERIFIED_PAGE_LIMIT,
    mapped_session_id: str | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Return cursor-paginated verified traces for `View imported traces` navigation.

    Enforces 30-day post-close journal expiry (raises `JournalExpiredError` -> HTTP 410).
    Retains incomplete-source warnings (e.g., `missing_parent`) on verified writes.
    """
    ensure_journal_available(job, now=now)
    if isinstance(limit, bool) or not isinstance(limit, int) or not (1 <= limit <= MAX_VERIFIED_PAGE_LIMIT):
        raise ValueError(f"limit must be an integer between 1 and {MAX_VERIFIED_PAGE_LIMIT}")
    after_id = _parse_cursor(cursor)

    rows = list(
        store.iter_trace_records(
            job.job_uuid,
            after_id=after_id,
            limit=limit + 1,
            delivery_states=frozenset({"verified"}),
            mapped_session_id=mapped_session_id,
        )
    )
    has_more = len(rows) > limit
    page_rows = rows[:limit]
    next_cursor = str(page_rows[-1].id) if has_more and page_rows else None

    items: list[dict[str, Any]] = []
    for row in page_rows:
        if (
            row.observed_start_ns is None
            or row.observed_end_ns is None
            or row.observed_start_ns > row.observed_end_ns
        ):
            raise NavigationBoundsUnavailable("Verified Trace has no usable bounds")
        nav_from_ms, nav_to_ms = navigation_bounds_ms(
            row.observed_start_ns, row.observed_end_ns
        )
        items.append(
            {
                "mapped_trace_id": row.mapped_trace_id,
                "mapped_session_id": row.mapped_session_id,
                "navigation_from_ms": nav_from_ms,
                "navigation_to_ms": nav_to_ms,
                "observed_start_ns": row.observed_start_ns,
                "observed_end_ns": row.observed_end_ns,
                "expected_span_count": row.expected_span_count,
                "source_completeness": row.source_completeness,
                "incomplete_source_warning": row.source_completeness != "complete",
                "verified_at": _iso_utc(row.verified_at),
            }
        )

    counts = store.count_by_delivery_state(job.job_uuid)
    verified_count = counts.get("verified", 0)
    already_present_count = counts.get("already_present", 0)
    pending_count = (
        counts.get("pending", 0)
        + counts.get("accepted_unverified", 0)
        + sum(counts.get(alias, 0) for alias in PERSISTED_PRE_DISPATCH_STATES)
    )
    non_success_count = sum(
        counts.get(state, 0) for state in _NON_SUCCESS_DELIVERY_STATES
    )

    if verified_count > 0:
        status = "verified_available"
    elif job.job_state in _ACTIVE_JOB_STATES:
        status = "pending_verification"
    elif (
        already_present_count > 0
        and pending_count == 0
        and non_success_count == 0
        and job.execution_outcome == "completed"
    ):
        status = "unchanged_only"
    else:
        status = "no_verified_writes"

    return {
        "job_uuid": job.job_uuid,
        "space_uuid": job.space_uuid,
        "target_agent_uuid": job.target_agent_uuid,
        "status": status,
        "already_present_count": already_present_count,
        "non_success_count": non_success_count,
        "items": items,
        "next_cursor": next_cursor,
        "has_more": has_more,
    }


def build_compact_report(
    job: JobReportMetadata,
    store: JournalStore,
    *,
    non_success_id_cap: int = DEFAULT_NON_SUCCESS_ID_CAP,
    page_size: int = DEFAULT_NDJSON_CHUNK_SIZE,
) -> dict[str, Any]:
    """Aggregate the bounded job-scoped compact audit report JSON.

    - Deduplicates strictly by this job's distinct `mapped_trace_id`s.
    - Excludes unrelated live traffic and other jobs completely.
    - Keeps delivery states and `source_completeness` strictly independent.
    - Sums verified Span counts and known token totals over ONLY `verified`
      traces, preserving `None` (unknown) vs `0` and explicit `usage_coverage`.
    - Records batch-level operational stats without inflating logical counts.
    - Caps per-category non-success `source_trace_id` lists with `truncated`.
    - Never embeds succeeded trace IDs, credentials, or raw span payloads.
    """
    if isinstance(non_success_id_cap, bool) or non_success_id_cap < 0:
        raise ValueError("non_success_id_cap must be >= 0")
    if isinstance(page_size, bool) or page_size < 1:
        raise ValueError("page_size must be >= 1")

    delivery_counts: dict[str, int] = {state: 0 for state in sorted(DELIVERY_STATE_VALUES)}
    completeness_counts: dict[str, int] = {
        comp: 0 for comp in sorted(SOURCE_COMPLETENESS_VALUES)
    }
    anomalies: dict[str, int] = {str(k): int(v) for k, v in job.anomalies.items()}

    non_success_counts: dict[str, int] = {}
    non_success_ids: dict[str, list[str]] = {}

    seen_mapped_ids: set[str] = set()
    discovered_traces = 0
    fetched_traces = 0
    verified_traces = 0
    verified_spans = 0

    usage_sums: dict[str, int | None] = {field: None for field in USAGE_FIELDS}
    billable_calls = 0
    known_calls = 0
    unknown_reasons: set[str] = set()

    after_id = 0
    while True:
        page = list(
            store.iter_trace_records(
                job.job_uuid,
                after_id=after_id,
                limit=page_size,
            )
        )
        if not page:
            break
        after_id = page[-1].id

        for row in page:
            if row.mapped_trace_id in seen_mapped_ids:
                continue
            seen_mapped_ids.add(row.mapped_trace_id)

            discovered_traces += 1
            if row.fetched:
                fetched_traces += 1

            delivery_counts[row.delivery_state] = (
                delivery_counts.get(row.delivery_state, 0) + 1
            )
            if row.source_completeness is not None:
                completeness_counts[row.source_completeness] += 1

            for anomaly_key, anomaly_count in row.anomalies.items():
                anomalies[str(anomaly_key)] = (
                    anomalies.get(str(anomaly_key), 0) + int(anomaly_count)
                )

            if row.delivery_state == "verified":
                verified_traces += 1
                verified_spans += row.expected_span_count
                if row.usage_coverage is not None:
                    billable_calls += row.usage_coverage.billable_calls
                    known_calls += row.usage_coverage.known_calls
                    if row.usage_coverage.unknown_reason:
                        unknown_reasons.add(row.usage_coverage.unknown_reason)
                if row.known_usage is not None:
                    usage_dict = row.known_usage.to_dict()
                    for field_name in USAGE_FIELDS:
                        val = usage_dict.get(field_name)
                        if val is not None:
                            prev = usage_sums[field_name]
                            usage_sums[field_name] = val if prev is None else prev + val
            elif row.delivery_state in _NON_SUCCESS_DELIVERY_STATES_SET:
                cat = row.delivery_state
                non_success_counts[cat] = non_success_counts.get(cat, 0) + 1
                bucket = non_success_ids.setdefault(cat, [])
                if len(bucket) < non_success_id_cap:
                    bucket.append(row.source_trace_id)

        if len(page) < page_size:
            break

    # Resolve usage coverage unknown_reason faithfully without fabricating 0s.
    if "ambiguous_nested_generations" in unknown_reasons:
        resolved_unknown_reason: str | None = "ambiguous_nested_generations"
    elif billable_calls > known_calls or unknown_reasons:
        resolved_unknown_reason = (
            sorted(unknown_reasons)[0] if unknown_reasons else "usage_missing"
        )
    else:
        resolved_unknown_reason = None

    usage_coverage_complete = (
        billable_calls == known_calls and resolved_unknown_reason is None
    )

    # Aggregate batch-level operational stats by stage and job total.
    batch_totals = {
        "batches_sent": 0,
        "partial_acceptances": 0,
        "rejected_spans": 0,
        "timeouts": 0,
        "retries": 0,
        "backoff_events": 0,
    }
    by_stage: dict[str, dict[str, int]] = {}
    for entry in store.get_batch_stats(job.job_uuid):
        batch_totals["batches_sent"] += entry.batches_sent
        batch_totals["partial_acceptances"] += entry.partial_acceptances
        batch_totals["rejected_spans"] += entry.rejected_spans
        batch_totals["timeouts"] += entry.timeouts
        batch_totals["retries"] += entry.retries
        batch_totals["backoff_events"] += entry.backoff_events
        if entry.stage_id is not None:
            stage_bucket = by_stage.setdefault(
                entry.stage_id,
                {
                    "batches_sent": 0,
                    "partial_acceptances": 0,
                    "rejected_spans": 0,
                    "timeouts": 0,
                    "retries": 0,
                    "backoff_events": 0,
                },
            )
            stage_bucket["batches_sent"] += entry.batches_sent
            stage_bucket["partial_acceptances"] += entry.partial_acceptances
            stage_bucket["rejected_spans"] += entry.rejected_spans
            stage_bucket["timeouts"] += entry.timeouts
            stage_bucket["retries"] += entry.retries
            stage_bucket["backoff_events"] += entry.backoff_events

    non_success_total = sum(
        delivery_counts.get(state, 0) for state in _NON_SUCCESS_DELIVERY_STATES
    )
    non_success_payload: dict[str, dict[str, Any]] = {}
    any_truncated = False
    for category in _NON_SUCCESS_DELIVERY_STATES:
        cat_count = non_success_counts.get(category, 0)
        if cat_count <= 0:
            continue
        ids_list = non_success_ids.get(category, [])
        cat_truncated = cat_count > len(ids_list)
        if cat_truncated:
            any_truncated = True
        non_success_payload[category] = {
            "count": cat_count,
            "source_trace_ids": ids_list,
            "truncated": cat_truncated,
        }

    return {
        "job_uuid": job.job_uuid,
        "space_uuid": job.space_uuid,
        "target_agent_uuid": job.target_agent_uuid,
        "source_type": job.source_type,
        "source_namespace": job.source_namespace.to_dict(),
        "mapping_version": job.mapping_version,
        "id_scheme": job.id_scheme,
        "job_state": job.job_state,
        "execution_outcome": job.execution_outcome,
        "window": {
            "from": _iso_utc(job.window_from),
            "to": _iso_utc(job.window_to),
        },
        "started_at": _iso_utc(job.started_at),
        "finished_at": _iso_utc(job.finished_at),
        "closed_at": _iso_utc(job.closed_at),
        "aivision_version": job.aivision_version,
        "job_settings": _sanitize_job_settings(job.job_settings),
        "counts": {
            "discovered_traces": discovered_traces,
            "fetched_traces": fetched_traces,
            "accepted_unverified": delivery_counts["accepted_unverified"],
            "verified": delivery_counts["verified"],
            "already_present": delivery_counts["already_present"],
            "non_success": non_success_total,
        },
        "delivery": delivery_counts,
        "source_completeness": completeness_counts,
        "verified_totals": {
            "traces": verified_traces,
            "spans": verified_spans,
            "known_usage": usage_sums,
            "usage_coverage": {
                "billable_calls": billable_calls,
                "known_calls": known_calls,
                "complete": usage_coverage_complete,
                "unknown_reason": resolved_unknown_reason,
            },
        },
        "batch_audit": {
            **batch_totals,
            "by_stage": by_stage,
        },
        "anomalies": anomalies,
        "left_behind": dict(job.left_behind),
        "non_success_source_trace_ids": non_success_payload,
        "non_success_id_cap": non_success_id_cap,
        "non_success_ids_truncated": any_truncated,
    }


def iter_imported_trace_ids_ndjson(
    job: JobReportMetadata,
    store: JournalStore,
    *,
    chunk_size: int = DEFAULT_NDJSON_CHUNK_SIZE,
    now: datetime | None = None,
) -> Iterator[bytes]:
    """Stream `verified` and `already_present` trace IDs as bounded NDJSON chunks.

    Enforces journal expiry (410) eagerly BEFORE returning the stream iterator
    so callers fail cleanly before HTTP 200 streaming begins.
    """
    ensure_journal_available(job, now=now)
    if isinstance(chunk_size, bool) or not isinstance(chunk_size, int) or chunk_size < 1:
        raise ValueError("chunk_size must be a positive integer")

    def _stream() -> Iterator[bytes]:
        after_id = 0
        while True:
            page = list(
                store.iter_trace_records(
                    job.job_uuid,
                    after_id=after_id,
                    limit=chunk_size,
                    delivery_states=_AUDIT_EXPORT_STATES,
                )
            )
            if not page:
                break
            after_id = page[-1].id
            lines = [
                json.dumps(
                    {
                        "source_trace_id": row.source_trace_id,
                        "mapped_trace_id": row.mapped_trace_id,
                        "outcome": row.delivery_state,
                    },
                    ensure_ascii=False,
                    separators=(",", ":"),
                )
                + "\n"
                for row in page
            ]
            yield "".join(lines).encode("utf-8")
            if len(page) < chunk_size:
                break

    return _stream()


def build_audit_export_response(
    job: JobReportMetadata,
    store: JournalStore,
    *,
    chunk_size: int = DEFAULT_NDJSON_CHUNK_SIZE,
    now: datetime | None = None,
) -> StreamingHttpResponse:
    """Build the streaming `application/x-ndjson` audit-only export response.

    Enforces journal expiry (410) before constructing the streaming response.
    Audit-only export confers NO deletion rights.
    """
    stream = iter_imported_trace_ids_ndjson(
        job,
        store,
        chunk_size=chunk_size,
        now=now,
    )
    safe_job_id = _SAFE_FILENAME_RE.sub("_", str(job.job_uuid)).strip("_")[:64] or "job"
    response = StreamingHttpResponse(
        stream,
        content_type="application/x-ndjson; charset=utf-8",
    )
    response["Cache-Control"] = "no-store"
    response["X-AIVision-Audit-Only"] = "true"
    response["Content-Disposition"] = (
        f'attachment; filename="telemetry-import-{safe_job_id}-trace-ids.ndjson"'
    )
    return response
