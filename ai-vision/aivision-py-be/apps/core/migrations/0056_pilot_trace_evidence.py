from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("core", "0055_merge_0053_merge_pilot_and_telemetry_import_0054_space_archive_attempt"),
    ]

    operations = [
        migrations.AddField(
            model_name="pilottoolevidence",
            name="trace_key",
            field=models.CharField(db_index=True, max_length=64, null=True),
        ),
        migrations.AlterField(
            model_name="pilottoolevidence",
            name="expires_at",
            field=models.DateTimeField(db_index=True, null=True),
        ),
        migrations.CreateModel(
            name="DeletedPilotTrace",
            fields=[
                ("trace_key", models.CharField(max_length=64, primary_key=True, serialize=False)),
            ],
            options={"db_table": "aivision_deleted_pilot_trace"},
        ),
    ]
