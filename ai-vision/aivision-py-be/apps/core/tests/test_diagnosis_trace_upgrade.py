"""Upgrade retained selections on a disposable seekdb/OceanBase, including old writers."""

import os
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from unittest import skipUnless
from unittest.mock import patch
from uuid import uuid4

from django.core.management import call_command
from django.db import connection, connections
from django.db.migrations.executor import MigrationExecutor
from django.test import TransactionTestCase
from django.utils import timezone
from rest_framework.test import APIClient

from apps.core.models import (
    AgentTypeConfig,
    DiagnosisQuickRunRequest,
    DiagnosisRunTrace,
    Space,
)
from apps.core.services import diagnosis_trace_index as index
from apps.core.services.diagnosis_quick_input import QuickRunError
from apps.core.tests.helpers import (
    create_local_user,
    create_test_agent,
    create_test_space_member,
)


@skipUnless(
    os.environ.get("AIVISION_QUICK_TEST_DB_BACKEND") in {"oceanbase", "seekdb"},
    "requires an isolated OceanBase/seekdb fixture",
)
class TraceUpgradeTests(TransactionTestCase):
    def setUp(self):
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        before = [("core", "0038_project_onboarding_credentials")]
        executor.migrate(before)
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(latest))
        old_apps = executor.loader.project_state(before).apps
        self.old_writer = old_apps.get_model("core", "DiagnosisQuickRunRequest")
        self.user = create_local_user("upgrade-owner")
        self.space = Space.objects.create(name="upgrade", type=1, creator=self.user)
        create_test_space_member(space=self.space, user=self.user, role=1)
        kind = AgentTypeConfig.objects.create(
            agent_name="upgrade", agent_product="Codex"
        )
        self.agent = create_test_agent(
            space=self.space,
            agent_type=kind,
            agent_product="Codex",
            name="upgrade",
            status=2,
        )
        self.client = APIClient()
        self.client.force_authenticate(user=self.user)
        self.scheduled_at = timezone.now()
        self.retained = set()
        self.schedule_reads = []
        self.gateway = self.enterContext(
            patch(
                "apps.core.services.diagnosis_quick_run.remote", side_effect=self.remote
            )
        )

    def legacy_receipt(self, *, accepted=True, retained=True, user=None):
        receipt = self.old_writer.objects.create(
            space_id=self.space.pk,
            user_id=(user or self.user).pk,
            agent_id=self.agent.pk,
            request_id=str(uuid4()),
            canonical_input={"trace_ids": ["trace", "sibling"]},
            provisioning_step="accepted" if accepted else "prepared",
            resolved_plan={
                "dataset_spec": {
                    "space_filter": str(self.space.uuid),
                    "username": self.agent.observation_subject_binding.subject_id,
                }
            },
        )
        if retained:
            self.retained.add(receipt.task_uuid)
        return receipt

    def remote(self, method, path, *, json):
        self.assertEqual(method, "POST")
        if path == "runs/task-schedules":
            tasks = json["task_uuids"]
            self.assertLessEqual(len(tasks), index.BATCH_SIZE)
            self.schedule_reads.append(tasks)
            return {
                t: self.scheduled_at.isoformat() for t in tasks if t in self.retained
            }
        self.assertEqual(path, "runs/trace-history")
        return {
            r["task_uuid"]: {"status": "succeeded", "checks": []}
            for r in json["receipts"]
        }

    def read(self, **params):
        return self.client.get(
            f"/api/v1/spaces/{self.space.uuid}/diagnose/runs/trace-history",
            {"trace_id": "trace", "agent_uuid": self.agent.uuid, "limit": "1"} | params,
        )

    def test_migrate_and_serve_recovers_retained_and_rolling_writes(self):
        retained = self.legacy_receipt()
        prepared = self.legacy_receipt(accepted=False)
        other_owner = create_local_user("other-owner")
        foreign = self.legacy_receipt(user=other_owner)
        # Exact default startup migration, with no AgentLens available at startup.
        call_command("migrate", interactive=False, verbosity=0)
        self.client.force_authenticate(user=other_owner)
        self.assertIn(self.read().status_code, (403, 404))
        self.client.force_authenticate(user=self.user)
        self.gateway.assert_not_called()
        self.assertEqual(
            DiagnosisRunTrace.objects.filter(
                receipt_id=retained.pk, scheduled_at=None
            ).count(),
            2,
        )
        self.assertEqual(
            self.read().data["data"]["items"][0]["task_uuid"], retained.task_uuid
        )
        self.assertEqual(self.schedule_reads, [[retained.task_uuid]])

        late = self.legacy_receipt()
        expired = self.legacy_receipt(retained=False)
        self.assertFalse(DiagnosisRunTrace.objects.filter(receipt_id=late.pk).exists())
        self.old_writer.objects.filter(pk=prepared.pk).update(
            provisioning_step="accepted"
        )
        self.gateway.side_effect = QuickRunError(
            "QUICK_UPSTREAM_UNAVAILABLE", 503, True
        )
        self.assertEqual(self.read().status_code, 503)
        self.assertIsNone(
            DiagnosisQuickRunRequest.objects.get(pk=late.pk).trace_indexed_at
        )
        self.gateway.side_effect = self.remote
        with patch.object(index, "BATCH_SIZE", 1):
            for _ in range(2):
                incomplete = self.read()
                self.assertEqual(incomplete.status_code, 503)
                self.assertEqual(
                    incomplete.data["data"],
                    {"error_key": "QUICK_HISTORY_INDEXING", "retryable": True},
                )
            first = self.read().data["data"]
        tasks = [first["items"][0]["task_uuid"]]
        cursor = first["next_cursor"]
        for _ in range(2):
            self.assertIsNotNone(cursor)
            page = self.read(before=cursor).data["data"]
            tasks.extend(row["task_uuid"] for row in page["items"])
            cursor = page["next_cursor"]
        self.assertIsNone(cursor)
        self.assertEqual(
            tasks, [late.task_uuid, prepared.task_uuid, retained.task_uuid]
        )
        self.assertFalse(
            DiagnosisRunTrace.objects.filter(receipt_id=expired.pk).exists()
        )
        self.assertIsNone(
            DiagnosisQuickRunRequest.objects.get(pk=foreign.pk).trace_indexed_at
        )
        self.assertEqual(
            self.schedule_reads,
            [[r.task_uuid] for r in [retained, prepared, late, expired]],
        )
        # If an old writer accepts another run during the schedule RPC, even a
        # short batch must not publish a partially indexed continuation page.
        new = self.legacy_receipt()

        def rolling_write(method, path, **kwargs):
            result = self.remote(method, path, **kwargs)
            self.assertEqual(kwargs["json"]["task_uuids"], [new.task_uuid])
            self.legacy_receipt()
            return result

        self.gateway.side_effect = rolling_write
        cursor = first["next_cursor"]
        self.assertEqual(
            self.read(before=cursor).data["message"], "QUICK_HISTORY_INDEXING"
        )
        self.gateway.side_effect = self.remote
        older = self.read(before=cursor).data["data"]
        self.assertEqual([r["task_uuid"] for r in older["items"]], [prepared.task_uuid])

        # The optional operator command can discover missing memberships too.
        final = self.legacy_receipt()
        call_command("backfill_diagnosis_run_schedules")
        reads = len(self.schedule_reads)
        call_command("backfill_diagnosis_run_schedules")
        self.assertEqual(len(self.schedule_reads), reads)
        self.assertEqual(
            self.read().data["data"]["items"][0]["task_uuid"], final.task_uuid
        )

    def test_two_simultaneous_repairs_publish_one_complete_selection(self):
        retained = self.legacy_receipt()
        call_command("migrate", interactive=False, verbosity=0)
        both_at_gateway = Barrier(2)

        def recover():
            def remote(*args, **kwargs):
                both_at_gateway.wait(timeout=10)
                return self.remote(*args, **kwargs)

            try:
                return index.repair_batch(index.pending_receipts(), remote)
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(recover) for _ in range(2)]
            for future in futures:
                future.result(timeout=30)
        self.assertFalse(index.pending_receipts().exists())
        self.assertEqual(
            DiagnosisRunTrace.objects.filter(
                receipt_id=retained.pk, scheduled_at=self.scheduled_at
            ).count(),
            2,
        )
        self.assertEqual(
            self.read().data["data"]["items"][0]["task_uuid"], retained.task_uuid
        )
