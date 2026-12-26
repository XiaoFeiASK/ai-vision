"""Reuse the complete native hook set from one verified product Release."""

import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import tarfile
import tempfile

from check_macos_arm64_release import MAX_MINOS, deployment_target
from release_plan import VERSION


PLUGINS = "ai-vision/agent-plugins"
HOOKS = {"claude-code": "cchooks", "codex": "cdxhooks", "kimi": "kimihooks"}
TARGETS = {("darwin", "arm64"), ("darwin", "x64"), ("linux-gnu", "arm64"), ("linux-gnu", "x64")}
ARCHIVE = "plugin-dist.tar.gz"
REQUIRED_EVIDENCE = {"source_sha", "build_id", "context_sha256", "archive_sha256", "files"}


def context(root, source):
    # Include shared code, installer/probe contracts and toolchain configuration.
    # Pilot routing and portable Node packages do not enter the Rust builds.
    catalog = json.loads(subprocess.check_output(
        ["git", "show", f"{source}:{PLUGINS}/agents.json"], cwd=root))
    hooks = {entry["key"]: {k: v for k, v in entry.items() if k != "pilot"}
             for entry in catalog if entry.get("binary")}
    if {key: value["binary"] for key, value in hooks.items()} != HOOKS:
        raise ValueError("update the release hook platform matrix for this catalog")
    paths = [".github/workflows/release-plugins.yml", "scripts/ci/check_macos_arm64_release.py",
             "scripts/ci/release_hooks.py"]
    paths.extend(f"{PLUGINS}/{name}" for name in ("scripts", "shared", "agentic-otel-common", "Makefile"))
    parents = set()
    for hook in hooks.values():
        crate = PurePosixPath(PLUGINS, hook["source"])
        paths.append(str(crate))
        parents.update(crate.parents)
    for parent in parents:
        paths.extend(str(parent / name) for name in (
            ".cargo", "Cargo.toml", "Cargo.lock", "rust-toolchain", "rust-toolchain.toml"))
    tree = subprocess.check_output(["git", "ls-tree", "-rz", "--full-tree", source, "--", *paths], cwd=root)
    return hashlib.sha256(json.dumps(hooks, sort_keys=True).encode() + b"\0" + tree).hexdigest()


def read_hooks(archive, destination=None):
    """Read only regular, bounded members. Never extract archive-supplied paths."""
    members = {}
    with tarfile.open(archive, "r|gz") as bundle:
        for member in bundle:
            name = member.name.removeprefix("./")
            if member.isdir():
                continue
            if not member.isfile() or ".." in name.split("/") or name.startswith("/"):
                raise ValueError("invalid plugin archive member")
            if name.split("/")[0] not in HOOKS:
                continue
            if (name in members or len(members) >= 16 or member.size <= 0
                    or member.size > 32 * 1024 * 1024):
                raise ValueError(f"unexpected hook archive member: {name}")
            members[name] = bundle.extractfile(member).read()

    hashes = {}
    for agent, binary in HOOKS.items():
        index = f"{agent}/latest.json"
        listing = json.loads(members.pop(index, b"{}"))
        version = listing.get("version", "")
        if not VERSION.fullmatch(version):
            raise ValueError(f"{agent}: missing or invalid hook version")
        expected = TARGETS.copy()
        if agent == "codex":
            expected.add(("windows", "x64"))
        for item in listing["downloads"]:
            platform, arch = item["platform"], item["arch"]
            if (platform, arch) not in expected:
                raise ValueError(f"{agent}: duplicate or unexpected platform")
            expected.remove((platform, arch))
            extension = ".exe" if platform == "windows" else ""
            filename = f"{binary}-{version}-{platform}-{arch}{extension}"
            name = f"{agent}/{version}/{filename}"
            payload = members.pop(name, None)
            if (not payload or item["filename"] != filename or item["target_filename"] != binary + extension
                    or set(item["collection_modes"]) != {"full", "privacy"}
                    or hashlib.sha256(payload).hexdigest() != item["sha256"]):
                raise ValueError(f"{name}: missing or inconsistent hook artifact")
            hashes[name] = item["sha256"]
            if destination:
                path = destination / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(payload)
        if expected:
            raise ValueError(f"{agent}: missing hook platforms")
        if destination:
            (destination / index).write_text(json.dumps(listing) + "\n")
    if members:
        raise ValueError("unlisted hook artifacts")
    return hashes


def hook_evidence(manifest):
    """Missing fields permit a rebuild. Reject invalid evidence even in a partial record."""
    record = manifest.get("rust_hooks", {})
    if not isinstance(record, dict):
        raise ValueError("invalid native hook record")
    for key, pattern in (("source_sha", r"[a-f0-9]{40}"), ("build_id", r"[1-9][0-9]*\.[1-9][0-9]*")):
        if key in record and (not isinstance(record[key], str) or not re.fullmatch(pattern, record[key])):
            raise ValueError("invalid native hook build identity")
    for key in ("context_sha256", "archive_sha256"):
        if key in record and (not isinstance(record[key], str) or not re.fullmatch(r"[a-f0-9]{64}", record[key])):
            raise ValueError(f"invalid native hook checksum: {key}")
    if "files" in record:
        files = record["files"]
        if not isinstance(files, dict) or not files or any(
                not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{64}", value) for value in files.values()):
            raise ValueError("invalid native hook hashes")
    return record


def plan_hooks(root, plan, prior, output, repository):
    """Keep the original build identity across successive releases."""
    fingerprint = context(root, plan["source_sha"])
    fresh = dict(source_sha=plan["source_sha"], build_id=plan["build_id"], context_sha256=fingerprint)
    previous = hook_evidence(prior or {})
    if not REQUIRED_EVIDENCE.issubset(previous) or previous["context_sha256"] != fingerprint:
        return fresh
    origin = previous["source_sha"]
    subprocess.run(["git", "merge-base", "--is-ancestor", origin, prior["source_sha"]], cwd=root, check=True)
    if any(context(root, sha) != fingerprint for sha in {origin, prior["source_sha"]}):
        raise ValueError("native hook inputs differ from their published source")

    with tempfile.TemporaryDirectory(dir=output.parent) as directory:
        archive = Path(directory) / ARCHIVE
        subprocess.run(["gh", "release", "download", prior["release_tag"], "--repo", repository,
                        "--pattern", ARCHIVE, "--dir", directory], check=True)
        if hashlib.sha256(archive.read_bytes()).hexdigest() != previous["archive_sha256"]:
            raise ValueError("published plugin archive checksum mismatch")
        stage = Path(directory) / "hooks"
        if read_hooks(archive, stage) != previous["files"]:
            raise ValueError("published hook hashes differ from the release manifest")
        # Daily builds may have a higher deployment floor than a formal release.
        if plan["tier"] == "release":
            binaries = list(stage.glob("*/*/*-darwin-arm64"))
            if len(binaries) != len(HOOKS):
                raise ValueError("incomplete ARM64 macOS hook set")
            if any(deployment_target(path) > MAX_MINOS["hook"] for path in binaries):
                return fresh
        stage.rename(output)
    return {key: previous[key] for key in ("source_sha", "build_id", "context_sha256", "files")}


def receipt(archive, planned):
    hashes = read_hooks(archive)
    if "files" in planned and hashes != planned["files"]:
        raise ValueError("merged Rust hooks differ from the verified release")
    return dict(planned, files=hashes, archive_sha256=hashlib.sha256(archive.read_bytes()).hexdigest())
