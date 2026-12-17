"""Read the persisted import journal through the job-scoped reporting contract."""

from collections import Counter

from django.db import OperationalError
from django.db.models import Count, F
from django.utils import timezone

from aivision_backend.build_info import read_build_info
from apps.core.models import TelemetryImportJob

from .contracts import KnownUsage, SourceNamespace, UsageCoverage
from .report import (
    BatchAuditStats,
    JobReportMetadata,
    TraceJournalRecord,
    build_compact_report,
    ensure_journal_available,
    normalize_persisted_delivery_state,
)

_ANOMALIES = (
    "end_time_missing",
    "end_time_before_start",
    "unresolved_media",
    "span_name_truncated",
    "malformed_trace_row",
    "missing_trace_id",
    "invalid_timestamp",
    "trace_io_placement:single_parentless",
    "trace_io_placement:earliest_parentless",
    "trace_io_placement:earliest_observation",
)


def report_metadata(job):
    build = read_build_info()
    settings = {"rate_limit_rps": job.rate_limit_rps}
    for key in ("api_generation", "scores_api_generation"):
        if key in job.source_config:
            settings[key] = job.source_config[key]

    # Only publish the bounded audit result. Reads must never contact the source.
    scores = job.report_summary.get("left_behind", {}).get("scores_left_behind")
    left_behind = {"window_bounded": True}
    if type(scores) is int and scores >= 0:
        left_behind["scores_left_behind"] = scores
    else:
        left_behind.update(scores_left_behind=None, reason="scores_count_unavailable")
    return JobReportMetadata(
        job_uuid=job.uuid,
        space_uuid=job.space.uuid,
        target_agent_uuid=job.target_agent.uuid,
        source_type=job.source_type,
        source_namespace=SourceNamespace.from_dict(job.source_namespace),
        mapping_version=job.mapping_version,
        id_scheme=job.id_scheme,
        job_state=job.state,
        closed_from=job.report_summary.get("execution_outcome"),
        window_from=job.window_from,
        window_to=job.window_to,
        finished_at=job.finished_at,
        closed_at=job.closed_at,
        journal_pruned_at=job.journal_pruned_at,
        aivision_version=build["product_version"] or build["component_version"] or "",
        job_settings=settings,
        left_behind=left_behind,
        anomalies={key: job.counters[key] for key in _ANOMALIES if key in job.counters},
    )


class DjangoJournalStore:
    """Bind every query to the already authorized job, including streaming pages."""

    def __init__(self, job):
        self.job = job

    def _rows(self, job_uuid):
        if job_uuid != self.job.uuid:
            raise ValueError("Journal job mismatch")
        return self.job.traces.all()

    def count_by_delivery_state(self, job_uuid):
        counts = Counter()
        rows = self._rows(job_uuid).order_by().values("delivery_state")
        for row in rows.annotate(total=Count("pk")):
            state = normalize_persisted_delivery_state(row["delivery_state"])
            counts[state] += row["total"]
        return dict(counts)

    def get_batch_stats(self, job_uuid):
        if job_uuid != self.job.uuid:
            raise ValueError("Journal job mismatch")
        counts = self.job.counters
        # The embedded worker counts these once per request, not per Trace.
        return [
            BatchAuditStats(
                batches_sent=counts.get("write_requests", 0),
                partial_acceptances=counts.get("partial_acceptance_batches", 0),
                rejected_spans=counts.get("rejected_spans", 0),
                timeouts=counts.get("write_timeouts", 0),
                retries=counts.get("trace_retries", 0),
                backoff_events=counts.get("write_backoffs", 0)
                + counts.get("readback_backoffs", 0),
            )
        ]

    def iter_trace_records(
        self,
        job_uuid,
        *,
        after_id=0,
        limit=None,
        delivery_states=None,
        mapped_session_id=None,
    ):
        rows = self._rows(job_uuid).filter(pk__gt=after_id).order_by("pk")
        if delivery_states is not None:
            states = set(delivery_states)
            if "pending" in states:
                states.update(("discovered", "pending_dispatch"))
            rows = rows.filter(delivery_state__in=states)
        if mapped_session_id is not None:
            rows = rows.filter(mapped_session_id=mapped_session_id)

        # Never materialize the digest map or multipart manifest. A full
        # expectation can be 512 KiB per Trace. Only reports need usage.
        usage = {}
        if delivery_states is None:
            usage = {
                "usage": F("verification_expectation__known_usage"),
                "coverage": F("verification_expectation__usage_coverage"),
            }
        records = rows.values(
            "id",
            "source_trace_id",
            "mapped_trace_id",
            "delivery_state",
            "source_completeness",
            "source_observation_count",
            "mapped_session_id",
            "expected_span_count",
            "observed_start_ns",
            "observed_end_ns",
            "verified_at",
            **usage,
        )[:limit]
        return [_journal_record(job_uuid, row) for row in records]


def _journal_record(job_uuid, row):
    state = normalize_persisted_delivery_state(row["delivery_state"])
    usage = row.get("usage")
    coverage = row.get("coverage")
    return TraceJournalRecord(
        id=row["id"],
        job_uuid=job_uuid,
        source_trace_id=row["source_trace_id"],
        mapped_trace_id=row["mapped_trace_id"],
        delivery_state=state,
        source_completeness=row["source_completeness"] or None,
        fetched=row["source_observation_count"] is not None,
        mapped_session_id=row["mapped_session_id"] or None,
        expected_span_count=row["expected_span_count"] or 0,
        observed_start_ns=row["observed_start_ns"],
        observed_end_ns=row["observed_end_ns"],
        verified_at=row["verified_at"],
        known_usage=KnownUsage.from_dict(usage) if usage else None,
        usage_coverage=(
            UsageCoverage.from_dict(coverage)
            if coverage
            else UsageCoverage(unknown_reason="usage_missing")
        ),
    )


def compact_report(job):
    if job.state == TelemetryImportJob.State.CLOSED:
        snapshot = job.report_summary.get("compact_report")
        if snapshot is not None and snapshot.get("job_uuid") == job.uuid:
            return snapshot
    metadata = report_metadata(job)
    ensure_journal_available(metadata, now=timezone.now())
    return build_compact_report(metadata, DjangoJournalStore(job))


def has_execution_evidence(job):
    """Closing an untouched cancellation must not trigger a replay warning."""
    return bool(
        job.heartbeat_at
        or job.counters
        or job.report_summary
        or job.stages.exists()
        or job.traces.exists()
    )


def persist_closed_report(job_id):
    """Freeze the compact report after close, outside the Space transition lock."""
    # Retry a transient read/write failure once. Re-read the job in case the
    # first write committed before its connection failed.
    try:
        _save_snapshot(job_id)
    except OperationalError:
        _save_snapshot(job_id)


def _save_snapshot(job_id):
    closed = TelemetryImportJob.objects.filter(
        pk=job_id,
        state=TelemetryImportJob.State.CLOSED,
        journal_pruned_at__isnull=True,
    )
    job = closed.select_related("space", "target_agent").first()
    if job is None or "compact_report" in job.report_summary:
        return
    if not has_execution_evidence(job):
        return
    snapshot = compact_report(job)
    closed.update(report_summary={**job.report_summary, "compact_report": snapshot})
