from datetime import timedelta

from django.test import override_settings
from django.utils import timezone
from rest_framework.test import APIClient

from apps.core.models import (
    Agent,
    AgentInstallation,
    AgentTypeConfig,
    Space,
    SpaceKey,
    SpaceMember,
)
from apps.core.services.ingest_token import verify_ingest_token
from apps.core.tests.helpers import (
    SpaceKeyTestCase,
    create_local_user,
    create_test_agent,
    create_test_space_member,
)


@override_settings(
    AIVISION_INGEST_SECRET="test-browser-installation-signing-secret",
    AIVISION_OTLP_INGEST_ENDPOINT="http://gateway.test/v1/traces",
)
class BrowserAgentInstallationTests(SpaceKeyTestCase):
    def setUp(self):
        super().setUp()
        self.user = create_local_user("browser-install-user")
        self.space = Space.objects.create(
            name="Installation", type=2, creator=self.user
        )
        self.member = create_test_space_member(space=self.space, user=self.user, role=2)
        self.kind = AgentTypeConfig.objects.create(
            agent_name="CODEX",
            agent_product="Codex",
            setup_mode="CLI",
            category="CUSTOM",
            config_guide={"schema": "v2", "plugin_key": "codex", "sections": []},
        )
        self.agent = create_test_agent(
            space=self.space, agent_type=self.kind, agent_product="Codex", status=2
        )
        self.browser = APIClient()
        self.browser.force_authenticate(user=self.user)
        self.path = f"/api/v1/spaces/{self.space.uuid}/agents/{self.agent.uuid}"

    def issue(self, **body):
        response = self.browser.post(
            self.path + "/installation-tokens", body, format="json"
        )
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(response["Cache-Control"], "no-store")
        return response.data["data"]["installation_token"]

    def exchange(self, ticket, *, desktop_route=False, **overrides):
        return APIClient().post(
            "/openapi/v1/agent-installations/desktop/exchange" if desktop_route else "/openapi/v1/agent-installations/exchange",
            {"space_id": self.space.uuid, "agent_uuid": self.agent.uuid, **overrides},
            format="json",
            HTTP_AUTHORIZATION=f"Bearer {ticket}",
        )

    def machine(self):
        ticket = self.issue()
        response = self.exchange(ticket)
        self.assertEqual(response.status_code, 200, response.data)
        data = response.data["data"]
        client = APIClient()
        client.credentials(HTTP_AUTHORIZATION=f"Bearer {data['agent_credential']}")
        return client, ticket, data

    def mint(self, client, agent_uuid=None):
        return client.post(
            "/openapi/v1/ingest-tokens",
            {
                "agent_uuid": agent_uuid or self.agent.uuid,
            },
            format="json",
        )

    def test_installation_token_response_pins_canonical_base_url(self):
        # The install card fills {baseUrl} from this field instead of guessing
        # window.location.origin, so the command's --base-url equals the origin
        # catalog.json builds artifact URLs from and the installer's same-origin
        # download check passes regardless of which port serves the UI.
        with self.settings(AIVISION_PUBLIC_BASE_URL="http://127.0.0.1:8001/"):
            pinned = self.browser.post(
                self.path + "/installation-tokens", {}, format="json"
            ).data["data"]
        self.assertEqual(pinned["base_url"], "http://127.0.0.1:8001")
        # Unset (single-origin): fall back to the request origin, still matching
        # what catalog.json resolves for the same request.
        with self.settings(AIVISION_PUBLIC_BASE_URL=""):
            derived = self.browser.post(
                self.path + "/installation-tokens", {}, format="json"
            ).data["data"]
        self.assertEqual(derived["base_url"], "http://testserver")

    def test_desktop_checks_both_destinations_before_superseding_or_consuming_grants(self):
        self.agent.agent_product = "MiniMaxCode"
        self.agent.save(update_fields=["agent_product"])
        ticket_path = self.path + "/installation-tokens"
        surface = {"installation_surface": "desktop"}
        secure_base, secure_ingest = "https://vision.test", "https://gateway.test:4318/v1/traces"
        # Both clients use the same installation record and exchange protocol.
        with self.settings(AIVISION_PUBLIC_BASE_URL=secure_base, AIVISION_OTLP_INGEST_ENDPOINT=secure_ingest):
            ticket = self.issue(**surface)
        for base, endpoint, fields in (
            ("http://vision.test:8080", secure_ingest, ["base_url"]),
            (secure_base, "http://gateway.test:4318", ["endpoint"]),
            ("http://vision.test", "http://gateway.test", ["base_url", "endpoint"]),
            (secure_base, "https://user:pass@gateway.test", ["endpoint"]),
            (secure_base, "https://gateway.test:65536", ["endpoint"]),
            ("https://xn--zzzzzzzz.test", secure_ingest, ["base_url"]),
            ("https://\u0301vision.test", secure_ingest, ["base_url"]),
            (secure_base, "https://gate\u200dway.test:4318", ["endpoint"]),
            (secure_base, "https://gateway.test/?", ["endpoint"]),
        ):
            with self.subTest(fields=fields), self.settings(AIVISION_PUBLIC_BASE_URL=base, AIVISION_OTLP_INGEST_ENDPOINT=endpoint):
                for response in (self.browser.post(ticket_path, surface, format="json"),
                                 self.exchange(ticket, desktop_route=True), self.exchange(ticket)):
                    self.assertEqual(response.status_code, 409)
                    self.assertEqual(response.data["message"], "MINIMAX_DESKTOP_DESTINATIONS_UNAVAILABLE")
                    self.assertEqual(response.data["data"], {"available": False, "invalid_fields": fields})
                grant = AgentInstallation.objects.get()
                self.assertTrue(grant.enabled)
                self.assertIsNone(grant.exchanged_at)
                self.assertIsNone(grant.credential_hash)
        with self.settings(AIVISION_PUBLIC_BASE_URL="http://localhost:8000", AIVISION_OTLP_INGEST_ENDPOINT="http://[::1]:4318"):
            self.assertEqual(self.exchange(ticket, desktop_route=True).status_code, 200)
            self.assertEqual(self.exchange(ticket).status_code, 401)

    def test_desktop_supports_internationalized_destinations_in_both_forms(self):
        self.agent.agent_product = "MiniMaxCode"
        self.agent.save(update_fields=["agent_product"])
        for base, endpoint in (
            ("https://xn--fa-hia.test", "https://faß.test:4318"),
            ("https://faß.test", "https://xn--fa-hia.test:4318"),
            ("https://☕.test", "https://xn--53h.test"),
        ):
            with self.subTest(base=base), self.settings(
                AIVISION_PUBLIC_BASE_URL=base, AIVISION_OTLP_INGEST_ENDPOINT=endpoint
            ):
                ticket = self.issue(installation_surface="desktop")
                result = self.exchange(ticket, desktop_route=True)
                self.assertEqual(result.status_code, 200)
                self.assertEqual(result.data["data"]["endpoint"], endpoint)

    def test_old_minimax_grants_use_the_redeeming_client_surface(self):
        self.agent.agent_product = "MiniMaxCode"
        self.agent.save(update_fields=["agent_product"])
        with self.settings(AIVISION_PUBLIC_BASE_URL="https://vision.test", AIVISION_OTLP_INGEST_ENDPOINT="http://gateway.test:4318"):
            legacy = self.issue()
            self.assertEqual(self.exchange(legacy, desktop_route=True).status_code, 409)
            self.assertEqual(self.exchange(legacy).status_code, 200)
            another = self.issue()
            self.assertEqual(self.exchange(another, desktop_route=True).status_code, 409)
        with self.settings(AIVISION_PUBLIC_BASE_URL="http://127.0.0.1:8080", AIVISION_OTLP_INGEST_ENDPOINT="https://gateway.test"):
            self.assertEqual(self.exchange(another, desktop_route=True).status_code, 200)

    def test_desktop_exchange_requires_a_scoped_minimax_grant(self):
        self.assertEqual(self.exchange("invalid", desktop_route=True).status_code, 401)
        ticket = self.issue()
        self.assertEqual(self.browser.post(self.path + "/installation-tokens", {"installation_surface": "desktop"}, format="json").status_code, 400)
        self.assertEqual(self.exchange(ticket, desktop_route=True, space_id="other").status_code, 403)
        self.assertEqual(self.exchange(ticket, desktop_route=True).status_code, 400)
        self.assertEqual(self.exchange(ticket).status_code, 200)

    def test_personal_and_team_install_without_creating_space_keys(self):
        for kind in (1, 2):
            with self.subTest(space_type=kind):
                self.space.type = kind
                self.space.save()
                self.agent.status = 2
                self.agent.save()
                machine, ticket, data = self.machine()
                self.assertFalse(SpaceKey.objects.exists())
                claims = verify_ingest_token(data["token"])
                self.assertEqual(claims["sp"], self.space.uuid)
                self.assertEqual(claims["aid"], self.agent.uuid)
                self.assertEqual(self.mint(machine).status_code, 200)
                self.agent.refresh_from_db()
                self.assertEqual(self.agent.status, 2)
                grant = AgentInstallation.objects.get(
                    token_hash=AgentInstallation.digest(ticket)
                )
                self.assertEqual(
                    grant.credential_hash,
                    AgentInstallation.digest(data["agent_credential"]),
                )
                self.assertNotIn(ticket, str(grant.__dict__))
                self.assertNotIn(data["agent_credential"], str(grant.__dict__))
                response = machine.post(
                    f"/openapi/v1/agents/{self.agent.uuid}/installation-complete"
                )
                self.assertEqual(response.status_code, 200, response.data)
                self.agent.refresh_from_db()
                self.assertEqual(self.agent.status, 1)

    def test_observer_and_outsider_cannot_issue_installation_commands(self):
        self.member.role = 3
        self.member.save()
        self.assertEqual(
            self.browser.post(self.path + "/installation-tokens").status_code, 403
        )
        outsider = create_local_user("install-outsider")
        self.browser.force_authenticate(user=outsider)
        self.assertEqual(
            self.browser.post(self.path + "/installation-tokens").status_code, 404
        )
        self.assertFalse(AgentInstallation.objects.exists())

    def test_grant_is_one_use_and_cannot_be_redeemed_in_another_space_or_agent(self):
        ticket = self.issue()
        for change in ({"space_id": "other"}, {"agent_uuid": "other"}):
            self.assertEqual(self.exchange(ticket, **change).status_code, 403)
        response = self.exchange(ticket)
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(self.exchange(ticket).status_code, 401)

    def test_expired_grant_is_rejected_but_installed_credential_remains_valid(self):
        ticket = self.issue()
        AgentInstallation.objects.update(
            expires_at=timezone.now() - timedelta(seconds=1)
        )
        self.assertEqual(self.exchange(ticket).status_code, 401)
        machine, _, _ = self.machine()
        AgentInstallation.objects.update(expires_at=timezone.now() - timedelta(days=30))
        self.assertEqual(self.mint(machine).status_code, 200)

    def test_new_command_invalidates_unused_command_and_keeps_installed_machine(self):
        machine, _, _ = self.machine()
        unused = self.issue()
        current = self.issue()
        self.assertEqual(self.exchange(unused).status_code, 401)
        self.assertEqual(self.exchange(current).status_code, 200)
        self.assertEqual(self.mint(machine).status_code, 200)

    def test_agent_credential_cannot_query_data_or_authorize_another_agent(self):
        machine, _, _ = self.machine()
        other = create_test_agent(
            space=self.space, agent_type=self.kind, agent_product="Other"
        )
        self.assertEqual(self.mint(machine, other.uuid).status_code, 404)
        self.assertEqual(
            machine.post(
                f"/openapi/v1/agents/{other.uuid}/installation-complete",
                {},
                format="json",
            ).status_code,
            404,
        )
        self.assertEqual(
            machine.get(f"/openapi/v1/spaces/{self.space.uuid}/agents").status_code, 401
        )

    def test_removal_revokes_grants_and_credentials_even_after_readding_agent(self):
        machine, _, _ = self.machine()
        unused = self.issue()
        response = self.browser.post(self.path + "/disable")
        self.assertEqual(response.data["code"], 0, response.data)
        self.assertEqual(self.mint(machine).status_code, 401)
        self.assertEqual(self.exchange(unused).status_code, 401)
        restored = self.browser.post(
            f"/api/v1/spaces/{self.space.uuid}/agents/create",
            {"agent_product": "Codex", "name": "Browser Agent"},
            format="json",
        )
        self.assertEqual(restored.data["code"], 0, restored.data)
        self.assertEqual(self.mint(machine).status_code, 401)
        fresh, _, _ = self.machine()
        self.assertEqual(self.mint(fresh).status_code, 200)

    def test_native_installation_reconciles_reused_pilot_registration(self):
        original_uuid = self.agent.uuid
        binding_id = self.agent.observation_subject_binding_id
        self.agent.metadata = {
            "onboarding_source": "pilot",
            "pilot_app_id": "codex",
            "unrelated": {"preserve": True},
        }
        self.agent.save(update_fields=["metadata", "gmt_modified"])

        removed = self.browser.post(self.path + "/disable")
        self.assertEqual(removed.data["code"], 0, removed.data)
        reused = self.browser.post(
            f"/api/v1/spaces/{self.space.uuid}/agents/create",
            {"agent_product": "Codex"},
            format="json",
        )
        self.assertEqual(reused.data["code"], 0, reused.data)
        self.assertEqual(reused.data["data"]["agent_uuid"], str(original_uuid))
        self.agent.refresh_from_db()
        self.assertEqual(self.agent.status, 2)
        self.assertEqual(self.agent.metadata["onboarding_source"], "pilot")

        machine, _, _ = self.machine()
        confirm_url = (
            f"/openapi/v1/agents/{self.agent.uuid}/installation-complete"
        )
        for _ in range(2):
            response = machine.post(confirm_url, {}, format="json")
            self.assertEqual(response.status_code, 200, response.data)
            self.agent.refresh_from_db()
            self.assertEqual(self.agent.status, 1)
            self.assertEqual(self.agent.metadata, {
                "onboarding_source": "native",
                "unrelated": {"preserve": True},
            })

        self.assertEqual(self.agent.uuid, original_uuid)
        self.assertEqual(self.agent.observation_subject_binding_id, binding_id)
        self.assertEqual(Agent.objects.filter(space=self.space).count(), 1)

    def test_issuer_permission_changes_prevent_exchange_and_renewal(self):
        machine, _, _ = self.machine()
        unused = self.issue()
        SpaceMember.objects.filter(pk=self.member.pk).update(role=3)
        self.assertEqual(self.exchange(unused).status_code, 401)
        self.assertEqual(self.mint(machine).status_code, 401)

    def test_unconfigured_signing_does_not_consume_grant(self):
        ticket = self.issue()
        with override_settings(AIVISION_INGEST_SECRET=""):
            self.assertEqual(self.exchange(ticket).status_code, 500)
        grant = AgentInstallation.objects.get(
            token_hash=AgentInstallation.digest(ticket)
        )
        self.assertIsNone(grant.exchanged_at)
        self.assertIsNone(grant.credential_hash)
        self.assertEqual(self.exchange(ticket).status_code, 200)
