from datetime import datetime

from django.test import TestCase, override_settings
from rest_framework.test import APIClient

from apps.core.models import Space, SpaceOperationLog, User
from apps.core.tests.helpers import create_test_space_member


@override_settings(TIME_ZONE="Asia/Shanghai")
class OperationLogTimeTests(TestCase):
    def test_equivalent_ranges_across_midnight_preserve_ids_and_timestamps(self):
        email = "admin@example.com"
        admin = User.objects.create(name="Admin", email=email, normalized_email=email)
        space = Space.objects.create(name="Team", type=2, scope=1, creator=admin, owner=admin)
        create_test_space_member(space=space, user=admin, role=1)
        client = APIClient()
        client.force_authenticate(user=admin)
        ids = []
        for instant in ("15:49:00", "15:59:59", "16:00:01"):
            log = space.operation_logs.create(
                operator=admin,
                category=SpaceOperationLog.CATEGORY_MEMBER_CHANGE,
                action="change_role",
            )
            space.operation_logs.filter(pk=log.pk).update(
                gmt_create=datetime.fromisoformat(f"2026-12-28T{instant}+00:00")
            )
            ids.append(log.pk)

        for start, end in (
            ("2026-12-28T15:50:00Z", "2026-12-28T16:10:00Z"),
            ("2026-12-28T23:50:00+08:00", "2026-12-29T00:10:00+08:00"),
        ):
            with self.subTest(start=start):
                response = client.get(
                    f"/api/v1/spaces/{space.uuid}/operation-logs",
                    {"from": start, "to": end},
                )
                items = response.json()["data"]["items"]
                self.assertEqual([row["id"] for row in items], [ids[2], ids[1]])
                self.assertEqual(items[0]["time"], "2026-12-29 00:00:01")
                self.assertEqual(items[0]["time_iso"], "2026-12-29T00:00:01+08:00")
                self.assertEqual(items[1]["time_iso"], "2026-12-28T23:59:59+08:00")
