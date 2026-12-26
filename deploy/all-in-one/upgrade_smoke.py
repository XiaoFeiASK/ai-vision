#!/usr/bin/env python3
"""Exercise one Personal Edition upgrade from trusted offline assets on an isolated native Linux host."""

import argparse
from contextlib import nullcontext
from functools import partial
import json
import os
from pathlib import Path
from runpy import run_path
import secrets
import subprocess
import sys
from tempfile import TemporaryDirectory

from sample_trace import DemoError, Platform, prepare_demo, resource_id, wait_for_trace
from smoke import (
    MANIFESTS, OWNER, RELEASE, MemoryCanaryError, NativeMemoryCanary, QualificationError,
    cleanup, digest_file, docker, ensure_native, file_at, inspect, memory_request,
    read_diagnosis, require, start_diagnosis, stop_container, two_free_ports, verify_running,
)
from upgrade_faults import fail_upgrade, verify_preflight


INSTALLER = Path(__file__).resolve().with_name("install-all-in-one.py")
TELEMETRY = {"AIVISION_NATIVE_TRACE_MAX_WINDOWS": "133", "AIVISION_NATIVE_TRACE_FUTURE_SKEW_SECONDS": "321"}
# Pin the official SHA256SUMS before executing a historical installer in CI.
SOURCE_SUMS = {
    "v0.7.1": "0f142f5bc9fd55640554a8de19c6c946457b91ae6db8bb2642b73b4bdd40cb58",
    "v0.8.0": "6b4b03a4445a3653b88a54b1ad9caeb563ec63773cef78a32bf61f738f9c5120",
}


def fetch_source(directory, tag, architecture):
    reader = run_path(str(INSTALLER))
    manifest, image, cli = reader["ASSETS"]["linux/" + architecture]
    reader["download"](directory, tag, "SHA256SUMS")
    reader["verify_file"](directory / "SHA256SUMS", SOURCE_SUMS[tag])
    for name in ("release-manifest.json", manifest, INSTALLER.name, cli, image):
        digest = reader["sum_for"](directory, name)
        reader["download"](directory, tag, name)
        reader["verify_file"](directory / name, digest)


class PersonalData:
    """Keep credentials in memory. All readbacks use fresh sessions and the original identities."""

    def __init__(self, name, web, otlp):
        self.web, self.otlp = web, otlp
        self.email, self.password = name + "@example.invalid", secrets.token_urlsafe(32) + "!9"
        client = Platform(web)
        client.api("/auth/csrf")
        signup = client.api("/auth/register", body={
            "email": self.email, "name": "Personal upgrade smoke",
            "password": self.password, "password_confirm": self.password,
        })
        self.user_id = resource_id(signup["user"]["user_uuid"])
        self.space = resource_id(signup["personal_space"]["space_id"])
        self.scope = "/spaces/" + self.space
        client.login(self.email, self.password)

        self.demo = prepare_demo(client, self.space)
        wait_for_trace(client, self.space, self.demo)
        self.task = start_diagnosis(client, self.space, self.demo)
        self.record = read_diagnosis(client, self.space, self.demo, self.task)
        self.price = client.api(self.scope + "/model-pricing/rules", body={
            "kind": "manual", "provider": "upgrade-smoke", "model": name,
            "effectiveFrom": "2026-01-01T00:00:00Z", "rates": {"input": "1.5", "output": "2"},
        })
        self.agent = {"name": name, "agent_product": "langfuse",
                      "metadata": {"framework": "LlamaIndex", "owner": name}}
        created = client.api(self.scope + "/agents/create", body=self.agent)
        self.agent["agent_uuid"] = resource_id(created["agent_uuid"])
        self.key = client.api(self.scope + "/space-keys", body={"name": name})["key"]
        self.traces = []
        self.ingest(client)

    def ingest(self, client):
        # No session cookies. The original SpaceKey must still authorize this same Agent.
        agent_id = self.agent["agent_uuid"]
        status, reply = memory_request(
            client, "/openapi/v1/ingest-tokens", body={"agent_uuid": agent_id},
            origin=client.origin, headers={"Authorization": "Bearer " + self.key},
        )
        minted = reply.get("data") or {}
        require(status == 200 and reply.get("code") == 0 and minted.get("space_id") == self.space
                and minted.get("agent_uuid") == agent_id and minted.get("agent_product") == "langfuse"
                and minted.get("token"), "The original SpaceKey did not authorize the original Agent.")
        probe = NativeMemoryCanary(partial(memory_request, client), space_id=self.space,
                                   agent_product="langfuse", agent_uuid=agent_id)
        probe.ingest(f"http://127.0.0.1:{self.otlp}", minted["token"])
        trace = {**self.agent, "trace_id": probe.trace_id, "span_count": 2}
        require(all(row["trace_id"] != probe.trace_id for row in self.traces), "Trace identity reused.")
        wait_for_trace(client, self.space, trace)
        self.traces.append(trace)

    def read(self):
        client = Platform(self.web)
        require(client.login(self.email, self.password).get("user_uuid") == self.user_id,
                "The original account changed.")
        require(any(item.get("space_id") == self.space and item.get("type") == 1
                    for item in client.api("/spaces")["items"]), "Missing personal Space.")
        require(any(self.agent.items() <= item.items() for item in client.api(self.scope + "/agents")),
                "The original Agent configuration changed.")
        require(self.price in client.api(self.scope + "/model-pricing")["rules"],
                "The original pricing rule changed.")
        wait_for_trace(client, self.space, self.demo)
        require(read_diagnosis(client, self.space, self.demo, self.task) == self.record,
                "The diagnosis record changed.")
        for trace in self.traces:
            wait_for_trace(client, self.space, trace)
        return client


def install(installer, directory, name, *options, env):
    result = subprocess.run([*installer, "--from-dir", str(directory), "--name", name,
                             "--timeout", "600", *options], env=env, timeout=2400, capture_output=True)
    require(result.returncode == 0, f"Personal Edition installer exited with status {result.returncode}.")


def verify_telemetry(container, expected):
    values = dict(item.split("=", 1) for item in inspect("container", container, ".Config.Env")
                  if item.partition("=")[0] in TELEMETRY)
    require(values == expected, "Installed telemetry options changed.")


def settings_checksum(container):
    # The file contains credentials. Neither its contents nor its digest belong in a receipt.
    return docker("exec", container, "sha256sum", "/data/settings.json", name="Hash persisted settings")


def artifact(directory, architecture, installer):
    reader = run_path(str(INSTALLER))
    manifest, _ = reader["preview_manifest"](directory, None, "linux/" + architecture)
    reader["verify_file"](installer, reader["sum_for"](directory, installer.name))
    return manifest, {
        "release_tag": manifest["release_tag"], "source_sha": manifest["source_candidate"]["source_sha"],
        "build_id": manifest["source_candidate"]["build_id"], "image_id": manifest["image_id"],
        "manifest_sha256": digest_file(file_at(directory, MANIFESTS[architecture])),
        "installer_sha256": digest_file(installer),
    }


def qualify_instance(source_dir, target_dir, source, target, *, interrupt_cutover):
    name = "aiv-upgrade-" + secrets.token_hex(8)
    volume, backup = name + "-data-v0-8-1", name + "-before-upgrade"
    for kind, resource in (("container", name), ("container", backup), ("volume", name + "-data"),
                           ("volume", volume), ("network", name + "-network")):
        require(inspect(kind, resource, ".", missing_ok=True) is None, "Smoke resource already exists.")
    web, otlp = two_free_ports()
    ports = ("--web-port", str(web), "--otlp-port", str(otlp))
    print(f"Installing {source['release_tag']} as {name}. Failed runs retain their resources.", flush=True)
    source_cmd, target_cmd = ([sys.executable, str(file_at(folder, INSTALLER.name))]
                              for folder in (source_dir, target_dir))
    forwarded = run_path(str(INSTALLER))["TELEMETRY_ENV"]
    env = {key: value for key, value in os.environ.items() if key not in forwarded}
    # v0.7.1 does not forward telemetry overrides. Upgrade must use the installed
    # values (including absence), even with conflicting host settings.
    expected = TELEMETRY if source["release_tag"] == "v0.8.0" else {}
    upgrade_env = {**env, "AIVISION_NATIVE_TRACE_MAX_WINDOWS": "42"}
    install(source_cmd, source_dir, name, *ports, env={**env, **TELEMETRY})
    original = verify_running(name, source, web, otlp)
    verify_telemetry(original, expected)
    settings = settings_checksum(original)
    print("Seeding the original account, pricing, diagnosis and authenticated Trace.", flush=True)
    data = PersonalData(name, web, otlp)
    data.read()

    fail = partial(fail_upgrade, target_cmd, target_dir, env=upgrade_env)
    if interrupt_cutover:
        faults = ("before_cutover",)
    else:
        print("Rejecting wrong ownership, shared data and insufficient space before stopping.", flush=True)
        verify_preflight(name, original, source["platform"], fail)
        faults = ("migration_failure", "health_failure", "interruption")
    for fault in faults:
        print(f"Checking original instance recovery after {fault}.", flush=True)
        fail(name, original, fault)
        require(verify_running(name, source, web, otlp) == original and settings_checksum(original) == settings,
                "Recovery did not restore the same container and settings.")
        verify_telemetry(original, expected)
        require(all(inspect(kind, resource, ".", missing_ok=True) is None for kind, resource in (
            ("container", name + "-upgrade-check"), ("container", name + "-upgrade-copy"),
            ("container", backup), ("network", name + "-upgrade-network"), ("volume", volume))),
            "Recovery left an unpublished upgrade resource behind.")
        data.ingest(data.read())

    if interrupt_cutover:
        print("Interrupting immediately after cutover and resuming the committed copy.", flush=True)
        fail(name, original, "after_cutover")
    else:
        print("Upgrading and checking retained data before new ingestion.", flush=True)
        install(target_cmd, target_dir, name, "--upgrade", env=upgrade_env)
    upgraded = verify_running(name, target, web, otlp, volume=volume)
    verify_telemetry(upgraded, expected)
    require(settings_checksum(upgraded) == settings, "Upgrade changed the persistent settings.")
    require(inspect("container", backup, ".Id") == original
            and inspect("container", original, ".State.Running") is False
            and inspect("container", original, ".State.ExitCode") == 0
            and inspect("volume", name + "-data", ".Labels").get(RELEASE) == source["release_tag"],
            "The source instance was not preserved as a stopped backup.")
    client = data.read()
    print("Ingesting and reading a new Trace with the original SpaceKey.", flush=True)
    data.ingest(client)

    print("Recreating the upgraded container and testing retained and new Traces.", flush=True)
    stop_container(upgraded)
    docker("container", "rm", upgraded, name="Remove stopped upgrade container")
    install(target_cmd, target_dir, name, *ports, env={**env, **expected})
    recreated = verify_running(name, target, web, otlp, volume=volume)
    verify_telemetry(recreated, expected)
    require(recreated != upgraded, "The upgraded container was not recreated.")
    require(settings_checksum(recreated) == settings, "Recreation changed the persistent settings.")
    data.ingest(data.read())

    stop_container(recreated)
    require(inspect("container", original, ".Config.Labels").get(OWNER) == name
            and inspect("container", recreated, ".Config.Labels").get(OWNER) == name
            and inspect("volume", volume, ".Labels").get(OWNER) == name,
            "Refusing to remove unowned upgrade resources.")
    docker("container", "rm", original, recreated, name="Remove stopped smoke containers")
    docker("volume", "rm", volume, name="Remove owned upgraded smoke volume")
    cleanup(name)


def qualify(source_dir, target_dir, architecture):
    source_installer = file_at(source_dir, INSTALLER.name)
    source, before = artifact(source_dir, architecture, source_installer)
    target_installer = file_at(target_dir, INSTALLER.name)
    target, after = artifact(target_dir, architecture, target_installer)
    require(after["installer_sha256"] == digest_file(INSTALLER), "The bundled upgrade installer differs from source.")
    require(source["release_tag"] in ("v0.7.1", "v0.8.0") and target["release_tag"] == "v0.8.1"
            and source["image_id"] != target["image_id"], "Expected distinct supported release images.")
    ensure_native(architecture)
    # After the rename we must recover forward. Use another instance so the
    # original end-to-end upgrade still has to finish without interruption.
    qualify_instance(source_dir, target_dir, source, target, interrupt_cutover=False)
    qualify_instance(source_dir, target_dir, source, target, interrupt_cutover=True)
    return {
        "schema_version": 1, "status": "passed", "platform": source["platform"],
        "source": before, "target": after,
        "checks": dict.fromkeys(("account", "space", "agent", "pricing", "diagnosis", "settings", "original_key",
                                 "old_trace", "new_trace", "backup", "recreation", "cleanup",
                                 "ownership", "shared_volume", "low_disk", "migration_failure",
                                 "health_failure", "interruption", "diagnostics", "telemetry",
                                 "reingest_after_recreation"), True),
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--source-dir", type=Path)
    source.add_argument("--source-tag", choices=SOURCE_SUMS)
    parser.add_argument("--target-dir", type=Path, required=True)
    parser.add_argument("--architecture", choices=MANIFESTS, required=True)
    parser.add_argument("--receipt", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        require(not args.receipt.exists() and not args.receipt.is_symlink(), "Choose a new receipt path.")
        with (TemporaryDirectory() if args.source_tag else nullcontext(args.source_dir)) as directory:
            source_dir = Path(directory).resolve()
            if args.source_tag:
                fetch_source(source_dir, args.source_tag, args.architecture)
            result = qualify(source_dir, args.target_dir.resolve(), args.architecture)
        args.receipt.parent.mkdir(parents=True, exist_ok=True)
        with args.receipt.open("x", encoding="utf-8") as stream:
            json.dump(result, stream, indent=2, sort_keys=True)
            stream.write("\n")
    except (DemoError, MemoryCanaryError, QualificationError) as error:
        parser.exit(1, f"Personal Edition upgrade smoke: {error}\n")
    except (AttributeError, KeyError, OSError, TypeError, ValueError, subprocess.TimeoutExpired) as error:
        parser.exit(1, f"Personal Edition upgrade smoke: {type(error).__name__}.\n")
    print("Personal Edition upgrade passed retained data, original credentials and recreation checks.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
