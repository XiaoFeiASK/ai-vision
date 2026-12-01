"""Eagerly warm the same resumable index used by ordinary history reads."""

from django.core.management.base import BaseCommand

from apps.core.services import diagnosis_quick_run as quick
from apps.core.services.diagnosis_trace_index import pending_receipts, repair_batch


class Command(BaseCommand):
    help = "Recover accepted diagnosis trace memberships and Task schedules in batches of 100."

    def handle(self, **options):
        pending = pending_receipts()
        checked = missing = 0
        while True:
            count, expired = repair_batch(pending, quick.remote)
            if not count:
                break
            checked += count
            missing += expired
        self.stdout.write(f"Checked {checked} accepted runs. Missing Tasks: {missing}.")
