"""Observation credential rotation must be visible to every worker immediately."""

from datetime import timedelta
from io import StringIO
from unittest.mock import Mock, patch

from django.core.management import call_command
from django.db import OperationalError, connection
from django.test import SimpleTestCase, TestCase, TransactionTestCase, override_settings
from django.utils import timezone

from apps.core.models import (
    AgentTypeConfig,
    DataSource,
    ObservationEndpointConfig,
    ObservationUpstreamKeyCleanup,
    Space,
    SpaceObservationCredential,
    SpaceObservationProject,
)
from apps.core.services.credential_provider import (
    CredentialPair,
    LangfuseCredentialProvider,
)
from apps.core.services.credential_service import (
    CredentialRevocationError,
    CredentialRevocationPending,
    _pending_upstream_key_cleanup_ids,
    _record_upstream_key_cleanup,
    _restore_rotated_credential,
    create_credential_records,
    encrypt_secret,
    hash_secret,
    regenerate_credential,
    retry_pending_upstream_key_cleanups,
    verify_secret,
)
from apps.core.services.key_cache import _KeyCache
from apps.core.tests.helpers import create_local_user


class RecordingProvider:
    def __init__(self, old_api_key_id="", delete_result=True):
        self.old_api_key_id = old_api_key_id
        self.delete_result = delete_result
        self.created = []
        self.deleted = []
        self.find_calls = []

    def create_api_key(self, project_id):
        self.created.append(project_id)
        return CredentialPair(
            public_key="pk-new",
            secret_key="sk-new",
            api_key_id="key-new",
        )

    def find_api_key_id(self, project_id, public_key):
        self.find_calls.append((project_id, public_key))
        if public_key == "pk-old":
            return self.old_api_key_id
        return ""

    def delete_api_key(self, project_id, api_key_id):
        self.deleted.append((project_id, api_key_id))
        return self.delete_result


class SequencedProvider(RecordingProvider):
    def __init__(self, prefix="new"):
        super().__init__()
        self.prefix = prefix
        self._counter = 0

    def create_api_key(self, project_id):
        self._counter += 1
        self.created.append(project_id)
        return CredentialPair(
            public_key=f"pk-{self.prefix}-{self._counter}",
            secret_key=f"sk-{self.prefix}-{self._counter}",
            api_key_id=f"key-{self.prefix}-{self._counter}",
        )


class CommitFailureProvider(RecordingProvider):
    def find_api_key_id(self, project_id, public_key):
        self.find_calls.append((project_id, public_key))
        if public_key == "pk-new":
            return "key-new"
        return self.old_api_key_id

    def delete_api_key(self, project_id, api_key_id):
        self.deleted.append((project_id, api_key_id))
        return api_key_id != "key-new"


class UnknownStateProvider(RecordingProvider):
    """DELETE fails and the key listing cannot confirm the old key is gone."""

    def __init__(self):
        super().__init__(delete_result=False)

    def find_api_key_id(self, project_id, public_key):
        self.find_calls.append((project_id, public_key))
        raise RuntimeError("key listing unavailable")


class DeleteThenLookupFailureProvider(RecordingProvider):
    """DELETE succeeds, but the key listing cannot be read afterwards."""

    def __init__(self):
        super().__init__(delete_result=True)

    def find_api_key_id(self, project_id, public_key):
        self.find_calls.append((project_id, public_key))
        raise RuntimeError("key listing unavailable")


class CreateWithoutIdProvider(RecordingProvider):
    """The create response omits the key ID, so it must be resolved by listing."""

    def __init__(self, resolved_key_id="", lookup_error=False):
        super().__init__()
        self.resolved_key_id = resolved_key_id
        self.lookup_error = lookup_error

    def create_api_key(self, project_id):
        self.created.append(project_id)
        return CredentialPair(
            public_key="pk-new",
            secret_key="sk-new",
            api_key_id="",
        )

    def find_api_key_id(self, project_id, public_key):
        self.find_calls.append((project_id, public_key))
        if public_key == "pk-new":
            if self.lookup_error:
                raise RuntimeError("key listing unavailable")
            return self.resolved_key_id
        if public_key == "pk-old":
            return self.old_api_key_id
        return ""

    def delete_api_key(self, project_id, api_key_id):
        self.deleted.append((project_id, api_key_id))
        if api_key_id == self.resolved_key_id:
            self.resolved_key_id = ""
        return self.delete_result


class CredentialRotationFixture:
    def setUp(self):
        self.user = create_local_user("credential-rotation-owner")
        self.space = Space.objects.create(
            name="Credential rotation",
            type=2,
            scope=1,
            creator=self.user,
            status=1,
        )
        self.endpoint = ObservationEndpointConfig.objects.create(
            name="credential-rotation",
            base_url="https://langfuse.example.test",
            tenant_name="test",
            status=1,
        )
        self.project = SpaceObservationProject.objects.create(
            space=self.space,
            endpoint_config=self.endpoint,
            tenant_name="test",
            upstream_project_id="",
            status=1,
            provision_status=1,
        )
        self.old_public_key = "pk-old"
        self.old_secret_key = "sk-old"
        self.credential = SpaceObservationCredential.objects.create(
            space_observation_project=self.project,
            scope="READ",
            public_key=self.old_public_key,
            secret_hash=hash_secret(self.old_secret_key),
            secret_ciphertext=encrypt_secret(self.old_secret_key),
            status=1,
        )

    def activate_replacement(self):
        self.credential.public_key = "pk-current"
        self.credential.secret_hash = hash_secret("sk-current")
        self.credential.secret_ciphertext = encrypt_secret("sk-current")
        self.credential.upstream_api_key_id = "key-current"
        self.credential.save(
            update_fields=[
                "public_key",
                "secret_hash",
                "secret_ciphertext",
                "upstream_api_key_id",
            ]
        )


@override_settings(CREDENTIAL_ENCRYPTION_KEY="credential-rotation-test")
class CredentialRotationLifecycleTests(CredentialRotationFixture, TestCase):
    def test_gateway_rotation_is_visible_to_independent_workers(self):
        workers = [_KeyCache(), _KeyCache()]
        for worker in workers:
            self.assertEqual(
                worker.get_credential(self.old_public_key).id,
                self.credential.id,
            )

        rotated = regenerate_credential(self.credential)

        self.credential.refresh_from_db()
        for worker in workers:
            self.assertIsNone(worker.get_credential(self.old_public_key))
            credential = worker.get_credential(rotated["public_key"])
            self.assertEqual(credential.id, self.credential.id)
            self.assertTrue(
                verify_secret(rotated["secret_key"], credential.secret_hash)
            )

    def test_upstream_rotation_revokes_the_stored_old_key_id(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        provider = RecordingProvider()

        regenerate_credential(self.credential, provider)

        self.assertEqual(provider.find_calls, [])
        self.assertEqual(provider.deleted, [("project-1", "key-old")])
        self.credential.refresh_from_db()
        self.assertEqual(self.credential.upstream_api_key_id, "key-new")

    def test_upstream_rotation_resolves_a_missing_created_key_id(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        provider = CreateWithoutIdProvider("key-new")

        regenerate_credential(self.credential, provider)

        self.assertEqual(provider.find_calls, [("project-1", "pk-new")])
        self.assertEqual(provider.deleted, [("project-1", "key-old")])
        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, "pk-new")
        self.assertEqual(self.credential.upstream_api_key_id, "key-new")

    def test_unresolved_created_key_id_is_queued_for_cleanup(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        provider = CreateWithoutIdProvider("")

        with self.assertRaises(CredentialRevocationError):
            regenerate_credential(self.credential, provider)

        self.assertEqual(provider.find_calls, [("project-1", "pk-new")])
        self.assertEqual(provider.deleted, [])
        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, self.old_public_key)
        self.assertEqual(self.credential.upstream_api_key_id, "key-old")
        cleanup = ObservationUpstreamKeyCleanup.objects.get()
        self.assertEqual(cleanup.public_key, "pk-new")
        self.assertEqual(cleanup.upstream_api_key_id, "")
        self.assertEqual(cleanup.status, 1)
        self.assertIn("new-key-id-unresolved:id-not-found", cleanup.last_error)

        provider.resolved_key_id = "key-new"
        summary = retry_pending_upstream_key_cleanups(
            provider_factory=lambda endpoint: provider
        )

        self.assertEqual(
            summary, {"attempted": 1, "resolved": 1, "pending": 0}
        )
        self.assertEqual(provider.deleted, [("project-1", "key-new")])
        self.assertFalse(ObservationUpstreamKeyCleanup.objects.exists())
        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, self.old_public_key)

    def test_created_key_id_lookup_failure_is_queued_for_cleanup(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        provider = CreateWithoutIdProvider(lookup_error=True)

        with self.assertRaises(CredentialRevocationError):
            regenerate_credential(self.credential, provider)

        self.assertEqual(provider.deleted, [])
        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, self.old_public_key)
        self.assertEqual(self.credential.upstream_api_key_id, "key-old")
        cleanup = ObservationUpstreamKeyCleanup.objects.get()
        self.assertEqual(cleanup.public_key, "pk-new")
        self.assertEqual(cleanup.upstream_api_key_id, "")
        self.assertEqual(cleanup.status, 1)
        self.assertIn(
            "new-key-id-unresolved:id-lookup=RuntimeError",
            cleanup.last_error,
        )

        provider.lookup_error = False
        provider.resolved_key_id = "key-new"
        summary = retry_pending_upstream_key_cleanups(
            provider_factory=lambda endpoint: provider
        )

        self.assertEqual(
            summary, {"attempted": 1, "resolved": 1, "pending": 0}
        )
        self.assertEqual(provider.deleted, [("project-1", "key-new")])
        self.assertFalse(ObservationUpstreamKeyCleanup.objects.exists())
        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, self.old_public_key)

    def test_upstream_rotation_looks_up_a_legacy_key_id(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        provider = RecordingProvider(old_api_key_id="key-legacy")

        regenerate_credential(self.credential, provider)

        self.assertEqual(
            provider.find_calls,
            [("project-1", self.old_public_key)],
        )
        self.assertFalse(ObservationUpstreamKeyCleanup.objects.exists())
        self.assertEqual(provider.deleted, [("project-1", "key-legacy")])

    @patch(
        "apps.core.services.credential_service._revoke_old_upstream_key_after_commit"
    )
    def test_committed_rotation_stages_the_old_key_for_recovery(self, revoke_old):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        provider = RecordingProvider()
        revoke_old.side_effect = RuntimeError("simulated process stop")

        with self.assertRaises(RuntimeError):
            regenerate_credential(self.credential, provider)

        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, "pk-new")
        self.assertEqual(provider.deleted, [])
        cleanup = ObservationUpstreamKeyCleanup.objects.get()
        self.assertEqual(cleanup.upstream_api_key_id, "key-old")
        self.assertEqual(cleanup.public_key, self.old_public_key)
        self.assertEqual(cleanup.last_error, "old-key-revocation-pending")

    def test_overlapping_rotations_revoke_the_intermediate_key(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        stale = SpaceObservationCredential.objects.get(pk=self.credential.pk)
        provider = SequencedProvider()

        first = regenerate_credential(self.credential, provider)
        second = regenerate_credential(stale, provider)

        self.assertEqual(first["public_key"], "pk-new-1")
        self.assertEqual(second["public_key"], "pk-new-2")
        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, "pk-new-2")
        self.assertEqual(self.credential.upstream_api_key_id, "key-new-2")
        self.assertEqual(
            provider.deleted,
            [("project-1", "key-old"), ("project-1", "key-new-1")],
        )

    def test_overlapping_provider_calls_clean_up_loser_replacement(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        second = SequencedProvider("second")

        class ReentrantProvider(SequencedProvider):
            def __init__(self, callback):
                super().__init__("first")
                self.callback = callback

            def create_api_key(self, project_id):
                pair = super().create_api_key(project_id)
                self.callback()
                return pair

        first = ReentrantProvider(
            lambda: regenerate_credential(self.credential, second)
        )

        with self.assertRaises(CredentialRevocationError):
            regenerate_credential(self.credential, first)

        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, "pk-second-1")
        self.assertEqual(self.credential.upstream_api_key_id, "key-second-1")
        self.assertEqual(first.deleted, [("project-1", "key-first-1")])
        self.assertEqual(second.deleted, [("project-1", "key-old")])
        self.assertFalse(ObservationUpstreamKeyCleanup.objects.exists())

    def test_revocation_failure_rolls_back_the_local_rotation(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        provider = RecordingProvider(
            old_api_key_id="key-old",
            delete_result=False,
        )

        with self.assertRaises(CredentialRevocationError):
            regenerate_credential(self.credential, provider)

        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, self.old_public_key)
        self.assertTrue(
            verify_secret(self.old_secret_key, self.credential.secret_hash)
        )
        self.assertEqual(
            provider.deleted,
            [("project-1", "key-old"), ("project-1", "key-new")],
        )
        self.assertEqual(
            provider.find_calls,
            [
                ("project-1", self.old_public_key),
                ("project-1", "pk-new"),
            ],
        )
        self.assertFalse(ObservationUpstreamKeyCleanup.objects.exists())

    def test_timeout_after_successful_delete_keeps_the_new_key(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        provider = RecordingProvider(old_api_key_id="", delete_result=False)

        rotated = regenerate_credential(self.credential, provider)

        self.credential.refresh_from_db()
        self.assertEqual(rotated["public_key"], "pk-new")
        self.assertEqual(self.credential.public_key, "pk-new")
        self.assertEqual(provider.deleted, [("project-1", "key-old")])
        self.assertEqual(
            provider.find_calls,
            [("project-1", self.old_public_key)],
        )

    def test_unconfirmed_old_key_revocation_surfaces_pending(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        provider = UnknownStateProvider()

        with self.assertRaises(CredentialRevocationPending) as raised:
            regenerate_credential(self.credential, provider)

        self.assertEqual(
            raised.exception.rotation_result["public_key"], "pk-new"
        )
        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, "pk-new")
        self.assertEqual(self.credential.upstream_api_key_id, "key-new")
        self.assertEqual(provider.deleted, [("project-1", "key-old")])
        cleanup = ObservationUpstreamKeyCleanup.objects.get()
        self.assertEqual(cleanup.upstream_api_key_id, "key-old")
        self.assertEqual(cleanup.public_key, self.old_public_key)
        self.assertEqual(cleanup.status, 1)
        self.assertIn(
            "old-key-revocation-unconfirmed", cleanup.last_error
        )

    def test_reprovision_without_key_id_clears_the_previous_id(self):
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])

        read, _ = create_credential_records(
            self.project,
            CredentialPair(public_key="pk-replacement", secret_key="sk-replacement"),
            CredentialPair(public_key="pk-write", secret_key="sk-write"),
        )

        self.assertEqual(read.public_key, "pk-replacement")
        self.assertIsNone(read.upstream_api_key_id)

    def test_cleanup_without_id_clears_confirmed_absence_without_delete(self):
        self.activate_replacement()
        cleanup = ObservationUpstreamKeyCleanup.objects.create(
            endpoint_config=self.endpoint,
            upstream_project_id="project-1",
            upstream_api_key_id="",
            public_key=self.old_public_key,
        )
        provider = RecordingProvider()

        summary = retry_pending_upstream_key_cleanups(lambda endpoint: provider)

        self.assertEqual(summary, {"attempted": 1, "resolved": 1, "pending": 0})
        self.assertEqual(provider.deleted, [])
        self.assertFalse(ObservationUpstreamKeyCleanup.objects.filter(pk=cleanup.pk).exists())

    def test_an_in_flight_cleanup_is_not_claimed_by_a_second_worker(self):
        self.activate_replacement()
        cleanup = ObservationUpstreamKeyCleanup.objects.create(
            endpoint_config=self.endpoint,
            upstream_project_id="project-1",
            upstream_api_key_id="key-old",
            public_key=self.old_public_key,
        )
        second = RecordingProvider()
        first = RecordingProvider()
        delete = first.delete_api_key

        def delete_with_overlapping_worker(*args):
            retry_pending_upstream_key_cleanups(lambda endpoint: second)
            return delete(*args)

        first.delete_api_key = delete_with_overlapping_worker
        summary = retry_pending_upstream_key_cleanups(lambda endpoint: first)

        self.assertEqual(first.deleted, [("project-1", "key-old")])
        self.assertEqual(second.deleted, [])
        self.assertEqual(summary, {"attempted": 1, "resolved": 1, "pending": 0})
        self.assertFalse(ObservationUpstreamKeyCleanup.objects.filter(pk=cleanup.pk).exists())

    def test_expired_claim_can_be_recovered_and_first_worker_cannot_finalize(self):
        self.activate_replacement()
        cleanup = ObservationUpstreamKeyCleanup.objects.create(
            endpoint_config=self.endpoint,
            upstream_project_id="project-1",
            upstream_api_key_id="key-old",
            public_key=self.old_public_key,
        )
        first = RecordingProvider()
        second = RecordingProvider(old_api_key_id="key-old", delete_result=False)

        def delete_after_lease_expires(*args):
            ObservationUpstreamKeyCleanup.objects.filter(pk=cleanup.pk).update(
                claim_expires_at=timezone.now() - timedelta(seconds=1),
            )
            summary = retry_pending_upstream_key_cleanups(lambda endpoint: second)
            self.assertEqual(summary, {"attempted": 1, "resolved": 0, "pending": 1})
            return True

        first.delete_api_key = delete_after_lease_expires
        summary = retry_pending_upstream_key_cleanups(lambda endpoint: first)

        cleanup.refresh_from_db()
        self.assertEqual(second.deleted, [("project-1", "key-old")])
        self.assertEqual(summary["resolved"], 0)
        self.assertEqual(cleanup.attempts, 2)
        self.assertIn("old-key-still-present", cleanup.last_error)
        self.assertIsNone(cleanup.claim_token)
        self.assertIsNone(cleanup.claim_expires_at)

    def test_provider_setup_failure_does_not_block_the_next_cleanup(self):
        self.activate_replacement()
        older = ObservationUpstreamKeyCleanup.objects.create(
            endpoint_config=self.endpoint,
            upstream_project_id="invalid-project",
            upstream_api_key_id="key-old",
            public_key=self.old_public_key,
        )
        other_endpoint = ObservationEndpointConfig.objects.create(
            name="second-credential-cleanup",
            base_url="https://second.example.test",
            tenant_name="test",
            status=1,
        )
        newer = ObservationUpstreamKeyCleanup.objects.create(
            endpoint_config=other_endpoint,
            upstream_project_id="healthy-project",
            upstream_api_key_id="key-healthy",
            public_key="pk-healthy",
        )
        provider = RecordingProvider()

        def provider_for(endpoint):
            if endpoint.pk == self.endpoint.pk:
                raise ValueError("invalid endpoint")
            return provider

        summary = retry_pending_upstream_key_cleanups(provider_for)

        older.refresh_from_db()
        self.assertEqual(summary, {"attempted": 2, "resolved": 1, "pending": 1})
        self.assertFalse(ObservationUpstreamKeyCleanup.objects.filter(pk=newer.pk).exists())
        self.assertEqual(provider.deleted, [("healthy-project", "key-healthy")])
        self.assertEqual(older.last_error, "provider=ValueError")
        self.assertEqual(older.attempts, 1)
        self.assertIsNone(older.claim_expires_at)

    def test_cleanup_claim_counts_started_attempt_and_skips_archived_row(self):
        self.activate_replacement()
        cleanup = ObservationUpstreamKeyCleanup.objects.create(
            endpoint_config=self.endpoint,
            upstream_project_id="project-1",
            upstream_api_key_id="key-old",
            public_key=self.old_public_key,
        )
        provider = RecordingProvider()

        observed = []

        def provider_for(endpoint):
            cleanup.refresh_from_db()
            observed.append((cleanup.attempts, cleanup.status))
            cleanup.gmt_deleted = timezone.now()
            cleanup.save(update_fields=["gmt_deleted"])
            return provider

        retry_pending_upstream_key_cleanups(provider_for)

        cleanup.refresh_from_db()
        self.assertEqual(observed, [(1, 2)])
        self.assertIsNotNone(cleanup.gmt_deleted)
        self.assertEqual(cleanup.attempts, 1)
        self.assertEqual(provider.deleted, [])

    def test_cleanup_without_id_keeps_an_inconclusive_listing_pending(self):
        self.activate_replacement()
        cleanup = ObservationUpstreamKeyCleanup.objects.create(
            endpoint_config=self.endpoint,
            upstream_project_id="project-1",
            upstream_api_key_id="",
            public_key=self.old_public_key,
        )
        provider = UnknownStateProvider()

        summary = retry_pending_upstream_key_cleanups(lambda endpoint: provider)

        cleanup.refresh_from_db()
        self.assertEqual(summary, {"attempted": 1, "resolved": 0, "pending": 1})
        self.assertEqual(provider.deleted, [])
        self.assertIn("id-lookup=RuntimeError", cleanup.last_error)
        self.assertEqual(cleanup.status, 2)

    def test_retry_pending_cleanup_resolves_after_old_key_is_gone(self):
        self.activate_replacement()
        cleanup = ObservationUpstreamKeyCleanup.objects.create(
            endpoint_config=self.endpoint,
            upstream_project_id="project-1",
            upstream_api_key_id="key-old",
            public_key=self.old_public_key,
            status=1,
        )
        provider = RecordingProvider(old_api_key_id="", delete_result=True)

        summary = retry_pending_upstream_key_cleanups(
            provider_factory=lambda endpoint: provider
        )

        self.assertEqual(
            summary, {"attempted": 1, "resolved": 1, "pending": 0}
        )
        self.assertFalse(
            ObservationUpstreamKeyCleanup.objects.filter(
                pk=cleanup.pk
            ).exists()
        )

    def test_retry_pending_cleanup_keeps_record_while_old_key_remains(self):
        self.activate_replacement()
        cleanup = ObservationUpstreamKeyCleanup.objects.create(
            endpoint_config=self.endpoint,
            upstream_project_id="project-1",
            upstream_api_key_id="key-old",
            public_key=self.old_public_key,
            status=1,
        )
        provider = RecordingProvider(
            old_api_key_id="key-old", delete_result=False
        )

        summary = retry_pending_upstream_key_cleanups(
            provider_factory=lambda endpoint: provider
        )

        cleanup.refresh_from_db()
        self.assertEqual(
            summary, {"attempted": 1, "resolved": 0, "pending": 1}
        )
        self.assertEqual(cleanup.status, 2)
        self.assertEqual(cleanup.attempts, 1)
        self.assertIn("old-key-still-present", cleanup.last_error)

    def test_retry_pending_cleanup_keeps_record_when_lookup_fails(self):
        self.activate_replacement()
        cleanup = ObservationUpstreamKeyCleanup.objects.create(
            endpoint_config=self.endpoint,
            upstream_project_id="project-1",
            upstream_api_key_id="key-old",
            public_key=self.old_public_key,
            status=1,
        )
        provider = UnknownStateProvider()

        summary = retry_pending_upstream_key_cleanups(
            provider_factory=lambda endpoint: provider
        )

        cleanup.refresh_from_db()
        self.assertEqual(
            summary, {"attempted": 1, "resolved": 0, "pending": 1}
        )
        self.assertEqual(cleanup.status, 2)
        self.assertEqual(cleanup.attempts, 1)
        self.assertIn("lookup=RuntimeError", cleanup.last_error)

    def test_retry_pending_cleanup_does_not_delete_a_current_key(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        cleanup = ObservationUpstreamKeyCleanup.objects.create(
            endpoint_config=self.endpoint,
            upstream_project_id="project-1",
            upstream_api_key_id="key-old",
            public_key=self.old_public_key,
            status=1,
        )
        provider = RecordingProvider(delete_result=True)

        summary = retry_pending_upstream_key_cleanups(
            provider_factory=lambda endpoint: provider
        )

        cleanup.refresh_from_db()
        self.assertEqual(provider.deleted, [])
        self.assertEqual(
            summary, {"attempted": 1, "resolved": 0, "pending": 1}
        )
        self.assertEqual(cleanup.attempts, 1)
        self.assertEqual(cleanup.last_error, "key-is-current")
        self.assertEqual(cleanup.status, 1)

    def test_bounded_retry_batches_advance_past_unresolved_rows(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        current_cleanup = ObservationUpstreamKeyCleanup.objects.create(
            endpoint_config=self.endpoint,
            upstream_project_id="project-1",
            upstream_api_key_id="key-old",
            public_key=self.old_public_key,
            status=1,
        )
        newer_cleanup = ObservationUpstreamKeyCleanup.objects.create(
            endpoint_config=self.endpoint,
            upstream_project_id="project-1",
            upstream_api_key_id="key-new-stale",
            public_key="pk-new-stale",
            status=1,
        )
        now = timezone.now()
        ObservationUpstreamKeyCleanup.objects.filter(
            pk=current_cleanup.pk
        ).update(
            gmt_create=now - timedelta(minutes=2),
            gmt_modified=now - timedelta(minutes=2),
        )
        ObservationUpstreamKeyCleanup.objects.filter(
            pk=newer_cleanup.pk
        ).update(
            gmt_create=now - timedelta(minutes=1),
            gmt_modified=now - timedelta(minutes=1),
        )
        provider = RecordingProvider(delete_result=True)

        first = retry_pending_upstream_key_cleanups(
            provider_factory=lambda endpoint: provider,
            limit=1,
        )
        second = retry_pending_upstream_key_cleanups(
            provider_factory=lambda endpoint: provider,
            limit=1,
        )

        self.assertEqual(
            first, {"attempted": 1, "resolved": 0, "pending": 1}
        )
        self.assertEqual(
            second, {"attempted": 1, "resolved": 1, "pending": 0}
        )
        self.assertEqual(provider.deleted, [("project-1", "key-new-stale")])
        self.assertTrue(
            ObservationUpstreamKeyCleanup.objects.filter(
                pk=current_cleanup.pk
            ).exists()
        )
        self.assertFalse(
            ObservationUpstreamKeyCleanup.objects.filter(
                pk=newer_cleanup.pk
            ).exists()
        )

    def test_claimed_cleanup_blocks_a_later_restore(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        self.credential.refresh_from_db()
        old_values = {
            "public_key": self.credential.public_key,
            "secret_hash": self.credential.secret_hash,
            "secret_ciphertext": self.credential.secret_ciphertext,
            "upstream_api_key_id": self.credential.upstream_api_key_id,
            "rotated_at": self.credential.rotated_at,
        }
        self.credential.public_key = "pk-new"
        self.credential.secret_hash = hash_secret("sk-new")
        self.credential.secret_ciphertext = encrypt_secret("sk-new")
        self.credential.upstream_api_key_id = "key-new"
        self.credential.save(
            update_fields=[
                "public_key",
                "secret_hash",
                "secret_ciphertext",
                "upstream_api_key_id",
            ]
        )
        cleanup = ObservationUpstreamKeyCleanup.objects.create(
            endpoint_config=self.endpoint,
            upstream_project_id="project-1",
            upstream_api_key_id="key-old",
            public_key=self.old_public_key,
            status=1,
        )
        provider = DeleteThenLookupFailureProvider()

        summary = retry_pending_upstream_key_cleanups(
            provider_factory=lambda endpoint: provider
        )

        cleanup.refresh_from_db()
        self.assertEqual(
            summary, {"attempted": 1, "resolved": 0, "pending": 1}
        )
        self.assertEqual(cleanup.status, 2)
        self.assertEqual(provider.deleted, [("project-1", "key-old")])
        _record_upstream_key_cleanup(
            self.project,
            "key-old",
            self.old_public_key,
            "old-key-revocation-unconfirmed-after-restore",
        )
        cleanup.refresh_from_db()
        self.assertEqual(cleanup.status, 2)
        self.assertFalse(
            _restore_rotated_credential(
                self.credential.pk,
                self.project,
                old_values,
                "key-old",
                [],
                "key-new",
                "pk-new",
            )
        )
        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, "pk-new")
        self.assertEqual(self.credential.upstream_api_key_id, "key-new")

    def test_retry_reloads_cleanup_after_rotation_restores_old_key(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        self.credential.refresh_from_db()
        old_values = {
            "public_key": self.credential.public_key,
            "secret_hash": self.credential.secret_hash,
            "secret_ciphertext": self.credential.secret_ciphertext,
            "upstream_api_key_id": self.credential.upstream_api_key_id,
            "rotated_at": self.credential.rotated_at,
        }
        self.credential.public_key = "pk-new"
        self.credential.secret_hash = hash_secret("sk-new")
        self.credential.secret_ciphertext = encrypt_secret("sk-new")
        self.credential.upstream_api_key_id = "key-new"
        self.credential.save(
            update_fields=[
                "public_key",
                "secret_hash",
                "secret_ciphertext",
                "upstream_api_key_id",
            ]
        )
        cleanup = ObservationUpstreamKeyCleanup.objects.create(
            endpoint_config=self.endpoint,
            upstream_project_id="project-1",
            upstream_api_key_id="key-old",
            public_key=self.old_public_key,
            status=1,
        )
        provider = RecordingProvider(old_api_key_id="key-old", delete_result=True)

        def select_then_restore(limit):
            selected_ids = _pending_upstream_key_cleanup_ids(limit)
            self.assertTrue(
                _restore_rotated_credential(
                    self.credential.pk,
                    self.project,
                    old_values,
                    "key-old",
                    [],
                    "key-new",
                    "pk-new",
                )
            )
            return selected_ids

        with patch(
            "apps.core.services.credential_service."
            "_pending_upstream_key_cleanup_ids",
            side_effect=select_then_restore,
        ):
            summary = retry_pending_upstream_key_cleanups(
                provider_factory=lambda endpoint: provider
            )

        self.assertEqual(provider.deleted, [])
        self.assertEqual(
            summary, {"attempted": 0, "resolved": 0, "pending": 0}
        )
        self.assertFalse(
            ObservationUpstreamKeyCleanup.objects.filter(pk=cleanup.pk).exists()
        )
        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, self.old_public_key)
        self.assertEqual(self.credential.upstream_api_key_id, "key-old")

    def test_read_rotation_updates_langfuse_datasource_config(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        agent_type = AgentTypeConfig.objects.create(
            agent_name="rotation-datasource",
            agent_product="RotationDatasource",
        )
        other_agent_type = AgentTypeConfig.objects.create(
            agent_name="rotation-datasource-other",
            agent_product="RotationDatasourceOther",
        )
        other_endpoint_agent_type = AgentTypeConfig.objects.create(
            agent_name="rotation-datasource-other-endpoint",
            agent_product="RotationDatasourceOtherEndpoint",
        )
        datasource = DataSource.objects.create(
            agent_type=agent_type,
            datasource_type="traces",
            source_system="langfuse",
            enabled=1,
            config={
                "langfuse_host": self.endpoint.base_url,
                "langfuse_project_id": "project-1",
                "langfuse_public_key": self.old_public_key,
                "langfuse_secret_key": self.old_secret_key,
            },
        )
        other_datasource = DataSource.objects.create(
            agent_type=other_agent_type,
            datasource_type="traces",
            source_system="langfuse",
            enabled=1,
            config={
                "langfuse_host": self.endpoint.base_url,
                "langfuse_project_id": "project-1",
                "langfuse_public_key": "pk-other",
                "langfuse_secret_key": "sk-other",
            },
        )
        same_project_other_endpoint = DataSource.objects.create(
            agent_type=other_endpoint_agent_type,
            datasource_type="traces",
            source_system="langfuse",
            enabled=1,
            config={
                "langfuse_host": "https://other-langfuse.example.test",
                "langfuse_project_id": "project-1",
                "langfuse_public_key": "pk-other-endpoint",
                "langfuse_secret_key": "sk-other-endpoint",
            },
        )

        regenerate_credential(self.credential, RecordingProvider())

        datasource.refresh_from_db()
        other_datasource.refresh_from_db()
        same_project_other_endpoint.refresh_from_db()
        self.assertEqual(datasource.config["langfuse_public_key"], "pk-new")
        self.assertEqual(datasource.config["langfuse_secret_key"], "sk-new")
        self.assertEqual(
            other_datasource.config,
            {
                "langfuse_host": self.endpoint.base_url,
                "langfuse_project_id": "project-1",
                "langfuse_public_key": "pk-other",
                "langfuse_secret_key": "sk-other",
            },
        )
        self.assertEqual(
            same_project_other_endpoint.config,
            {
                "langfuse_host": "https://other-langfuse.example.test",
                "langfuse_project_id": "project-1",
                "langfuse_public_key": "pk-other-endpoint",
                "langfuse_secret_key": "sk-other-endpoint",
            },
        )

    def test_failed_old_key_revocation_restores_datasource_credentials(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        agent_type = AgentTypeConfig.objects.create(
            agent_name="rotation-restore-datasource",
            agent_product="RotationRestoreDatasource",
        )
        original_config = {
            "langfuse_host": self.endpoint.base_url,
            "langfuse_project_id": "project-1",
            "langfuse_public_key": self.old_public_key,
            "langfuse_secret_key": self.old_secret_key,
        }
        datasource = DataSource.objects.create(
            agent_type=agent_type,
            datasource_type="traces",
            source_system="langfuse",
            enabled=1,
            config=original_config,
        )
        provider = RecordingProvider(
            old_api_key_id="key-old",
            delete_result=False,
        )

        with self.assertRaises(CredentialRevocationError):
            regenerate_credential(self.credential, provider)

        self.credential.refresh_from_db()
        datasource.refresh_from_db()
        self.assertEqual(self.credential.public_key, self.old_public_key)
        self.assertEqual(datasource.config, original_config)

    def test_failed_read_rotation_preserves_changes_to_unrelated_datasource_settings(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        datasource = DataSource.objects.create(
            agent_type=AgentTypeConfig.objects.create(
                agent_name="rotation-preserves-settings",
                agent_product="RotationPreservesSettings",
            ),
            datasource_type="traces",
            source_system="langfuse",
            enabled=1,
            config={
                "langfuse_host": self.endpoint.base_url,
                "langfuse_public_key": self.old_public_key,
                "langfuse_secret_key": self.old_secret_key,
                "query_note": "before",
            },
        )
        provider = RecordingProvider(old_api_key_id="key-old", delete_result=False)
        delete = provider.delete_api_key

        def delete_with_settings_edit(project_id, api_key_id):
            if api_key_id == "key-old":
                datasource.refresh_from_db()
                datasource.config["query_note"] = "edited during revocation"
                datasource.save(update_fields=["config"])
            return delete(project_id, api_key_id)

        provider.delete_api_key = delete_with_settings_edit
        with self.assertRaises(CredentialRevocationError):
            regenerate_credential(self.credential, provider)

        datasource.refresh_from_db()
        self.assertEqual(datasource.config["langfuse_public_key"], self.old_public_key)
        self.assertEqual(datasource.config["langfuse_secret_key"], self.old_secret_key)
        self.assertEqual(datasource.config["query_note"], "edited during revocation")

    @patch("apps.core.services.credential_provider.http_requests.delete")
    @patch("apps.core.services.credential_provider.http_requests.get")
    @patch("apps.core.services.credential_provider.http_requests.post")
    def test_unavailable_delete_routes_do_not_report_revocation(
        self,
        post,
        get,
        delete,
    ):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        post.return_value.json.return_value = {
            "id": "key-new",
            "publicKey": "pk-new",
            "secretKey": "sk-new",
        }
        get.return_value.json.return_value = {
            "apiKeys": [
                {
                    "id": "key-old",
                    "publicKey": self.old_public_key,
                },
                {
                    "id": "key-new",
                    "publicKey": "pk-new",
                },
            ]
        }
        delete.return_value.status_code = 404
        provider = LangfuseCredentialProvider(
            "https://langfuse.example.test",
            "admin-pk",
            "admin-sk",
        )

        with self.assertRaises(CredentialRevocationError):
            regenerate_credential(self.credential, provider)

        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, self.old_public_key)
        self.assertTrue(
            verify_secret(self.old_secret_key, self.credential.secret_hash)
        )
        self.assertEqual(post.call_count, 1)
        self.assertEqual(get.call_count, 2)
        self.assertEqual(delete.call_count, 4)
        cleanup = ObservationUpstreamKeyCleanup.objects.get()
        self.assertEqual(cleanup.upstream_project_id, "project-1")
        self.assertEqual(cleanup.upstream_api_key_id, "key-new")
        self.assertEqual(cleanup.public_key, "pk-new")
        self.assertEqual(cleanup.status, 1)

    def _assert_inconclusive_listing_keeps_revocation_pending(self, listing):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        provider = LangfuseCredentialProvider(
            "https://langfuse.example.test",
            "admin-pk",
            "admin-sk",
        )

        with (
            patch(
                "apps.core.services.credential_provider.http_requests.post"
            ) as post,
            patch(
                "apps.core.services.credential_provider.http_requests.get"
            ) as get,
            patch(
                "apps.core.services.credential_provider.http_requests.delete"
            ) as delete,
        ):
            post.return_value.json.return_value = {
                "id": "key-new",
                "publicKey": "pk-new",
                "secretKey": "sk-new",
            }
            get.return_value.json.return_value = listing
            delete.return_value.status_code = 404

            with self.assertRaises(CredentialRevocationPending):
                regenerate_credential(self.credential, provider)

        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, "pk-new")
        self.assertEqual(self.credential.upstream_api_key_id, "key-new")
        self.assertEqual(post.call_count, 1)
        self.assertEqual(get.call_count, 1)
        self.assertEqual(delete.call_count, 2)
        cleanup = ObservationUpstreamKeyCleanup.objects.get()
        self.assertEqual(cleanup.upstream_api_key_id, "key-old")
        self.assertEqual(cleanup.public_key, self.old_public_key)
        self.assertEqual(cleanup.status, 1)
        self.assertIn(
            "old-key-revocation-unconfirmed:CredentialProviderResponseError",
            cleanup.last_error,
        )

    def test_delete_without_api_keys_listing_keeps_revocation_pending(self):
        self._assert_inconclusive_listing_keeps_revocation_pending({})

    def test_delete_with_matching_key_but_no_id_keeps_revocation_pending(self):
        self._assert_inconclusive_listing_keeps_revocation_pending(
            {
                "apiKeys": [
                    {
                        "publicKey": self.old_public_key,
                    }
                ]
            }
        )


@override_settings(CREDENTIAL_ENCRYPTION_KEY="credential-rotation-test")
class CredentialRotationCommitFailureTests(
    CredentialRotationFixture,
    TransactionTestCase,
):
    def _enable_upstream_rotation(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])

    def test_provider_calls_run_outside_row_lock_transaction(self):
        self._enable_upstream_rotation()
        provider = CommitFailureProvider()
        original_create = provider.create_api_key
        atomic_states = []

        def create_api_key(project_id):
            atomic_states.append(connection.in_atomic_block)
            return original_create(project_id)

        provider.create_api_key = create_api_key

        regenerate_credential(self.credential, provider)

        self.assertEqual(atomic_states, [False])

    def test_commit_rollback_keeps_the_old_key_unrevoked(self):
        self._enable_upstream_rotation()
        provider = CommitFailureProvider()
        original_commit = connection.commit
        commit_calls = 0

        def fail_first_commit():
            nonlocal commit_calls
            commit_calls += 1
            if commit_calls == 1:
                raise OperationalError("simulated commit failure")
            return original_commit()

        with patch.object(connection, "commit", side_effect=fail_first_commit):
            with self.assertRaises(OperationalError):
                regenerate_credential(self.credential, provider)

        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, self.old_public_key)
        self.assertEqual(provider.deleted, [("project-1", "key-new")])
        cleanup = ObservationUpstreamKeyCleanup.objects.get()
        self.assertEqual(cleanup.upstream_api_key_id, "key-new")
        self.assertIn("OperationalError", cleanup.last_error)

    def test_commit_success_with_late_error_preserves_the_replacement(self):
        self._enable_upstream_rotation()
        provider = CommitFailureProvider()
        original_commit = connection.commit
        commit_calls = 0

        def commit_then_raise():
            nonlocal commit_calls
            commit_calls += 1
            if commit_calls == 1:
                original_commit()
                raise OperationalError("commit outcome unknown")
            return original_commit()

        with patch.object(connection, "commit", side_effect=commit_then_raise):
            rotated = regenerate_credential(self.credential, provider)

        self.assertEqual(rotated["public_key"], "pk-new")
        self.credential.refresh_from_db()
        self.assertEqual(self.credential.public_key, "pk-new")
        self.assertEqual(self.credential.upstream_api_key_id, "key-new")
        self.assertEqual(provider.deleted, [("project-1", "key-old")])
        self.assertFalse(ObservationUpstreamKeyCleanup.objects.exists())


class RetryUpstreamKeyCleanupCommandTests(SimpleTestCase):
    @patch(
        "apps.core.management.commands.retry_upstream_key_cleanup."
        "retry_pending_upstream_key_cleanups"
    )
    def test_command_reports_retry_summary(self, retry):
        retry.return_value = {"attempted": 2, "resolved": 1, "pending": 1}
        output = StringIO()

        call_command("retry_upstream_key_cleanup", "--limit", "5", stdout=output)

        retry.assert_called_once_with(limit=5)
        self.assertIn(
            "attempted=2 resolved=1 pending=1", output.getvalue()
        )
