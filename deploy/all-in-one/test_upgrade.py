"""Installer failure boundaries. No test needs a running Docker daemon."""

import base64
from contextlib import ExitStack, redirect_stdout
from io import StringIO
import json
import socket
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from test_personal_smoke import installer as aio


NAME, SOURCE = "personal", "a" * 64
TARGET, PLATFORM = "v0.8.1", "linux/arm64"
COPY = "personal-data-v0-8-1"


def container(name, volume, state="running"):
    return {
        "Id": SOURCE if volume == "personal-data" else "b" * 64, "Name": "/" + name,
        "Config": {
            "Labels": {aio.OWNER: NAME},
            "Env": ["AIVISION_PUBLIC_BASE_URL=http://127.0.0.1:1234",
                    "AIVISION_OTLP_INGEST_ENDPOINT=http://127.0.0.1:9876",
                    "AIVISION_TELEMETRY_IMPORT_ENABLED=true", "UNRELATED_SETTING=private"],
        },
        "Image": "sha256:" + "d" * 64,
        "Mounts": [{"Name": volume, "Destination": "/data", "RW": True, "Type": "volume"}],
        "HostConfig": {"NetworkMode": "personal-network", "RestartPolicy": {"Name": "no"}, "AutoRemove": False,
                       "PortBindings": {p: [{"HostIp": "127.0.0.1", "HostPort": port}]
                                        for p, port in (("5174/tcp", "1234"), ("4318/tcp", "9876"))}},
        "State": {"Running": state == "running", "Status": state, "Health": {"Status": "healthy"}},
    }


class UpgradeTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(redirect_stdout(StringIO()))
        self.source = container(NAME, NAME + "-data")
        self.args = SimpleNamespace(name=NAME, timeout=60)
        product = dict(source_repository=aio.REPO, release_tag=TARGET, source_sha="c" * 40, build_id="1.1")
        self.manifest = dict(platform=PLATFORM, release_tag=TARGET, source_candidate=product)
        self.encoded = base64.b64encode(json.dumps(dict(product, product_version="0.8.1")).encode()).decode()
        self.output = self.mock("output", side_effect=self.docker)
        self.info = self.mock("container_info", side_effect=lambda n: self.source if n == NAME else None)
        self.mock("verified_image")
        self.mock("verify_resource", return_value=True)
        self.stop = self.mock("clean_stop")
        self.migrate = self.mock("migrate_copy", return_value="stage")
        self.wait = self.mock("wait_healthy")
        self.ports = self.mock("check_ports")
        self.volume_labels = {aio.OWNER: NAME, aio.RELEASE: "v0.7.1"}
        self.copy_exists, self.copy_owner, self.copy_users = False, SOURCE, ""
        self.users, self.free = SOURCE, 2 ** 31
        self.commands = []

    def mock(self, name, **kwargs):
        return self.stack.enter_context(patch.object(aio, name, **kwargs))

    def docker(self, _, *cmd, **kwargs):
        self.commands.append(cmd)
        if cmd[:2] == ("image", "inspect"):
            return json.dumps(["AIVISION_RELEASE_MANIFEST_BASE64=" + self.encoded])
        if cmd[:2] == ("volume", "ls"):
            return COPY if self.copy_exists else ""
        if cmd[:2] == ("volume", "inspect"):
            labels = self.volume_labels if cmd[-1] == NAME + "-data" else aio.upgrade_labels(NAME, self.copy_owner)
            if "--format" in cmd:
                return json.dumps(labels)
            return json.dumps([{"Driver": "local", "Labels": labels}])
        if cmd == ("volume", "rm", COPY):
            self.copy_exists = False
            self.free = 2 ** 31
        if cmd[:2] == ("container", "ls"):
            if "volume=" + COPY in cmd:
                return self.copy_users
            return self.users
        if cmd[0] == "exec":
            return f"1024 /data\n{self.free}"
        if cmd[0] == "create":
            return "live"
        return ""

    def run_upgrade(self):
        aio.upgrade(self.args, self.manifest, "image")

    def test_preflight_fails_before_any_disruption(self):
        for change in ("disk", "owner", "unknown release", "restart", "auto remove", "shared", "identity", "ports"):
            with self.subTest(change=change):
                self.free = 0 if change == "disk" else 2 ** 31
                self.volume_labels = {aio.OWNER: "other" if change == "owner" else NAME,
                                      aio.RELEASE: "v0.7.0" if change == "unknown release" else "v0.8.0"}
                self.source["HostConfig"]["RestartPolicy"]["Name"] = "always" if change == "restart" else "no"
                self.source["HostConfig"]["AutoRemove"] = change == "auto remove"
                self.users = SOURCE + "\nextra" if change == "shared" else SOURCE
                self.manifest["source_candidate"]["build_id"] = "2.2" if change == "identity" else "1.1"
                if change == "ports":
                    self.source["HostConfig"]["PortBindings"]["5174/tcp"][0]["HostIp"] = "0.0.0.0"
                with self.assertRaises(ValueError):
                    self.run_upgrade()
                self.stop.assert_not_called()
                self.assertFalse(any(c[0] in ("rename", "start", "create") for c in self.commands))

    def test_unpublished_migration_failure_recovers_without_starting_target(self):
        self.migrate.side_effect = ValueError("migration")
        recovery = self.mock("recover_upgrade")
        with self.assertRaisesRegex(ValueError, "migration"):
            self.run_upgrade()
        recovery.assert_called_once_with(NAME, PLATFORM, 60)
        self.assertNotIn(("start", "live"), self.commands)

    def test_migration_exhausts_space_after_preflight(self):
        def fill_disk(*args):
            self.free, self.copy_exists = 0, True
            helper = {"Id": "copy", "Config": {"Labels": aio.upgrade_labels(NAME, SOURCE)}}
            self.info.side_effect = {
                "personal-upgrading": container("personal-upgrading", "personal-data", "exited"),
                "personal-upgrade-copy": helper,
            }.get
            raise ValueError("migration ran out of space")

        def readiness(*args):
            if not self.free:
                raise ValueError("original database cannot start on a full disk")

        self.migrate.side_effect = fill_disk
        self.wait.side_effect = readiness
        with self.assertRaisesRegex(ValueError, "migration ran out of space"):
            self.run_upgrade()
        self.wait.assert_called_once_with(SOURCE, "personal-upgrading", 300)
        removal = self.commands.index(("volume", "rm", COPY))
        self.assertLess(self.commands.index(("container", "rm", "--force", "copy")), removal)
        self.assertLess(removal, self.commands.index(("start", SOURCE)))
        self.assertNotIn(("volume", "rm", "personal-data"), self.commands)
        self.assertEqual(self.commands[-1], ("rename", SOURCE, NAME))

    def test_recovery_preserves_foreign_and_in_use_copies(self):
        self.info.side_effect = {"personal-upgrading": container(
            "personal-upgrading", "personal-data", "exited")}.get
        for owner, users in (("c" * 64, ""), (SOURCE, "other-container")):
            with self.subTest(owner=owner, users=users):
                self.copy_exists, self.copy_owner, self.copy_users = True, owner, users
                with self.assertRaises(ValueError):
                    aio.recover_upgrade(NAME, PLATFORM, 20)
                self.assertFalse(any("rm" in c or c[0] in ("start", "rename") for c in self.commands))

    def test_ports_and_config_preserved_and_ambiguous_start_never_rolls_back(self):
        recovery = self.mock("recover_upgrade")
        stopped = container("personal-upgrading", "personal-data", "exited")
        self.stop.side_effect = lambda _: setattr(self.info, "side_effect", {"personal-upgrading": stopped}.get)
        self.wait.side_effect = ValueError("readiness")
        with self.assertRaisesRegex(ValueError, "Cutover committed"):
            self.run_upgrade()
        recovery.assert_not_called()
        self.ports.assert_called_once_with(1234, 9876)
        create, = [c for c in self.commands if c[0] == "create"]
        self.assertIn("127.0.0.1:1234:5174", create)
        self.assertIn("127.0.0.1:9876:4318", create)
        self.assertIn("AIVISION_TELEMETRY_IMPORT_ENABLED=true", create)
        self.assertNotIn("UNRELATED_SETTING=private", create)
        self.assertIn("type=volume,source=personal-data-v0-8-1,target=/data", create)
        commit = ("rename", SOURCE, "personal-before-upgrade")
        self.assertLess(self.commands.index(commit), self.commands.index(("start", "live")))

    def test_busy_installed_port_still_allows_rollback(self):
        recovery = self.mock("recover_upgrade")
        stopped = container("personal-upgrading", "personal-data", "exited")
        self.stop.side_effect = lambda _: setattr(self.info, "side_effect", {"personal-upgrading": stopped}.get)
        self.ports.side_effect = ValueError("Cannot bind local port 9876")
        with self.assertRaisesRegex(ValueError, "port 9876"):
            self.run_upgrade()
        recovery.assert_called_once_with(NAME, PLATFORM, 60)
        self.assertNotIn(("rename", SOURCE, "personal-before-upgrade"), self.commands)
        self.assertNotIn(("start", "live"), self.commands)

    def test_recover_while_docker_stop_still_pending(self):
        self.info.side_effect = lambda n: self.source if n == "personal-upgrading" else None
        aio.recover_upgrade(NAME, PLATFORM, 20)
        self.assertLess(self.commands.index(("stop", "--time", "120", SOURCE)), self.commands.index(("start", SOURCE)))
        self.wait.assert_called_once_with(SOURCE, "personal-upgrading", 300)
        self.assertEqual(self.commands[-1], ("rename", SOURCE, NAME))

    def test_restart_failure_keeps_recovery_marker_and_names_the_command(self):
        self.info.side_effect = {"personal-upgrading": container(
            "personal-upgrading", "personal-data", "exited")}.get
        self.copy_exists = True

        def fail_start(*args):
            result = self.docker(*args)
            if args[1:] == ("start", SOURCE):
                raise subprocess.CalledProcessError(1, "docker start")
            return result

        self.output.side_effect = fail_start
        with self.assertRaisesRegex(ValueError, "original ports.*--recover-upgrade --name personal"):
            aio.recover_upgrade(NAME, PLATFORM, 20)
        self.assertEqual(self.output.call_args.args, ("docker", "start", SOURCE))
        self.assertFalse(self.copy_exists)
        self.assertNotIn(("rename", SOURCE, NAME), self.commands)
        self.output.side_effect = self.docker
        aio.recover_upgrade(NAME, PLATFORM, 20)
        self.assertEqual(self.commands.count(("volume", "rm", COPY)), 1)
        self.assertEqual(self.commands[-1], ("rename", SOURCE, NAME))

    def test_recovery_keeps_the_committed_copy_after_new_writes(self):
        live = container(NAME, "personal-data-v0-8-1", "exited")
        live["Config"]["Labels"][aio.UPGRADE_FROM] = SOURCE
        self.info.side_effect = {NAME: live, "personal-before-upgrade": container(
            "personal-before-upgrade", "personal-data", "exited")}.get
        aio.recover_upgrade(NAME, PLATFORM, 20)
        self.assertIn(("start", live["Id"]), self.commands)
        self.assertNotIn(("start", SOURCE), self.commands)
        self.assertFalse(any("rm" in c for c in self.commands))

    def test_recovery_refuses_running_target_or_foreign_helper(self):
        for resource in (NAME, "personal-upgrade-copy"):
            with self.subTest(resource=resource):
                self.info.side_effect = {"personal-upgrading": self.source, resource:
                                         container(resource, "personal-data-v0-8-1")}.get
                with self.assertRaises(ValueError):
                    aio.recover_upgrade(NAME, PLATFORM, 20)
                self.assertFalse(any("rm" in c or c[0] == "start" for c in self.commands))

    def test_missing_committed_volume_cannot_fall_back_to_backup(self):
        self.info.side_effect = {"personal-before-upgrade": self.source}.get
        with self.assertRaisesRegex(ValueError, "stale backup"):
            aio.instance_volume(NAME)


class OrdinaryInstallTests(unittest.TestCase):
    def test_either_port_in_use_blocks_binding(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            port = listener.getsockname()[1]
            for ports in ((port, 0), (0, port)):
                with self.assertRaisesRegex(ValueError, f"Cannot bind local port {port}"):
                    aio.check_ports(*ports)

    def test_existing_source_volume_still_requires_its_own_release(self):
        with patch.object(aio, "output", side_effect=["personal-data", json.dumps({
                aio.OWNER: NAME, aio.RELEASE: "v0.7.1"})]):
            with self.assertRaisesRegex(ValueError, "different All-in-One release"):
                aio.verify_resource("volume", "personal-data", {aio.OWNER: NAME, aio.RELEASE: TARGET})
