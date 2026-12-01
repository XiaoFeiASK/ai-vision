"""Recover accepted explicit selections from rolling upgrades in bounded batches."""

from datetime import datetime

from django.db import transaction
from django.utils import timezone

from apps.core.models import DiagnosisQuickRunRequest, DiagnosisRunTrace

from .diagnosis_quick_input import QuickRunError

BATCH_SIZE = 100  # AgentLens task-schedules API limit


def parse_task_schedule(value):
    try:
        scheduled_at = datetime.fromisoformat(value)
        if timezone.is_aware(scheduled_at):
            return scheduled_at
    except (ValueError, TypeError):
        pass
    raise QuickRunError("QUICK_UPSTREAM_UNAVAILABLE", 503, True)


def pending_receipts(**scope):
    return DiagnosisQuickRunRequest.objects.filter(
        trace_indexed_at__isnull=True,
        provisioning_step="accepted",
        gmt_deleted__isnull=True,
        **scope,
    )


def index_locked_receipts(receipts, schedules):
    """Caller holds the receipt locks. Publish complete selections and marker together."""
    ids = [r.pk for r in receipts]
    DiagnosisRunTrace.objects.filter(receipt_id__in=ids).delete()
    DiagnosisRunTrace.objects.bulk_create(
        [
            DiagnosisRunTrace(
                receipt_id=r.pk,
                scope_trace_key=DiagnosisRunTrace.key(
                    r.space_id, r.user_id, r.agent_id, trace
                ),
                submitted_at=r.gmt_create,
                scheduled_at=schedules[r.task_uuid],
            )
            for r in receipts
            if r.task_uuid in schedules
            for trace in r.canonical_input["trace_ids"]
        ],
        batch_size=250,
    )
    DiagnosisQuickRunRequest.objects.filter(pk__in=ids).update(
        trace_indexed_at=timezone.now()
    )


def repair_batch(pending, remote):
    """Complete at most one batch. An absent Task in a successful lookup has expired."""
    batch = dict(
        pending.order_by("space_id", "user_id", "agent_id", "pk").values_list(
            "pk", "task_uuid"
        )[:BATCH_SIZE]
    )
    if not batch:
        return 0, 0
    # No database locks across HTTP. Failures leave every receipt eligible for retry.
    schedules = remote(
        "POST", "runs/task-schedules", json={"task_uuids": list(batch.values())}
    )
    if not isinstance(schedules, dict) or not schedules.keys() <= set(batch.values()):
        raise QuickRunError("QUICK_UPSTREAM_UNAVAILABLE", 503, True)
    schedules = {uuid: parse_task_schedule(at) for uuid, at in schedules.items()}
    with transaction.atomic():
        receipts = list(
            pending.filter(pk__in=batch)
            .order_by("pk")
            .select_for_update()
            .only(
                "pk",
                "task_uuid",
                "gmt_create",
                "canonical_input",
                "space_id",
                "user_id",
                "agent_id",
            )
        )
        index_locked_receipts(receipts, schedules)
    return len(batch), sum(r.task_uuid not in schedules for r in receipts)
