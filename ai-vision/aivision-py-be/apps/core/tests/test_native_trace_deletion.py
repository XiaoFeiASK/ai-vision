import base64
from contextlib import contextmanager
from io import StringIO
from unittest.mock import patch

from django.core.management import call_command
from django.db import InterfaceError, OperationalError, transaction
from django.test import override_settings
from django.utils import timezone
from rest_framework.test import APIClient

from apps.core.models import (
    AgentTypeConfig,
    DiagnosisQuickRunRequest,
    DiagnosisRunTrace,
    NativeTraceWriter,
    Session,
    Space,
    SpaceKey,
    TraceDeletionCommand,
)
from apps.core.models.observation import DeletedPilotTrace, PilotToolEvidence
from apps.core.services import diagnosis_trace_index
from apps.core.services.diagnosis_quick_input import QuickRunError
from apps.core.services.pilot_evidence import _trace_key
from apps.core.services.trace_deletion import (
    TraceDeletionError,
    drive_native_trace_deletion,
    fence_native_trace_writes,
    native_trace_writer,
    recover_native_trace_deletions,
)
from apps.core.tests.helpers import (
    SpaceKeyTestCase,
    create_local_user,
    create_test_agent,
    create_test_space_member,
)


@override_settings(AIVISION_NATIVE_TRACE_DELETE_ENABLED=True)
class NativeTraceDeletionTests(SpaceKeyTestCase):
    url = "/api/public/traces"
    trace_id = "a123456789abcdefa123456789abcdef"

    def setUp(self):
        super().setUp()
        user = create_local_user("native-trace-delete")
        self.space = Space.objects.create(name="delete", type=2, scope=1, creator=user)
        self.agent_type = AgentTypeConfig.objects.create(
            agent_name="native-delete-test",
            agent_product="langfuse",
            category="FRAMEWORK",
            setup_mode="LANGFUSE",
        )
        self.agent = self.make_agent("authorized")
        self.raw_key, prefix, digest = SpaceKey.generate_key()
        self.key = SpaceKey.objects.create(
            space=self.space, key_prefix=prefix, key_hash=digest
        )
        self.client = APIClient()

    def make_agent(self, name):
        return create_test_agent(
            space=self.space,
            agent_type=self.agent_type,
            agent_product="langfuse",
            name=name,
            status=1,
        )

    def authenticate(self, agent):
        value = base64.b64encode(f"{agent.uuid}:{self.raw_key}".encode()).decode()
        self.client.credentials(HTTP_AUTHORIZATION=f"Basic {value}")

    def grant(self):
        SpaceKey.objects.filter(pk=self.key.pk).update(
            trace_delete_agent_uuids=[self.agent.uuid]
        )
        self.authenticate(self.agent)

    def owned_receipt(self, request_id):
        return DiagnosisQuickRunRequest(
            space=self.space,
            user=self.space.creator,
            agent=self.agent,
            request_id=request_id,
            canonical_input={"trace_ids": [self.trace_id]},
            resolved_plan={
                "native_trace_sources": [
                    {
                        "trace_id": self.trace_id,
                        "source_id": "source-1",
                        "org_id": "storage-test-org",
                        "space_id": self.space.uuid,
                        "agent_id": self.agent.uuid,
                    }
                ],
            },
        )

    def test_native_delete_is_disabled_for_key_by_default(self):
        self.authenticate(self.agent)
        response = self.client.delete(
            self.url, {"traceIds": [self.trace_id]}, format="json"
        )
        self.assertEqual(response.status_code, 403, response.content)

    def test_grant_cannot_be_used_with_another_agent(self):
        self.grant()
        self.authenticate(self.make_agent("other"))
        response = self.client.delete(
            self.url, {"traceIds": [self.trace_id]}, format="json"
        )
        self.assertEqual(response.status_code, 403, response.content)

    def test_disabled_key_is_checked_live(self):
        self.grant()
        SpaceKey.objects.filter(pk=self.key.pk).update(enabled=False)
        response = self.client.delete(
            self.url, {"traceIds": [self.trace_id]}, format="json"
        )
        self.assertEqual(response.status_code, 401, response.content)

    def test_backfill_repairs_other_agents_when_the_first_agent_is_busy(self):
        other = self.make_agent("other")
        receipts = [
            DiagnosisQuickRunRequest.objects.create(
                space=self.space,
                user=self.space.creator,
                agent=agent,
                request_id=f"repair-{attempt}",
                provisioning_step="accepted",
                canonical_input={"trace_ids": [self.trace_id]},
                resolved_plan={},
            )
            for attempt, agent in enumerate((self.agent, self.agent, other))
        ]

        @contextmanager
        def admit(*, space_uuid, agent_uuid):
            self.assertEqual(space_uuid, self.space.uuid)
            if agent_uuid == self.agent.uuid:
                raise TraceDeletionError("source_busy", 409)
            self.assertEqual(agent_uuid, other.uuid)
            yield

        remote = "apps.core.services.diagnosis_quick_run.remote"
        output = StringIO()
        with (
            patch.object(diagnosis_trace_index, "native_trace_writer", admit),
            patch.object(diagnosis_trace_index, "BATCH_SIZE", 1),
            patch(
                remote, return_value={receipts[2].task_uuid: timezone.now().isoformat()}
            ) as rpc,
        ):
            with self.assertRaises(QuickRunError) as busy:
                diagnosis_trace_index.repair_batch(
                    diagnosis_trace_index.pending_receipts(agent=self.agent), rpc
                )
            self.assertEqual(busy.exception.status, 409)
            call_command("backfill_diagnosis_run_schedules", stdout=output)

        rpc.assert_called_once_with(
            "POST", "runs/task-schedules", json={"task_uuids": [receipts[2].task_uuid]}
        )
        self.assertTrue(DiagnosisRunTrace.objects.filter(receipt=receipts[2]).exists())
        for receipt in receipts[:2]:
            receipt.refresh_from_db()
            self.assertIsNone(receipt.trace_indexed_at)
        self.assertIn("Skipped busy Agents: 1.", output.getvalue())

    def test_administrator_can_grant_and_revoke_on_an_existing_key(self):
        manager = self.space.creator
        create_test_space_member(space=self.space, user=manager, role=1)
        admin = APIClient()
        admin.force_authenticate(manager)
        endpoint = f"/api/v1/spaces/{self.space.uuid}/space-keys/{self.key.pk}"
        response = admin.put(
            endpoint, {"trace_delete_agent_uuids": [self.agent.uuid]}, format="json"
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.key.refresh_from_db()
        self.assertTrue(self.key.can_delete_native_trace(self.agent.uuid))
        invalid = admin.put(
            endpoint,
            {"trace_delete_agent_uuids": ["not-in-this-space"], "enabled": False},
            format="json",
        )
        self.assertEqual(invalid.status_code, 400, invalid.content)
        self.key.refresh_from_db()
        self.assertTrue(self.key.enabled)
        self.assertTrue(self.key.can_delete_native_trace(self.agent.uuid))
        revoked = admin.put(endpoint, {"trace_delete_agent_uuids": []}, format="json")
        self.assertEqual(revoked.status_code, 200, revoked.content)
        self.authenticate(self.agent)
        response = self.client.delete(
            self.url, {"traceIds": [self.trace_id]}, format="json"
        )
        self.assertEqual(response.status_code, 403, response.content)

    def test_invalid_batches_and_scope_overrides_are_refused_before_mutation(self):
        self.grant()
        for url, body in (
            (f"{self.url}?agent_uuid={self.agent.uuid}", {"traceIds": [self.trace_id]}),
            (self.url, {"traceIds": [self.trace_id], "sessionId": "other"}),
            (self.url, {"traceIds": [self.trace_id, "0" * 32]}),
            (self.url, {"traceIds": [self.trace_id] * 1001}),
            (self.url, {"traceIds": []}),
        ):
            with self.subTest(url=url, count=len(body["traceIds"])):
                response = self.client.delete(url, body, format="json")
                self.assertEqual(response.status_code, 400, response.content)

    def test_only_native_basic_is_accepted(self):
        self.client.credentials(HTTP_AUTHORIZATION=f"Bearer {self.raw_key}")
        response = self.client.delete(
            self.url, {"traceIds": [self.trace_id]}, format="json"
        )
        self.assertEqual(response.status_code, 401, response.content)

    def test_body_limit_precedes_json_parsing(self):
        self.grant()
        response = self.client.delete(
            self.url,
            b" " * (64 * 1024 + 1),
            content_type="application/json",
        )
        self.assertEqual(response.status_code, 413, response.content)

    def test_forwards_canonical_ids_and_original_volume(self):
        self.grant()
        with patch(
            "apps.core.views.langfuse_public.submit_native_trace_deletion"
        ) as submit:
            submit.return_value = "c7f0d4e02e8e457e95ca467ed873ae15"
            response = self.client.delete(
                self.url,
                {"traceIds": [self.trace_id.upper(), self.trace_id]},
                format="json",
            )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json(), {"message": "Trace deletion accepted"})
        self.assertEqual(response["X-Request-ID"], submit.return_value)
        call = submit.call_args.kwargs
        self.assertEqual(call["space"].pk, self.space.pk)
        self.assertEqual(call["agent"].pk, self.agent.pk)
        self.assertEqual(call["key"].pk, self.key.pk)
        self.assertEqual(call["trace_ids"], [self.trace_id])
        self.assertEqual(call["submitted_count"], 2)

    @override_settings(
        SIGNOZ_INTERNAL_URL="http://storage.test",
        AIVISION_INGEST_ORG_ID="storage-test-org",
        SIGNOZ_TRACE_DELETION_KEY="test-only-storage-key",
        AGENTLENS_BASE_URL="http://diagnosis.test",
        AGENTLENS_TOKEN="test-only-diagnosis-key",
    )
    def test_restarts_after_lost_commit_response_and_redacts_cross_user_receipt(self):
        self.grant()
        trace_key = _trace_key(
            (str(self.space.uuid), str(self.agent.uuid)), bytes.fromhex(self.trace_id)
        )
        PilotToolEvidence.objects.create(
            pk="a" * 64, trace_key=trace_key, value="blocked", observed_ns=1
        )
        reader = create_local_user("other-diagnosis-user")
        owned_session = Session.objects.create(
            agent=self.agent, trace_id=self.trace_id, error_message="owned evidence"
        )
        other_session = Session.objects.create(
            agent=self.make_agent("legacy-other"),
            trace_id=self.trace_id,
            error_message="unrelated evidence",
        )
        receipt = DiagnosisQuickRunRequest.objects.create(
            space=self.space,
            user=reader,
            agent=self.agent,
            request_id="request-1",
            canonical_input={"trace_ids": [self.trace_id]},
            input_digest="original",
            resolved_plan={
                "dataset_spec": {},
                "native_trace_sources": [
                    {
                        "trace_id": self.trace_id,
                        "source_id": "source-1",
                        "org_id": "storage-test-org",
                        "space_id": self.space.uuid,
                        "agent_id": self.agent.uuid,
                    }
                ],
            },
            plan_digest="plan",
        )
        sources = [{"trace_id": self.trace_id, "source_id": "source-1"}]
        storage_sources = [
            {
                **sources[0],
                "agent_id": self.agent.uuid,
                "space_id": self.space.uuid,
                "org_id": "storage-test-org",
            }
        ]
        actions = []
        request_ids = set()
        dropped = False

        def exchange(url, headers, payload):
            nonlocal dropped
            path = url.split(".test", 1)[1]
            actions.append(path)
            request_ids.add(payload["request_id"])
            self.assertEqual(payload["space_id"], self.space.uuid)
            self.assertEqual(payload["agent_id"], self.agent.uuid)
            if path.endswith("/begin"):
                self.assertEqual(
                    headers, {"X-AIVision-Trace-Deletion-Key": "test-only-storage-key"}
                )
                return {"phase": "prepared", "sources": storage_sources}
            if path.endswith("/state"):
                return {
                    "phase": "committed" if dropped else "prepared",
                    "sources": storage_sources,
                }
            if path.endswith("/commit"):
                if not dropped:
                    dropped = True
                    raise TraceDeletionError("deletion_unavailable")
                return {"phase": "committed", "sources": storage_sources}
            if path.endswith("/finish"):
                return {"phase": "complete"}
            if path.endswith("/prepare") and dropped:
                raise TraceDeletionError("trace_not_deletable", 409)
            self.assertEqual(headers, {"x-antmonitor-token": "test-only-diagnosis-key"})
            self.assertEqual(payload["sources"], sources)
            if path.endswith(("/validate-receipts", "/withdraw-receipts")):
                self.assertEqual(
                    payload["quick_run_receipts"],
                    [
                        {
                            "receipt_uuid": receipt.uuid,
                            "dataset_uuid": receipt.dataset_uuid,
                            "job_uuid": receipt.job_uuid,
                            "task_uuid": receipt.task_uuid,
                            "agent_uuid": self.agent.uuid,
                        }
                    ],
                )
            else:
                self.assertNotIn("quick_run_receipts", payload)
            return {"status": "ok"}

        with patch("apps.core.services.trace_deletion._post", side_effect=exchange):
            response = self.client.delete(
                self.url, {"traceIds": [self.trace_id]}, format="json"
            )
            self.assertEqual(response.status_code, 503, response.content)
            command = TraceDeletionCommand.objects.get()
            self.assertEqual(command.phase, "prepared")
            self.assertEqual(response["X-Request-ID"], command.request_id.hex)
            self.assertTrue(PilotToolEvidence.objects.filter(trace_key=trace_key).exists())
            self.assertFalse(DeletedPilotTrace.objects.filter(pk=trace_key).exists())
            drive_native_trace_deletion(command.pk)
        self.assertFalse(PilotToolEvidence.objects.filter(trace_key=trace_key).exists())
        self.assertTrue(DeletedPilotTrace.objects.filter(pk=trace_key).exists())
        command.refresh_from_db()
        receipt.refresh_from_db()
        self.assertEqual(len(request_ids), 1)
        self.assertEqual(command.phase, "complete")
        self.assertEqual(command.trace_ids, [])
        self.assertEqual(receipt.provisioning_step, "source_deleted")
        self.assertEqual(receipt.canonical_input, {})
        self.assertEqual(receipt.resolved_plan, {})
        self.assertFalse(Session.objects.filter(pk=owned_session.pk).exists())
        self.assertTrue(Session.objects.filter(pk=other_session.pk).exists())
        self.assertEqual(actions.count("/v1/trace-deletions/commit"), 1)
        self.assertEqual(actions.count("/internal/trace-deletion/prepare"), 1)
        self.assertEqual(actions.count("/internal/trace-deletion/validate-receipts"), 1)
        self.assertEqual(actions.count("/internal/trace-deletion/withdraw-receipts"), 1)
        self.assertEqual(actions.count("/internal/trace-deletion/withdraw"), 1)

    @override_settings(
        SIGNOZ_INTERNAL_URL="http://storage.test",
        AIVISION_INGEST_ORG_ID="storage-test-org",
        SIGNOZ_TRACE_DELETION_KEY="test-only-storage-key",
        AGENTLENS_BASE_URL="http://diagnosis.test",
        AGENTLENS_TOKEN="test-only-diagnosis-key",
    )
    def test_mismatched_receipt_association_rejects_before_source_commit(self):
        self.grant()
        receipt = self.owned_receipt("mismatched-job")
        receipt.save()
        operations = []
        sources = [{"trace_id": self.trace_id, "source_id": "source-1"}]

        def exchange(url, headers, payload):
            action = url.rsplit("/", 1)[1]
            operations.append(action)
            if action in ("begin", "state"):
                return {"phase": "prepared", "sources": sources}
            if action == "validate-receipts":
                self.assertEqual(
                    payload["quick_run_receipts"][0]["job_uuid"], receipt.job_uuid
                )
                raise TraceDeletionError("trace_not_deletable", 409)
            if action == "cancel":
                return {"phase": "canceled"}
            return {"status": "ok"}

        with patch("apps.core.services.trace_deletion._post", side_effect=exchange):
            response = self.client.delete(
                self.url, {"traceIds": [self.trace_id]}, format="json"
            )
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(response.json(), {"code": "trace_not_deletable"})
        self.assertNotIn("commit", operations)
        self.assertEqual(operations[-2:], ["cancel", "release"])
        self.assertEqual(TraceDeletionCommand.objects.get().phase, "rejected")
        receipt.refresh_from_db()
        self.assertEqual(receipt.canonical_input, {"trace_ids": [self.trace_id]})

    @override_settings(
        SIGNOZ_INTERNAL_URL="http://storage.test",
        AIVISION_INGEST_ORG_ID="storage-test-org",
        SIGNOZ_TRACE_DELETION_KEY="test-only-storage-key",
        AGENTLENS_BASE_URL="http://diagnosis.test",
        AGENTLENS_TOKEN="test-only-diagnosis-key",
    )
    def test_post_commit_conflict_resumes_at_unconfirmed_withdrawal_batch(self):
        self.grant()
        receipts = DiagnosisQuickRunRequest.objects.bulk_create(
            [self.owned_receipt(f"receipt-{i}") for i in range(201)]
        )
        operations = []
        validated, withdrawn = [], []
        pending_tasks = True
        sources = [{"trace_id": self.trace_id, "source_id": "source-1"}]

        def exchange(url, headers, payload):
            nonlocal pending_tasks
            action = url.rsplit("/", 1)[1]
            operations.append(action)
            if action in ("begin", "state"):
                return {"phase": "prepared", "sources": sources}
            if action == "commit":
                return {"phase": "committed", "sources": sources}
            if action == "finish":
                return {"phase": "complete"}
            if action in ("validate-receipts", "withdraw-receipts"):
                batch = [item["receipt_uuid"] for item in payload["quick_run_receipts"]]
                self.assertLessEqual(len(batch), 200)
                if action == "validate-receipts":
                    validated.append(batch)
                else:
                    withdrawn.append(batch)
                    if len(withdrawn) == 2:
                        raise TraceDeletionError("trace_not_deletable", 409)
            if action == "withdraw" and pending_tasks:
                self.assertNotIn("quick_run_receipts", payload)
                pending_tasks = False
                return {"status": "pending"}
            return {"status": "ok"}

        with patch("apps.core.services.trace_deletion._post", side_effect=exchange):
            response = self.client.delete(
                self.url, {"traceIds": [self.trace_id]}, format="json"
            )
            command = TraceDeletionCommand.objects.get()
            self.assertEqual(response.status_code, 503, response.content)
            self.assertEqual(response.json(), {"code": "deletion_unavailable"})
            self.assertEqual(response["X-Request-ID"], command.request_id.hex)
            self.assertEqual(command.phase, "committed")
            self.assertNotIn("release", operations)
            self.assertNotIn("finish", operations)
            self.assertEqual(
                DiagnosisQuickRunRequest.objects.filter(
                    provisioning_step="source_deleted"
                ).count(),
                200,
            )
            self.assertEqual(drive_native_trace_deletion(command.pk).phase, "complete")

        ids = [receipt.uuid for receipt in receipts]
        self.assertEqual(validated, [ids[:200], ids[200:]])
        self.assertEqual(withdrawn, [ids[:200], ids[200:], ids[200:]])
        self.assertEqual(operations[-4:], ["withdraw", "withdraw", "release", "finish"])
        self.assertEqual(operations.count("commit"), 1)
        self.assertFalse(
            DiagnosisQuickRunRequest.objects.exclude(
                provisioning_step="source_deleted"
            ).exists()
        )

    @override_settings(
        SIGNOZ_INTERNAL_URL="http://storage.test",
        AIVISION_INGEST_ORG_ID="storage-test-org",
        SIGNOZ_TRACE_DELETION_KEY="test-only-storage-key",
        AGENTLENS_BASE_URL="http://diagnosis.test",
        AGENTLENS_TOKEN="test-only-diagnosis-key",
    )
    def test_database_error_after_dataset_withdrawal_preserves_request_id(self):
        self.grant()
        actions = []
        sources = [{"trace_id": self.trace_id, "source_id": "source-1"}]

        def exchange(url, headers, payload):
            action = url.rsplit("/", 1)[1]
            actions.append(action)
            if action in ("begin", "state"):
                return {"phase": "prepared", "sources": sources}
            if action == "commit":
                return {"phase": "committed", "sources": sources}
            if action == "finish":
                return {"phase": "complete"}
            return {"status": "ok"}

        for error_type in (OperationalError, InterfaceError):
            with self.subTest(error=error_type.__name__):
                actions.clear()
                receipt = self.owned_receipt(error_type.__name__)
                receipt.save()

                with patch(
                    "apps.core.services.trace_deletion._post", side_effect=exchange
                ):
                    with patch.object(
                        DiagnosisRunTrace.objects,
                        "filter",
                        side_effect=error_type("checkpoint unavailable"),
                    ):
                        response = self.client.delete(
                            self.url, {"traceIds": [self.trace_id]}, format="json"
                        )
                    command = TraceDeletionCommand.objects.latest("pk")
                    self.assertEqual(response.status_code, 503, response.content)
                    self.assertEqual(response.json(), {"code": "deletion_unavailable"})
                    self.assertEqual(response["X-Request-ID"], command.request_id.hex)
                    self.assertEqual(command.phase, "committed")
                    self.assertEqual(actions[-1], "withdraw-receipts")
                    receipt.refresh_from_db()
                    self.assertNotEqual(receipt.provisioning_step, "source_deleted")
                    self.assertEqual(
                        drive_native_trace_deletion(command.pk).phase, "complete"
                    )

                self.assertEqual(actions.count("commit"), 1)
                self.assertEqual(actions.count("withdraw-receipts"), 2)
                self.assertEqual(actions[-3:], ["withdraw", "release", "finish"])
                receipt.refresh_from_db()
                self.assertEqual(receipt.provisioning_step, "source_deleted")

    @override_settings(
        SIGNOZ_INTERNAL_URL="http://storage.test",
        AIVISION_INGEST_ORG_ID="storage-test-org",
        SIGNOZ_TRACE_DELETION_KEY="test-only-storage-key",
        AGENTLENS_BASE_URL="http://diagnosis.test",
        AGENTLENS_TOKEN="test-only-diagnosis-key",
    )
    def test_unverified_historical_receipt_rejects_before_native_commit(self):
        self.grant()
        history = DiagnosisQuickRunRequest.objects.create(
            space=self.space,
            user=self.space.creator,
            agent=self.make_agent("legacy-job-owner"),
            request_id="historical-quick-run",
            canonical_input={"trace_ids": [self.trace_id]},
            input_digest="historical",
            resolved_plan={"dataset_spec": {}},
            plan_digest="historical",
        )
        operations = []

        def exchange(url, headers, payload):
            operation = url.rsplit("/", 1)[1]
            operations.append(operation)
            if operation == "begin":
                return {
                    "phase": "prepared",
                    "sources": [{"trace_id": self.trace_id, "source_id": "source-1"}],
                }
            if operation == "state":
                return {"phase": "prepared"}
            if operation == "cancel":
                return {"phase": "canceled"}
            return {}

        with patch("apps.core.services.trace_deletion._post", side_effect=exchange):
            response = self.client.delete(
                self.url, {"traceIds": [self.trace_id]}, format="json"
            )
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(response.json(), {"code": "trace_not_deletable"})
        self.assertEqual(
            operations,
            ["begin", "state", "prepare", "state", "state", "cancel", "release"],
        )
        history.refresh_from_db()
        self.assertEqual(history.canonical_input["trace_ids"], [self.trace_id])

    @override_settings(
        SIGNOZ_INTERNAL_URL="http://storage.test",
        SIGNOZ_TRACE_DELETION_KEY="test-only-storage-key",
    )
    def test_recovery_fences_old_quick_run_worker_before_releasing_admission(self):
        admissions = []

        def exchange(url, headers, payload):
            admissions.append((url.rsplit("/", 1)[1], payload["writer_id"]))
            return {"phase": "open"}

        with patch("apps.core.services.trace_deletion._post", side_effect=exchange):
            with native_trace_writer(
                space_uuid=self.space.uuid,
                agent_uuid=self.agent.uuid,
            ):
                NativeTraceWriter.objects.update(active_until=self.space.gmt_create)
                recover_native_trace_deletions()
                with transaction.atomic(), self.assertRaises(TraceDeletionError):
                    fence_native_trace_writes()
        self.assertFalse(NativeTraceWriter.objects.exists())
        self.assertEqual(admissions[0][0], "admit")
        self.assertEqual(admissions[1], ("release", admissions[0][1]))
