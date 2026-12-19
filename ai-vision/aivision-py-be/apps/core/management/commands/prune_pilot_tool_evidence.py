from django.core.management.base import BaseCommand, CommandError

from apps.core.services.pilot_evidence import prune_expired_tool_evidence


class Command(BaseCommand):
    help = "Delete expired Pilot tool correlation evidence in bounded batches."

    def add_arguments(self, parser):
        parser.add_argument("--batch-size", type=int, default=1000)
        parser.add_argument("--max-batches", type=int, default=10)

    def handle(self, *args, **options):
        batch_size = options["batch_size"]
        max_batches = options["max_batches"]
        if not 1 <= batch_size <= 10000:
            raise CommandError("--batch-size must be between 1 and 10000")
        if not 1 <= max_batches <= 1000:
            raise CommandError("--max-batches must be between 1 and 1000")
        deleted = prune_expired_tool_evidence(
            batch_size=batch_size, max_batches=max_batches
        )
        self.stdout.write(f"Deleted {deleted} expired Pilot tool evidence rows.")
