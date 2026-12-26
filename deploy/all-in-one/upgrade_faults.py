"""Faults for disposable offline upgrade qualification. Never shipped in the installer."""

import json
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
from tempfile import TemporaryDirectory
import time

from smoke import OWNER, docker, inspect, require


# Only the failing installer subprocess sees this Docker wrapper. Exercise the
# real capacity check against a small tmpfs instead of filling the runner disk.
# For migration, modify only the unpublished container's writable layer, after
# creation and before start. Its image and the source data remain untouched.
DOCKER = """#!/bin/sh
set -eu
if [ "$#" -eq 3 ] && [ "$1" = rename ] && [ "$2" = "$ORIGINAL" ] && [ "$3" = "$BACKUP" ]; then
    case "$FAULT" in
        before_cutover) ;;
        after_cutover) "$ENGINE" "$@" ;;
        *) exec "$ENGINE" "$@" ;;
    esac
    # Hold the installer inside check_output, with no Docker mutation in flight.
    touch "$HOME/at-cutover"
    exec sleep 60
fi
if [ "$FAULT" = low_disk ] && [ "$1" = exec ] && [ "$2" = "$ORIGINAL" ] && [ "$3" = sh ]; then
    image=$("$ENGINE" inspect --format '{{.Image}}' "$ORIGINAL")
    exec "$ENGINE" run --rm --pull never --network none --entrypoint sh --shm-size 1m \
        --mount "type=volume,source=$SOURCE_VOLUME,target=/data,readonly,volume-nocopy" \
        "$image" -ec 'df() { command df -B1 --output=avail /dev/shm; }; '"$5"
fi
if [ "$FAULT" = migration_failure ] && [ "$1" = create ] && [ "$2" = --name ] && [ "$3" = "$STAGE" ]; then
    id=$("$ENGINE" "$@")
    "$ENGINE" cp "$HOME/probe.py" "$id:/opt/aivision/backend/apps/core/migrations/9999_upgrade_probe.py"
    echo "$id" > "$HOME/stage-id"
    echo "$id"
    exit 0
fi
if [ "$FAULT" = migration_failure ] && [ "$1" = container ] && [ "$2" = rm ] && [ "$3" = --force ] \
    && [ -s "$HOME/stage-id" ] && [ "$4" = "$(cat "$HOME/stage-id")" ]; then
    if "$ENGINE" logs "$4" 2>&1 | grep -F 'RuntimeError: AIV501_TEST_MIGRATION_ABORT' >/dev/null; then
        touch "$HOME/probe-ran"
    fi
fi
exec "$ENGINE" "$@"
"""

MIGRATION = """from django.db import migrations

def abort_probe(apps, schema_editor):
    raise RuntimeError("AIV501_TEST_MIGRATION_ABORT")

class Migration(migrations.Migration):
    dependencies = [("core", "0062_pilot_http_decision")]
    operations = [migrations.RunPython(abort_probe)]
"""


def verify_diagnostics(home, name, stderr, fault):
    reports = list(home.glob(f"aiv-{name}-upgrade-*.json"))
    require(len(reports) == 1 and stat.S_IMODE(reports[0].stat().st_mode) == 0o600
            and f"Upgrade diagnostics saved to {reports[0]}." in stderr
            and f"docker logs {name}-upgrade-check" not in stderr,
            "Missing or inaccessible private upgrade diagnostics.")
    raw = reports[0].read_text(encoding="utf-8")
    record = json.loads(raw)
    require("AIV501_TEST_MIGRATION_ABORT" not in raw + stderr and record["oom_killed"] is False,
            "Unsafe diagnostics or unexpected out-of-memory termination.")
    if fault == "migration_failure":
        require((home / "probe-ran").is_file() and record["state"] == "exited" and record["exit_code"] > 0
                and "RuntimeError" in record["events"], "Expected a failed Django migration.")
    else:
        require(record["state"] == "running" and record["exit_code"] is None
                and record["health"] in ("starting", "unhealthy"), "Expected an unready migration container.")


def interrupt(args, env, home, name, original, fault):
    # A private session lets us terminate the installer and its waiting wrapper
    # together. A fresh process must discover the state from Docker alone.
    at_cutover = fault in ("before_cutover", "after_cutover")
    log = home / "progress"
    with log.open("w") as stream, subprocess.Popen(
        args, env=env, stdout=stream, stderr=subprocess.STDOUT, start_new_session=True
    ) as process:
        try:
            deadline = time.monotonic() + 2400
            while True:
                require(process.poll() is None and time.monotonic() < deadline,
                        "Installer did not reach the interruption point.")
                if at_cutover:
                    if (home / "at-cutover").is_file():
                        break
                elif f"Waiting for {name}-upgrade-check to become healthy" in log.read_text():
                    break
                time.sleep(0.2)
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
        require(process.wait() == -signal.SIGKILL, "Installer was not interrupted.")
    if at_cutover:
        marker = "-before-upgrade" if fault == "after_cutover" else "-upgrading"
        require(inspect("container", name + marker, ".Id") == original
                and inspect("container", original, ".State.Running") is False
                and inspect("container", name, ".State.Status") == "created"
                and inspect("container", name, ".Config.Labels").get(OWNER) == name,
                "The interruption missed the requested cutover boundary.")
        return inspect("container", name, ".Id")
    require(inspect("container", name + "-upgrading", ".Id") == original
            and inspect("container", original, ".State.Running") is False
            and inspect("container", name + "-upgrade-check", ".State.Running") is True,
            "The interruption was outside the isolated migration phase.")


def fail_upgrade(installer, directory, name, original, fault, env):
    with TemporaryDirectory() as temp:
        home = Path(temp).resolve()
        env = {**env, "HOME": str(home), "DOCKER_CONFIG": env.get("DOCKER_CONFIG", str(Path.home() / ".docker"))}
        interrupted = fault in ("interruption", "before_cutover", "after_cutover")
        probe_env = env.copy()
        if fault in ("low_disk", "migration_failure", "before_cutover", "after_cutover"):
            wrapper = home / "docker"
            wrapper.write_text(DOCKER)
            wrapper.chmod(0o700)
            (home / "probe.py").write_text(MIGRATION)
            probe_env.update(PATH=str(home) + os.pathsep + env["PATH"], ENGINE=shutil.which("docker"),
                             ORIGINAL=original, BACKUP=name + "-before-upgrade", SOURCE_VOLUME=name + "-data",
                             STAGE=name + "-upgrade-check", FAULT=fault)
        base = [*installer, "--name", name, "--timeout", "1" if fault == "health_failure" else "600"]
        args = [*base, "--from-dir", str(directory), "--upgrade"]
        if interrupted:
            live = interrupt(args, probe_env, home, name, original, fault)
            args = [*base, "--recover-upgrade"]
        result = subprocess.run(args, env=env if interrupted else probe_env, timeout=2400, capture_output=True, text=True)
        if interrupted:
            require(result.returncode == 0, "Recovery after interruption failed.")
            if fault == "after_cutover":
                require(inspect("container", name, ".Id") == live,
                        "Recovery did not resume the committed container.")
        else:
            reason = {
                "ownership": "Expected an installer-managed container",
                "shared_volume": "must belong exclusively",
                "low_disk": "Insufficient disk space",
                "migration_failure": "did not become ready during migration",
                "health_failure": "did not become ready during migration",
            }[fault]
            require(result.returncode == 1 and reason in result.stderr,
                    f"The installer did not reject {fault} for the expected reason.")
        if fault in ("migration_failure", "health_failure", "interruption"):
            verify_diagnostics(home, name, result.stderr, fault)


def verify_preflight(name, original, platform, fail):
    started = inspect("container", original, ".State.StartedAt")
    alias = name + "-foreign"
    docker("rename", original, alias, name="Simulate mismatched ownership")
    try:
        fail(alias, original, "ownership")
    finally:
        docker("rename", original, name, name="Restore source name")

    holder = docker("create", "--pull", "never", "--platform", platform, "--network", "none",
                    "--mount", f"type=volume,source={name}-data,target=/data,readonly,volume-nocopy",
                    inspect("container", original, ".Image"), name="Hold source volume read-only")
    try:
        fail(name, original, "shared_volume")
    finally:
        docker("container", "rm", holder, name="Release volume holder")
    fail(name, original, "low_disk")
    require(inspect("container", original, ".State.StartedAt") == started,
            "A failed preflight restarted the original container.")
