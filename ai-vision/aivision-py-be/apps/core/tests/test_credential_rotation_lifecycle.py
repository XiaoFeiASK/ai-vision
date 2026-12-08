"""Observation credential rotation must be visible to every worker immediately."""

from django.test import TestCase, override_settings

from apps.core.models import (
    ObservationEndpointConfig,
    Space,
    SpaceObservationCredential,
    SpaceObservationProject,
)
from apps.core.services.credential_provider import CredentialPair
from apps.core.services.credential_service import (
    CredentialRevocationError,
    encrypt_secret,
    hash_secret,
    regenerate_credential,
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
        return self.old_api_key_id

    def delete_api_key(self, project_id, api_key_id):
        self.deleted.append((project_id, api_key_id))
        return self.delete_result


@override_settings(CREDENTIAL_ENCRYPTION_KEY="credential-rotation-test")
class CredentialRotationLifecycleTests(TestCase):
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

    def test_upstream_rotation_looks_up_a_legacy_key_id(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        provider = RecordingProvider(old_api_key_id="key-legacy")

        regenerate_credential(self.credential, provider)

        self.assertEqual(
            provider.find_calls,
            [("project-1", self.old_public_key)],
        )
        self.assertEqual(provider.deleted, [("project-1", "key-legacy")])

    def test_revocation_failure_rolls_back_the_local_rotation(self):
        self.project.upstream_project_id = "project-1"
        self.project.save(update_fields=["upstream_project_id"])
        self.credential.upstream_api_key_id = "key-old"
        self.credential.save(update_fields=["upstream_api_key_id"])
        provider = RecordingProvider(delete_result=False)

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
