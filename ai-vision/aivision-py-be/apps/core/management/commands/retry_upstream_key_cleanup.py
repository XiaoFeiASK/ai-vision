"""Retry unconfirmed upstream observation key revocations."""

from django.core.management.base import BaseCommand

from apps.core.services.credential_service import (
    retry_pending_upstream_key_cleanups,
)


class Command(BaseCommand):
    help = "Retry old observation API key revocations that could not be confirmed."

    def add_arguments(self, parser):
        parser.add_argument("--limit", type=int, default=100)

    def handle(self, *args, **options):
        summary = retry_pending_upstream_key_cleanups(limit=options["limit"])
        self.stdout.write(
            "upstream key cleanup: "
            f"attempted={summary['attempted']} "
            f"resolved={summary['resolved']} "
            f"pending={summary['pending']}"
        )
