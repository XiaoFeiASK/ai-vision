from io import StringIO
from unittest.mock import patch

from django.core.management import CommandError, call_command
from django.test import TestCase
from django.utils import timezone

from apps.core.management.commands.configure_powercontext_server import (
    AGENT_NAME,
    AGENT_PRODUCT,
    CONFIG_GUIDE,
)
from apps.core.models import AgentTypeConfig, DataSource, Space
from apps.core.tests.helpers import create_local_user, create_test_agent
from apps.core.trace_query.routing import resolve_trace_route


class ConfigurePowerContextServerTests(TestCase):
    endpoint = "http://signoz-query:8080"

    def configure(self):
        output = StringIO()
        call_command(
            "configure_powercontext_server",
            endpoint=self.endpoint + "/",
            stdout=output,
        )
        return output.getvalue()

    @patch.dict("os.environ", {"SIGNOZ_API_KEY": "test-key"}, clear=False)
    def test_creates_dedicated_identity_and_three_service_routes(self):
        self.configure()

        identity = AgentTypeConfig.objects.get(agent_name=AGENT_NAME)
        self.assertEqual(identity.agent_product, AGENT_PRODUCT)
        self.assertEqual(identity.runtime_type, "powercontext-server")
        self.assertEqual(identity.display_name, "PowerContext Server")
        self.assertEqual(identity.icon, "/assets/agents/powercontext.png")
        self.assertEqual(identity.display_scope, "ALL")
        self.assertEqual(identity.category, "CUSTOM")
        self.assertEqual(identity.setup_mode, "OTHER")
        self.assertTrue(identity.capabilities["service_identity"])
        self.assertTrue(identity.capabilities["memory_provider"])
        self.assertTrue(identity.capabilities["supports_dashboard"])
        self.assertTrue(identity.capabilities["supports_trace"])
        self.assertEqual(identity.config_guide, CONFIG_GUIDE)
        self.assertEqual(identity.config_guide["schema"], "v2")
        self.assertNotIn("plugin_key", identity.config_guide)
        self.assertTrue(identity.config_guide["sections"])
        verification = identity.config_guide["sections"][1]
        self.assertEqual(verification["type"], "verification")
        steps = verification["steps"]
        self.assertTrue(any("API Keys" in step for step in steps))
        self.assertTrue(any("Create query key" in step for step in steps))
        self.assertFalse(any("Write key" in step for step in steps))
        self.assertTrue(any("OTEL_EXPORTER_OTLP_ENDPOINT" in step for step in steps))
        self.assertTrue(any("/api/public/otel" in step for step in steps))
        self.assertTrue(
            any("OTEL_EXPORTER_OTLP_HEADERS" in step for step in steps)
        )
        self.assertEqual(identity.status, 1)
        self.assertIsNone(identity.gmt_deleted)

        routes = DataSource.objects.filter(agent_type=identity, source_system="signoz")
        self.assertEqual(
            set(routes.values_list("datasource_type", flat=True)),
            {"traces", "logs", "metrics"},
        )
        for route in routes:
            self.assertEqual(route.enabled, 1)
            self.assertEqual(route.is_default, 0)
            self.assertIsNone(route.gmt_deleted)
            self.assertEqual(route.config["endpoint"], self.endpoint)
            self.assertEqual(route.config["agent_product_filter"], AGENT_PRODUCT)
            self.assertEqual(route.config["api_key"], "test-key")

    @patch.dict("os.environ", {"SIGNOZ_API_KEY": "test-key"}, clear=False)
    def test_keeps_the_existing_space_default_route_for_whole_space_queries(self):
        owner = create_local_user("powercontext-route-owner")
        space = Space.objects.create(
            name="PowerContext Route Space",
            type=2,
            scope=1,
            creator=owner,
            status=1,
        )
        codex = AgentTypeConfig.objects.create(
            agent_name="CODEX",
            agent_product="Codex",
            runtime_type="codex",
            status=1,
        )
        codex_route = DataSource.objects.create(
            agent_type=codex,
            datasource_type="traces",
            source_system="signoz",
            enabled=1,
            is_default=0,
            config={
                "endpoint": "http://codex-query",
                "agent_product_filter": "Codex",
                "api_key": "codex-key",
            },
        )
        create_test_agent(
            space=space,
            agent_type=codex,
            agent_product=codex.agent_product,
            name="Codex",
            status=1,
        )
        self.assertEqual(resolve_trace_route(space)[1], codex_route)

        self.configure()

        identity = AgentTypeConfig.objects.get(agent_name=AGENT_NAME)
        create_test_agent(
            space=space,
            agent_type=identity,
            agent_product=AGENT_PRODUCT,
            name=identity.display_name,
            status=2,
        )
        service_route = DataSource.objects.get(
            agent_type=identity,
            datasource_type="traces",
            source_system="signoz",
        )

        self.assertEqual(service_route.is_default, 0)
        self.assertEqual(resolve_trace_route(space), ("signoz", codex_route))

    @patch.dict("os.environ", {"SIGNOZ_API_KEY": "test-key"}, clear=False)
    def test_is_idempotent(self):
        self.configure()
        first = AgentTypeConfig.objects.get(agent_name=AGENT_NAME)
        first_routes = list(
            DataSource.objects.filter(agent_type=first)
            .order_by("datasource_type")
            .values_list("id", flat=True)
        )

        self.configure()

        self.assertEqual(AgentTypeConfig.objects.filter(agent_name=AGENT_NAME).count(), 1)
        self.assertEqual(
            list(
                DataSource.objects.filter(agent_type=first)
                .order_by("datasource_type")
                .values_list("id", flat=True)
            ),
            first_routes,
        )

    @patch.dict("os.environ", {"SIGNOZ_API_KEY": "test-key"}, clear=False)
    def test_restores_soft_deleted_and_disabled_identity(self):
        identity = AgentTypeConfig.objects.create(
            agent_name=AGENT_NAME,
            agent_product=AGENT_PRODUCT,
            status=0,
            gmt_deleted=timezone.now(),
        )

        self.configure()

        identity.refresh_from_db()
        self.assertEqual(identity.status, 1)
        self.assertIsNone(identity.gmt_deleted)
        self.assertEqual(identity.display_name, "PowerContext Server")

    @patch.dict("os.environ", {"SIGNOZ_API_KEY": "test-key"}, clear=False)
    def test_converges_an_existing_identity(self):
        identity = AgentTypeConfig.objects.create(
            agent_name=AGENT_NAME,
            agent_product=AGENT_PRODUCT,
            runtime_type="other",
            display_name="Old name",
            display_scope="PERSONAL",
            category="BUILT_IN",
            setup_mode="AUTO",
            status=1,
        )

        self.configure()

        identity.refresh_from_db()
        self.assertEqual(identity.runtime_type, "powercontext-server")
        self.assertEqual(identity.display_name, "PowerContext Server")
        self.assertEqual(identity.display_scope, "ALL")
        self.assertEqual(identity.category, "CUSTOM")
        self.assertEqual(identity.setup_mode, "OTHER")
        self.assertEqual(identity.config_guide, CONFIG_GUIDE)

    @patch.dict("os.environ", {"SIGNOZ_API_KEY": "test-key"}, clear=False)
    def test_conflicting_agent_name_is_rejected_without_side_effects(self):
        AgentTypeConfig.objects.create(
            agent_name=AGENT_NAME,
            agent_product="another-product",
        )

        with self.assertRaises(CommandError) as error:
            self.configure()

        self.assertIn(AGENT_NAME, str(error.exception))
        self.assertEqual(DataSource.objects.count(), 0)

    @patch.dict("os.environ", {"SIGNOZ_API_KEY": "test-key"}, clear=False)
    def test_another_active_identity_cannot_reuse_the_product_key(self):
        AgentTypeConfig.objects.create(
            agent_name="OTHER_POWERCONTEXT",
            agent_product=AGENT_PRODUCT,
        )

        with self.assertRaises(CommandError) as error:
            self.configure()

        self.assertIn(AGENT_PRODUCT, str(error.exception))
        self.assertFalse(
            AgentTypeConfig.objects.filter(agent_name=AGENT_NAME).exists()
        )
        self.assertEqual(DataSource.objects.count(), 0)

    @patch.dict("os.environ", {"SIGNOZ_API_KEY": "test-key"}, clear=False)
    def test_datasource_failure_rolls_back_the_identity(self):
        with patch(
            "apps.core.management.commands.configure_powercontext_server.call_command",
            side_effect=CommandError("datasource failed"),
        ):
            with self.assertRaises(CommandError):
                self.configure()

        self.assertFalse(
            AgentTypeConfig.objects.filter(agent_name=AGENT_NAME).exists()
        )
        self.assertEqual(DataSource.objects.count(), 0)

    @patch.dict("os.environ", {"SIGNOZ_API_KEY": "test-key"}, clear=False)
    def test_does_not_change_other_identities(self):
        other = AgentTypeConfig.objects.create(
            agent_name="CODEX",
            agent_product="Codex",
            display_name="Codex",
            status=1,
        )
        route = DataSource.objects.create(
            agent_type=other,
            datasource_type="traces",
            source_system="signoz",
            enabled=1,
            is_default=1,
            config={
                "endpoint": "http://other-query",
                "agent_product_filter": "Codex",
                "api_key": "other-key",
            },
        )

        self.configure()

        other.refresh_from_db()
        route.refresh_from_db()
        self.assertEqual(other.display_name, "Codex")
        self.assertEqual(route.config["endpoint"], "http://other-query")
        self.assertEqual(route.config["agent_product_filter"], "Codex")
        self.assertEqual(route.config["api_key"], "other-key")
