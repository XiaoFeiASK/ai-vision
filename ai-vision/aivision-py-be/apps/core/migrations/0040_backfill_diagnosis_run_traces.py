import hashlib

from django.db import migrations


def backfill(apps, schema_editor):
    alias = schema_editor.connection.alias
    receipts = apps.get_model("core", "DiagnosisQuickRunRequest").objects.using(alias)
    membership = apps.get_model("core", "DiagnosisRunTrace")
    last = 0
    while batch := list(
        receipts.filter(pk__gt=last)
        .order_by("pk")
        .values_list(
            "pk", "space_id", "user_id", "agent_id", "gmt_create", "canonical_input"
        )[:250]
    ):
        rows = [
            membership(
                receipt_id=pk,
                submitted_at=submitted_at,
                scope_trace_key=hashlib.sha256(
                    f"{space}:{user}:{agent}:{trace}".encode()
                ).hexdigest(),
            )
            for pk, space, user, agent, submitted_at, selection in batch
            for trace in selection["trace_ids"]
        ]
        membership.objects.using(alias).bulk_create(
            rows, batch_size=250, ignore_conflicts=True
        )
        last = batch[-1][0]


class Migration(migrations.Migration):
    atomic = False
    dependencies = [("core", "0039_diagnosis_run_trace")]
    operations = [migrations.RunPython(backfill, migrations.RunPython.noop)]
