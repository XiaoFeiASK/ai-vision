"""Execution evidence for an authorized page of explicit selection receipts."""

from sqlalchemy import select

from agentlens.domain.errors import ExternalUnavailable, Validation
from agentlens.domain.task_stats import canonical_task_stats
from agentlens.infra.ob.models import JobModel, TaskModel
from agentlens.infra.signoz.client import SignozQueryError
from agentlens.service.datasource.signoz import DATASET_SCOPE_FIELDS
from agentlens.service.execution_snapshot import snapshot_definitions
from agentlens.service.quick_runs import MANAGED_BY


def _all_skipped(stats, definition, selection_size):
    if not stats or not definition:
        return False
    source = stats["source"]
    if selection_size > 1 and (
        stats.get("source_complete") is False
        or source.get("total") != selection_size
        or source.get("invalid")
        or source.get("projection_failed")
    ):
        return False
    counters = stats["diagnosers"].get(definition["uuid"], {})
    metrics = {m["name"] for m in definition["metrics"]}
    return (
        bool(metrics)
        and counters.keys() == metrics
        and all(
            count["total"] == 0 and count.get("skipped") == selection_size
            for count in counters.values()
        )
    )


def _matches_source(spec, accepted, space_uuid):
    # The explicit worker query reads a table and the three column/value pairs.
    # Relative time and custom query filters do not participate in that read.
    if not isinstance(spec, dict) or not isinstance(accepted, dict):
        return False
    query, expected_query = spec.get("query"), accepted.get("query")
    return (
        spec.get("space_filter") == space_uuid
        and isinstance(query, dict)
        and isinstance(expected_query, dict)
        and bool(query.get("table"))
        and query["table"] == expected_query.get("table")
        and spec.get("runtime_type") == accepted.get("runtime_type")
        and all(
            isinstance(accepted.get(key), str)
            and accepted[key].strip()
            and spec.get(key) == accepted[key]
            for pair in DATASET_SCOPE_FIELDS
            for key in pair
        )
    )


def _matches_snapshot(snapshot, receipt, space_uuid, agent_uuid):
    if not isinstance(snapshot, dict):
        return False
    job = snapshot.get("job")
    dataset = snapshot.get("dataset")
    policy = snapshot.get("execution_policy")
    if not all(isinstance(part, dict) for part in (job, dataset, policy)):
        return False
    spec = dataset.get("spec")
    selection = spec.get("trace_selection") if isinstance(spec, dict) else None
    return (
        job.get("uuid") == receipt["job_uuid"]
        and job.get("dataset_uuid") == dataset.get("uuid") == receipt["dataset_uuid"]
        and job.get("space_uuid") == dataset.get("space_uuid") == space_uuid
        and job.get("agent_uuid") == dataset.get("agent_uuid") == agent_uuid
        and policy.get("kind") in ("bounded_core_v1", "bounded_diagnosis_v1")
        and dataset.get("type") == "signoz"
        and _matches_source(spec, receipt["dataset_spec"], space_uuid)
        and isinstance(selection, dict)
        and selection.get("mode") == "explicit"
        and selection.get("trace_ids") == policy.get("fixed_trace_ids") == receipt["trace_ids"]
    )


def trace_run_history(
    session, records, *, record_detail, space_uuid, agent_uuid, trace_id, receipts
):
    requested = {r["task_uuid"]: r for r in receipts}
    stmt = (
        select(TaskModel, JobModel)
        .join(JobModel, JobModel.uuid == TaskModel.job_uuid)
        .where(
            TaskModel.uuid.in_(requested),
            JobModel.space_uuid == space_uuid,
            JobModel.agent_uuid == agent_uuid,
        )
    )
    items = {}
    checks_by_identity = {}
    for task, job in session.execute(stmt):
        receipt = requested.get(task.uuid)
        snap = task.execution_snapshot or {}
        spec = job.spec or {}
        identity = spec.get("quick_receipt") or {}
        if (
            not receipt
            or job.space_uuid != space_uuid
            or job.agent_uuid != agent_uuid
            or spec.get("managed_by") != MANAGED_BY
            or task.job_uuid != receipt["job_uuid"]
            or job.uuid != receipt["job_uuid"]
            or job.dataset_uuid != receipt["dataset_uuid"]
            or not _matches_snapshot(snap, receipt, space_uuid, agent_uuid)
            or trace_id not in receipt["trace_ids"]
            or any(
                identity.get(k) != receipt[k]
                for k in ("receipt_uuid", "task_uuid", "job_uuid", "dataset_uuid")
            )
        ):
            continue
        try:
            definitions = snapshot_definitions(snap)
        except (Validation, TypeError, KeyError, ValueError):
            definitions = {}
        stats = canonical_task_stats(task.stats) if task.status == "succeeded" else None
        checks = []
        for uuid in definitions or snap["job"].get("diagnoser_uuids", []):
            definition = definitions.get(uuid)
            check = {
                "diagnoser_uuid": uuid,
                "name": definition["name"] if definition else None,
                "outcome": "skipped"
                if _all_skipped(stats, definition, len(receipt["trace_ids"]))
                else "unknown",
                "record_uuid": None,
            }
            checks.append(check)
            checks_by_identity[(job.uuid, task.uuid, task.attempt, uuid)] = check
        items[task.uuid] = {"status": task.status, "checks": checks}

    try:
        evidence = records.trace_history_records(
            checks_by_identity, trace_id=trace_id, space_uuid=space_uuid
        )
    except SignozQueryError as exc:
        raise ExternalUnavailable("Diagnosis record history unavailable") from exc
    for identity, record in evidence.items():
        try:
            detail = record_detail(record)
        except (ValueError, TypeError, KeyError):
            continue
        checks_by_identity[identity].update(outcome=detail.verdict.value, record_uuid=detail.uuid)
    return items
