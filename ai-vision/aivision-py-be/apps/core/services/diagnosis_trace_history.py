"""Page exact, owned selection receipts before reading execution evidence."""

import re
from datetime import datetime

from django.core import signing
from django.db.models import F, Q

from apps.core.models import DiagnosisRunTrace
from apps.core.permissions.constants import DIAGNOSIS_READ

from . import diagnosis_quick_run as quick
from . import diagnosis_trace_index as index
from .diagnosis_quick_input import QuickRunError


def trace_history(user, space_id, params):
    trace_id = params.get("trace_id", "")
    limit = params.get("limit", "5")
    if (
        not re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", trace_id)
        or not re.fullmatch(r"[1-9][0-9]?", limit)
        or int(limit) > 20
    ):
        raise QuickRunError("QUICK_INPUT_INVALID")
    limit = int(limit)
    ctx, agent = quick.authorize(user, space_id, params.get("agent_uuid", ""))
    if DIAGNOSIS_READ not in ctx.permissions:
        raise QuickRunError("QUICK_PERMISSION_DENIED", 403)

    key = DiagnosisRunTrace.key(ctx.space.pk, user.pk, agent.pk, trace_id)
    rows = DiagnosisRunTrace.objects.select_related("receipt").filter(
        scope_trace_key=key,
        receipt__space=ctx.space,
        receipt__user=user,
        receipt__agent=agent,
        receipt__gmt_deleted__isnull=True,
        receipt__provisioning_step="accepted",
        scheduled_at__isnull=False,
    )
    if "before" in params:
        try:
            timestamp, pk = signing.loads(params["before"], salt="task-schedule:" + key)
            before = datetime.fromisoformat(timestamp)
        except (signing.BadSignature, ValueError, TypeError):
            raise QuickRunError("QUICK_INPUT_INVALID") from None
        rows = rows.filter(
            Q(scheduled_at__lt=before) | Q(scheduled_at=before, receipt_id__lt=pk)
        )
    pending = index.pending_receipts(space=ctx.space, user=user, agent=agent)
    checked, _ = index.repair_batch(pending, quick.remote)
    if checked and pending.exists():
        # A pending Task may sort before this page, even when following a cursor.
        raise QuickRunError("QUICK_HISTORY_INDEXING", 503, True)
    page = list(
        rows.annotate(dataset_spec=F("receipt__resolved_plan__dataset_spec"))
        .order_by("-scheduled_at", "-receipt_id")
        .only(
            "scheduled_at",
            "receipt__uuid",
            "receipt__job_uuid",
            "receipt__task_uuid",
            "receipt__dataset_uuid",
            "receipt__canonical_input",
        )[: limit + 1]
    )
    next_cursor = None
    if len(page) > limit:
        page.pop()
        last = page[-1]
        next_cursor = signing.dumps(
            [last.scheduled_at.isoformat(), last.receipt_id],
            salt="task-schedule:" + key,
        )
    receipts = []
    schedules = {}
    for row in page:
        receipt = row.receipt
        ids = receipt.canonical_input.get("trace_ids")
        spec = row.dataset_spec
        if (
            not isinstance(ids, list)
            or trace_id not in ids
            or not isinstance(spec, dict)
            or spec.get("space_filter") != str(ctx.space.uuid)
            or spec.get("username") != agent.observation_subject_binding.subject_id
        ):
            continue
        schedules[receipt.task_uuid] = row.scheduled_at
        receipts.append(
            {
                "receipt_uuid": receipt.uuid,
                "job_uuid": receipt.job_uuid,
                "task_uuid": receipt.task_uuid,
                "dataset_uuid": receipt.dataset_uuid,
                "trace_ids": ids,
                "dataset_spec": spec,
            }
        )
    items = []
    if receipts:
        summaries = quick.remote(
            "POST",
            "runs/trace-history",
            json={
                "space_uuid": str(ctx.space.uuid),
                "agent_uuid": str(agent.uuid),
                "trace_id": trace_id,
                "receipts": receipts,
            },
        )
        for receipt in receipts:
            result = summaries.get(receipt["task_uuid"])
            if result is not None:
                items.append(
                    {
                        "task_uuid": receipt["task_uuid"],
                        "job_uuid": receipt["job_uuid"],
                        "scheduled_at": schedules[receipt["task_uuid"]],
                        "status": result["status"],
                        "checks": result["checks"],
                    }
                )
    return {"items": items, "next_cursor": next_cursor}
