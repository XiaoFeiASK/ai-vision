from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("core", "0045_trace_deletion_legacy_session"),
    ]

    operations = [
        migrations.AddField(
            model_name="spaceobservationcredential",
            name="upstream_api_key_id",
            field=models.CharField(blank=True, max_length=256, null=True),
        ),
    ]
