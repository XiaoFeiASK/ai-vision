import base64
import gzip
import json
from datetime import timedelta
from secrets import token_hex, token_urlsafe
from types import SimpleNamespace
from unittest.mock import Mock, patch

from django.db import DatabaseError
from django.db.models.query import QuerySet
from django.test import TestCase, override_settings
from django.utils import timezone
from opentelemetry.proto.collector.logs.v1.logs_service_pb2 import (
    ExportLogsServiceRequest,
    ExportLogsServiceResponse,
)
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
    ExportTraceServiceResponse,
)
from rest_framework.test import APIClient

from apps.core.models import (
    Agent,
    AgentTypeConfig,
    DataSource,
    Space,
    SpaceKey,
    SpaceObservationProject,
)
from apps.core.models.observation import PilotForwardReceipt
from apps.core.services.agent_routing import resolve_space_agent_for_query
from apps.core.services.credential_service import encrypt_secret
from apps.core.services.ingest_token import verify_ingest_token
from apps.core.trace_query.service import TraceQueryService
from apps.core.tests.helpers import (
    SpaceKeyTestCase,
    create_local_user,
    create_test_agent,
    create_test_space_member,
)
from apps.core.views import pilot_ingest as pilot_ingest_views


@override_settings(CREDENTIAL_ENCRYPTION_KEY=token_hex(32))
class LangfuseOnboardingCredentialsTests(TestCase):
    def setUp(self):
        super().setUp()
        self.user = create_local_user("langfuse-user", name="Langfuse Tester")
        self.space = Space.objects.create(
            name="Langfuse Demo",
            type=2,
            scope=1,
            creator=self.user,
            status=1,
        )
        create_test_space_member(space=self.space, user=self.user, role=1)
        AgentTypeConfig.objects.create(
            agent_name="langfuse",
            agent_product="langfuse",
            runtime_type="langfuse-sdk",
            category="CUSTOM",
            setup_mode="LANGFUSE",
            display_scope="ALL",
            status=1,
        )
        self.client = APIClient()
        self.client.force_authenticate(user=self.user)
        self.create_url = f"/api/v1/spaces/{self.space.uuid}/agents/create"
        self.settings_url = f"/api/v1/spaces/{self.space.uuid}/settings"

    def test_creating_langfuse_agent_does_not_generate_local_credentials(self):
        response = self.client.post(
            self.create_url,
            {"agent_product": "langfuse", "name": "Langfuse 应用"},
            format="json",
        )

        self.assertEqual(response.data["code"], 0, response.data)
        self.assertFalse(SpaceObservationProject.objects.exists())

    def test_personal_space_langfuse_agent_does_not_generate_local_credentials(self):
        personal_space = Space.objects.create(
            name="Personal Langfuse",
            type=1,
            scope=1,
            creator=self.user,
            status=1,
        )
        create_test_space_member(space=personal_space, user=self.user, role=1)

        response = self.client.post(
            f"/api/v1/spaces/{personal_space.uuid}/agents/create",
            {"agent_product": "langfuse", "name": "个人 Langfuse 应用"},
            format="json",
        )

        self.assertEqual(response.data["code"], 0, response.data)
        self.assertFalse(
            SpaceObservationProject.objects.filter(space=personal_space).exists()
        )

    def test_settings_do_not_expose_fixed_langfuse_placeholder_credentials(self):
        settings_response = self.client.get(self.settings_url)
        self.assertNotIn("langfuse_compatibility", settings_response.data["data"])

    def create_project(self, product="langfuse"):
        response = self.client.post(
            self.create_url,
            {"agent_product": product, "name": "SDK project"},
            format="json",
        )
        self.assertEqual(response.data["code"], 0, response.data)
        return response.data["data"]["agent_uuid"]

    def credential_url(self, project_uuid, space=None):
        return (
            f"/api/v1/spaces/{(space or self.space).uuid}/agents/"
            f"{project_uuid}/onboarding-credential"
        )

    @override_settings(CREDENTIAL_ENCRYPTION_KEY="codex-pilot-test-credential-material-0123456789")
    def test_codex_reuses_setup_credential_after_reconnecting(self):
        AgentTypeConfig.objects.create(
            agent_name="codex",
            agent_product="Codex",
            category="CUSTOM",
            setup_mode="CLI",
            config_guide={"schema": "v2", "plugin_key": "codex"},
            status=1,
        )
        project = self.create_project("Codex")
        url = self.credential_url(project)
        details = {"connection_details": True}
        self.assertFalse(SpaceKey.objects.filter(onboarding_agent__uuid=project).exists())
        Agent.objects.filter(uuid=project).update(status=1)
        self.assertEqual(self.client.post(url).status_code, 404)
        legacy = self.client.post(f"/api/v1/spaces/{self.space.uuid}/space-keys", {"name": "Legacy Pilot"}, format="json")
        self.assertEqual(legacy.data["code"], 0)
        opened = self.client.post(url, details, format="json")
        self.assertEqual(opened.status_code, 200)
        self.assertEqual(opened["Cache-Control"], "private, no-store")
        self.assertTrue(SpaceKey.objects.get(pk=legacy.data["data"]["id"]).enabled)
        viewed = self.client.post(url, details, format="json")
        self.assertEqual(viewed.status_code, 200)
        self.assertEqual(viewed["Cache-Control"], "private, no-store")
        self.assertEqual(viewed.data["data"], opened.data["data"])
        Agent.objects.filter(uuid=project).update(status=0)
        self.assertEqual(self.client.post(url).status_code, 404)
        self.assertEqual(self.client.post(url, details, format="json").status_code, 404)
        self.assertEqual(self.create_project("Codex"), project)
        reopened = self.client.post(url)
        self.assertEqual(reopened.status_code, 200)
        self.assertEqual(reopened.data["data"], opened.data["data"])
        self.assertEqual(SpaceKey.objects.filter(onboarding_agent__uuid=project).count(), 1)

    @override_settings(CREDENTIAL_ENCRYPTION_KEY="pilot-test-credential-material-0123456789")
    def test_pilot_credentials_are_available_for_market_and_pilot_only_projects(self):
        for product, mode, guide, status in (
            ("ClaudeCode", "CLI", {"plugin_key": "claude-code"}, 200),
            ("AntigravityCLI", "OTHER", {"pilot": {"agent_id": "antigravity-cli"}}, 200),
            ("KimiCLI", "CLI", {"plugin_key": "kimi"}, 404),
        ):
            with self.subTest(product=product):
                AgentTypeConfig.objects.create(
                    agent_name=product, agent_product=product, category="CUSTOM",
                    setup_mode=mode, status=1,
                    config_guide={"schema": "v2", "sections": [], **guide},
                )
                project = self.create_project(product)
                Agent.objects.filter(uuid=project).update(status=1)
                self.assertEqual(self.client.post(self.credential_url(project)).status_code, 404)
                self.assertFalse(SpaceKey.objects.filter(onboarding_agent__uuid=project).exists())
                self.assertEqual(self.client.post(self.credential_url(project), {"connection_details": True}, format="json").status_code, status)
                Agent.objects.filter(uuid=project).update(status=2)
                self.assertEqual(self.client.post(self.credential_url(project)).status_code, status)

    def test_setup_credential_requires_private_encryption_material(self):
        for django_key, dedicated in (
            ("aivision-local-django-secret-change-me", ""),
            (
                "your-secret-key-change-in-production",
                "your-shared-credential-encryption-key",
            ),
            ("django-insecure-change-this-in-production", ""),
            ("aivision-container-change-me", ""),
            ("short", "  YOUR-SHARED-CREDENTIAL-ENCRYPTION-KEY  "),
            ("a" * 64, "short"),
        ):
            with (
                self.subTest(django_key=django_key),
                override_settings(
                    SECRET_KEY=django_key, CREDENTIAL_ENCRYPTION_KEY=dedicated
                ),
            ):
                project = self.create_project()
                response = self.client.post(self.credential_url(project))
                self.assertEqual(response.status_code, 503)
                self.assertIsNone(response.data["data"])
                self.assertFalse(
                    SpaceKey.objects.filter(onboarding_agent__uuid=project).exists()
                )

    @override_settings(
        SECRET_KEY="aivision-local-django-secret-change-me",
        CREDENTIAL_ENCRYPTION_KEY="",
    )
    def test_ordinary_space_key_does_not_require_private_encryption_material(self):
        ordinary = self.client.post(
            f"/api/v1/spaces/{self.space.uuid}/space-keys",
            {"name": "Ordinary key"},
            format="json",
        )
        self.assertEqual(ordinary.data["code"], 0)
        self.assertIsNone(SpaceKey.objects.get(space=self.space).onboarding_ciphertext)

    def test_setup_reveals_existing_key_encrypted_with_private_django_secret(self):
        project = self.create_project()
        url = self.credential_url(project)
        django_key = token_urlsafe(16)
        with override_settings(
            SECRET_KEY=django_key,
            CREDENTIAL_ENCRYPTION_KEY="your-shared-credential-encryption-key",
        ):
            first = self.client.post(url)
            self.assertEqual(first.status_code, 200)

        with override_settings(
            SECRET_KEY=django_key, CREDENTIAL_ENCRYPTION_KEY=token_hex(32)
        ):
            reopened = self.client.post(url)
        self.assertEqual(reopened.status_code, 200)
        self.assertTrue(first.data["data"]["key"] == reopened.data["data"]["key"])
        self.assertEqual(SpaceKey.objects.filter(onboarding_agent__uuid=project).count(), 1)

    def test_setup_does_not_reveal_ciphertext_encrypted_with_public_default(self):
        project = self.create_project()
        url = self.credential_url(project)
        django_default = "aivision-local-django-secret-change-me"
        raw_key, prefix, key_hash = SpaceKey.generate_key()
        with override_settings(SECRET_KEY=django_default, CREDENTIAL_ENCRYPTION_KEY=""):
            ciphertext = encrypt_secret(raw_key)
        stored = SpaceKey.objects.create(
            space=self.space,
            onboarding_agent=Agent.objects.get(uuid=project),
            onboarding_ciphertext=ciphertext,
            key_prefix=prefix,
            key_hash=key_hash,
            creator=self.user,
        )
        with override_settings(SECRET_KEY=django_default):
            response = self.client.post(url)
        self.assertEqual(response.status_code, 409)
        self.assertIsNone(response.data["data"])
        stored.refresh_from_db()
        self.assertEqual(stored.onboarding_ciphertext, ciphertext)

    def test_setup_credential_reuses_key_without_exposing_it_in_the_key_list(self):
        AgentTypeConfig.objects.create(
            agent_name="NVIDIA NeMo Relay",
            agent_product="nvidia-nemo-relay",
            category="CUSTOM",
            setup_mode="OTHER",
            status=1,
        )
        _, prefix, key_hash = SpaceKey.generate_key()
        legacy = SpaceKey.objects.create(
            space=self.space, key_prefix=prefix, key_hash=key_hash, creator=self.user
        )
        issued = []
        for product in ("langfuse", "nvidia-nemo-relay"):
            with self.subTest(product=product):
                project = self.create_project(product)
                url = self.credential_url(project)
                self.assertFalse(
                    SpaceKey.objects.filter(onboarding_agent__uuid=project).exists()
                )
                first = self.client.post(url)
                self.assertEqual(first.status_code, 200)
                self.assertEqual(first["Cache-Control"], "private, no-store")
                raw_key = first.data["data"]["key"]
                issued.append(raw_key)
                self.assertEqual(self.client.post(url).data["data"]["key"], raw_key)
                stored = SpaceKey.objects.get(onboarding_agent__uuid=project)
                self.assertNotIn(raw_key, stored.onboarding_ciphertext)
                self.assertNotEqual(stored.key_hash, legacy.key_hash)

        self.assertEqual(len(set(issued)), 2)
        legacy.refresh_from_db()
        self.assertTrue(legacy.enabled)
        self.assertIsNone(legacy.gmt_deleted)
        response = self.client.get(f"/api/v1/spaces/{self.space.uuid}/space-keys")
        self.assertEqual(response.status_code, 200)
        for item in response.data["data"]["items"]:
            for field in ("key", "key_hash", "onboarding_ciphertext"):
                self.assertNotIn(field, item)

    def test_setup_credential_requires_project_space_and_reveal_permissions(self):
        project = self.create_project()
        url = self.credential_url(project)
        users = [create_local_user(f"setup-role-{i}") for i in range(3)]
        for user, role in zip(users, (2, 2, 3), strict=True):
            create_test_space_member(space=self.space, user=user, role=role)

        self.client.force_authenticate(user=users[2])
        self.assertEqual(self.client.post(url).status_code, 403)
        self.assertFalse(SpaceKey.objects.filter(space=self.space).exists())

        self.client.force_authenticate(user=users[0])
        created = self.client.post(url)
        self.assertEqual(created.status_code, 200)
        self.client.force_authenticate(user=users[1])
        denied = self.client.post(url)
        self.assertEqual(denied.status_code, 403)
        self.assertIsNone(denied.data["data"])

        self.client.force_authenticate(user=self.user)
        self.assertEqual(self.client.post(url).data["data"], created.data["data"])
        other_space = Space.objects.create(
            name="Other Space", type=2, scope=1, creator=self.user, status=1
        )
        create_test_space_member(space=other_space, user=self.user, role=1)
        self.assertEqual(
            self.client.post(self.credential_url(project, other_space)).status_code,
            404,
        )

        Agent.objects.filter(uuid=project).update(status=0)
        self.assertEqual(self.client.post(url).status_code, 404)

    def test_setup_credential_does_not_silently_replace_disabled_or_unreadable_keys(self):
        project = self.create_project()
        url = self.credential_url(project)
        created = self.client.post(url)
        self.assertEqual(created.status_code, 200)
        stored = SpaceKey.objects.get(onboarding_agent__uuid=project)
        detail_url = f"/api/v1/spaces/{self.space.uuid}/space-keys/{stored.pk}"
        self.assertEqual(
            self.client.put(detail_url, {"enabled": False}, format="json").status_code,
            200,
        )
        self.assertEqual(self.client.post(url).status_code, 409)
        SpaceKey.objects.filter(pk=stored.pk).update(
            enabled=True, onboarding_ciphertext="invalid"
        )
        self.assertEqual(self.client.post(url).status_code, 409)
        self.assertEqual(
            SpaceKey.objects.filter(onboarding_agent__uuid=project).count(), 1
        )

        self.assertEqual(self.client.delete(detail_url).status_code, 200)
        replacement = self.client.post(url)
        self.assertEqual(replacement.status_code, 200)
        self.assertNotEqual(replacement.data["data"], created.data["data"])

    def test_langfuse_agent_requires_project_name(self):
        response = self.client.post(
            self.create_url, {"agent_product": "langfuse"}, format="json"
        )

        self.assertEqual(response.data["code"], 1002, response.data)
        self.assertFalse(Agent.objects.filter(space=self.space).exists())
        self.assertFalse(SpaceObservationProject.objects.exists())

    def test_langfuse_agent_supports_multiple_projects(self):
        first = self.client.post(
            self.create_url,
            {"agent_product": "langfuse", "name": "Billing Assistant"},
            format="json",
        )
        second = self.client.post(
            self.create_url,
            {"agent_product": "langfuse", "name": "Support Assistant"},
            format="json",
        )
        duplicate_name = self.client.post(
            self.create_url,
            {"agent_product": "langfuse", "name": "Billing Assistant"},
            format="json",
        )

        self.assertEqual(first.data["code"], 0, first.data)
        self.assertEqual(second.data["code"], 0, second.data)
        self.assertEqual(duplicate_name.data["code"], 0, duplicate_name.data)
        self.assertEqual(Agent.objects.filter(space=self.space).count(), 3)
        self.assertEqual(
            set(
                Agent.objects.filter(space=self.space).values_list(
                    "custom_name", flat=True
                )
            ),
            {"Billing Assistant", "Support Assistant"},
        )

    def test_mark_connected_promotes_pending_langfuse_application(self):
        created = self.client.post(
            self.create_url,
            {
                "agent_product": "langfuse",
                "name": "Support Assistant",
                "metadata": {"framework": "LangChain"},
            },
            format="json",
        )
        agent_uuid = created.data["data"]["agent_uuid"]

        response = self.client.post(
            f"/api/v1/spaces/{self.space.uuid}/agents/{agent_uuid}/mark-connected"
        )

        self.assertEqual(response.data["code"], 0, response.data)
        self.assertEqual(response.data["data"]["status"], 1)
        self.assertEqual(
            Agent.objects.get(uuid=agent_uuid).metadata,
            {"framework": "LangChain"},
        )

    def test_mark_connected_updates_framework_for_connected_application(self):
        created = self.client.post(
            self.create_url,
            {"agent_product": "langfuse", "name": "Connected Assistant"},
            format="json",
        )
        agent_uuid = created.data["data"]["agent_uuid"]
        agent = Agent.objects.get(uuid=agent_uuid)
        agent.status = 1
        agent.save(update_fields=["status", "gmt_modified"])

        response = self.client.post(
            f"/api/v1/spaces/{self.space.uuid}/agents/{agent_uuid}/mark-connected",
            {"metadata": {"framework": "LlamaIndex"}},
            format="json",
        )

        self.assertEqual(response.data["code"], 0, response.data)
        self.assertEqual(response.data["data"]["status"], 1)
        agent.refresh_from_db()
        self.assertEqual(agent.metadata, {"framework": "LlamaIndex"})

    def test_mark_connected_rejects_non_langfuse_application(self):
        custom = AgentTypeConfig.objects.create(
            agent_name="MANUAL",
            agent_product="Manual",
            setup_mode="CLI",
            category="CUSTOM",
            status=1,
        )
        agent = create_test_agent(
            space=self.space,
            agent_type=custom,
            agent_product=custom.agent_product,
            name="Manual",
            custom_name="Manual",
            status=2,
        )

        response = self.client.post(
            f"/api/v1/spaces/{self.space.uuid}/agents/{agent.uuid}/mark-connected"
        )

        self.assertEqual(response.data["code"], 1012, response.data)
        agent.refresh_from_db()
        self.assertEqual(agent.status, 2)


@override_settings(
    AIVISION_INGEST_SECRET="langfuse-compatibility-signing-secret",
    AIVISION_OTLP_INGEST_ENDPOINT="http://gateway.test",
    CREDENTIAL_ENCRYPTION_KEY=token_hex(32),
)
class LangfuseOtelCompatibilityTests(SpaceKeyTestCase):
    def setUp(self):
        super().setUp()
        self.user = create_local_user("langfuse-ingest-user")
        self.space = Space.objects.create(
            name="Langfuse Ingest",
            type=2,
            scope=1,
            creator=self.user,
            status=1,
        )
        create_test_space_member(space=self.space, user=self.user, role=1)
        self.agent_type = AgentTypeConfig.objects.create(
            agent_name="langfuse-ingest",
            agent_product="langfuse",
            runtime_type="langfuse-sdk",
            category="CUSTOM",
            setup_mode="LANGFUSE",
            display_scope="ALL",
            status=1,
        )
        self.agent = create_test_agent(
            space=self.space,
            agent_type=self.agent_type,
            agent_product="langfuse",
            name="Langfuse 应用",
            custom_name="Langfuse 应用",
            status=2,
        )
        self.datasource = DataSource.objects.create(
            agent_type=self.agent_type,
            datasource_type="traces",
            source_system="signoz",
            enabled=1,
            is_default=1,
            config={"agent_product_filter": "langfuse"},
        )
        self.raw_key, key_prefix, key_hash = SpaceKey.generate_key()
        self.space_key = SpaceKey.objects.create(
            space=self.space,
            key_prefix=key_prefix,
            key_hash=key_hash,
            name="Langfuse SDK",
        )
        credentials = f"{self.agent.uuid}:{self.raw_key}".encode()
        self.authorization = "Basic " + base64.b64encode(credentials).decode()
        self.client = APIClient()
        self.url = "/api/public/otel/v1/traces"
        self.payload = self._otlp_payload()

    def _otlp_payload(self):
        request = ExportTraceServiceRequest()
        resource_spans = request.resource_spans.add()
        scope_spans = resource_spans.scope_spans.add()
        span = scope_spans.spans.add()
        span.trace_id = b"0123456789abcdef"
        span.span_id = b"01234567"
        span.name = "Chat"
        model = span.attributes.add()
        model.key = "langfuse.observation.model.name"
        model.value.string_value = "gpt-4o"
        usage = span.attributes.add()
        usage.key = "langfuse.observation.usage_details"
        usage.value.string_value = json.dumps({"input": 3, "output": 5, "total": 8})
        return request.SerializeToString()

    def test_forwards_official_langfuse_otlp_using_the_revealed_project_key(self):
        console = APIClient()
        console.force_authenticate(user=self.user)
        credential_url = (
            f"/api/v1/spaces/{self.space.uuid}/agents/"
            f"{self.agent.uuid}/onboarding-credential"
        )
        self.assertEqual(console.post(credential_url).status_code, 200)
        revealed = console.post(credential_url)
        self.assertEqual(revealed.status_code, 200)
        credentials = f"{self.agent.uuid}:{revealed.data['data']['key']}".encode()

        with patch("apps.core.views.langfuse_ingest.requests.post") as upstream_post:
            upstream_post.return_value = SimpleNamespace(
                status_code=202, content=b"", headers={}
            )

            response = self.client.post(
                self.url,
                data=self.payload,
                content_type="application/x-protobuf",
                HTTP_AUTHORIZATION="Basic " + base64.b64encode(credentials).decode(),
            )

        self.assertEqual(response.status_code, 202, response.content)
        upstream_post.assert_called_once()
        kwargs = upstream_post.call_args.kwargs
        self.assertEqual(kwargs["headers"]["Content-Type"], "application/x-protobuf")

        token = kwargs["headers"]["Authorization"].removeprefix("Bearer ")
        claims = verify_ingest_token(token, b"langfuse-compatibility-signing-secret")
        self.assertEqual(claims["aid"], self.agent.uuid)
        self.assertEqual(claims["ap"], "langfuse")
        self.assertEqual(claims["sp"], self.space.uuid)

        forwarded = ExportTraceServiceRequest()
        forwarded.ParseFromString(kwargs["data"])
        attributes = forwarded.resource_spans[0].scope_spans[0].spans[0].attributes
        values = {item.key: item.value for item in attributes}
        self.assertEqual(values["gen_ai.request.model"].string_value, "gpt-4o")
        self.assertEqual(values["gen_ai.usage.input_tokens"].int_value, 3)
        self.assertEqual(values["gen_ai.usage.output_tokens"].int_value, 5)
        self.assertEqual(values["gen_ai.usage.total_tokens"].int_value, 8)

    def test_rejects_invalid_basic_credentials(self):
        with patch("apps.core.views.langfuse_ingest.requests.post") as upstream_post:
            response = self.client.post(
                self.url,
                data=self.payload,
                content_type="application/x-protobuf",
                HTTP_AUTHORIZATION="Basic invalid",
            )

        self.assertEqual(response.status_code, 401)
        upstream_post.assert_not_called()

    def test_pending_agent_waits_for_a_valid_trace_accepted_by_the_collector(self):
        empty_batch = ExportTraceServiceRequest()
        empty_batch.resource_spans.add()
        invalid_batch = ExportTraceServiceRequest.FromString(self.payload)
        invalid_batch.resource_spans[0].scope_spans[0].spans[0].trace_id = bytes(16)
        rejected = ExportTraceServiceResponse(partial_success={"rejected_spans": 1})

        with patch("apps.core.views.langfuse_ingest.requests.post") as post:
            for payload, status, receipt in (
                (empty_batch.SerializeToString(), 200, b""),
                (invalid_batch.SerializeToString(), 200, b""),
                (self.payload, 200, rejected.SerializeToString()),
                (self.payload, 200, b"not an OTLP receipt"),
                (self.payload, 503, b""),
            ):
                with self.subTest(status=status, receipt=receipt):
                    post.return_value = SimpleNamespace(
                        status_code=status, content=receipt, headers={}
                    )
                    response = self.client.post(
                        self.url, data=payload, content_type="application/x-protobuf",
                        HTTP_AUTHORIZATION=self.authorization,
                    )
                    self.assertEqual(response.status_code, status)
                    self.agent.refresh_from_db()
                    self.assertEqual(self.agent.status, 2)

    @override_settings(AIVISION_OTLP_MEDIA_REQUEST_MAX_BYTES=1)
    def test_pilot_http_rejects_oversized_payload(self):
        response = self.client.post(
            "/api/public/pilot/v1/events", {"entries": []}, format="json",
            HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
        )
        self.assertEqual(response.status_code, 413)
        self.assertEqual(response.json(), {"message": "Pilot request exceeds ingestion limit"})

    def test_pilot_http_maps_request_and_usage_without_raw_event_copy(self):
        self.agent_type.config_guide = {"pilot": {"agent_id": "codex"}}
        self.agent_type.save(update_fields=["config_guide"])
        request = {
            "event.id": "request-1",
            "event.name": "llm.request",
            "time_unix_nano": "1796969440028000000",
            "gen_ai.agent.type": "codex",
            "gen_ai.session.id": "session-1",
            "gen_ai.turn.id": "turn-1",
            "gen_ai.step.id": "step-1",
            "trace_id": "a" * 32,
            "space.id": "untrusted-space",
            "user.id": "local-user",
        }
        reply = {
            **request, "event.id": "response-1", "event.name": "llm.response",
            "time_unix_nano": "1796969440564000000", "http.response.status_code": "200",
            "gen_ai.usage.input_tokens": "11575", "gen_ai.usage.output_tokens": "13",
            "gen_ai.usage.cache_read.input_tokens": "0", "agent.codex.new_field": '{"x":true}',
        }
        with patch("apps.core.views.pilot_ingest.requests.post") as post:
            post.return_value.status_code = 200
            post.return_value.content = b""
            for entries in ([request, reply], [reply]):
                result = self.client.post(
                    "/api/public/pilot/v1/events", {"entries": entries}, format="json",
                    HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
                )
                self.assertEqual(result.status_code, 200, result.content)

            def attributes(call):
                exported = ExportLogsServiceRequest.FromString(call.kwargs["data"])
                records = exported.resource_logs[0].scope_logs[0].log_records
                self.assertEqual(records[0].trace_id.hex(), "a" * 32)
                return [{item.key: item.value for item in record.attributes} for record in records]

            sent, received = attributes(post.call_args_list[0])
            self.assertEqual(post.call_args.args[0], "http://gateway.test/v1/logs")
            claims = verify_ingest_token(
                post.call_args.kwargs["headers"]["Authorization"].removeprefix("Bearer "),
                b"langfuse-compatibility-signing-secret",
            )
            self.assertEqual((claims["sp"], claims["aid"]), (self.space.uuid, self.agent.uuid))
            self.assertIs(claims.get("fwd"), True)
            self.assertEqual(sent["event.name"].string_value, "codex.api_request")
            self.assertEqual(sent["duration_ms"].double_value, 536)
            self.assertEqual(sent["http.response.status_code"].int_value, 200)
            self.assertNotIn("pilot.raw_event", sent)
            self.assertNotIn("duration_ms", received)
            self.assertNotIn("input_token_count", sent)
            self.assertEqual(received["event.name"].string_value, "codex.sse_event")
            self.assertEqual(received["event.kind"].string_value, "response.completed")
            self.assertEqual(received["input_token_count"].int_value, 11575)
            self.assertEqual(received["output_token_count"].int_value, 13)
            self.assertEqual(received["cached_token_count"].int_value, 0)
            self.assertEqual(received["gen_ai.turn.id"].string_value, "turn-1")
            self.assertNotIn("pilot.raw_event", received)
            self.assertNotIn("space.id", received)
            self.assertNotIn("user.id", received)
            self.assertEqual(post.call_count, 1)
            self.assertTrue(
                PilotForwardReceipt.objects.filter(
                    record_uid=received["log.record.uid"].string_value,
                    state=PilotForwardReceipt.State.SETTLED,
                ).exists()
            )

            post.reset_mock()
            result = self.client.post(
                "/api/public/pilot/v1/events",
                {
                    "entries": [
                        {**request, "event.id": "request-2"},
                        {**reply, "event.id": "response-dsh", "gen_ai.agent.type": "dsh"},
                    ]
                },
                format="json", HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(result.status_code, 200)
            self.assertEqual(result.json(), {
                "accepted": 1,
                "rejected": [{"app": "dsh", "reason": "missing_route", "count": 1}],
            })
            post.assert_called_once()

            post.return_value.content = ExportLogsServiceResponse(
                partial_success={"rejected_log_records": 1},
            ).SerializeToString()
            result = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": [{**request, "event.id": "request-3"}]},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(result.status_code, 200)
            self.assertEqual(result.json(), {
                "accepted": 0,
                "rejected": [{
                    "app": "codex",
                    "reason": "collector_rejected_records",
                    "count": 1,
                }],
            })

    def _pilot_http_events(self, count, prefix="event"):
        self.agent_type.config_guide = {"pilot": {"agent_id": "codex"}}
        self.agent_type.save(update_fields=["config_guide"])
        return [
            {
                "event.id": f"{prefix}-{index}",
                "event.name": "other",
                "time_unix_nano": str(1796969440028000000 + index),
                "gen_ai.agent.type": "codex",
            }
            for index in range(count)
        ]

    def test_pilot_http_accounts_for_collector_partial_success_without_retrying(self):
        with patch("apps.core.views.pilot_ingest.requests.post") as post:
            for rejected, expected in (
                (0, {"accepted": 2}),
                (1, {
                    "accepted": 1,
                    "rejected": [{
                        "app": "codex",
                        "reason": "collector_rejected_records",
                        "count": 1,
                    }],
                }),
                (2, {
                    "accepted": 0,
                    "rejected": [{
                        "app": "codex",
                        "reason": "collector_rejected_records",
                        "count": 2,
                    }],
                }),
                (99, {
                    "accepted": 0,
                    "rejected": [{
                        "app": "codex",
                        "reason": "collector_rejected_records",
                        "count": 2,
                    }],
                }),
            ):
                events = self._pilot_http_events(2, prefix=f"partial-{rejected}")
                with self.subTest(rejected=rejected):
                    post.reset_mock()
                    post.return_value = SimpleNamespace(
                        status_code=200,
                        content=ExportLogsServiceResponse(
                            partial_success={"rejected_log_records": rejected}
                        ).SerializeToString(),
                        headers={},
                    )
                    response = self.client.post(
                        "/api/public/pilot/v1/events", {"entries": events}, format="json",
                        HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
                    )
                    self.assertEqual(response.status_code, 200, response.content)
                    self.assertEqual(response.json(), expected)
                    post.assert_called_once()

    def _pilot_http_log_uids(self, payload):
        exported = ExportLogsServiceRequest.FromString(payload)
        return [
            {item.key: item.value for item in record.attributes}[
                "log.record.uid"
            ].string_value
            for resource in exported.resource_logs
            for scope in resource.scope_logs
            for record in scope.log_records
        ]

    def _assert_settled_receipts(self, record_uids):
        self.assertEqual(
            set(
                PilotForwardReceipt.objects.filter(
                    record_uid__in=record_uids,
                    state=PilotForwardReceipt.State.SETTLED,
                    expires_at__gt=timezone.now(),
                ).values_list("record_uid", flat=True)
            ),
            set(record_uids),
        )

    def test_pilot_http_replay_skips_settled_chunks_and_retains_receipts(self):
        events = self._pilot_http_events(3)
        partial = SimpleNamespace(
            status_code=200,
            content=ExportLogsServiceResponse(
                partial_success={"rejected_log_records": 1}
            ).SerializeToString(),
            headers={},
        )
        unavailable = SimpleNamespace(status_code=503, content=b"", headers={})
        with patch(
            "apps.core.views.pilot_ingest._FORWARD_MAX_RECORDS", 2
        ), patch("apps.core.views.pilot_ingest.requests.post") as post:
            post.side_effect = [partial, unavailable, unavailable]
            first = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": events},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(first.status_code, 503, first.content)
            self.assertEqual(
                first.json(),
                {
                    "accepted": 1,
                    "rejected": [
                        {
                            "app": "codex",
                            "reason": "collector_rejected_records",
                            "count": 1,
                        }
                    ],
                    "retryable": 1,
                },
            )
            self.assertEqual(first["Retry-After"], "5")
            self.assertEqual(post.call_count, 3)
            settled_uids = self._pilot_http_log_uids(
                post.call_args_list[0].kwargs["data"]
            )
            pending_uids = self._pilot_http_log_uids(
                post.call_args_list[1].kwargs["data"]
            )
            self.assertEqual(len(settled_uids), 2)
            self.assertEqual(len(pending_uids), 1)
            receipts = list(PilotForwardReceipt.objects.all())
            self.assertEqual(
                {receipt.record_uid for receipt in receipts},
                set(settled_uids),
            )
            self.assertTrue(
                all(receipt.expires_at > timezone.now() for receipt in receipts)
            )
            self.assertTrue(
                all(
                    receipt.state == PilotForwardReceipt.State.SETTLED
                    and receipt.owner is None
                    for receipt in receipts
                )
            )
            settled_expiries = {
                receipt.record_uid: receipt.expires_at for receipt in receipts
            }

            post.reset_mock()
            post.side_effect = None
            post.return_value = SimpleNamespace(
                status_code=200, content=b"", headers={}
            )
            replay = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": events},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(replay.status_code, 200, replay.content)
            self.assertEqual(replay.json(), {"accepted": 1})
            post.assert_called_once()
            self.assertEqual(
                self._pilot_http_log_uids(post.call_args.kwargs["data"]),
                pending_uids,
            )
            receipts = list(PilotForwardReceipt.objects.all())
            self.assertEqual(
                {receipt.record_uid for receipt in receipts},
                set(settled_uids + pending_uids),
            )
            self.assertTrue(
                all(receipt.expires_at > timezone.now() for receipt in receipts)
            )
            self.assertTrue(
                all(
                    receipt.state == PilotForwardReceipt.State.SETTLED
                    and receipt.owner is None
                    for receipt in receipts
                )
            )
            self.assertEqual(
                {
                    receipt.record_uid: receipt.expires_at
                    for receipt in receipts
                    if receipt.record_uid in settled_expiries
                },
                settled_expiries,
            )

            post.reset_mock()
            repeated = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": events},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(repeated.status_code, 200, repeated.content)
            self.assertEqual(repeated.json(), {"accepted": 0})
            post.assert_not_called()
            self.assertEqual(PilotForwardReceipt.objects.count(), 3)

    def test_pilot_http_replay_ignores_expired_receipts(self):
        events = self._pilot_http_events(1)
        with patch("apps.core.views.pilot_ingest.requests.post") as post:
            post.return_value = SimpleNamespace(
                status_code=200, content=b"", headers={}
            )
            first = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": events},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(first.status_code, 200, first.content)
            uids = self._pilot_http_log_uids(post.call_args.kwargs["data"])
            self.assertEqual(len(uids), 1)
            self.assertEqual(PilotForwardReceipt.objects.count(), 1)
            PilotForwardReceipt.objects.filter(record_uid=uids[0]).update(
                expires_at=timezone.now() - timedelta(seconds=1),
            )

            post.reset_mock()
            replay = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": events},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(replay.status_code, 200, replay.content)
            self.assertEqual(replay.json(), {"accepted": 1})
            post.assert_called_once()
            receipt = PilotForwardReceipt.objects.get(record_uid=uids[0])
            self.assertEqual(receipt.state, PilotForwardReceipt.State.SETTLED)
            self.assertIsNone(receipt.owner)
            self.assertGreater(receipt.expires_at, timezone.now())

    def test_pilot_http_overlapping_delivery_forwards_records_once(self):
        events = self._pilot_http_events(2)
        overlapping_response = None
        in_overlap = False

        def forward_with_overlap(*args, **kwargs):
            nonlocal overlapping_response, in_overlap
            if in_overlap:
                raise AssertionError("overlapping delivery was forwarded twice")
            in_overlap = True
            try:
                overlapping_response = self.client.post(
                    "/api/public/pilot/v1/events",
                    {"entries": events},
                    format="json",
                    HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
                )
            finally:
                in_overlap = False
            return SimpleNamespace(status_code=200, content=b"", headers={})

        with patch("apps.core.views.pilot_ingest.requests.post") as post:
            post.side_effect = forward_with_overlap
            first = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": events},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(first.status_code, 200, first.content)
            self.assertEqual(first.json(), {"accepted": 2})
            self.assertIsNotNone(overlapping_response)
            self.assertEqual(
                overlapping_response.status_code,
                503,
                overlapping_response.content,
            )
            self.assertEqual(
                overlapping_response.json(),
                {"accepted": 0, "retryable": 2},
            )
            self.assertEqual(post.call_count, 1)

            repeated = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": events},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(repeated.status_code, 200, repeated.content)
            self.assertEqual(repeated.json(), {"accepted": 0})
            self.assertEqual(post.call_count, 1)
        self.assertEqual(
            PilotForwardReceipt.objects.filter(
                state=PilotForwardReceipt.State.SETTLED
            ).count(),
            2,
        )

    def test_pilot_http_reclaims_expired_in_flight_claim(self):
        events = self._pilot_http_events(1)
        with patch("apps.core.views.pilot_ingest.requests.post") as post:
            post.return_value = SimpleNamespace(status_code=503, content=b"", headers={})
            first = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": events},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(first.status_code, 503, first.content)
            uids = self._pilot_http_log_uids(post.call_args.kwargs["data"])
            self.assertEqual(len(uids), 1)
            self.assertFalse(PilotForwardReceipt.objects.exists())
            PilotForwardReceipt.objects.create(
                record_uid=uids[0],
                state=PilotForwardReceipt.State.IN_FLIGHT,
                owner="dead-worker",
                expires_at=timezone.now() - timedelta(seconds=1),
            )

            post.reset_mock()
            post.return_value = SimpleNamespace(status_code=200, content=b"", headers={})
            recovered = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": events},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(recovered.status_code, 200, recovered.content)
            self.assertEqual(recovered.json(), {"accepted": 1})
            post.assert_called_once()
        receipt = PilotForwardReceipt.objects.get(record_uid=uids[0])
        self.assertEqual(receipt.state, PilotForwardReceipt.State.SETTLED)
        self.assertIsNone(receipt.owner)
        self.assertGreater(receipt.expires_at, timezone.now())

    def test_claim_forward_receipts_blocks_second_worker_until_lease_expiry(self):
        first = pilot_ingest_views._claim_forward_receipts(["record-1"], owner="worker-1")
        self.assertEqual(first, ({"record-1"}, set(), set()))
        second = pilot_ingest_views._claim_forward_receipts(["record-1"], owner="worker-2")
        self.assertEqual(second, (set(), set(), {"record-1"}))
        PilotForwardReceipt.objects.filter(record_uid="record-1").update(
            expires_at=timezone.now() - timedelta(seconds=1)
        )
        third = pilot_ingest_views._claim_forward_receipts(["record-1"], owner="worker-2")
        self.assertEqual(third, ({"record-1"}, set(), set()))

    def test_pilot_http_receipt_read_failure_defers_without_forwarding(self):
        events = self._pilot_http_events(2)
        with patch("apps.core.views.pilot_ingest.requests.post") as post:
            with patch.object(
                PilotForwardReceipt.objects,
                "filter",
                side_effect=DatabaseError("receipt read failed"),
            ):
                response = self.client.post(
                    "/api/public/pilot/v1/events",
                    {"entries": events},
                    format="json",
                    HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
                )
            self.assertEqual(response.status_code, 503, response.content)
            self.assertEqual(response.json(), {"accepted": 0, "retryable": 2})
            self.assertEqual(response["Retry-After"], "5")
            post.assert_not_called()
            self.assertFalse(PilotForwardReceipt.objects.exists())

            post.return_value = SimpleNamespace(status_code=200, content=b"", headers={})
            retry = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": events},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(retry.status_code, 200, retry.content)
            self.assertEqual(retry.json(), {"accepted": 2})
            post.assert_called_once()

    def test_pilot_http_claim_write_failure_defers_without_forwarding(self):
        events = self._pilot_http_events(2)
        with patch("apps.core.views.pilot_ingest.requests.post") as post:
            with patch.object(
                PilotForwardReceipt.objects,
                "bulk_create",
                side_effect=DatabaseError("claim write failed"),
            ):
                response = self.client.post(
                    "/api/public/pilot/v1/events",
                    {"entries": events},
                    format="json",
                    HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
                )
            self.assertEqual(response.status_code, 503, response.content)
            self.assertEqual(response.json(), {"accepted": 0, "retryable": 2})
            post.assert_not_called()
            self.assertFalse(PilotForwardReceipt.objects.exists())

            post.return_value = SimpleNamespace(status_code=200, content=b"", headers={})
            retry = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": events},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(retry.status_code, 200, retry.content)
            self.assertEqual(retry.json(), {"accepted": 2})
            post.assert_called_once()

    def test_pilot_http_settlement_write_failure_keeps_claims_and_pending_subset(self):
        events = self._pilot_http_events(3)
        original_update = QuerySet.update

        def fail_settlement(queryset, **kwargs):
            if (
                queryset.model is PilotForwardReceipt
                and kwargs.get("state") == PilotForwardReceipt.State.SETTLED
            ):
                raise DatabaseError("settlement write failed")
            return original_update(queryset, **kwargs)

        with patch(
            "apps.core.views.pilot_ingest._FORWARD_MAX_RECORDS", 2
        ), patch(
            "apps.core.views.pilot_ingest.requests.post"
        ) as post, patch.object(QuerySet, "update", fail_settlement):
            post.return_value = SimpleNamespace(status_code=200, content=b"", headers={})
            first = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": events},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(first.status_code, 503, first.content)
            self.assertEqual(first.json(), {"accepted": 0, "retryable": 3})
            self.assertEqual(post.call_count, 1)
            accepted_uids = set(
                self._pilot_http_log_uids(post.call_args.kwargs["data"])
            )
            in_flight = list(PilotForwardReceipt.objects.all())
            self.assertEqual(len(in_flight), 2)
            self.assertEqual(
                {receipt.record_uid for receipt in in_flight},
                accepted_uids,
            )
            self.assertTrue(
                all(
                    receipt.state == PilotForwardReceipt.State.IN_FLIGHT
                    and receipt.owner is not None
                    and receipt.expires_at > timezone.now()
                    for receipt in in_flight
                )
            )

        with patch("apps.core.views.pilot_ingest.requests.post") as post:
            post.return_value = SimpleNamespace(status_code=200, content=b"", headers={})
            retry = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": events},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(retry.status_code, 503, retry.content)
            self.assertEqual(retry.json(), {"accepted": 1, "retryable": 2})
            post.assert_called_once()
            retried_uids = self._pilot_http_log_uids(post.call_args.kwargs["data"])
            self.assertEqual(len(retried_uids), 1)
            self.assertNotIn(retried_uids[0], accepted_uids)

        PilotForwardReceipt.objects.filter(record_uid__in=accepted_uids).update(
            expires_at=timezone.now() - timedelta(seconds=1)
        )
        with patch("apps.core.views.pilot_ingest.requests.post") as post:
            post.return_value = SimpleNamespace(status_code=200, content=b"", headers={})
            recovered = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": events},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(recovered.status_code, 200, recovered.content)
            self.assertEqual(recovered.json(), {"accepted": 2})
            post.assert_called_once()
            self.assertEqual(
                set(self._pilot_http_log_uids(post.call_args.kwargs["data"])),
                accepted_uids,
            )
        self.assertEqual(
            PilotForwardReceipt.objects.filter(
                state=PilotForwardReceipt.State.SETTLED
            ).count(),
            3,
        )

    def test_cleanup_expired_receipts_preserves_refreshed_receipt(self):
        now = timezone.now()
        PilotForwardReceipt.objects.bulk_create(
            [
                PilotForwardReceipt(
                    record_uid="stale",
                    state=PilotForwardReceipt.State.SETTLED,
                    expires_at=now - timedelta(seconds=1),
                ),
                PilotForwardReceipt(
                    record_uid="refreshed",
                    state=PilotForwardReceipt.State.SETTLED,
                    expires_at=now - timedelta(seconds=1),
                ),
            ]
        )
        original_selection = pilot_ingest_views._expired_receipt_uids

        def stale_selection(selection_now):
            selected = original_selection(selection_now)
            PilotForwardReceipt.objects.filter(record_uid="refreshed").update(
                expires_at=selection_now + timedelta(hours=1)
            )
            return selected

        with patch(
            "apps.core.views.pilot_ingest._expired_receipt_uids",
            side_effect=stale_selection,
        ):
            pilot_ingest_views._cleanup_expired_receipts(now)

        self.assertFalse(PilotForwardReceipt.objects.filter(record_uid="stale").exists())
        self.assertTrue(
            PilotForwardReceipt.objects.filter(record_uid="refreshed").exists()
        )

    def test_pilot_http_warns_and_clamps_out_of_range_collector_rejections(self):
        with patch("apps.core.views.pilot_ingest.requests.post") as post, patch(
            "apps.core.views.pilot_ingest.logger.warning"
        ) as warning:
            for rejected, expected in (
                (-1, {"accepted": 2}),
                (
                    3,
                    {
                        "accepted": 0,
                        "rejected": [
                            {
                                "app": "codex",
                                "reason": "collector_rejected_records",
                                "count": 2,
                            }
                        ],
                    },
                ),
                (
                    99,
                    {
                        "accepted": 0,
                        "rejected": [
                            {
                                "app": "codex",
                                "reason": "collector_rejected_records",
                                "count": 2,
                            }
                        ],
                    },
                ),
            ):
                events = self._pilot_http_events(2, prefix=f"out-of-range-{rejected}")
                with self.subTest(rejected=rejected):
                    post.reset_mock()
                    warning.reset_mock()
                    post.return_value = SimpleNamespace(
                        status_code=200,
                        content=ExportLogsServiceResponse(
                            partial_success={"rejected_log_records": rejected}
                        ).SerializeToString(),
                        headers={},
                    )
                    response = self.client.post(
                        "/api/public/pilot/v1/events",
                        {"entries": events},
                        format="json",
                        HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
                    )
                    self.assertEqual(response.status_code, 200, response.content)
                    self.assertEqual(response.json(), expected)
                    post.assert_called_once()
                    out_of_range = [
                        call
                        for call in warning.call_args_list
                        if "out-of-range" in str(call.args[0])
                    ]
                    self.assertEqual(len(out_of_range), 1)
                    self.assertEqual(out_of_range[0].args[1:], (rejected, 2))
                    self._assert_settled_receipts(
                        self._pilot_http_log_uids(post.call_args.kwargs["data"])
                    )

            for rejected in (0, 1, 2):
                events = self._pilot_http_events(2, prefix=f"in-range-{rejected}")
                with self.subTest(rejected=rejected):
                    post.reset_mock()
                    warning.reset_mock()
                    post.return_value = SimpleNamespace(
                        status_code=200,
                        content=ExportLogsServiceResponse(
                            partial_success={"rejected_log_records": rejected}
                        ).SerializeToString(),
                        headers={},
                    )
                    response = self.client.post(
                        "/api/public/pilot/v1/events",
                        {"entries": events},
                        format="json",
                        HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
                    )
                    self.assertEqual(response.status_code, 200, response.content)
                    self.assertFalse(
                        any(
                            "out-of-range" in str(call.args[0])
                            for call in warning.call_args_list
                        )
                    )
                    self._assert_settled_receipts(
                        self._pilot_http_log_uids(post.call_args.kwargs["data"])
                    )

    def test_pilot_http_retries_only_transient_collector_failures(self):
        for status in (429, 500, 502, 503, 504):
            with self.subTest(status=status), patch(
                "apps.core.views.pilot_ingest.requests.post"
            ) as post:
                events = self._pilot_http_events(1, prefix=f"status-{status}")
                post.return_value = SimpleNamespace(
                    status_code=status, content=b"", headers={}
                )
                response = self.client.post(
                    "/api/public/pilot/v1/events", {"entries": events}, format="json",
                    HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
                )
                self.assertEqual(response.status_code, 503, response.content)
                self.assertEqual(response.json(), {"accepted": 0, "retryable": 1})
                self.assertEqual(response["Retry-After"], "5")
                self.assertEqual(post.call_count, 2)
                self.assertFalse(PilotForwardReceipt.objects.exists())

        events = self._pilot_http_events(1, prefix="eventual-success")
        with patch("apps.core.views.pilot_ingest.requests.post") as post:
            post.side_effect = [
                SimpleNamespace(status_code=503, content=b"", headers={}),
                SimpleNamespace(status_code=200, content=b"", headers={}),
            ]
            response = self.client.post(
                "/api/public/pilot/v1/events", {"entries": events}, format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(response.status_code, 200, response.content)
            self.assertEqual(response.json(), {"accepted": 1})
            self.assertEqual(post.call_count, 2)
            self._assert_settled_receipts(
                self._pilot_http_log_uids(post.call_args.kwargs["data"])
            )

        events = self._pilot_http_events(1, prefix="invalid-receipt")
        with patch("apps.core.views.pilot_ingest.requests.post") as post:
            post.return_value = SimpleNamespace(
                status_code=200, content=b"not an OTLP receipt", headers={}
            )
            response = self.client.post(
                "/api/public/pilot/v1/events", {"entries": events}, format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(response.status_code, 503, response.content)
            self.assertEqual(response.json(), {"accepted": 0, "retryable": 1})
            self.assertEqual(post.call_count, 2)
            invalid_uids = self._pilot_http_log_uids(post.call_args.kwargs["data"])
            self.assertFalse(
                PilotForwardReceipt.objects.filter(record_uid__in=invalid_uids).exists()
            )

    def test_pilot_http_does_not_retry_permanent_collector_rejections(self):
        for status in (400, 401, 403, 413, 422):
            with self.subTest(status=status), patch(
                "apps.core.views.pilot_ingest.requests.post"
            ) as post:
                events = self._pilot_http_events(1, prefix=f"permanent-{status}")
                post.return_value = SimpleNamespace(
                    status_code=status, content=b"", headers={}
                )
                response = self.client.post(
                    "/api/public/pilot/v1/events", {"entries": events}, format="json",
                    HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
                )
                self.assertEqual(response.status_code, 200, response.content)
                self.assertEqual(response.json(), {
                    "accepted": 0,
                    "rejected": [{
                        "app": "codex",
                        "reason": "collector_rejected_records",
                        "count": 1,
                    }],
                })
                self.assertNotIn("Retry-After", response)
                post.assert_called_once()
                self._assert_settled_receipts(
                    self._pilot_http_log_uids(post.call_args.kwargs["data"])
                )

    def test_pilot_http_deduplicates_uids_within_a_chunk(self):
        events = self._pilot_http_events(3, prefix="duplicate-chunk")
        entries = [events[0], events[1], events[0]]
        expected_uids = [
            pilot_ingest_views._record_uid(
                entry, agent_id=self.agent.uuid, topic=None
            )
            for entry in (events[0], events[1])
        ]
        with patch(
            "apps.core.views.pilot_ingest._FORWARD_MAX_RECORDS", 3
        ), patch("apps.core.views.pilot_ingest.requests.post") as post:
            post.return_value = SimpleNamespace(
                status_code=200, content=b"", headers={}
            )
            response = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": entries},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(response.status_code, 200, response.content)
            self.assertEqual(response.json(), {"accepted": 2})
            post.assert_called_once()
            self.assertEqual(
                self._pilot_http_log_uids(post.call_args.kwargs["data"]),
                expected_uids,
            )
        self._assert_settled_receipts(expected_uids)
        self.assertEqual(PilotForwardReceipt.objects.count(), 2)

    def test_pilot_http_deduplicates_uids_across_a_chunk_boundary(self):
        events = self._pilot_http_events(3, prefix="duplicate-boundary")
        entries = [events[0], events[1], events[2], events[0]]
        expected_uids = [
            pilot_ingest_views._record_uid(
                entry, agent_id=self.agent.uuid, topic=None
            )
            for entry in events
        ]
        with patch(
            "apps.core.views.pilot_ingest._FORWARD_MAX_RECORDS", 2
        ), patch("apps.core.views.pilot_ingest.requests.post") as post:
            post.return_value = SimpleNamespace(
                status_code=200, content=b"", headers={}
            )
            response = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": entries},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(response.status_code, 200, response.content)
            self.assertEqual(response.json(), {"accepted": 3})
            self.assertEqual(post.call_count, 2)
            self.assertEqual(
                [
                    self._pilot_http_log_uids(call.kwargs["data"])
                    for call in post.call_args_list
                ],
                [expected_uids[:2], expected_uids[2:]],
            )

            post.reset_mock()
            replay = self.client.post(
                "/api/public/pilot/v1/events",
                {"entries": entries},
                format="json",
                HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
            )
            self.assertEqual(replay.status_code, 200, replay.content)
            self.assertEqual(replay.json(), {"accepted": 0})
            post.assert_not_called()
        self._assert_settled_receipts(expected_uids)
        self.assertEqual(PilotForwardReceipt.objects.count(), 3)

    def test_pilot_http_splits_large_uploads_and_only_times_matched_model_calls(self):
        self.agent_type.config_guide = {"pilot": {"agent_id": "opencode"}}
        self.agent_type.save(update_fields=["config_guide"])
        start = 1796969440028000000
        base = {
            "gen_ai.agent.type": "opencode",
            "gen_ai.session.id": "session",
            "gen_ai.turn.id": "turn",
            "gen_ai.step.id": "call",
            "time_unix_nano": str(start),
        }
        events = [
            {**base, "event.id": "req", "event.name": "llm.request", "gen_ai.turn.start": "true",
             "gen_ai.request.id": "provider-request-1"},
            {**base, "event.id": "res", "event.name": "llm.response",
             "time_unix_nano": str(start + 12_500_000)},
            {**base, "event.id": "other-response", "event.name": "llm.response",
             "gen_ai.step.id": "unmatched", "gen_ai.turn.end": "true",
             "time_unix_nano": str(start + 23_000_000)},
            {**base, "event.id": "read", "event.name": "tool.result",
             "gen_ai.tool.name": "read", "gen_ai.tool.call.duration": "9"},
            {**base, "event.id": "unknown-tool", "event.name": "tool.result",
             "gen_ai.tool.name": "custom_tool"},
            {**base, "event.id": "mcp-tool", "event.name": "tool.result",
             "gen_ai.tool.name": "lookup", "mcp.server_id": "search", "mcp.tool_name": "lookup"},
            {**base, "event.id": "conflicting-start", "event.name": "llm.request",
             "gen_ai.step.id": "conflicting", "gen_ai.request.id": "a"},
            {**base, "event.id": "conflicting-end", "event.name": "llm.response",
             "gen_ai.step.id": "conflicting", "gen_ai.request.id": "b",
             "time_unix_nano": str(start + 12_500_000)},
        ]
        events.append(events[0].copy())
        events.extend({**base, "event.id": f"other-{n}", "event.name": "other"} for n in range(1024))
        with patch("apps.core.views.pilot_ingest.requests.post") as post:
            post.return_value.status_code = 200
            post.return_value.content = b""
            result = self.client.post(
                "/api/public/pilot/v1/events", {"entries": events}, format="json",
                HTTP_X_AIVISION_PILOT_OPENCODE=self.authorization,
            )
        self.assertEqual(result.json(), {"accepted": 1032})
        self.assertEqual(post.call_count, 11)
        forwarded_uids = [
            uid
            for call in post.call_args_list
            for uid in self._pilot_http_log_uids(call.kwargs["data"])
        ]
        self.assertEqual(len(forwarded_uids), 1032)
        self.assertEqual(len(set(forwarded_uids)), 1032)
        first = ExportLogsServiceRequest.FromString(post.call_args_list[0].kwargs["data"])
        records = first.resource_logs[0].scope_logs[0].log_records
        self.assertEqual(len(records), 100)
        fields = [{item.key: item.value for item in record.attributes} for record in records[:8]]
        self.assertEqual(fields[0]["gen_ai.turn.start"].string_value, "true")
        self.assertEqual(fields[1]["duration_ms"].double_value, 12.5)
        self.assertEqual(fields[1]["pilot.operation.started_at_unix_nano"].string_value, str(start))
        self.assertEqual(
            fields[1]["pilot.operation.ended_at_unix_nano"].string_value, str(start + 12_500_000)
        )
        self.assertNotIn("duration_ms", fields[2])
        self.assertEqual(fields[2]["pilot.duration_state"].string_value, "unknown")
        self.assertEqual(fields[2]["gen_ai.turn.end"].string_value, "true")
        self.assertEqual(fields[2]["pilot.turn.elapsed_ms"].double_value, 23)
        self.assertEqual(fields[3]["agentic.tool.type"].string_value, "builtin")
        self.assertEqual(fields[4]["agentic.tool.type"].string_value, "unknown")
        self.assertNotIn("duration_ms", fields[4])
        self.assertEqual(fields[5]["agentic.tool.type"].string_value, "mcp")
        self.assertNotIn("duration_ms", fields[7])

    def test_pilot_http_preserves_explicit_request_status_in_batch_and_split_delivery(self):
        self.agent_type.config_guide = {"pilot": {"agent_id": "codex"}}
        self.agent_type.save(update_fields=["config_guide"])
        request = {
            "event.id": "request-1",
            "event.name": "llm.request",
            "time_unix_nano": "1796969440028000000",
            "gen_ai.agent.type": "codex",
            "gen_ai.session.id": "session-1",
            "gen_ai.turn.id": "turn-1",
            "gen_ai.step.id": "step-1",
            "trace_id": "a" * 32,
            "http.response.status_code": "200",
        }
        reply = {
            **request,
            "event.id": "response-1",
            "event.name": "llm.response",
            "time_unix_nano": "1796969440564000000",
            "http.response.status_code": "503",
        }

        def exported(call):
            payload = ExportLogsServiceRequest.FromString(call.kwargs["data"])
            records = payload.resource_logs[0].scope_logs[0].log_records
            return [
                {item.key: item.value for item in record.attributes}
                for record in records
            ]

        with patch("apps.core.views.pilot_ingest.requests.post") as post:
            post.return_value.status_code = 200
            post.return_value.content = b""
            split_request = {**request, "event.id": "request-2"}
            split_reply = {**reply, "event.id": "response-2"}
            for entries in ([request, reply], [split_request], [split_reply]):
                result = self.client.post(
                    "/api/public/pilot/v1/events", {"entries": entries}, format="json",
                    HTTP_X_AIVISION_PILOT_CODEX=self.authorization,
                )
                self.assertEqual(result.status_code, 200, result.content)

            self.assertEqual(post.call_count, 3)
            paired_request, paired_reply = exported(post.call_args_list[0])
            split_request = exported(post.call_args_list[1])[0]
            split_reply = exported(post.call_args_list[2])[0]

            self.assertEqual(paired_request["http.response.status_code"].int_value, 200)
            self.assertEqual(split_request["http.response.status_code"].int_value, 200)
            self.assertEqual(paired_request["duration_ms"].double_value, 536)
            self.assertEqual(paired_reply["http.response.status_code"].int_value, 503)
            self.assertEqual(split_reply["http.response.status_code"].int_value, 503)

    def test_pilot_codex_otlp_routes_with_project_key_and_preserves_call_evidence(self):
        self.agent_type.agent_product = "Codex"
        self.agent_type.config_guide = {"pilot": {"agent_id": "codex"}}
        self.agent_type.save(update_fields=["agent_product", "config_guide"])
        self.agent.agent_product = "Codex"
        self.agent.save(update_fields=["agent_product"])
        self.space_key.onboarding_agent = self.agent
        self.space_key.save(update_fields=["onboarding_agent"])
        self.datasource.config = {"agent_product_filter": "Codex"}
        self.datasource.save(update_fields=["config"])

        request = ExportTraceServiceRequest()
        resource = request.resource_spans.add()
        for key, value in {
            "service.name": "loongsuite-pilot-codex",
            "service.namespace": "loongsuite-pilot",
            "service.version": "1.22.0",
            "gen_ai.agent.type": "codex",
            "ant.agent.product": "WrongProduct",
        }.items():
            resource.resource.attributes.add(key=key).value.string_value = value
        scope = resource.scope_spans.add()
        scope.scope.name = "@loongsuite/otel-util-genai"
        trace_id = b"a" * 16
        sentinel = bytes.fromhex("0000000000000001")
        root_id = b"b" * 8
        root = scope.spans.add(
            trace_id=trace_id, span_id=root_id, parent_span_id=sentinel
        )
        root.attributes.add(key="gen_ai.span.kind").value.string_value = "ENTRY"
        model = scope.spans.add(trace_id=trace_id, span_id=b"c" * 8, parent_span_id=root_id)
        model.attributes.add(key="gen_ai.span.kind").value.string_value = "LLM"
        model.attributes.add(key="gen_ai.request.model").value.string_value = "test-model"
        model.attributes.add(key="gen_ai.usage.input_tokens").value.int_value = 11
        model.attributes.add(key="gen_ai.usage.output_tokens").value.int_value = 7
        model.attributes.add(key="product").value.string_value = "WrongProduct"
        model.attributes.add(key="product").value.string_value = "DuplicateProduct"
        tool = scope.spans.add(trace_id=trace_id, span_id=b"d" * 8, parent_span_id=root_id)
        tool.attributes.add(key="gen_ai.span.kind").value.string_value = "TOOL"
        tool.status.code = 2

        other_scope = resource.scope_spans.add()
        other_scope.scope.name = "unrelated-instrumentation"
        other_scope.spans.add().CopyFrom(root)
        other_scope.spans[0].trace_id = b"e" * 16
        other_scope.spans[0].span_id = b"e" * 8

        external_trace_id = b"f" * 16
        external_root = scope.spans.add()
        external_root.CopyFrom(root)
        external_root.trace_id = external_trace_id
        other_scope.spans.add(trace_id=external_trace_id, span_id=sentinel)

        wrong_space = Space.objects.create(
            name="Other Space", type=2, scope=1, creator=self.user
        )
        other_key, prefix, key_hash = SpaceKey.generate_key()
        SpaceKey.objects.create(space=wrong_space, key_prefix=prefix, key_hash=key_hash)
        wrong_authorization = "Basic " + base64.b64encode(
            f"{self.agent.uuid}:{other_key}".encode()
        ).decode()
        payload = gzip.compress(request.SerializeToString())

        with patch("apps.core.views.langfuse_ingest.requests.post") as post:
            post.return_value = SimpleNamespace(status_code=200, content=b"", headers={})
            for authorization, expected_status in (
                (wrong_authorization, 404),
                (self.authorization, 200),
            ):
                response = self.client.post(
                    self.url,
                    data=payload,
                    content_type="application/x-protobuf",
                    HTTP_CONTENT_ENCODING="gzip",
                    HTTP_AUTHORIZATION=authorization,
                )
                self.assertEqual(response.status_code, expected_status, response.content)
            post.assert_called_once()

        forwarded = post.call_args.kwargs
        self.assertEqual(forwarded["headers"]["Content-Encoding"], "gzip")
        token = forwarded["headers"]["Authorization"].removeprefix("Bearer ")
        claims = verify_ingest_token(token, b"langfuse-compatibility-signing-secret")
        self.assertEqual(
            (claims["sp"], claims["aid"], claims["ap"]),
            (self.space.uuid, self.agent.uuid, "Codex"),
        )
        output = ExportTraceServiceRequest.FromString(gzip.decompress(forwarded["data"]))
        resource = output.resource_spans[0]
        resources = {item.key: item.value.string_value for item in resource.resource.attributes}
        self.assertEqual(resources["ant.agent.product"], "Codex")
        self.assertEqual(resources["service.namespace"], "loongsuite-pilot")
        for forwarded_scope in resource.scope_spans:
            for span in forwarded_scope.spans:
                self.assertEqual(
                    [item.value.string_value for item in span.attributes if item.key == "product"],
                    ["Codex"],
                )
        root, model, tool, external_root = resource.scope_spans[0].spans
        self.assertEqual(root.parent_span_id, b"")
        self.assertEqual(
            (model.parent_span_id, tool.parent_span_id), (root.span_id, root.span_id)
        )
        self.assertEqual(tool.status.code, 2)
        self.assertEqual(resource.scope_spans[1].spans[0].parent_span_id, sentinel)
        self.assertEqual(external_root.parent_span_id, sentinel)
        usage = {item.key: item.value.int_value for item in model.attributes}
        self.assertEqual(usage["gen_ai.usage.input_tokens"], 11)
        self.assertEqual(usage["gen_ai.usage.output_tokens"], 7)
        self.assertFalse(any(item.key.startswith("gen_ai.usage.") for item in tool.attributes))

    def test_pilot_routes_respect_application_and_key_scope(self):
        other_space = Space.objects.create(name="Team", type=2, scope=1, creator=self.user)

        def project(product, app, space, agent_type=None):
            if agent_type is None:
                agent_type = AgentTypeConfig.objects.create(
                    agent_product=product, agent_name=product, setup_mode="CLI",
                    config_guide={"pilot": {"agent_id": app}},
                )
                DataSource.objects.create(
                    agent_type=agent_type, datasource_type="traces", source_system="signoz",
                    enabled=1, is_default=1, config={"agent_product_filter": product},
                )
            agent = create_test_agent(
                space=space, agent_type=agent_type, agent_product=product, status=2
            )
            raw, prefix, key_hash = SpaceKey.generate_key()
            key = SpaceKey.objects.create(
                space=space, onboarding_agent=agent, key_prefix=prefix, key_hash=key_hash,
            )
            return agent, key, raw

        def basic(agent, raw):
            return "Basic " + base64.b64encode(f"{agent.uuid}:{raw}".encode()).decode()

        def payload(*apps):
            request = ExportTraceServiceRequest()
            for app in apps:
                resource = request.resource_spans.add()
                attributes = resource.resource.attributes
                attributes.add(key="service.namespace").value.string_value = "loongsuite-pilot"
                attributes.add(key="gen_ai.agent.type").value.string_value = app
                resource.scope_spans.add().spans.add(trace_id=b"a" * 16, span_id=b"b" * 8)
            return gzip.compress(request.SerializeToString())

        codex, codex_key, codex_raw = project("Codex", "codex", self.space)
        opencode, _, opencode_raw = project("OpenCode", "opencode", self.space)
        team_opencode, _, team_opencode_raw = project("OpenCode", "opencode", other_space, opencode.agent_type)
        team_codex, _, team_codex_raw = project("Codex", "codex", other_space, codex.agent_type)
        antigravity, _, antigravity_raw = project("Antigravity", "antigravity", self.space)
        legacy_cli, _, legacy_cli_raw = project("AntigravityCLI", "antigravity-cli", other_space)
        routes = {"HTTP_X_AIVISION_PILOT_CODEX": basic(codex, codex_raw)}
        antigravity_route = {"HTTP_X_AIVISION_PILOT_ANTIGRAVITY": basic(antigravity, antigravity_raw)}
        legacy_route = {"HTTP_X_AIVISION_PILOT_ANTIGRAVITY_CLI": basic(legacy_cli, legacy_cli_raw)}

        def send(body, **headers):
            return self.client.post(
                self.url, data=body, content_type="application/x-protobuf",
                HTTP_CONTENT_ENCODING="gzip", **headers,
            )

        with patch("apps.core.views.langfuse_ingest.requests.post") as post:
            post.return_value = SimpleNamespace(status_code=200, content=b"", headers={})
            local_routes = {**routes, "HTTP_X_AIVISION_PILOT_OPENCODE": basic(opencode, opencode_raw)}
            cross_space_routes = {**routes, "HTTP_X_AIVISION_PILOT_OPENCODE": basic(team_opencode, team_opencode_raw)}
            projects = (codex, opencode, team_opencode, team_codex)
            for index, (app, headers) in enumerate((
                ("codex-session", local_routes),
                ("opencode", local_routes),
                ("opencode", cross_space_routes),
                ("codex", {"HTTP_X_AIVISION_PILOT_CODEX": basic(team_codex, team_codex_raw)}),
            )):
                response = send(payload(app), **headers)
                self.assertEqual(response.status_code, 200, response.content)
                for project_index, agent in enumerate(projects):
                    agent.refresh_from_db()
                    self.assertEqual(agent.status, 1 if project_index <= index else 2)
            for target, call in zip(projects, post.call_args_list, strict=True):
                token = call.kwargs["headers"]["Authorization"].removeprefix("Bearer ")
                claims = verify_ingest_token(token, b"langfuse-compatibility-signing-secret")
                self.assertEqual((claims["sp"], claims["aid"]), (target.space.uuid, target.uuid))

            for app, headers, target in (
                ("antigravity", antigravity_route, antigravity),
                ("antigravity-cli", legacy_route, legacy_cli),
                ("antigravity-cli", antigravity_route, antigravity),
                ("antigravity-cli", {**antigravity_route, **legacy_route}, legacy_cli),
            ):
                response = send(payload(app), **headers)
                self.assertEqual(response.status_code, 200, response.content)
                forwarded = post.call_args.kwargs
                token = forwarded["headers"]["Authorization"].removeprefix("Bearer ")
                claims = verify_ingest_token(token, b"langfuse-compatibility-signing-secret")
                self.assertEqual((claims["sp"], claims["aid"], claims["ap"]), (
                    target.space.uuid, target.uuid, target.agent_product,
                ))
                request = ExportTraceServiceRequest.FromString(gzip.decompress(forwarded["data"]))
                resources = {
                    item.key: item.value.string_value for item in request.resource_spans[0].resource.attributes
                }
                self.assertEqual(resources["gen_ai.agent.type"], app)
                self.assertEqual(resources["ant.agent.product"], target.agent_product)

            post.reset_mock()
            shared_routes = {
                "HTTP_X_AIVISION_PILOT_CODEX": basic(codex, self.raw_key),
                "HTTP_X_AIVISION_PILOT_OPENCODE": basic(opencode, self.raw_key),
            }
            for app, headers, target in (
                ("codex", shared_routes, codex),
                ("opencode", shared_routes, opencode),
                ("codex", {"HTTP_AUTHORIZATION": basic(codex, self.raw_key)}, codex),
            ):
                response = send(payload(app), **headers)
                self.assertEqual(response.status_code, 200, response.content)
                token = post.call_args.kwargs["headers"]["Authorization"].removeprefix("Bearer ")
                claims = verify_ingest_token(token, b"langfuse-compatibility-signing-secret")
                self.assertEqual((claims["sp"], claims["aid"]), (self.space.uuid, target.uuid))

            post.reset_mock()
            for body, headers, status in (
                (payload("opencode"), routes, 403),
                (payload("codex"), {"HTTP_AUTHORIZATION": basic(opencode, opencode_raw)}, 403),
                (payload("codex"), {"HTTP_X_AIVISION_PILOT_CODEX": basic(opencode, opencode_raw)}, 403),
                (payload("codex"), {"HTTP_X_AIVISION_PILOT_CODEX": basic(opencode, codex_raw)}, 404),
                (payload("codex"), {"HTTP_X_AIVISION_PILOT_CODEX": basic(team_codex, codex_raw)}, 404),
                (payload("codex"), {"HTTP_X_AIVISION_PILOT_CODEX": basic(team_codex, self.raw_key)}, 404),
                (payload("codex"), {"HTTP_X_AIVISION_PILOT_CODEX": basic(opencode, self.raw_key)}, 403),
                (payload("codex", "opencode"), routes, 400),
                (payload("codex"), {"HTTP_AUTHORIZATION": self.authorization}, 403),
                (gzip.compress(self.payload), routes, 400),
                (payload("antigravity"), legacy_route, 403),
                (payload("antigravity-cli"), {
                    "HTTP_X_AIVISION_PILOT_ANTIGRAVITY": basic(legacy_cli, legacy_cli_raw),
                }, 403),
                (payload("antigravity-cli"), {
                    **antigravity_route, "HTTP_X_AIVISION_PILOT_ANTIGRAVITY_CLI": "Basic invalid",
                }, 401),
            ):
                response = send(body, **headers)
                self.assertEqual(response.status_code, status, response.content)
            codex_key.enabled = False
            codex_key.save(update_fields=["enabled"])
            self.assertEqual(send(payload("codex"), **routes).status_code, 401)
            post.assert_not_called()

    def test_ingest_uses_trusted_datasource_filter_not_agent_routing_id(self):
        self.datasource.config = {"agent_product_filter": "ConfiguredLangfuseRows"}
        self.datasource.save(update_fields=["config"])
        with patch("apps.core.views.langfuse_ingest.requests.post") as post:
            post.return_value = SimpleNamespace(
                status_code=200, content=b"", headers={}
            )
            response = self.client.post(
                self.url,
                data=self.payload,
                content_type="application/x-protobuf",
                HTTP_AUTHORIZATION=self.authorization,
            )
        self.assertEqual(response.status_code, 200, response.content)
        forwarded = ExportTraceServiceRequest.FromString(post.call_args.kwargs["data"])
        values = {
            item.key: item.value.string_value
            for item in forwarded.resource_spans[0].resource.attributes
        }
        self.assertEqual(values["ant.agent.product"], "ConfiguredLangfuseRows")
        token = post.call_args.kwargs["headers"]["Authorization"].removeprefix(
            "Bearer "
        )
        self.assertEqual(
            verify_ingest_token(token, b"langfuse-compatibility-signing-secret")["ap"],
            "langfuse",
        )

    def test_missing_storage_filter_rejects_ingest_before_forwarding(self):
        for configuration in ({}, {"agent_product_filter": "   "}):
            self.datasource.config = configuration
            self.datasource.save(update_fields=["config"])
            with patch("apps.core.views.langfuse_ingest.requests.post") as post:
                post.return_value = SimpleNamespace(
                    status_code=200, content=b"", headers={}
                )
                response = self.client.post(
                    self.url,
                    data=self.payload,
                    content_type="application/x-protobuf",
                    HTTP_AUTHORIZATION=self.authorization,
                )
            self.assertEqual(response.status_code, 503, response.content)
            self.assertIn("agent_product_filter", response.json()["error"])
            post.assert_not_called()

    def test_trace_query_resolves_each_langfuse_project(self):
        second_agent = create_test_agent(
            space=self.space,
            agent_type=self.agent_type,
            agent_product="langfuse",
            name="Second Langfuse Project",
            custom_name="Second Langfuse Project",
            status=2,
        )

        resolved_first = resolve_space_agent_for_query(
            self.space,
            "langfuse",
            agent_uuid=self.agent.uuid,
            active_statuses=(1, 2),
        )
        resolved_second = resolve_space_agent_for_query(
            self.space,
            "langfuse",
            agent_uuid=second_agent.uuid,
            active_statuses=(1, 2),
        )

        self.assertEqual(resolved_first.pk, self.agent.pk)
        self.assertEqual(resolved_second.pk, second_agent.pk)


class LangfuseAutoPromoteTests(TestCase):
    """后台兜底：Pending Agent 有对应 agent_product 的 trace 数据时自动升级为已接入。

    修复场景：用户在 onboarding 页面创建 Agent（langfuse 应用、nvidia-nemo-relay
    等）后离开，trace 数据在之后才上报，status 停留在 Pending(2) 而不会自动
    升级。trace 列表查询发现真实数据时，应将匹配的 Pending Agent 提升为已接入(1)。
    """

    def setUp(self):
        super().setUp()
        self.user = create_local_user("langfuse-auto-promote")
        self.space = Space.objects.create(
            name="Langfuse Auto Promote",
            type=1,
            scope=1,
            creator=self.user,
            status=1,
        )
        create_test_space_member(space=self.space, user=self.user, role=1)
        self.agent_type = AgentTypeConfig.objects.create(
            agent_name="langfuse",
            agent_product="langfuse",
            runtime_type="langfuse-sdk",
            category="CUSTOM",
            setup_mode="LANGFUSE",
            display_scope="ALL",
            status=1,
        )
        self.agent = create_test_agent(
            space=self.space,
            agent_type=self.agent_type,
            agent_product="langfuse",
            name="langfuse_test_trace",
            custom_name="langfuse_test_trace",
            status=2,
        )

    def _service_with_provider(self, total_items: int) -> TraceQueryService:
        svc = TraceQueryService()
        provider = Mock()
        provider.list_traces.return_value = {
            "data": [{"id": "t1"}] if total_items > 0 else [],
            "meta": {"totalItems": total_items},
        }
        svc.register_provider("signoz", provider, source_systems=("signoz",))
        return svc

    def test_trace_list_with_data_promotes_pending_langfuse_agent(self):
        svc = self._service_with_provider(total_items=1)
        result = svc.list_traces(
            space=self.space,
            user=self.user,
            query_params={"agent_product": "langfuse", "page": 1, "limit": 1},
            source_system_override="signoz",
        )
        self.assertEqual(result["meta"]["totalItems"], 1)
        self.agent.refresh_from_db()
        self.assertEqual(self.agent.status, 1)

    def test_trace_list_without_data_keeps_pending_status(self):
        svc = self._service_with_provider(total_items=0)
        svc.list_traces(
            space=self.space,
            user=self.user,
            query_params={"agent_product": "langfuse", "page": 1, "limit": 1},
            source_system_override="signoz",
        )
        self.agent.refresh_from_db()
        self.assertEqual(self.agent.status, 2)

    def test_relay_pending_agent_is_promoted_by_own_trace_data(self):
        """nvidia-nemo-relay（setup_mode=OTHER）有 trace 时同样自动升级。"""
        relay_type = AgentTypeConfig.objects.create(
            agent_name="nvidia-nemo-relay",
            agent_product="nvidia-nemo-relay",
            runtime_type="signoz",
            category="CUSTOM",
            setup_mode="OTHER",
            display_scope="HIDDEN",
            status=1,
        )
        relay = create_test_agent(
            space=self.space,
            agent_type=relay_type,
            agent_product="nvidia-nemo-relay",
            name="relay_test_trace",
            status=2,
        )
        svc = self._service_with_provider(total_items=1)
        svc.list_traces(
            space=self.space,
            user=self.user,
            query_params={
                "agent_product": "nvidia-nemo-relay",
                "page": 1,
                "limit": 1,
            },
            source_system_override="signoz",
        )
        relay.refresh_from_db()
        self.assertEqual(relay.status, 1)
        # 查询未命中 langfuse，langfuse Pending Agent 不受影响
        self.agent.refresh_from_db()
        self.assertEqual(self.agent.status, 2)

    def test_other_product_pending_agent_is_not_promoted(self):
        """升级严格按 agent_product 隔离：查 codex 的数据只升级 codex 自身。"""
        other_type = AgentTypeConfig.objects.create(
            agent_name="codex",
            agent_product="codex",
            runtime_type="codex",
            category="BUILT_IN",
            setup_mode="AUTO",
            display_scope="ALL",
            status=1,
        )
        other = create_test_agent(
            space=self.space,
            agent_type=other_type,
            agent_product="codex",
            name="codex",
            status=2,
        )
        svc = self._service_with_provider(total_items=1)
        svc.list_traces(
            space=self.space,
            user=self.user,
            query_params={"agent_product": "codex", "page": 1, "limit": 1},
            source_system_override="signoz",
        )
        other.refresh_from_db()
        self.assertEqual(other.status, 1)
        # langfuse agent 不被别的产品的查询牵连
        self.agent.refresh_from_db()
        self.assertEqual(self.agent.status, 2)

    def test_promotion_triggers_personal_diagnosis_sync(self):
        with patch(
            "apps.core.trace_query.service.sync_personal_diagnosis_after_commit"
        ) as mock_sync:
            svc = self._service_with_provider(total_items=1)
            svc.list_traces(
                space=self.space,
                user=self.user,
                query_params={
                    "agent_product": "langfuse",
                    "page": 1,
                    "limit": 1,
                },
                source_system_override="signoz",
            )
            self.agent.refresh_from_db()
            self.assertEqual(self.agent.status, 1)
            mock_sync.assert_called_once()
