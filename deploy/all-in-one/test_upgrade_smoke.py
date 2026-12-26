"""Regression checks for upgrade evidence without installing Docker images."""

from contextlib import redirect_stderr
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from sample_trace import DemoError
import upgrade_faults
import upgrade_smoke as smoke


class UpgradeSmokeTests(unittest.TestCase):
    def setUp(self):
        self.data = smoke.PersonalData.__new__(smoke.PersonalData)
        self.data.web, self.data.otlp = 5174, 4318
        self.data.email, self.data.password, self.data.user_id = "user", "password", "account"
        self.data.scope, self.data.space = "/spaces/space", "space"
        self.data.key = "original-key"
        self.data.agent = {"name": "Personal app", "agent_product": "langfuse", "agent_uuid": "agent",
                           "metadata": {"framework": "LlamaIndex", "owner": "Personal app"}}
        self.data.price = {"uuid": "rule", "rates": {"input": "1.5", "output": "2"}}
        self.data.demo = {**self.data.agent, "trace_id": "demo", "span_count": 1}
        self.data.task, self.data.record = {}, "diagnosis"
        self.data.traces = []
        self.rows = {
            "/spaces": {"items": [{"space_id": "space", "type": 1}]},
            "/spaces/space/agents": [self.data.agent.copy()],
            "/spaces/space/model-pricing": {"rules": [self.data.price]},
        }
        self.traces = {"demo": ["a" * 16]}
        self.client = self.start_patch("Platform").return_value
        self.client.origin = "http://127.0.0.1:5174"
        self.client.login.return_value = {"user_uuid": "account"}
        self.client.api.side_effect = self.api
        self.start_patch("read_diagnosis").return_value = "diagnosis"
        self.request = self.start_patch("memory_request")
        self.request.side_effect = self.ingest

    def start_patch(self, name):
        patcher = patch.object(smoke, name)
        self.addCleanup(patcher.stop)
        return patcher.start()

    def api(self, path, *, params=None):
        if path in self.rows:
            return self.rows[path]
        trace_id = path.split("/")[-2]
        if trace_id not in self.traces:
            raise DemoError("Lost a persisted Trace.")
        ids = self.traces[trace_id]
        return {
            "traceId": trace_id, "meta": {"complete": True, "expectedSpanCount": len(ids)},
            "spans": [{"trace_id": trace_id, "span_id": span_id} for span_id in ids],
        }

    def ingest(self, client, path, *, body, origin, headers):
        if path == "/openapi/v1/ingest-tokens":
            self.assertEqual(origin, client.origin)
            self.assertEqual(headers, {"Authorization": "Bearer original-key"})
            self.assertEqual(body, {"agent_uuid": "agent"})
            return 200, {"code": 0, "data": {"token": "token", "space_id": "space",
                                             "agent_uuid": "agent", "agent_product": "langfuse"}}
        self.assertEqual((path, origin), ("/v1/traces", "http://127.0.0.1:4318"))
        self.assertEqual(headers, {"Authorization": "Bearer token"})
        spans = body["resourceSpans"][0]["scopeSpans"][0]["spans"]
        self.traces[spans[0]["traceId"]] = [row["spanId"] for row in spans]
        return 200, {}

    def test_recreation_cannot_pass_with_only_the_new_trace(self):
        self.data.ingest(self.client)
        self.data.ingest(self.data.read())
        self.data.read()
        self.assertEqual(len(self.traces), 3)
        del self.traces[self.data.traces[0]["trace_id"]]
        with self.assertRaisesRegex(DemoError, "Lost a persisted Trace"):
            self.data.read()

    def test_misdirected_credential_never_reaches_the_gateway(self):
        self.request.side_effect = None
        self.request.return_value = 200, {"code": 0, "data": {
            "token": "token", "space_id": "other", "agent_product": "langfuse", "agent_uuid": "agent",
        }}
        with self.assertRaisesRegex(smoke.QualificationError, "SpaceKey"):
            self.data.ingest(self.client)
        self.assertEqual(self.request.call_count, 1)

    def test_account_login_alone_cannot_hide_lost_configuration(self):
        self.rows["/spaces/space/model-pricing"]["rules"] = [{"uuid": "rule", "rates": {}}]
        with self.assertRaisesRegex(smoke.QualificationError, "pricing"):
            self.data.read()

    def test_agent_identity_alone_cannot_hide_reset_configuration(self):
        self.data.read()
        self.rows["/spaces/space/agents"][0]["metadata"] = {"framework": "LangChain"}
        with self.assertRaisesRegex(smoke.QualificationError, "Agent configuration"):
            self.data.read()

    def test_reuse_of_the_source_volume_fails_before_data_checks(self):
        with patch("smoke.inspect", side_effect=[
            {"Running": True, "Health": {"Status": "healthy"}}, "target-image",
            [{"Type": "volume", "Name": "smoke-data", "Destination": "/data"}],
        ]), patch("smoke.verify_image", return_value="target-image"):
            with self.assertRaisesRegex(smoke.QualificationError, "volume"):
                smoke.verify_running("smoke", {}, 5174, 4318, volume="smoke-data-v0-8-1")

    def test_existing_receipt_blocks_installation(self):
        with TemporaryDirectory() as tmp, patch.object(smoke, "qualify") as qualify:
            path = Path(tmp) / "result.json"
            path.write_text("prior run")
            with self.assertRaises(SystemExit), redirect_stderr(StringIO()):
                smoke.main(["--source-dir", tmp, "--target-dir", tmp, "--architecture", "amd64",
                            "--receipt", str(path)])
            qualify.assert_not_called()
            self.assertEqual(path.read_text(), "prior run")

    def test_historical_installer_download_requires_the_pinned_inventory(self):
        calls = []

        def download(folder, tag, filename):
            calls.append(filename)
            (folder / filename).write_bytes(b"untrusted")

        reader = smoke.run_path(str(smoke.INSTALLER))
        reader["download"] = download
        with TemporaryDirectory() as tmp, patch.object(smoke, "run_path", return_value=reader):
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                smoke.fetch_source(Path(tmp), "v0.7.1", "amd64")
        self.assertEqual(calls, ["SHA256SUMS"])


class RecoveryEvidenceTests(unittest.TestCase):
    @unittest.skipUnless(os.name == "posix", "The Linux upgrade probe uses a private process group")
    def test_cutover_interruptions_straddle_only_the_commit_rename(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            engine = root / "docker"
            engine.write_text('#!/bin/sh\nset -eu\ntest "$1" = rename\necho "$3" > "$STATE"\n')
            engine.chmod(0o700)
            installer = root / "installer"
            installer.write_text("""#!/bin/sh
set -eu
case "$*" in
    *--recover-upgrade) test -z "${FAULT:-}"; cp "$STATE" "$STATE.recovered" ;;
    *--upgrade)
        docker rename old smoke-upgrading
        docker rename old smoke-before-upgrade
        exit 1 ;;
esac
""")
            state = root / "state"
            env = {**os.environ, "STATE": str(state), "PATH": str(root) + os.pathsep + os.environ["PATH"]}

            def inspect(kind, resource, key):
                self.assertEqual(kind, "container")
                return {
                    (state.read_text().strip(), ".Id"): "old",
                    ("old", ".State.Running"): False,
                    ("smoke", ".State.Status"): "created",
                    ("smoke", ".Config.Labels"): {smoke.OWNER: "smoke"},
                    ("smoke", ".Id"): "new",
                }[resource, key]

            for fault, marker in (("before_cutover", "smoke-upgrading"), ("after_cutover", "smoke-before-upgrade")):
                with self.subTest(fault=fault), patch.object(upgrade_faults, "inspect", side_effect=inspect), \
                        patch.object(upgrade_faults.shutil, "which", return_value=str(engine)):
                    upgrade_faults.fail_upgrade(["sh", str(installer)], root, "smoke", "old", fault, env)
                    self.assertEqual((root / "state.recovered").read_text().strip(), marker)

    def test_unrelated_installer_error_does_not_count_as_a_refusal(self):
        failed = subprocess.CompletedProcess([], 1, stderr="Failed to load image.")
        with patch.object(subprocess, "run", return_value=failed):
            with self.assertRaisesRegex(smoke.QualificationError, "shared_volume"):
                upgrade_faults.fail_upgrade(["installer"], ".", "smoke", "original", "shared_volume", {})

    def test_an_unrelated_crash_cannot_substitute_for_the_injected_migration(self):
        with TemporaryDirectory() as tmp:
            home = Path(tmp)
            report = home / "aiv-smoke-upgrade-report.json"
            report.write_text(json.dumps({"state": "exited", "oom_killed": False, "exit_code": 1,
                                          "events": ["RuntimeError"]}))
            report.chmod(0o600)
            message = f"Upgrade diagnostics saved to {report}."
            with self.assertRaisesRegex(smoke.QualificationError, "Django migration"):
                upgrade_faults.verify_diagnostics(home, "smoke", message, "migration_failure")
            (home / "probe-ran").touch()
            upgrade_faults.verify_diagnostics(home, "smoke", message, "migration_failure")
            report.chmod(0o644)
            with self.assertRaisesRegex(smoke.QualificationError, "private"):
                upgrade_faults.verify_diagnostics(home, "smoke", message, "migration_failure")

    def test_host_overrides_cannot_replace_installed_telemetry(self):
        with patch.object(smoke, "inspect", return_value=["AIVISION_NATIVE_TRACE_MAX_WINDOWS=42"]):
            for expected in ({}, smoke.TELEMETRY):
                with self.assertRaisesRegex(smoke.QualificationError, "telemetry"):
                    smoke.verify_telemetry("smoke", expected)


if __name__ == "__main__":
    unittest.main()
