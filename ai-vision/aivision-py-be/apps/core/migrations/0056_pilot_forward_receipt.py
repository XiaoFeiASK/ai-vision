from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        (
            "core",
            "0055_merge_0053_merge_pilot_and_telemetry_import_0054_space_archive_attempt",
        )
    ]

    operations = [
        migrations.CreateModel(
            name="PilotForwardReceipt",
            fields=[
                (
                    "record_uid",
                    models.CharField(max_length=64, primary_key=True, serialize=False),
                ),
                (
                    "state",
                    models.CharField(
                        choices=[("inflight", "In flight"), ("settled", "Settled")],
                        default="inflight",
                        max_length=16,
                    ),
                ),
                ("owner", models.CharField(blank=True, max_length=64, null=True)),
                ("expires_at", models.DateTimeField(db_index=True)),
            ],
            options={"db_table": "aivision_pilot_forward_receipt"},
        )
    ]
