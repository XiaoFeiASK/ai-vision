from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Event
from unittest import skipUnless
from unittest.mock import patch

from django.db import close_old_connections, connection, connections, transaction
from django.test import TestCase, TransactionTestCase, override_settings
from django.utils import timezone
from rest_framework.test import APIClient

from apps.core.models import (
    AgentInstallation,
    AgentTypeConfig,
    DataSource,
    ObservationEndpointConfig,
    ObservationUpstreamKeyCleanup,
    Space,
    SpaceArchiveAttempt,
    SpaceKey,
    SpaceMember,
    SpaceObservationCredential,
    SpaceObservationProject,
    SpaceOperationLog,
)
from apps.core.services.credential_provider import CredentialPair
from apps.core.services.credential_service import (
    CredentialRevocationError,
    encrypt_secret,
    hash_secret,
    regenerate_credential,
)
from apps.core.services.invitation_service import create_invitations
from apps.core.services.space_archive import archive_space
from apps.core.tests.helpers import create_local_user, create_test_agent


@override_settings(
    AIVISION_INGEST_SECRET="archive-gate-secret",
    AIVISION_SPACE_ARCHIVE_ENABLED=True,
)
class SpaceArchiveTests(TestCase):
    def setUp(self):
        self.owner = create_local_user("archive-owner")
        self.admin = create_local_user("archive-admin")
        self.member = create_local_user("archive-member")
        self.space = Space.objects.create(
            name="Archive me", type=2, scope=1, creator=self.owner,
            owner=self.owner, status=1,
        )
        for user, role in (
            (self.owner, 1), (self.admin, 1), (self.member, 3)
        ):
            SpaceMember.objects.create(space=self.space, user=user, role=role)
        self.agent = create_test_agent(
            space=self.space, agent_product="DeepSeekHarness", name="Agent"
        )
        self.installation = AgentInstallation.objects.create(
            agent=self.agent, creator=self.owner, token_hash="install-token-hash",
            expires_at=timezone.now() + timedelta(minutes=10),
            exchanged_at=timezone.now(),
        )
        self.space_key = SpaceKey.objects.create(
            space=self.space, key_prefix="sk-test", key_hash="space-key-hash",
            name="CLI",
        )
        endpoint = ObservationEndpointConfig.objects.create(
            name="Langfuse", base_url="http://langfuse.invalid",
            tenant_name="default",
        )
        project = SpaceObservationProject.objects.create(
            space=self.space, endpoint_config=endpoint, tenant_name="default",
        )
        self.credential = SpaceObservationCredential.objects.create(
            space_observation_project=project, scope="READ",
            public_key="pk-test", secret_hash="secret-hash",
            secret_ciphertext="ciphertext",
        )
        self.client = APIClient()
        self.url = f"/api/v1/spaces/{self.space.uuid}/archive"
        self.gate_url = "/api/internal/ingest/space-state"
        self.schedule_remote = patch(
            "apps.core.services.space_archive._agentlens_admission",
            side_effect=self._agentlens,
        )
        self.schedule_remote.start()
        self.addCleanup(self.schedule_remote.stop)

    def _agentlens(self, space, action, method="GET", operation_id=None):
        if action == "work":
            return {
                "busy": False,
                "archived": False,
                "active_schedules": 0,
                "queued": 0,
                "running": 0,
                "agents": [],
            }
        if action == "seal":
            return {
                "sealed": True,
                "active_schedules": 0,
                "queued": 0,
                "running": 0,
                "agents": [],
            }
        return {}

    def gate(self, credential, space_uuid, agent_uuid):
        return self.client.post(
            self.gate_url,
            {"space_uuid": space_uuid, "agent_uuid": agent_uuid},
            format="json", HTTP_X_AIVISION_INGEST_KEY=credential,
        )

    def test_owner_archives_space_and_revokes_credentials(self):
        self.client.force_authenticate(self.owner)
        settings_response = self.client.get(
            f"/api/v1/spaces/{self.space.uuid}/settings"
        )
        self.assertEqual(settings_response.json()["data"]["can_archive"], True)
        self.assertTrue(settings_response.json()["data"]["archive_status"]["ready"])
        response = self.client.post(self.url, {}, format="json")
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["code"], 0)

        self.space.refresh_from_db()
        self.assertEqual(self.space.status, 2)
        self.assertIsNotNone(self.space.gmt_deleted)
        self.space_key.refresh_from_db()
        self.assertFalse(self.space_key.enabled)
        self.assertIsNotNone(self.space_key.gmt_deleted)
        self.installation.refresh_from_db()
        self.assertFalse(self.installation.enabled)
        self.credential.refresh_from_db()
        self.assertEqual(self.credential.status, 0)
        self.assertIsNotNone(self.credential.gmt_deleted)

        listed = self.client.get("/api/v1/spaces")
        self.assertEqual(listed.json()["data"]["items"], [])
        self.assertTrue(
            SpaceOperationLog.objects.filter(
                space=self.space, action="archive_space"
            ).exists()
        )


    def test_pending_invitations_must_be_resolved_before_archive(self):
        invitation = create_invitations(
            space=self.space,
            invited_by=self.owner,
            emails=["invitee@example.test"],
            role=3,
        )[0][0]
        self.client.force_authenticate(self.owner)
        response = self.client.post(self.url, {}, format="json")
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(response.json()["message"], "SPACE_PENDING_INVITATIONS")
        self.space.refresh_from_db()
        self.assertEqual(self.space.status, 1)

        invitation.status = invitation.STATUS_REVOKED
        invitation.save(update_fields=["status"])
        response = self.client.post(self.url, {}, format="json")
        self.assertEqual(response.status_code, 200, response.content)

    def test_admin_and_member_cannot_archive(self):
        for actor in (self.admin, self.member):
            self.client.force_authenticate(actor)
            response = self.client.post(self.url, {}, format="json")
            self.assertEqual(response.status_code, 403, response.content)
            self.space.refresh_from_db()
            self.assertEqual(self.space.status, 1)
            self.assertIsNone(self.space.gmt_deleted)

    def test_personal_space_cannot_be_archived(self):
        personal = Space.objects.create(
            name="Me", type=1, scope=1, creator=self.owner, status=1
        )
        SpaceMember.objects.create(space=personal, user=self.owner, role=1)
        self.client.force_authenticate(self.owner)
        response = self.client.post(
            f"/api/v1/spaces/{personal.uuid}/archive", {}, format="json"
        )
        self.assertEqual(response.status_code, 422, response.content)
        personal.refresh_from_db()
        self.assertEqual(personal.status, 1)

    def test_gate_rejects_archived_space_even_for_unexpired_tokens(self):
        self.client.force_authenticate(None)
        allowed = self.gate("archive-gate-secret", self.space.uuid, self.agent.uuid)
        self.assertEqual(allowed.status_code, 200, allowed.content)
        self.assertTrue(allowed.json()["data"]["allowed"])

        self.client.force_authenticate(self.owner)
        self.assertEqual(
            self.client.post(self.url, {}, format="json").status_code, 200
        )

        self.client.force_authenticate(None)
        denied = self.gate("archive-gate-secret", self.space.uuid, self.agent.uuid)
        self.assertEqual(denied.status_code, 200, denied.content)
        self.assertFalse(denied.json()["data"]["allowed"])

    def test_gate_requires_the_shared_service_secret(self):
        self.client.force_authenticate(None)
        response = self.gate("wrong-secret", self.space.uuid, self.agent.uuid)
        self.assertEqual(response.status_code, 401, response.content)


    @override_settings(AIVISION_SPACE_ARCHIVE_ENABLED=False)
    def test_archive_is_unavailable_when_deployment_disables_it(self):
        self.client.force_authenticate(self.owner)
        response = self.client.post(self.url, {}, format="json")
        self.assertEqual(response.status_code, 409, response.content)
        self.space.refresh_from_db()
        self.assertEqual(self.space.status, 1)
        settings_response = self.client.get(
            f"/api/v1/spaces/{self.space.uuid}/settings"
        )
        self.assertFalse(settings_response.json()["data"]["can_archive"])

    def _enable_upstream(self):
        project = self.credential.space_observation_project
        project.upstream_project_id = "langfuse-project"
        project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "upstream-key"
        self.credential.save(update_fields=["upstream_api_key_id"])
        return project

    def test_upstream_revocation_waits_for_outer_commit(self):
        self._enable_upstream()
        calls = []

        class FakeProvider:
            def __init__(self, **kwargs):
                pass

            def delete_api_key(self, project_id, key_id):
                calls.append((project_id, key_id))
                return True

            def find_api_key_id(self, project_id, public_key):
                return None

        self.client.force_authenticate(self.owner)
        with patch(
            "apps.core.services.space_archive.LangfuseCredentialProvider",
            FakeProvider,
        ):
            with self.captureOnCommitCallbacks(execute=False) as callbacks:
                response = self.client.post(self.url, {}, format="json")
            self.assertEqual(response.status_code, 200, response.content)
            self.assertEqual(calls, [], "upstream deletion ran before commit")
            self.assertTrue(callbacks)
            for callback in callbacks:
                callback()
            self.assertEqual(calls, [("langfuse-project", "upstream-key")])
            self.assertFalse(
                ObservationUpstreamKeyCleanup.objects.filter(
                    upstream_project_id="langfuse-project"
                ).exists()
            )

    def test_rolled_back_archive_does_not_revoke_upstream_keys(self):
        self._enable_upstream()
        calls = []

        class FakeProvider:
            def __init__(self, **kwargs):
                pass

            def delete_api_key(self, project_id, key_id):
                calls.append((project_id, key_id))
                return True

            def find_api_key_id(self, project_id, public_key):
                return None

        from apps.core.services.space_archive import archive_space

        with patch(
            "apps.core.services.space_archive.LangfuseCredentialProvider",
            FakeProvider,
        ):
            with self.captureOnCommitCallbacks(execute=True):
                with self.assertRaises(RuntimeError):
                    with transaction.atomic():
                        archive_space(self.space)
                        raise RuntimeError("rollback")
        self.assertEqual(calls, [], "upstream deletion ran after rollback")
        self.space.refresh_from_db()
        self.assertEqual(self.space.status, 1)
        self.assertIsNone(self.space.gmt_deleted)
        self.credential.refresh_from_db()
        self.assertEqual(self.credential.status, 1)

    def test_archive_revokes_upstream_observation_keys(self):
        project = self.credential.space_observation_project
        project.upstream_project_id = "langfuse-project"
        project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "upstream-key"
        self.credential.save(update_fields=["upstream_api_key_id"])
        calls = []

        class FakeProvider:
            def __init__(self, **kwargs):
                pass

            def delete_api_key(self, project_id, key_id):
                calls.append((project_id, key_id))
                return True

            def find_api_key_id(self, project_id, public_key):
                return None

        self.client.force_authenticate(self.owner)
        with patch(
            "apps.core.services.space_archive.LangfuseCredentialProvider",
            FakeProvider,
        ):
            with self.captureOnCommitCallbacks(execute=True):
                response = self.client.post(self.url, {}, format="json")
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(calls, [("langfuse-project", "upstream-key")])
        self.assertFalse(
            ObservationUpstreamKeyCleanup.objects.filter(
                upstream_project_id="langfuse-project"
            ).exists()
        )

    def test_unconfirmed_upstream_revocation_stays_in_cleanup_queue(self):
        project = self.credential.space_observation_project
        project.upstream_project_id = "langfuse-project"
        project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "upstream-key"
        self.credential.save(update_fields=["upstream_api_key_id"])

        class FakeProvider:
            def __init__(self, **kwargs):
                pass

            def delete_api_key(self, project_id, key_id):
                return False

            def find_api_key_id(self, project_id, public_key):
                return "upstream-key"

        self.client.force_authenticate(self.owner)
        with patch(
            "apps.core.services.space_archive.LangfuseCredentialProvider",
            FakeProvider,
        ):
            with self.captureOnCommitCallbacks(execute=True):
                response = self.client.post(self.url, {}, format="json")
        self.assertEqual(response.status_code, 200, response.content)
        self.assertTrue(
            ObservationUpstreamKeyCleanup.objects.filter(
                upstream_project_id="langfuse-project",
                upstream_api_key_id="upstream-key",
                status=1,
            ).exists()
        )

    def test_gate_rejects_a_disabled_agent(self):
        self.agent.status = 0
        self.agent.save(update_fields=["status"])
        self.client.force_authenticate(None)
        response = self.gate("archive-gate-secret", self.space.uuid, self.agent.uuid)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertFalse(response.json()["data"]["allowed"])

    def test_enabled_scheduled_diagnosis_blocks_archive(self):
        self.schedule_remote.stop()
        work = {
            "busy": False,
            "archived": False,
            "active_schedules": 1,
            "queued": 0,
            "running": 0,
            "agents": [
                {
                    "agent_uuid": str(self.agent.uuid),
                    "active_schedules": 1,
                    "queued": 0,
                    "running": 0,
                }
            ],
        }
        with patch(
            "apps.core.services.space_archive._agentlens_admission",
            return_value=work,
        ):
            self.client.force_authenticate(self.owner)
            response = self.client.post(self.url, {}, format="json")
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(
            response.json()["message"], "SPACE_ACTIVE_DIAGNOSIS_SCHEDULES"
        )
        self.space.refresh_from_db()
        self.assertEqual(self.space.status, 1)
        self.schedule_remote.start()

    def test_outstanding_diagnoses_block_archive_and_are_reported(self):
        work = {
            "busy": False,
            "archived": False,
            "active_schedules": 0,
            "queued": 2,
            "running": 0,
            "agents": [
                {
                    "agent_uuid": str(self.agent.uuid),
                    "active_schedules": 0,
                    "queued": 2,
                    "running": 0,
                }
            ],
        }
        self.client.force_authenticate(self.owner)
        with patch(
            "apps.core.services.space_archive._agentlens_admission",
            return_value=work,
        ):
            settings_response = self.client.get(
                f"/api/v1/spaces/{self.space.uuid}/settings"
            )
            status = settings_response.json()["data"]["archive_status"]
            self.assertFalse(status["ready"])
            self.assertEqual(status["queued"], 2)
            self.assertEqual(status["agents"][0]["agent_name"], "Agent")
            self.assertEqual(status["agents"][0]["queued"], 2)
            response = self.client.post(self.url, {}, format="json")
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(
            response.json()["message"], "SPACE_OUTSTANDING_DIAGNOSES"
        )
        self.assertEqual(response.json()["data"]["queued"], 2)
        self.space.refresh_from_db()
        self.assertEqual(self.space.status, 1)

    def test_unsettled_agentlens_write_blocks_archive(self):
        from apps.core.services.space_archive import SpaceArchiveBlocked

        work = {
            "busy": False,
            "archived": False,
            "active_schedules": 0,
            "queued": 0,
            "running": 0,
            "agents": [],
        }
        calls = []

        def admission(space, action, method="GET", operation_id=None):
            calls.append(action)
            if action == "work":
                return work
            if action == "seal":
                raise SpaceArchiveBlocked("SPACE_WRITE_IN_PROGRESS")
            return {}

        with patch(
            "apps.core.services.space_archive._agentlens_admission",
            side_effect=admission,
        ):
            self.client.force_authenticate(self.owner)
            response = self.client.post(self.url, {}, format="json")
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(
            response.json()["message"], "SPACE_WRITE_IN_PROGRESS"
        )
        self.assertIn("seal", calls)
        self.space.refresh_from_db()
        self.assertEqual(self.space.status, 1)

    def test_lost_seal_response_releases_the_same_attempt(self):
        from apps.core.services.space_archive import SpaceArchiveBlocked

        work = {
            "busy": False,
            "archived": False,
            "active_schedules": 0,
            "queued": 0,
            "running": 0,
            "agents": [],
        }
        calls = []

        def admission(space, action, method="GET", operation_id=None):
            calls.append((action, operation_id))
            if action == "work":
                return work
            if action == "seal":
                raise SpaceArchiveBlocked(
                    "SPACE_DIAGNOSIS_SCHEDULE_CHECK_FAILED", status=503
                )
            if action == "unseal":
                return {"released": True, "sealed": False}
            return {}

        with patch(
            "apps.core.services.space_archive._agentlens_admission",
            side_effect=admission,
        ):
            self.client.force_authenticate(self.owner)
            response = self.client.post(self.url, {}, format="json")
        self.assertEqual(response.status_code, 503, response.content)
        seal_id = next(op for action, op in calls if action == "seal")
        unseal_ids = [op for action, op in calls if action == "unseal"]
        self.assertIn(seal_id, unseal_ids)
        self.space.refresh_from_db()
        self.assertEqual(self.space.status, 1)

    def test_unresolved_attempt_is_persisted_and_reconciled_by_settings(self):
        from apps.core.services.space_archive import SpaceArchiveBlocked

        work = {
            "busy": False,
            "archived": False,
            "active_schedules": 0,
            "queued": 0,
            "running": 0,
            "agents": [],
        }
        allow_release = False

        def admission(space, action, method="GET", operation_id=None):
            if action == "work":
                return work
            if action == "seal":
                raise SpaceArchiveBlocked(
                    "SPACE_DIAGNOSIS_SCHEDULE_CHECK_FAILED", status=503
                )
            if action == "unseal":
                if not allow_release:
                    raise SpaceArchiveBlocked(
                        "SPACE_DIAGNOSIS_SCHEDULE_CHECK_FAILED", status=503
                    )
                return {"released": True, "sealed": False}
            return {}

        with patch(
            "apps.core.services.space_archive._agentlens_admission",
            side_effect=admission,
        ):
            self.client.force_authenticate(self.owner)
            response = self.client.post(self.url, {}, format="json")
            self.assertEqual(response.status_code, 503, response.content)
            self.assertTrue(
                SpaceArchiveAttempt.objects.filter(space=self.space).exists()
            )
            unresolved = self.client.get(
                f"/api/v1/spaces/{self.space.uuid}/settings"
            ).json()["data"]["archive_status"]
            self.assertTrue(unresolved["unresolved_attempt"])
            self.assertFalse(unresolved["ready"])
            allow_release = True
            recovered = self.client.get(
                f"/api/v1/spaces/{self.space.uuid}/settings"
            ).json()["data"]["archive_status"]
            self.assertFalse(recovered["unresolved_attempt"])
            self.assertTrue(recovered["ready"])
        self.assertFalse(
            SpaceArchiveAttempt.objects.filter(space=self.space).exists()
        )
        self.space.refresh_from_db()
        self.assertEqual(self.space.status, 1)

    def test_direct_retry_recovers_failed_sealed_attempt_without_settings_read(self):
        from apps.core.services.space_archive import SpaceArchiveBlocked

        sealed = False
        allow_release = False
        seal_ids = []
        unseal_ids = []
        work_reads = 0

        def admission(space, action, method="GET", operation_id=None):
            nonlocal sealed, work_reads
            if action == "work":
                work_reads += 1
                return {
                    "busy": False,
                    "archived": sealed,
                    "active_schedules": 0,
                    "queued": 0,
                    "running": 0,
                    "agents": [],
                }
            if action == "seal":
                seal_ids.append(operation_id)
                sealed = True
                if len(seal_ids) == 1:
                    raise SpaceArchiveBlocked(
                        "SPACE_DIAGNOSIS_SCHEDULE_CHECK_FAILED", status=503
                    )
                return {
                    "sealed": True,
                    "active_schedules": 0,
                    "queued": 0,
                    "running": 0,
                    "agents": [],
                }
            if action == "unseal":
                unseal_ids.append(operation_id)
                if not allow_release:
                    raise SpaceArchiveBlocked(
                        "SPACE_DIAGNOSIS_SCHEDULE_CHECK_FAILED", status=503
                    )
                sealed = False
                return {"released": True, "sealed": False}
            return {}

        with patch(
            "apps.core.services.space_archive._agentlens_admission",
            side_effect=admission,
        ):
            self.client.force_authenticate(self.owner)
            first = self.client.post(self.url, {}, format="json")
            self.assertEqual(first.status_code, 503, first.content)
            attempt = SpaceArchiveAttempt.objects.get(space=self.space)
            self.assertEqual(attempt.status, "failed")
            self.assertEqual(unseal_ids, [attempt.operation_id] * 3)
            self.assertTrue(sealed)

            allow_release = True
            retried = self.client.post(self.url, {}, format="json")
            self.assertEqual(retried.status_code, 200, retried.content)

        self.assertEqual(unseal_ids, [attempt.operation_id] * 4)
        self.assertEqual(len(seal_ids), 2)
        self.assertNotEqual(seal_ids[0], seal_ids[1])
        self.assertEqual(work_reads, 2)
        self.assertTrue(sealed)
        self.assertFalse(
            SpaceArchiveAttempt.objects.filter(space=self.space).exists()
        )
        self.space.refresh_from_db()
        self.assertEqual(self.space.status, 2)

    def test_direct_archive_does_not_bypass_an_active_attempt(self):
        SpaceArchiveAttempt.objects.create(
            space=self.space,
            operation_id="active-attempt",
            status="active",
            lease_until=timezone.now() + timedelta(minutes=5),
        )
        calls = []

        def admission(space, action, method="GET", operation_id=None):
            calls.append((action, operation_id))
            if action == "work":
                return {
                    "busy": False,
                    "archived": False,
                    "active_schedules": 0,
                    "queued": 0,
                    "running": 0,
                    "agents": [],
                }
            return {}

        with patch(
            "apps.core.services.space_archive._agentlens_admission",
            side_effect=admission,
        ):
            self.client.force_authenticate(self.owner)
            response = self.client.post(self.url, {}, format="json")

        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(
            response.json()["message"], "SPACE_WRITE_IN_PROGRESS"
        )
        self.assertEqual(calls, [("work", None)])
        self.assertTrue(
            SpaceArchiveAttempt.objects.filter(
                space=self.space,
                operation_id="active-attempt",
                status="active",
            ).exists()
        )
        self.space.refresh_from_db()
        self.assertEqual(self.space.status, 1)

    def test_active_attempt_blocks_settings_before_and_after_agentlens_seal(self):
        SpaceArchiveAttempt.objects.create(
            space=self.space,
            operation_id="active-attempt",
            status="active",
            lease_until=timezone.now() + timedelta(minutes=5),
        )
        work = {
            "busy": False,
            "archived": False,
            "active_schedules": 0,
            "queued": 0,
            "running": 0,
            "agents": [],
        }
        calls = []

        def admission(space, action, method="GET", operation_id=None):
            calls.append((action, operation_id))
            if action == "work":
                return work
            return {"released": True, "sealed": False}

        with patch(
            "apps.core.services.space_archive._agentlens_admission",
            side_effect=admission,
        ):
            self.client.force_authenticate(self.owner)
            before_seal = self.client.get(
                f"/api/v1/spaces/{self.space.uuid}/settings"
            )
            status = before_seal.json()["data"]["archive_status"]
            self.assertFalse(status["ready"])
            self.assertTrue(status["unresolved_attempt"])
            self.assertFalse(status["write_in_progress"])

            work["archived"] = True
            after_seal = self.client.get(
                f"/api/v1/spaces/{self.space.uuid}/settings"
            )
            status = after_seal.json()["data"]["archive_status"]
            self.assertFalse(status["ready"])
            self.assertTrue(status["unresolved_attempt"])
            self.assertTrue(status["write_in_progress"])

            SpaceArchiveAttempt.objects.filter(
                operation_id="active-attempt"
            ).delete()
            work["archived"] = False
            completed = self.client.get(
                f"/api/v1/spaces/{self.space.uuid}/settings"
            )
            status = completed.json()["data"]["archive_status"]
            self.assertTrue(status["ready"])
            self.assertFalse(status["unresolved_attempt"])
            self.assertFalse(status["write_in_progress"])

        self.assertEqual(before_seal.status_code, 200)
        self.assertEqual(after_seal.status_code, 200)
        self.assertEqual(completed.status_code, 200)
        self.assertNotIn("unseal", [action for action, _ in calls])

    def test_claim_requires_the_attempt_still_to_be_active(self):
        from apps.core.services.space_archive import (
            claim_archive_attempt,
            mark_archive_attempt_failed,
            register_archive_attempt,
        )

        operation_id = register_archive_attempt(self.space)
        self.assertTrue(claim_archive_attempt(self.space, operation_id))
        mark_archive_attempt_failed(operation_id)
        self.assertFalse(claim_archive_attempt(self.space, operation_id))

    def test_schedule_lookup_failure_blocks_archive(self):
        self.schedule_remote.stop()
        from apps.core.services.space_archive import SpaceArchiveBlocked

        with patch(
            "apps.core.services.space_archive._agentlens_admission",
            side_effect=SpaceArchiveBlocked(
                "SPACE_DIAGNOSIS_SCHEDULE_CHECK_FAILED", status=503
            ),
        ):
            self.client.force_authenticate(self.owner)
            response = self.client.post(self.url, {}, format="json")
        self.assertEqual(response.status_code, 503, response.content)
        self.assertEqual(
            response.json()["message"], "SPACE_DIAGNOSIS_SCHEDULE_CHECK_FAILED"
        )
        self.schedule_remote.start()

    def _langfuse_datasource(self, public_key):
        agent_type = AgentTypeConfig.objects.create(
            agent_name="langfuse-shared",
            agent_product="langfuse",
            status=1,
        )
        return DataSource.objects.create(
            agent_type=agent_type,
            datasource_type="traces",
            source_system="langfuse",
            enabled=1,
            is_default=1,
            config={
                "langfuse_public_key": public_key,
                "langfuse_secret_key": "secret-copy",
            },
        )

    def test_active_space_sharing_datasource_key_blocks_archive(self):
        datasource = self._langfuse_datasource(self.credential.public_key)
        other_owner = create_local_user("other-archive-owner")
        other_space = Space.objects.create(
            name="Other", type=2, creator=other_owner, owner=other_owner
        )
        create_test_agent(
            space=other_space,
            agent_type=datasource.agent_type,
            agent_product="langfuse",
            name="Other agent",
        )
        self.client.force_authenticate(self.owner)
        response = self.client.post(self.url, {}, format="json")
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(response.json()["message"], "SPACE_ARCHIVE_LIVE_DATASOURCE")
        self.space.refresh_from_db()
        self.assertEqual(self.space.status, 1)

    def test_archive_reconciles_langfuse_datasource_copy(self):
        datasource = self._langfuse_datasource(self.credential.public_key)
        self.agent.agent_type = datasource.agent_type
        self.agent.save(update_fields=["agent_type"])
        self.client.force_authenticate(self.owner)
        response = self.client.post(self.url, {}, format="json")
        self.assertEqual(response.status_code, 200, response.content)
        datasource.refresh_from_db()
        self.assertEqual(datasource.config.get("langfuse_public_key"), "")
        self.assertEqual(datasource.config.get("langfuse_secret_key"), "")

    def test_rotation_recovery_does_not_restore_archived_credential(self):
        from apps.core.services.credential_service import (
            _restore_rotated_credential,
            _stage_upstream_key_cleanup,
        )

        project = self.credential.space_observation_project
        project.upstream_project_id = "langfuse-project"
        project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "new-key-id"
        self.credential.save(update_fields=["upstream_api_key_id"])
        _stage_upstream_key_cleanup(project, "old-key-id", "old-public-key")
        old_values = {
            "public_key": "old-public-key",
            "secret_hash": "old-hash",
            "secret_ciphertext": "old-cipher",
            "upstream_api_key_id": "old-key-id",
            "rotated_at": None,
        }
        self.space.status = 2
        self.space.gmt_deleted = timezone.now()
        self.space.save(update_fields=["status", "gmt_deleted"])

        restored = _restore_rotated_credential(
            self.credential.pk,
            project,
            old_values,
            "old-key-id",
            [],
            "new-key-id",
            self.credential.public_key,
        )

        self.assertFalse(restored)
        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, "pk-test")
        self.assertEqual(self.credential.upstream_api_key_id, "new-key-id")
        self.assertTrue(
            ObservationUpstreamKeyCleanup.objects.filter(
                upstream_api_key_id="old-key-id", status=1
            ).exists()
        )


@skipUnless(
    connection.vendor == "mysql",
    "requires a real row-locking MySQL-compatible database",
)
@override_settings(CREDENTIAL_ENCRYPTION_KEY="archive-rotation-concurrency-test")
class ArchiveRotationConcurrencyTests(TransactionTestCase):
    def setUp(self):
        owner = create_local_user("archive-rotation-owner")
        self.space = Space.objects.create(
            name="Archive rotation race",
            type=2,
            scope=1,
            creator=owner,
            owner=owner,
            status=1,
        )
        self.endpoint = ObservationEndpointConfig.objects.create(
            name="archive-rotation-langfuse",
            base_url="https://langfuse.example.test",
            tenant_name="test",
            status=1,
        )
        self.project = SpaceObservationProject.objects.create(
            space=self.space,
            endpoint_config=self.endpoint,
            tenant_name="test",
            upstream_project_id="project-1",
            status=1,
            provision_status=1,
        )
        self.credential = SpaceObservationCredential.objects.create(
            space_observation_project=self.project,
            scope="READ",
            public_key="pk-old",
            upstream_api_key_id="key-old",
            secret_hash=hash_secret("sk-old"),
            secret_ciphertext=encrypt_secret("sk-old"),
            status=1,
        )
        agent_type = AgentTypeConfig.objects.create(
            agent_name="archive-rotation-langfuse",
            agent_product="ArchiveRotationLangfuse",
            status=1,
        )
        self.datasource = DataSource.objects.create(
            agent_type=agent_type,
            datasource_type="traces",
            source_system="langfuse",
            enabled=1,
            is_default=1,
            config={
                "langfuse_host": self.endpoint.base_url,
                "langfuse_project_id": self.project.upstream_project_id,
                "langfuse_public_key": self.credential.public_key,
                "langfuse_secret_key": "sk-old",
            },
        )

    def test_archive_completes_during_blocked_provider_and_cleans_replacement(self):
        create_started = Event()
        release_create = Event()
        rotation_deleted = []
        archive_deleted = []

        class BlockingProvider:
            def create_api_key(self, project_id):
                create_started.set()
                if not release_create.wait(timeout=10):
                    raise RuntimeError("provider call was not released")
                return CredentialPair(
                    public_key="pk-new",
                    secret_key="sk-new",
                    api_key_id="key-new",
                )

            def find_api_key_id(self, project_id, public_key):
                return ""

            def delete_api_key(self, project_id, api_key_id):
                rotation_deleted.append((project_id, api_key_id))
                return True

        class ArchiveProvider:
            def __init__(self, **kwargs):
                pass

            def find_api_key_id(self, project_id, public_key):
                return None

            def delete_api_key(self, project_id, api_key_id):
                archive_deleted.append((project_id, api_key_id))
                return True

        provider = BlockingProvider()
        credential_id = self.credential.pk
        space_id = self.space.pk

        def rotate():
            close_old_connections()
            try:
                credential = SpaceObservationCredential.objects.get(
                    pk=credential_id
                )
                regenerate_credential(credential, provider)
            finally:
                connections.close_all()

        def archive():
            close_old_connections()
            try:
                return archive_space(Space.objects.get(pk=space_id))
            finally:
                connections.close_all()

        with patch(
            "apps.core.services.space_archive.LangfuseCredentialProvider",
            ArchiveProvider,
        ):
            with ThreadPoolExecutor(max_workers=2) as executor:
                rotation_future = executor.submit(rotate)
                self.assertTrue(create_started.wait(timeout=5))
                archive_future = executor.submit(archive)
                try:
                    archived = archive_future.result(timeout=5)
                finally:
                    release_create.set()
                self.assertEqual(archived, 1)
                with self.assertRaises(CredentialRevocationError) as raised:
                    rotation_future.result(timeout=10)

        self.assertIn("space is not active", str(raised.exception))
        self.assertEqual(archive_deleted, [("project-1", "key-old")])
        self.assertEqual(rotation_deleted, [("project-1", "key-new")])
        self.space.refresh_from_db()
        self.assertEqual(self.space.status, 2)
        self.assertIsNotNone(self.space.gmt_deleted)
        self.credential.refresh_from_db()
        self.assertEqual(self.credential.status, 0)
        self.assertEqual(self.credential.public_key, "pk-old")
        self.datasource.refresh_from_db()
        self.assertEqual(self.datasource.config["langfuse_public_key"], "")
        self.assertEqual(self.datasource.config["langfuse_secret_key"], "")
        self.assertFalse(ObservationUpstreamKeyCleanup.objects.exists())
