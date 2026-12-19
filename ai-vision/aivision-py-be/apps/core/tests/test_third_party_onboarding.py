import hashlib
import json
import tarfile
from importlib import import_module
from io import BytesIO, StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import MagicMock, patch

from django.core.management import CommandError, call_command
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from django.test import override_settings
from requests import Response, Timeout
from rest_framework.test import APIClient

from apps.core.models import (
    Agent, AgentTypeConfig, DataSource, ObservationSubjectBinding, PlatformConfig, Space, SpaceKey,
)
from apps.core.services.plugin_artifacts import plugin_catalog
from apps.core.services.pilot_catalog import PACKAGE_NAME, RELEASE_API_URL, RELEASES_URL, STATE_CODE, catalog_state
from apps.core.tests.helpers import (
    SpaceKeyTestCase,
    create_local_user,
    create_test_agent,
    create_test_space_member,
)
from apps.core.trace_query.routing import get_trace_datasource
from apps.core.trace_query.signoz.provider import SignozTraceProvider
from apps.core.trace_query.types import TraceListQuery


class ThirdPartyOnboardingTests(SpaceKeyTestCase):
    def setUp(self):
        super().setUp()
        self.user = create_local_user("onboard-user", name="Plugin Tester")
        self.space = Space.objects.create(
            name="Onboarding", type=1, scope=1, creator=self.user, status=1
        )
        create_test_space_member(space=self.space, user=self.user, role=1)
        self.kind = AgentTypeConfig.objects.create(
            agent_name="CODEX",
            agent_product="Codex",
            setup_mode="CLI",
            category="CUSTOM",
            config_guide={"schema": "v2", "plugin_key": "codex", "sections": []},
            status=1,
        )
        self.agent = create_test_agent(
            space=self.space,
            agent_type=self.kind,
            agent_product="Codex",
            name="Codex",
            status=2,
        )

    def test_pilot_release_errors_preserve_last_good_catalog_before_download(self):
        previous = {"version": "1.0.0", "sha256": "a" * 64, "definitions": {"kimi": {"id": "kimi"}}}
        PlatformConfig.objects.create(platform_code=STATE_CODE, platform_name="Pilot", config=previous)

        def assert_rejected(result, message):
            with patch("apps.core.services.pilot_catalog.requests.get", side_effect=[result]) as download, \
                    patch("apps.core.services.pilot_catalog.read_package") as parse:
                with self.assertRaisesMessage(CommandError, message):
                    call_command("sync_pilot_catalog", endpoint="http://query.test")
            self.assertEqual([call.args[0] for call in download.call_args_list], [RELEASE_API_URL])
            parse.assert_not_called()
            self.assertEqual(catalog_state(), previous)

        for status in (403, 429):
            with self.subTest(status=status):
                response = Response()
                response.status_code = status
                assert_rejected(response, str(status))
        with self.subTest(error="timeout"):
            assert_rejected(Timeout("release request timed out"), "release request timed out")
        for fields in ({}, {"digest": "sha256:abc"}, {"digest": "sha512:" + "a" * 64}):
            with self.subTest(fields=fields):
                response = Response()
                response.status_code = 200
                response._content = json.dumps({
                    "tag_name": "v2.0.0", "assets": [{"name": PACKAGE_NAME, **fields}],
                }).encode()
                assert_rejected(response, "SHA-256 digest")

    @patch.dict("os.environ", {"SIGNOZ_API_KEY": "test-placeholder"})
    def test_latest_pilot_package_adds_new_market_agent_and_reuses_last_good_catalog(self):
        package = BytesIO()
        with tarfile.open(fileobj=package, mode="w:gz") as archive:
            manifest = b'{"name":"loongsuite-pilot","version":"99.0.0"}'
            member = tarfile.TarInfo("loongsuite-pilot/package.json")
            member.size = len(manifest)
            archive.addfile(member, BytesIO(manifest))
            for app, mode, platform, command in (
                ("aaaa", "hook", "win32", "aaaa-cli"),
                ("kimi-cli", "hook", "linux", "kimi"),
                ("cursor-cli", "hook", "linux", "cursor-agent"),
                ("only-detected", "detection-only", "linux", "only-detected"),
            ):
                definition = json.dumps({
                    "id": app, "displayName": f"Pilot {app}", "deployMode": mode,
                    "platforms": [platform], "detection": {"commands": [command]},
                }).encode()
                member = tarfile.TarInfo(f"loongsuite-pilot/agents.d/{app}.json")
                member.size = len(definition)
                archive.addfile(member, BytesIO(definition))
        args = {"endpoint": "http://query.test", "stdout": StringIO()}
        digest = hashlib.sha256(package.getvalue()).hexdigest()
        release_response = MagicMock()
        release_response.json.return_value = {
            "tag_name": "v99.0.0",
            "assets": [{"name": "loongsuite-pilot.tar.gz", "digest": f"sha256:{digest}"}],
        }
        package_response = MagicMock()
        package_response.__enter__.return_value = package_response
        package_response.iter_content.return_value = [package.getvalue()]
        with patch(
            "apps.core.services.pilot_catalog.requests.get",
            side_effect=[release_response, package_response, release_response],
        ) as download:
            call_command("sync_pilot_catalog", **args)
            call_command("sync_pilot_catalog", **args)
            self.assertEqual([call.args[0] for call in download.call_args_list], [
                RELEASE_API_URL,
                f"{RELEASES_URL}/download/v99.0.0/loongsuite-pilot.tar.gz",
                RELEASE_API_URL,
            ])
            package_response.iter_content.assert_called_once()

        client = APIClient()
        client.force_authenticate(user=self.user)
        response = client.get("/api/v1/agent-types")
        self.assertEqual(response.status_code, 200)
        entries = {item["agent_product"]: item for item in response.data["data"]}
        entry = entries["aaaa"]
        self.assertEqual(entry["display_name"], "Pilot aaaa")
        self.assertEqual(entry["display_scope"], "ALL")
        self.assertEqual(entry["config_guide"]["pilot"], {
            "agent_id": "aaaa", "platforms": ["windows"], "cli_command": "aaaa-cli",
        })
        self.assertNotIn("only-detected", entries)
        self.assertNotIn("cursor-cli", entries)
        self.assertNotIn("kimi-cli", entries)
        response = client.post(f"/api/v1/spaces/{self.space.uuid}/agents/create", {"agent_product": "aaaa"}, format="json")
        self.assertEqual(response.status_code, 200, response.data)
        agent = Agent.objects.get(uuid=response.data["data"]["agent_uuid"])
        self.assertEqual(get_trace_datasource(self.space, agent_product=agent.agent_product).config["agent_product_filter"], "aaaa")

        self.assertEqual(catalog_state()["sha256"], digest)
        release_response.json.return_value["tag_name"] = "v99.1.0"
        updated = BytesIO()
        with tarfile.open(fileobj=updated, mode="w:gz") as archive:
            manifest = b'{"name":"loongsuite-pilot","version":"99.1.0"}'
            member = tarfile.TarInfo("loongsuite-pilot/package.json")
            member.size = len(manifest)
            archive.addfile(member, BytesIO(manifest))
        package_response.iter_content.return_value = [updated.getvalue()]
        with patch(
            "apps.core.services.pilot_catalog.requests.get", side_effect=[release_response, package_response],
        ), patch("apps.core.services.pilot_catalog.read_package") as parse:
            with self.assertRaisesMessage(CommandError, "SHA-256 does not match the GitHub release"):
                call_command("sync_pilot_catalog", **args)
        parse.assert_not_called()
        self.assertEqual(catalog_state()["sha256"], digest)
        self.assertTrue(AgentTypeConfig.objects.active_shared_runtime().filter(agent_product="aaaa", display_scope="ALL").exists())

    @override_settings(AIVISION_PUBLIC_BASE_URL="")
    @patch.dict("os.environ", {"SIGNOZ_API_KEY": "test-placeholder"})
    def test_retired_pilot_only_agent_is_hidden_from_creation_and_preserves_binding(self):
        def package(version, agent_id):
            archive = BytesIO()
            with tarfile.open(fileobj=archive, mode="w:gz") as tar:
                manifest = json.dumps({
                    "name": "loongsuite-pilot",
                    "version": version,
                }).encode()
                member = tarfile.TarInfo("loongsuite-pilot/package.json")
                member.size = len(manifest)
                tar.addfile(member, BytesIO(manifest))
                definition = json.dumps({
                    "id": agent_id,
                    "displayName": f"Pilot {agent_id}",
                    "deployMode": "hook",
                    "platforms": ["linux"],
                    "detection": {"commands": [agent_id]},
                }).encode()
                member = tarfile.TarInfo(
                    f"loongsuite-pilot/agents.d/{agent_id}.json"
                )
                member.size = len(definition)
                tar.addfile(member, BytesIO(definition))
            return archive.getvalue()

        def release(version, archive):
            digest = hashlib.sha256(archive).hexdigest()
            response = MagicMock()
            response.json.return_value = {
                "tag_name": f"v{version}",
                "assets": [{
                    "name": "loongsuite-pilot.tar.gz",
                    "digest": f"sha256:{digest}",
                }],
            }
            package_response = MagicMock()
            package_response.__enter__.return_value = package_response
            package_response.iter_content.return_value = [archive]
            return response, package_response

        first_release, first_package = release(
            "99.0.0", package("99.0.0", "retired-agent")
        )
        second_release, second_package = release(
            "99.1.0", package("99.1.0", "current-agent")
        )
        args = {"endpoint": "http://query.test", "stdout": StringIO()}
        with patch(
            "apps.core.services.pilot_catalog.requests.get",
            side_effect=[
                first_release,
                first_package,
                second_release,
                second_package,
            ],
        ):
            call_command("sync_pilot_catalog", **args)
            client = APIClient()
            client.force_authenticate(user=self.user)
            created = client.post(
                f"/api/v1/spaces/{self.space.uuid}/agents/create",
                {"agent_product": "retired-agent"},
                format="json",
            )
            self.assertEqual(created.data["code"], 0, created.data)
            agent_uuid = created.data["data"]["agent_uuid"]
            initial_status = created.data["data"]["status"]
            self.assertEqual(initial_status, 2)
            route = get_trace_datasource(
                self.space, agent_product="retired-agent"
            )
            call_command("sync_pilot_catalog", **args)

        retired = AgentTypeConfig.objects.get(agent_product="retired-agent")
        self.assertEqual(retired.display_scope, "HIDDEN")
        self.assertEqual(retired.status, 1)
        existing = Agent.objects.get(uuid=agent_uuid)
        self.assertEqual(existing.status, initial_status)
        self.assertEqual(existing.agent_type_id, retired.pk)
        self.assertEqual(
            get_trace_datasource(self.space, agent_product="retired-agent").pk,
            route.pk,
        )
        self.assertEqual(
            AgentTypeConfig.objects.get(agent_product="current-agent").display_scope,
            "ALL",
        )

        v1 = {
            item["agent_product"]: item
            for item in client.get("/api/v1/agent-types").data["data"]
        }
        self.assertEqual(v1["retired-agent"]["display_scope"], "HIDDEN")
        space_catalog = client.get(
            f"/api/v2/spaces/{self.space.uuid}/agents"
        ).data["data"]
        retired_type = next(
            item for item in space_catalog["agent_types"]
            if item["agent_product"] == "retired-agent"
        )
        self.assertEqual(retired_type["display_scope"], "HIDDEN")
        self.assertTrue(any(
            row["uuid"] == agent_uuid and row["status"] == initial_status
            for row in space_catalog["agents"]
        ))
        blocked = client.post(
            f"/api/v1/spaces/{self.space.uuid}/agents/create",
            {"agent_product": "retired-agent"},
            format="json",
        )
        self.assertEqual(blocked.data["code"], 1006)
        self.assertEqual(Agent.objects.filter(uuid=agent_uuid).count(), 1)

    def test_cli_rename_migrates_saved_guides_without_replacing_agent_config(self):
        migration = import_module("apps.core.migrations.0025_rename_cli_to_aiv")
        historical_apps = MigrationExecutor(connection).loader.project_state(
            [("core", "0024_neutral_agent_category")]
        ).apps
        original_guide = {
            "schema": "v2",
            "plugin_key": "codex",
            "sections": [
                {"items": [{"value": "已安装 aivision-cli（aivforge）"}]},
                {"steps": [{"command": "aivforge connect codex --space-id '{spaceId}'"}]},
            ],
            "custom": {"enabled": True, "limit": 7, "command": "my-aivforge-wrapper"},
        }
        self.kind.config_guide = original_guide
        self.kind.cli_command = "aivforge connect codex --agent-uuid {agent_uuid}"
        self.kind.save()
        original_command = self.kind.cli_command
        original_modified = self.kind.gmt_modified

        schema_editor = connection.schema_editor()
        for _ in range(2):
            migration.forwards(historical_apps, schema_editor)
        self.kind.refresh_from_db()
        self.agent.refresh_from_db()
        self.assertEqual(
            self.kind.cli_command, "aiv connect codex --agent-uuid {agent_uuid}"
        )
        self.assertEqual(
            self.kind.config_guide["sections"][1]["steps"][0]["command"],
            "aiv connect codex --space-id '{spaceId}'",
        )
        self.assertEqual(
            self.kind.config_guide["sections"][0]["items"][0]["value"],
            "已安装 aivision-cli（aiv）",
        )
        self.assertEqual(self.kind.config_guide["custom"], original_guide["custom"])
        self.assertEqual(self.kind.agent_product, "Codex")
        self.assertEqual(self.kind.gmt_modified, original_modified)
        self.assertEqual(self.agent.agent_type_id, self.kind.pk)
        self.assertEqual(self.agent.status, 2)

        migration.backwards(historical_apps, schema_editor)
        self.kind.refresh_from_db()
        self.assertEqual(self.kind.cli_command, original_command)
        self.assertEqual(self.kind.config_guide, original_guide)

    @override_settings(AIVISION_PUBLIC_BASE_URL="")
    @patch.dict("os.environ", {"SIGNOZ_API_KEY": "test-placeholder"})
    def test_catalog_api_distinguishes_sdk_integrations_from_agent_plugins(self):
        call_command(
            "configure_third_party_agents",
            endpoint="http://query.test",
            stdout=StringIO(),
        )
        client = APIClient()
        client.force_authenticate(user=self.user)
        response = client.get("/api/v1/agent-types")
        self.assertEqual(response.status_code, 200)
        guides = {
            item["agent_product"]: item["config_guide"]
            for item in response.data["data"]
        }
        self.assertEqual(
            guides["langfuse"].get("integration"),
            {
                "kind": "observability_sdk",
                "onboardingPath": "/access/langfuse-onboarding",
                "docsUrl": "https://langfuse.com/docs/observability/sdk/overview",
                "verifiedVersions": [
                    "langfuse==3.15.0",
                    "langfuse==4.16.0",
                    "langfuse==5.0.2",
                    "@langfuse/*@5.14.0",
                    "@langfuse/*@6.0.0",
                ],
            },
        )
        self.assertEqual(
            guides["nvidia-nemo-relay"].get("integration"),
            {
                "kind": "partner_runtime",
                "onboardingPath": "/access/relay-onboarding",
                "docsUrl": "https://docs.nvidia.com/nemo/relay/about-nemo-relay/overview",
                "verifiedVersions": ["nemo-relay==0.9.3"],
            },
        )
        self.assertNotIn("integration", guides["Codex"])
        self.assertNotIn("langsmith", guides)

    @patch.dict("os.environ", {"SIGNOZ_API_KEY": "test-placeholder"})
    def test_refresh_single_pilot_product(self):
        call_command(
            "configure_third_party_agents",
            endpoint="http://query.test",
            agent_product=["Doubao"],
            stdout=StringIO(),
        )
        kind = AgentTypeConfig.objects.active_shared_runtime().get(agent_product="Doubao")
        self.assertEqual(kind.config_guide["pilot"], {
            "agent_id": "doubao", "platforms": ["macos", "windows"],
        })
        self.assertTrue(DataSource.objects.filter(agent_type=kind, datasource_type="traces").exists())
        self.assertFalse(AgentTypeConfig.objects.filter(agent_product="DoubaoWork").exists())

    @override_settings(AIVISION_PUBLIC_BASE_URL="")
    @patch.dict(
        "os.environ", {"SIGNOZ_API_KEY": "test-placeholder"}
    )
    def test_catalog_setup_reuses_existing_guides_and_keeps_history(self):
        previous_routes = [
            DataSource.objects.create(
                agent_type=self.kind,
                datasource_type=signal,
                source_system="stargazer_native",
                enabled=1,
                is_default=1,
                config={"endpoint": "http://existing-query.test"},
            )
            for signal in ("traces", "logs", "metrics")
        ]
        for _ in range(2):
            call_command(
                "configure_third_party_agents",
                endpoint="http://query.test",
                stdout=StringIO(),
            )
        catalog = AgentTypeConfig.objects.active_shared_runtime().filter(
            category="CUSTOM"
        )
        pilots = {plugin["product"]: plugin["pilot"] for plugin in plugin_catalog() if plugin.get("pilot")}
        pilot_only = {plugin["product"] for plugin in plugin_catalog()
                      if plugin.get("pilot") and not (plugin.get("source") or plugin.get("native_relay_onboarding"))}
        self.assertEqual(catalog.count(), 10 + len(pilot_only))
        self.assertEqual(
            DataSource.objects.filter(
                agent_type__category="CUSTOM",
                source_system="signoz",
                enabled=1,
            ).count(),
            3 * (10 + len(pilot_only)),
        )
        self.agent.refresh_from_db()
        self.assertEqual(self.agent.status, 2)
        self.assertEqual(self.agent.agent_type_id, self.kind.id)
        for kind in catalog:
            guide = kind.config_guide
            if kind.agent_product in pilots:
                self.assertEqual(guide["pilot"], pilots[kind.agent_product])
            if kind.agent_product in pilot_only:
                self.assertEqual(kind.setup_mode, "OTHER")
                route = DataSource.objects.get(
                    agent_type=kind, datasource_type="traces", source_system="signoz",
                )
                self.assertEqual(route.config["agent_product_filter"], kind.agent_product)
                continue
            if kind.setup_mode == "LANGFUSE":
                self.assertEqual(kind.agent_product, "langfuse")
                self.assertEqual(kind.runtime_type, "langfuse-sdk")
                # Each YAML under the catalog examples_dir is served unchanged.
                self.assertIsInstance(guide, dict)
                self.assertIn("frameworks", guide)
                frameworks = {item["id"]: item for item in guide["frameworks"]}
                self.assertTrue({"langchain", "langgraph", "langchain-deepagents", "eino"}.issubset(
                    frameworks
                ))
                for item in guide["frameworks"]:
                    with self.subTest(framework=item["id"]):
                        if item.get("language") == "go":
                            self.assertIsInstance(item.get("code"), str)
                            self.assertTrue(item["code"].strip())
                        else:
                            self.assertTrue(item.get("pipExample") or item.get("npmExample"))
                eino = frameworks["eino"]
                self.assertEqual(eino["frameworkId"], "eino")
                self.assertEqual(eino["language"], "go")
                self.assertEqual(eino["exampleFilename"], "main.go")
                self.assertEqual(eino["runCommand"], "go run main.go")
                self.assertIs(eino["requiresModel"], True)
                self.assertTrue(eino["code"].startswith("package main\n"))
                self.assertIn("github.com/cloudwego/eino-ext/callbacks/langfuse/v2", eino["code"])
                continue
            if kind.setup_mode == "OTHER":
                if kind.agent_product == "Hermes":
                    self.assertEqual(kind.runtime_type, "hermes")
                    self.assertEqual(guide["schema"], "v2")
                    self.assertNotIn("plugin_key", guide)
                    self.assertEqual(guide["sections"], [])
                    self.assertEqual(guide["native_relay_onboarding"]["integrations"], ["hermes-relay"])
                    continue
                self.assertEqual(kind.agent_product, "nvidia-nemo-relay")
                self.assertIn("frameworks", guide)
                self.assertEqual(
                    {item["id"] for item in guide["frameworks"]},
                    {"langchain-agent-middleware", "langgraph", "deep-agents", "nodejs"},
                )
                self.assertEqual(
                    sorted(
                        item["frontendSort"] for item in guide["frameworks"]
                    ),
                    [1, 2, 3, 4],
                )
                self.assertTrue(
                    all(item["id"] and item["label"]
                        for item in guide["frameworks"])
                )
                continue
            self.assertEqual(guide["schema"], "v2")
            steps = next(
                section
                for section in guide["sections"]
                if section["type"] == "setup_steps"
            )
            self.assertEqual(set(steps["platforms"]), {"macOS/Linux"})
            command = steps["platforms"]["macOS/Linux"]["modes"]["cli"]["steps"][0]["command"]
            self.assertIn(f"aiv connect {guide['plugin_key']}", command)
            self.assertIn("--base-url '{baseUrl}'", command)
            self.assertIn("--space-id '{spaceId}'", command)
            self.assertIn("--agent-uuid '{agentUuid}'", command)
            self.assertIn("--installation-token '{installationToken}'", command)
            self.assertNotIn("install.sh", command)
            self.assertNotIn("Invoke-WebRequest", command)
            self.assertNotIn("SpaceKey", str(guide))
            self.assertEqual(kind.category, "CUSTOM")
            self.assertIn(kind.display_scope, {"ALL", "HIDDEN"})
        for route in previous_routes:
            route.refresh_from_db()
            self.assertEqual(route.enabled, 1)
            self.assertEqual(route.is_default, 0)
            self.assertEqual(route.config, {"endpoint": "http://existing-query.test"})
        self.assertEqual(
            get_trace_datasource(self.space, agent_product="Codex").source_system,
            "signoz",
        )
        client = APIClient()
        client.force_authenticate(user=self.user)
        response = client.post(
            f"/api/v1/spaces/{self.space.uuid}/agents/create",
            {"agent_product": "WorkBuddy"}, format="json",
        )
        self.assertEqual(response.data["code"], 0, response.data)
        workbuddy = response.data["data"]
        self.assertEqual(workbuddy["status"], 2)
        route = get_trace_datasource(
            self.space, agent_product="WorkBuddy", agent_uuid=workbuddy["agent_uuid"],
        )
        self.assertEqual(route.config["agent_product_filter"], "WorkBuddy")

    @override_settings(AIVISION_INGEST_SECRET="test-signing-secret-at-least-32-characters")
    @patch.dict("os.environ", {"SIGNOZ_API_KEY": "test-placeholder"})
    def test_minimax_code_preview_requires_a_served_artifact(self):
        with TemporaryDirectory() as temp, override_settings(
            AIVISION_PLUGIN_ARTIFACTS_DIR=temp
        ):
            call_command(
                "configure_third_party_agents", endpoint="http://query.test", stdout=StringIO()
            )
            self.assertFalse(
                AgentTypeConfig.objects.filter(agent_product="MiniMaxCode").exists()
            )

            plugin = Path(temp) / "minimax-code"
            version = "0.1.0"
            filename = f"observ-minimax-code-{version}.tgz"
            archive = b"preview artifact"
            (plugin / version).mkdir(parents=True)
            artifact = plugin / version / filename
            artifact.write_bytes(archive)
            (plugin / "latest.json").write_text(
                json.dumps(
                    {
                        "version": version,
                        "downloads": [
                            {
                                "filename": filename,
                                "sha256": hashlib.sha256(archive).hexdigest(),
                                "target_filename": "observ-minimax-code.tgz",
                                "label": "all all",
                                "platform": "all",
                                "arch": "all",
                                "collection_modes": ["full", "privacy"],
                            }
                        ],
                    }
                )
            )
            call_command(
                "configure_third_party_agents", endpoint="http://query.test", stdout=StringIO()
            )

            kind = AgentTypeConfig.objects.active_shared_runtime().get(
                agent_product="MiniMaxCode"
            )
            self.assertEqual(
                (kind.runtime_type, kind.setup_mode), ("minimax-code", "CLI")
            )
            guide = kind.config_guide
            self.assertTrue(guide["preview"])
            self.assertEqual(guide["host"], "mcode")
            self.assertIs(kind.capabilities["supports_dashboard"], False)
            self.assertIn("Agent 轨迹", guide["success_message"])
            setup = next(
                section for section in guide["sections"] if section["type"] == "setup_steps"
            )
            self.assertTrue(guide["windows_cli_install"])
            self.assertEqual(setup["platforms"]["Windows"], setup["platforms"]["macOS/Linux"])
            verification = next(
                section for section in guide["sections"] if section["type"] == "verification"
            )
            self.assertIn("mcode exec", verification["steps"][0])
            self.assertIn("Agent 轨迹", verification["steps"][1])
            self.assertNotIn("数据看板", str(guide))
            steps = setup["platforms"]["macOS/Linux"]["modes"]["cli"]["steps"]
            command = steps[0]["command"]
            self.assertIn("aiv connect minimax-code", command)
            self.assertIn("--installation-token '{installationToken}'", command)
            self.assertNotIn("minimax_desktop", guide)
            zip_name = f"aivision-minimax-{version}.zip"
            zip_data = b"candidate native plugin"
            (plugin / version / zip_name).write_bytes(zip_data)
            manifest_path = plugin / "latest.json"
            manifest = json.loads(manifest_path.read_text())
            manifest["desktop_download"] = {"filename": zip_name, "sha256": hashlib.sha256(zip_data).hexdigest()}
            manifest_path.write_text(json.dumps(manifest))
            call_command("configure_third_party_agents", endpoint="http://query.test", stdout=StringIO())
            kind.refresh_from_db()
            desktop = kind.config_guide["minimax_desktop"]
            self.assertTrue(desktop["url"].endswith("/" + zip_name))
            self.assertEqual(desktop["sha256"], manifest["desktop_download"]["sha256"])
            fetched = APIClient().get(desktop["url"])
            self.assertEqual(fetched.status_code, 200)
            self.assertEqual(b"".join(fetched.streaming_content), zip_data)
            browser = APIClient()
            browser.force_authenticate(user=self.user)
            prefix = f"/api/v1/spaces/{self.space.uuid}/agents"
            space_catalog = f"/api/v2/spaces/{self.space.uuid}/agents"
            registration = {"agent_product": "MiniMaxCode", "name": "MiniMax Code"}
            created = browser.post(prefix + "/create", registration, format="json")
            self.assertEqual(created.data["code"], 0, created.data)
            agent = created.data["data"]["agent_uuid"]
            grant_path = f"{prefix}/{agent}/installation-tokens"
            grant = browser.post(grant_path, {}, format="json")
            self.assertEqual(grant.status_code, 200, grant.data)
            exchanged = APIClient().post(
                "/openapi/v1/agent-installations/exchange",
                {"space_id": self.space.uuid, "agent_uuid": agent},
                format="json",
                HTTP_AUTHORIZATION=f'Bearer {grant.data["data"]["installation_token"]}',
            )
            self.assertEqual(exchanged.status_code, 200, exchanged.data)
            authorized = exchanged.data["data"]
            self.assertEqual(
                tuple(authorized[key] for key in ("space_id", "agent_uuid", "agent_product")),
                (self.space.uuid, agent, "MiniMaxCode"),
            )
            auth = {"HTTP_AUTHORIZATION": f'Bearer {authorized["agent_credential"]}'}
            confirmed = APIClient().post(
                f"/openapi/v1/agents/{agent}/installation-complete", {}, format="json", **auth
            )
            self.assertEqual(confirmed.data["data"]["status"], 1)
            route = get_trace_datasource(self.space, agent_product="MiniMaxCode")
            self.assertEqual(route.source_system, "signoz")

            def market_scope(entries):
                return next(
                    entry["display_scope"]
                    for entry in entries
                    if entry["agent_product"] == "MiniMaxCode"
                )

            def market_scope_v1():
                return market_scope(browser.get("/api/v1/agent-types").data["data"])

            def market_scope_v2():
                return market_scope(browser.get(space_catalog).data["data"]["agent_types"])

            self.assertEqual(market_scope_v2(), "ALL")
            self.assertEqual(market_scope_v1(), "ALL")

            # The public API and OTLP gateway are configured independently. Resolve
            # the capability per request, including behind a TLS-terminating proxy.
            for base, endpoint, fields in (
                ("http://docker.test:8080", "https://ingest.test", ["base_url"]),
                ("https://vision.test", "http://gateway.test:4318", ["endpoint"]),
                ("", "https://ingest.test", []),
                ("https://xn--bcher-kva.test", "https://gateway.test/collect", []),
                ("https://xn--fa-hia.test", "https://faß.test/collect", []),
                ("https://vision.test", "https://gate\u200dway.test", ["endpoint"]),
                ("http://[::1]:8080", "http://127.0.0.1:4318", []),
            ):
                with self.subTest(base=base, endpoint=endpoint), self.settings(
                    AIVISION_PUBLIC_BASE_URL=base, AIVISION_OTLP_INGEST_ENDPOINT=endpoint
                ):
                    for entries in (browser.get(space_catalog, secure=True).data["data"]["agent_types"],
                                    browser.get("/api/v1/agent-types", secure=True).data["data"]):
                        item = next(row for row in entries if row["agent_product"] == "MiniMaxCode")
                        capability = item["config_guide"]["minimax_desktop"]["authorization"]
                        self.assertEqual(capability, {"available": not fields, "invalid_fields": fields})
                        self.assertEqual(item["display_scope"], "ALL")

            # A native-only deployment offers a Desktop ZIP, but no Windows
            # source-compatible connect script, even for a saved source guide.
            with patch("apps.core.services.plugin_artifacts.native_onboarding_enabled", return_value=True):
                entries = browser.get(space_catalog).data["data"]["agent_types"]
                live = next(row["config_guide"] for row in entries if row["agent_product"] == "MiniMaxCode")
                self.assertFalse(live["windows_cli_install"])
                self.assertIn("minimax_desktop", live)

            (plugin / version / zip_name).unlink()
            for entries in (browser.get(space_catalog).data["data"]["agent_types"],
                            browser.get("/api/v1/agent-types").data["data"]):
                item = next(row for row in entries if row["agent_product"] == "MiniMaxCode")
                self.assertEqual(item["display_scope"], "ALL")
                self.assertNotIn("minimax_desktop", item["config_guide"])
                self.assertTrue(item["config_guide"]["windows_cli_install"])
            darwin_only = {**manifest["downloads"][0], "platform": "darwin", "arch": "arm64"}
            manifest_path.write_text(json.dumps({**manifest, "downloads": [darwin_only]}))
            entries = browser.get(space_catalog).data["data"]["agent_types"]
            live = next(row["config_guide"] for row in entries if row["agent_product"] == "MiniMaxCode")
            self.assertFalse(live["windows_cli_install"])
            manifest_path.write_text(json.dumps(manifest))
            artifact.unlink()
            withdrawn = browser.get(space_catalog).data["data"]
            self.assertEqual(market_scope(withdrawn["agent_types"]), "HIDDEN")
            self.assertEqual(market_scope_v1(), "HIDDEN")
            self.assertTrue(
                any(row["uuid"] == agent and row["status"] == 1 for row in withdrawn["agents"])
            )
            blocked = browser.post(prefix + "/create", registration, format="json")
            self.assertEqual(blocked.data["code"], 1006)
            self.assertEqual(browser.post(grant_path, {}, format="json").status_code, 404)
            refreshed = APIClient().post(
                "/openapi/v1/ingest-tokens", {"agent_uuid": agent}, format="json", **auth
            )
            self.assertEqual(refreshed.data["code"], 0, refreshed.data)
            self.assertEqual(
                get_trace_datasource(self.space, agent_product="MiniMaxCode").pk, route.pk
            )

            artifact.write_bytes(archive)
            self.assertEqual(market_scope_v2(), "ALL")

    @override_settings(AIVISION_PUBLIC_BASE_URL="http://127.0.0.1:8001/")
    @patch.dict("os.environ", {"SIGNOZ_API_KEY": "test-placeholder"})
    def test_baked_base_url_when_public_base_pinned(self):
        # When the deployment pins AIVISION_PUBLIC_BASE_URL, the install command
        # must carry that exact origin (not the {baseUrl} placeholder): the
        # onboarding installer enforces a same-origin check against the artifact
        # download URL, which the backend builds from this same setting. The
        # trailing slash is normalised away so the flag stays a valid origin.
        call_command(
            "configure_third_party_agents",
            endpoint="http://query.test",
            stdout=StringIO(),
        )
        for kind in AgentTypeConfig.objects.active_shared_runtime().filter(
            category="CUSTOM"
        ):
            if kind.setup_mode != "CLI":
                continue
            platforms = next(
                section
                for section in kind.config_guide["sections"]
                if section["type"] == "setup_steps"
            )["platforms"]
            command = platforms["macOS/Linux"]["modes"]["cli"]["steps"][0]["command"]
            self.assertIn("--base-url 'http://127.0.0.1:8001'", command)
            self.assertNotIn("{baseUrl}", command)

    @override_settings(
        AIVISION_INGEST_SECRET="test-signing-secret-at-least-32-characters",
        AIVISION_OTLP_INGEST_ENDPOINT="http://gateway.test",
    )
    def test_removed_agent_cannot_mint_ingest_token(self):
        raw, key_prefix, key_hash = SpaceKey.generate_key()
        SpaceKey.objects.create(
            space=self.space,
            creator=self.user,
            key_hash=key_hash,
            key_alias="test-key",
            key_prefix=key_prefix,
            enabled=True,
        )
        self.agent.status = 0
        self.agent.save()
        response = APIClient().post(
            "/openapi/v1/ingest-tokens",
            {"agent_uuid": self.agent.uuid},
            format="json",
            HTTP_AUTHORIZATION=f"Bearer {raw}",
        )
        self.assertEqual(response.status_code, 404, response.content)
        self.agent.refresh_from_db()
        self.assertEqual(self.agent.status, 0)
        self.assertEqual(Agent.objects.filter(space=self.space).count(), 1)

    def _key_client(self, space=None):
        raw, prefix, hashed = SpaceKey.generate_key()
        SpaceKey.objects.create(
            space=space or self.space, creator=self.user,
            key_hash=hashed, key_prefix=prefix, enabled=True,
        )
        self.reset_key_cache()
        client = APIClient()
        client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
        return client

    def test_team_registration_is_idempotent_and_requires_management_permission(self):
        team = Space.objects.create(name="Team", type=2, creator=self.user)
        developer = create_local_user("onboard-developer")
        observer = create_local_user("onboard-observer")
        create_test_space_member(space=team, user=developer, role=2)
        create_test_space_member(space=team, user=observer, role=3)
        client = APIClient()
        url = f"/api/v1/spaces/{team.uuid}/agents/create"
        client.force_authenticate(user=observer)
        response = client.post(
            url, {"agent_product": "Codex", "name": "Codex"}, format="json"
        )
        self.assertEqual(response.status_code, 403, response.data)
        self.assertFalse(Agent.objects.filter(space=team).exists())
        client.force_authenticate(user=developer)
        payload = {"agent_product": "Codex", "name": "Codex"}
        first = client.post(url, payload, format="json")
        second = client.post(url, payload, format="json")
        self.assertEqual(first.data["code"], 0, first.data)
        self.assertEqual(second.data["code"], 0, second.data)
        self.assertEqual(first.data["data"]["agent_uuid"], second.data["data"]["agent_uuid"])
        agent = Agent.objects.get(space=team)
        self.assertEqual(agent.status, 2)
        self.assertEqual(agent.observation_subject_binding.user, developer)

    def test_reusing_native_registration_records_pilot_source_and_keeps_identity(self):
        binding_id = self.agent.observation_subject_binding_id
        self.agent.metadata = {
            "onboarding_source": "native",
            "unrelated": {"preserve": True},
        }
        self.agent.save(update_fields=["metadata", "gmt_modified"])
        client = APIClient()
        client.force_authenticate(user=self.user)
        removed = client.post(
            f"/api/v1/spaces/{self.space.uuid}/agents/{self.agent.uuid}/disable"
        )
        self.assertEqual(removed.data["code"], 0, removed.data)
        self.agent.refresh_from_db()
        self.assertEqual(self.agent.status, 0)

        response = client.post(
            f"/api/v1/spaces/{self.space.uuid}/agents/create",
            {
                "agent_product": "Codex",
                "metadata": {
                    "onboarding_source": "pilot",
                    "pilot_app_id": "codex",
                },
            },
            format="json",
        )

        self.assertEqual(response.data["code"], 0, response.data)
        self.agent.refresh_from_db()
        self.assertEqual(response.data["data"]["agent_uuid"], str(self.agent.uuid))
        self.assertEqual(self.agent.status, 2)
        self.assertEqual(self.agent.metadata, {
            "onboarding_source": "pilot",
            "pilot_app_id": "codex",
            "unrelated": {"preserve": True},
        })
        self.assertEqual(self.agent.observation_subject_binding_id, binding_id)
        self.assertEqual(Agent.objects.filter(space=self.space).count(), 1)

    @override_settings(AIVISION_INGEST_SECRET="test-signing-secret-at-least-32-characters")
    def test_install_confirm_and_remove_lifecycle_in_both_space_types(self):
        for space_type in (1, 2):
            with self.subTest(space_type=space_type):
                self.space.type = space_type
                self.space.save()
                self.agent.status = 2
                self.agent.save()
                client = self._key_client()
                confirm = f"/openapi/v1/agents/{self.agent.uuid}/installation-complete"
                mint = lambda: client.post(
                    "/openapi/v1/ingest-tokens", {"agent_uuid": self.agent.uuid}, format="json"
                )
                self.assertEqual(mint().status_code, 200)
                self.agent.refresh_from_db()
                self.assertEqual(self.agent.status, 2)
                for _ in range(2):
                    response = client.post(confirm, {}, format="json")
                    self.assertEqual(response.status_code, 200, response.data)
                    self.assertEqual(response.data["data"]["status"], 1)
                browser = APIClient()
                browser.force_authenticate(user=self.user)
                path = f"/api/v1/spaces/{self.space.uuid}/agents/{self.agent.uuid}"
                removed = browser.post(path + "/disable")
                self.assertEqual(removed.data["code"], 0, removed.data)
                self.assertEqual(mint().status_code, 404)
                self.assertEqual(client.post(confirm, {}, format="json").status_code, 404)
                self.agent.refresh_from_db()
                self.assertEqual(self.agent.status, 0)
                restored = browser.post(path + "/enable")
                self.assertEqual(restored.data["code"], 0, restored.data)
                self.assertEqual(mint().status_code, 200)
                self.agent.refresh_from_db()
                self.assertEqual(self.agent.status, 2)

    def test_confirmation_requires_matching_space_key_and_live_subject(self):
        url = f"/openapi/v1/agents/{self.agent.uuid}/installation-complete"
        self.assertEqual(APIClient().post(url, {}, format="json").status_code, 401)
        other = Space.objects.create(name="Other", type=2, creator=self.user)
        self.assertEqual(self._key_client(other).post(url, {}, format="json").status_code, 404)
        client = self._key_client()
        binding = self.agent.observation_subject_binding
        binding.space = other
        binding.save()
        self.assertEqual(client.post(url, {}, format="json").status_code, 409)
        binding.space = self.space
        binding.status = 0
        binding.save()
        self.assertEqual(client.post(url, {}, format="json").status_code, 404)
        self.agent.refresh_from_db()
        self.assertEqual(self.agent.status, 2)

    @override_settings(AIVISION_INGEST_SECRET="test-signing-secret-at-least-32-characters")
    def test_cached_revoked_key_cannot_renew_or_confirm_installation(self):
        client = self._key_client()
        url = "/openapi/v1/ingest-tokens"
        body = {"agent_uuid": self.agent.uuid}
        self.assertEqual(client.post(url, body, format="json").status_code, 200)
        # Keep the authentication cache warm, as with a multi-worker deployment.
        SpaceKey.objects.filter(space=self.space).update(enabled=False)
        self.assertEqual(client.post(url, body, format="json").status_code, 401)
        confirmation = client.post(
            f"/openapi/v1/agents/{self.agent.uuid}/installation-complete", {}, format="json"
        )
        self.assertEqual(confirmation.status_code, 401)
        self.agent.refresh_from_db()
        self.assertEqual(self.agent.status, 2)

    def test_personal_query_uses_the_same_subject_as_market_ingestion(self):
        binding = self.agent.observation_subject_binding
        binding.subject_id = "explicit-collector-subject"
        binding.save()
        query = TraceListQuery(self.space, self.user, {"agent_product": "Codex", "username": "other"})
        params = SignozTraceProvider._params(query, {"agent_product_filter": "Codex"})
        self.assertEqual(params["user"], binding.subject_id)
        self.assertFalse(self.user.observation_subject_bindings.filter(source_system="signoz").exists())

    def test_personal_diagnosis_uses_agent_subject_without_signoz_binding(self):
        DataSource.objects.create(
            agent_type=self.kind, datasource_type="traces", source_system="signoz",
            enabled=1, is_default=1, config={"agent_product_filter": "Codex"},
        )
        binding = self.agent.observation_subject_binding
        binding.subject_id = "explicit-collector-subject"
        binding.save()
        client = APIClient()
        client.force_authenticate(user=self.user)
        url = f"/api/v1/spaces/{self.space.uuid}/diagnose/dataset-default-spec"

        for status in (2, 1):
            with self.subTest(agent_status=status):
                self.agent.status = status
                self.agent.save()
                response = client.get(url, {"agent_uuid": self.agent.uuid})
                self.assertEqual(response.status_code, 200, response.data)
                spec = response.data["data"]["spec"]
                self.assertEqual(spec["username"], binding.subject_id)
                self.assertEqual(spec["username_column"], "user_id")
                self.assertEqual(spec["space_filter"], self.space.uuid)
                self.assertEqual(spec["agent_product_filter"], "Codex")
                self.assertEqual(spec["scope_type"], "personal")
        self.assertFalse(
            self.user.observation_subject_bindings.filter(source_system="signoz").exists()
        )

    def test_personal_diagnosis_does_not_fall_back_from_invalid_agent_binding(self):
        DataSource.objects.create(
            agent_type=self.kind, datasource_type="traces", source_system="signoz",
            enabled=1, is_default=1, config={"agent_product_filter": "Codex"},
        )
        ObservationSubjectBinding.objects.create(
            space=self.space, user=self.user, source_system="signoz",
            subject_id="different-signoz-subject", binding_source="test_fixture",
        )
        client = APIClient()
        client.force_authenticate(user=self.user)
        url = f"/api/v1/spaces/{self.space.uuid}/diagnose/dataset-default-spec"
        response = client.get(url, {"agent_uuid": self.agent.uuid})
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(
            response.data["data"]["spec"]["username"],
            self.agent.observation_subject_binding.subject_id,
        )

        binding = self.agent.observation_subject_binding
        binding.status = 0
        binding.save()
        response = client.get(url, {"agent_uuid": self.agent.uuid})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.data["code"], 4220)
        self.assertIsNone(response.data["data"])
