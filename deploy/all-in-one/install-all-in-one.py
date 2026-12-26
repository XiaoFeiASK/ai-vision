#!/usr/bin/env python3
"""Install AI Vision All-in-One Personal Edition on a supported local Linux Docker host."""

import argparse
import base64
from contextlib import ExitStack, nullcontext, suppress
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import selectors
import shutil
import socket
import subprocess
import sys
import tarfile
from tempfile import NamedTemporaryFile, TemporaryDirectory
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


REPO = "antgroup/ai-vision"
DOCKERHUB_NAMESPACE = "antaivision"
PRODUCT_PROFILE = "all-in-one"
LEGACY_PROFILE = "all-in-one-preview"
DAILY_VERSION = r"\d+\.\d+\.\d+-daily\.\d{8}(?:\.\d+)?"
NUMERIC_PART = r"(?:0|[1-9][0-9]*)"
STABLE_VERSION = rf"{NUMERIC_PART}\.{NUMERIC_PART}\.{NUMERIC_PART}"
# Keep versioned tag syntax in sync with scripts/ci/release_plan.py. The installer is standalone.
TAGGED_VERSION = rf"{STABLE_VERSION}(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?"
PRODUCT_TAG = re.compile(rf"v({DAILY_VERSION}|{TAGGED_VERSION})")
STABLE_TAG = re.compile(rf"v{STABLE_VERSION}")
DAILY_TAG = re.compile(rf"v{DAILY_VERSION}")
LEGACY_TAG = re.compile(rf"all-in-one-preview-v{DAILY_VERSION}")
TAG = re.compile(rf"(?:{PRODUCT_TAG.pattern}|{LEGACY_TAG.pattern})")
# Existing offline bundles may still carry the former delivery- tag prefix.
BASE = re.compile(rf"(?:delivery-)?v({DAILY_VERSION})")
ARCHITECTURES = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}
ASSETS = {
    "linux/amd64": ("all-in-one-manifest.json", "aiv-all-in-one-linux-amd64.tar.gz", "aiv-linux-x64.tar.gz"),
    "linux/arm64": (
        "all-in-one-manifest-arm64.json", "aiv-all-in-one-linux-arm64.tar.gz", "aiv-linux-arm64.tar.gz",
    ),
}
ELF_MACHINES = {"linux/amd64": 62, "linux/arm64": 183}
SHA256 = re.compile(r"[a-f0-9]{64}")
SUMS = "SHA256SUMS"
PRODUCT_MANIFEST = "release-manifest.json"
SOURCE_KEYS = ("source_repository", "release_tag", "source_sha", "build_id")
SAMPLE = "sample-trace.py"
OWNER = "io.aivision.all-in-one.instance"
RELEASE = "io.aivision.all-in-one.release"
UPGRADE_FROM = "io.aivision.all-in-one.upgrade-from"
UPGRADE_TARGET = "v0.8.1"
# Published image config digests from the two source Releases' per-architecture
# manifests. A volume label alone cannot identify the binary writing the data.
UPGRADE_SOURCES = {
    "v0.7.1": {
        "linux/amd64": "4229daa4f63cfd4eff387a36070024f3b85bd9339a701eaa276f018c2bbbb9b5",
        "linux/arm64": "86d77b9ccae014a8d126821655277024d2170d3a0de49a27a5a3b8a43acbd809",
    },
    "v0.8.0": {
        "linux/amd64": "625493fbcd1cf289e50b39138cd62ae81fb353f550a387c53d3fc37562ae6a9d",
        "linux/arm64": "ec4ab6fc5c4d622db30678cd71e56ba6a3f18e5d3b0df2680ca2a0963b5181aa",
    },
}
TELEMETRY_ENV = (
    "AIVISION_NATIVE_TRACE_HISTORY_START",
    "AIVISION_NATIVE_TRACE_FUTURE_SKEW_SECONDS",
    "AIVISION_NATIVE_TRACE_MAX_WINDOWS",
    "AIVISION_TELEMETRY_IMPORT_ENABLED",
    "AIVISION_TELEMETRY_IMPORT_WORKER_MODE",
    "AIVISION_TELEMETRY_IMPORT_MAX_RUNNING",
    "AIVISION_TELEMETRY_IMPORT_WAKE_FILE",
    "AIVISION_TELEMETRY_IMPORT_ALLOWED_HOSTS",
    "AIVISION_TELEMETRY_IMPORT_MAX_WINDOW_DAYS",
    "AIVISION_TELEMETRY_IMPORT_MAX_TRACES",
    "AIVISION_TELEMETRY_IMPORT_WRITE_RATE_LIMIT_RPS",
)


def output(*args, timeout=None):
    return subprocess.check_output(args, text=True, timeout=timeout).strip()


def linux_platform(system, architecture):
    if system.lower() != "linux" or architecture not in ARCHITECTURES:
        raise ValueError("All-in-One requires Linux x86-64 or ARM64.")
    return f"linux/{ARCHITECTURES[architecture]}"


class ReleaseRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urlsplit(newurl)
        if target.scheme != "https" or target.hostname not in {
            "github.com", "api.github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com",
        }:
            raise ValueError("Release downloads must use an official GitHub HTTPS endpoint.")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


urlopen = build_opener(ReleaseRedirects()).open


def release_pages():
    page_number = 1
    while True:
        request = Request(f"https://api.github.com/repos/{REPO}/releases?per_page=100&page={page_number}",
                          headers={"Accept": "application/vnd.github+json"})
        try:
            with urlopen(request, timeout=30) as response:
                page = json.load(response)
        except HTTPError as error:
            if error.code in (403, 429):
                raise ValueError("GitHub Release discovery is rate-limited. Use --tag with an exact published tag.") from error
            raise
        if not isinstance(page, list):
            raise ValueError("GitHub did not return a Release list.")
        yield page
        if len(page) < 100:
            return
        page_number += 1


def resolve_release(tag, target):
    if tag is not None and PRODUCT_TAG.fullmatch(tag):
        with TemporaryDirectory(prefix="aiv-resolve-release-") as directory:
            preview_manifest(Path(directory), tag, target)
        return tag

    manifest, image, cli = ASSETS[target]
    required_assets = {manifest, image, "install-all-in-one.py", SUMS}
    if target == "linux/arm64":
        required_assets.add(cli)
    required_product = required_assets | {cli, PRODUCT_MANIFEST}
    releases = []
    for page in release_pages():
        for release in page:
            current_tag = release["tag_name"]
            stable = STABLE_TAG.fullmatch(current_tag) is not None
            preview = DAILY_TAG.fullmatch(current_tag) or LEGACY_TAG.fullmatch(current_tag)
            # RCs are opt-in through an exact versioned tag.
            if not (stable or preview) or (tag is not None and tag != current_tag):
                continue
            if release["draft"] or release["prerelease"] == stable or not release["published_at"]:
                continue
            required = required_product if PRODUCT_TAG.fullmatch(current_tag) else required_assets
            if required <= {asset["name"] for asset in release["assets"] if asset["state"] == "uploaded"}:
                releases.append(release)
    if not releases:
        raise ValueError(f"No published All-in-One release for {target} matches the request in {REPO}.")
    return max(releases, key=lambda release: (not release["prerelease"], release["published_at"], release["id"]))["tag_name"]


def file_sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_file(path, sha256, size=None):
    if size is not None and path.stat().st_size != size:
        raise ValueError(f"{path.name} size does not match the expected bytes.")
    if file_sha256(path) != sha256:
        raise ValueError(f"{path.name} SHA-256 does not match the expected digest.")


def published_assets(tag):
    release = json.loads(output("gh", "api", "--hostname", "github.com", f"repos/{REPO}/releases/tags/{tag}"))
    if (release["tag_name"] != tag or release["draft"] or not release["prerelease"]
            or not release["published_at"]):
        raise ValueError(f"{tag} is not an exact published prerelease.")
    return {asset["name"]: asset for asset in release["assets"] if asset["state"] == "uploaded"}


def asset_identity(assets, name):
    asset = assets.get(name, {})
    algorithm, _, digest = (asset.get("digest") or "").partition(":")
    size = asset.get("size")
    if algorithm != "sha256" or not SHA256.fullmatch(digest) or not require_size(size):
        raise ValueError(f"Missing authenticated GitHub digest or size for {name}.")
    return digest, size


def download(folder, tag, *names):
    if PRODUCT_TAG.fullmatch(tag):
        for name in names:
            if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", name):
                raise ValueError("Invalid Release asset name.")
            request = Request(f"https://github.com/{REPO}/releases/download/{tag}/{name}")
            with urlopen(request, timeout=60) as response, (folder / name).open("wb") as destination:
                shutil.copyfileobj(response, destination, length=1024 * 1024)
        return
    command = ["gh", "release", "download", tag, "--repo", f"github.com/{REPO}", "--dir", str(folder)]
    for name in names:
        command.extend(("--pattern", name))
    subprocess.run(command, check=True)


def sum_for(folder, name):
    matches = [entry[0] for line in (folder / SUMS).read_text(encoding="ascii").splitlines()
               if len(entry := line.split()) == 2 and entry[1] == name and SHA256.fullmatch(entry[0])]
    if len(matches) != 1:
        raise ValueError(f"Expected one checksum for {name} in {SUMS}.")
    return matches[0]


def require_size(value):
    return type(value) is int and value > 0


def read_manifest(folder, selected, target):
    manifest_name, archive, client_archive = ASSETS[target]
    manifest = json.loads((folder / manifest_name).read_text(encoding="utf-8"))
    manifest_tag = manifest["release_tag"]
    product = PRODUCT_TAG.fullmatch(manifest_tag)
    base = (PRODUCT_TAG if product else BASE).fullmatch(manifest["base_release"])
    expected_profile = PRODUCT_PROFILE if product else LEGACY_PROFILE
    if (
        manifest.get("schema_version") != 1
        or manifest.get("profile") != expected_profile
        or manifest.get("platform") != target
        or not TAG.fullmatch(manifest["release_tag"])
        or (selected is not None and manifest["release_tag"] != selected)
        or base is None
        or (product and manifest["base_release"] != manifest_tag)
        or manifest.get("archive") != archive
        or not SHA256.fullmatch(manifest["archive_sha256"])
        or not require_size(manifest.get("archive_bytes"))
        or not re.fullmatch(r"sha256:[a-f0-9]{64}", manifest["image_id"])
        or not re.fullmatch(r"aiv-all-in-one:[a-z0-9][a-z0-9._-]*", manifest["image_tag"])
    ):
        raise ValueError("The manifest does not describe the selected All-in-One release.")

    zstd_fields = {"zstd_archive", "zstd_archive_bytes", "zstd_archive_sha256"}
    if zstd_fields.intersection(manifest) and (
        manifest.get("zstd_archive") != archive[:-2] + "zst"
        or not require_size(manifest.get("zstd_archive_bytes"))
        or not SHA256.fullmatch(manifest.get("zstd_archive_sha256", ""))
    ):
        raise ValueError("The manifest has an invalid zstd image archive.")

    if product or target == "linux/arm64" or "agent_cli" in manifest:
        client = manifest.get("agent_cli")
        if (
            not isinstance(client, dict)
            or client.get("archive") != client_archive
            or client.get("version") != base.group(1)
            or not SHA256.fullmatch(client.get("archive_sha256", ""))
            or not SHA256.fullmatch(client.get("binary_sha256", ""))
            or not require_size(client.get("archive_bytes"))
        ):
            raise ValueError("The All-in-One manifest is missing a matching Agent CLI.")
    return manifest


def verify_client_archive(folder, manifest):
    if "agent_cli" in manifest:
        client = manifest["agent_cli"]
        verify_file(folder / client["archive"], client["archive_sha256"], client["archive_bytes"])


def image_archive(folder, manifest, assets, requested, zstd_supported):
    zstd_name = manifest.get("zstd_archive")
    zstd_available = bool(zstd_name) and (zstd_name in assets if assets is not None else (folder / zstd_name).is_file())
    if requested == "zstd" and not zstd_supported:
        raise ValueError("This Docker server version is outside the zstd support threshold. Use gzip.")
    if requested == "zstd" and not zstd_available:
        raise ValueError("This release has no zstd archive available for the selected architecture.")
    prefix = "zstd_" if requested != "gzip" and zstd_supported and zstd_available else ""
    name, digest, size = (manifest[prefix + field] for field in ("archive", "archive_sha256", "archive_bytes"))
    if assets is not None:
        verify_asset_metadata(assets, name, digest, size)
    else:
        if sum_for(folder, name) != digest:
            raise ValueError(f"The checksum for {name} differs from the manifest.")
        verify_file(folder / name, digest, size)
    return name, digest, size


def cached_image_archive(cache_dir, tag, name, digest, size):
    directory = cache_dir.expanduser() / digest
    archive = directory / name
    if archive.is_file():
        try:
            verify_file(archive, digest, size)
        except ValueError:
            print(f"Cached {name} failed verification; downloading a fresh copy.", flush=True)
        else:
            print(f"Using verified cached archive {name}.", flush=True)
            return archive
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    print(f"Downloading {tag}: {name} ({size} bytes)...", flush=True)
    with TemporaryDirectory(dir=directory) as staging:
        folder = Path(staging)
        download(folder, tag, name)
        verify_file(folder / name, digest, size)
        (folder / name).replace(archive)
    return archive


def product_assets(folder, manifest):
    path = folder / PRODUCT_MANIFEST
    verify_file(path, sum_for(folder, PRODUCT_MANIFEST))
    product = json.loads(path.read_text(encoding="utf-8"))
    source = {key: product[key] for key in SOURCE_KEYS}
    tag = manifest["release_tag"]
    version = tag[1:]
    channel = product.get("channel")
    if channel == "daily":
        channel_matches = DAILY_TAG.fullmatch(tag)
    else:
        channel_matches = re.fullmatch(TAGGED_VERSION, version) and channel == ("rc" if "-" in version else "stable")
    if (source != manifest.get("source_candidate") or source["source_repository"] != REPO
            or source["release_tag"] != tag or product.get("product_version") != version
            or not channel_matches
            or not re.fullmatch(r"[0-9a-f]{40}", source["source_sha"])
            or not re.fullmatch(r"[1-9][0-9]*\.[1-9][0-9]*", source["build_id"])):
        raise ValueError("The All-in-One source candidate differs from the product Release manifest.")
    client = manifest["agent_cli"]
    entries = [
        (manifest["archive"], manifest["archive_sha256"], manifest["archive_bytes"]),
        (client["archive"], client["archive_sha256"], client["archive_bytes"]),
    ]
    if "zstd_archive" in manifest:
        entries.append((manifest["zstd_archive"], manifest["zstd_archive_sha256"], manifest["zstd_archive_bytes"]))
    assets = {}
    for name, digest, size in entries:
        if sum_for(folder, name) != digest:
            raise ValueError(f"SHA256SUMS differs from the manifest for {name}.")
        assets[name] = {"digest": "sha256:" + digest, "size": size}
    return assets


def preview_manifest(folder, tag, target):
    name = ASSETS[target][0]
    if tag is None or PRODUCT_TAG.fullmatch(tag):
        if tag is not None:
            download(folder, tag, SUMS, PRODUCT_MANIFEST, name)
        verify_file(folder / name, sum_for(folder, name))
        manifest = read_manifest(folder, tag, target)
        assets = product_assets(folder, manifest) if manifest["profile"] == PRODUCT_PROFILE else {}
        return manifest, assets

    assets = published_assets(tag)
    digest, size = asset_identity(assets, name)
    download(folder, tag, name)
    verify_file(folder / name, digest, size)
    return read_manifest(folder, tag, target), assets


def verify_asset_metadata(assets, name, digest, size):
    if asset_identity(assets, name) != (digest, size):
        raise ValueError(f"Authenticated GitHub identity for {name} differs from the manifest.")


def select_cli(folder, manifest, target, assets, online):
    preview_tag = manifest["release_tag"]
    client = manifest.get("agent_cli")
    if client is not None:
        if online:
            verify_asset_metadata(assets, client["archive"], client["archive_sha256"], client["archive_bytes"])
        release_tag = preview_tag
    else:
        if not online:
            raise ValueError("This legacy x86-64 bundle uses a separate CLI release. Use --tag for CLI access.")
        release_tag = manifest["base_release"]
        cli_assets = published_assets(release_tag)
        archive = ASSETS[target][2]
        digest, size = asset_identity(cli_assets, archive)
        download(folder, release_tag, SUMS)
        verify_file(folder / SUMS, *asset_identity(cli_assets, SUMS))
        if sum_for(folder, archive) != digest:
            raise ValueError("The base CLI archive checksum differs from authenticated GitHub metadata.")
        client = {"archive": archive, "archive_sha256": digest, "archive_bytes": size,
                  "version": BASE.fullmatch(release_tag).group(1)}
    return {**client, "platform": target, "preview_tag": preview_tag, "release_tag": release_tag,
            "repository": REPO}


def verify_cli_platform(path, target):
    with path.open("rb") as executable:
        header = executable.read(20)
    if header[:7] != b"\x7fELF\x02\x01\x01" or int.from_bytes(header[18:20], "little") != ELF_MACHINES[target]:
        raise ValueError(f"The CLI executable does not match {target}.")


def install_cli(folder, selection, install_dir, online):
    archive = selection["archive"]
    if online:
        download(folder, selection["release_tag"], archive)
    else:
        if sum_for(folder, archive) != selection["archive_sha256"]:
            raise ValueError(f"The checksum for {archive} differs from the manifest.")
    verify_file(folder / archive, selection["archive_sha256"], selection["archive_bytes"])
    install_dir = install_dir.expanduser().resolve()
    install_dir.mkdir(parents=True, exist_ok=True)
    destination = install_dir / "aiv"
    with NamedTemporaryFile(prefix=".aiv-install.", dir=install_dir, delete=False) as staged:
        staged_path = Path(staged.name)
    try:
        with tarfile.open(folder / archive, "r:gz") as bundle:
            entries = [member for member in bundle.getmembers() if member.name == "aiv"]
            if len(entries) != 1 or not entries[0].isfile():
                raise ValueError("The CLI archive must contain exactly one regular file named aiv.")
            with bundle.extractfile(entries[0]) as source, staged_path.open("wb") as destination_file:
                shutil.copyfileobj(source, destination_file)
        if "binary_sha256" in selection:
            verify_file(staged_path, selection["binary_sha256"])
        verify_cli_platform(staged_path, selection["platform"])
        staged_path.chmod(0o755)
        if output(str(staged_path), "--version") != f"aiv {selection['version']}":
            raise ValueError("The aiv executable version differs from the selected release.")
        staged_path.replace(destination)
    finally:
        staged_path.unlink(missing_ok=True)
    print(f"Installed {destination} ({selection['platform']}, aiv {selection['version']}).")


def verify_resource(kind, resource, labels):
    if resource not in output("docker", kind, "ls", "--format", "{{.Name}}").splitlines():
        return False
    actual = json.loads(output("docker", kind, "inspect", "--format", "{{json .Labels}}", resource)) or {}
    if actual.get(OWNER) != labels[OWNER]:
        raise ValueError(f"Docker {kind} {resource} is already owned by another deployment.")
    if kind == "volume" and actual.get(RELEASE) != labels[RELEASE]:
        raise ValueError(f"Docker volume {resource} belongs to a different All-in-One release. "
                         "Use its original release tag or select a new instance name.")
    return True


def prepare_resource(kind, resource, labels):
    if not verify_resource(kind, resource, labels):
        command = ["docker", kind, "create"]
        for label, value in labels.items():
            command.extend(("--label", f"{label}={value}"))
        subprocess.run([*command, resource], check=True)
        verify_resource(kind, resource, labels)


def preflight(args, target):
    info = output("docker", "info", "--format", "{{.OSType}}/{{.Architecture}}")
    docker_system, _, docker_architecture = info.partition("/")
    if linux_platform(docker_system, docker_architecture) != target:
        raise ValueError(f"A matching local {target} Docker daemon is required.")
    version = output("docker", "version", "--format", "{{.Server.Version}}")
    major = re.match(r"^(\d+)\.", version)
    zstd = major is not None and int(major[1]) >= 23
    if args.recover_upgrade:
        return zstd
    containers = output("docker", "container", "ls", "--all", "--format", "{{.Names}}").splitlines()
    if args.name + "-upgrading" in containers:
        raise ValueError(f"An upgrade is pending. Run --recover-upgrade --name {args.name} first.")
    if args.upgrade:
        if args.name not in containers:
            raise ValueError(f"No installed container named {args.name} to upgrade.")
        return zstd
    if args.name in containers:
        raise ValueError(f"Container {args.name} already exists. Follow the same-version recreation steps to reuse its data.")
    check_ports(args.web_port, args.otlp_port)
    return zstd


def check_ports(web, otlp):
    for port in (web, otlp):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                listener.bind(("127.0.0.1", port))
                listener.listen(1)
            except OSError as error:
                raise ValueError(f"Cannot bind local port {port}: {error}. Free the port before retrying.") from error


def saved_image_matches(stream, expected, target):
    """Read only the Docker export metadata and the expected image config."""
    digest = expected.split(":", 1)[1]
    config_paths = {f"{digest}.json", f"blobs/sha256/{digest}"}
    metadata = {}
    with tarfile.open(fileobj=stream, mode="r|") as archive:
        for entry in archive:
            if entry.name not in config_paths and entry.name != "manifest.json":
                continue
            if not entry.isreg() or entry.size > 1024 * 1024 or entry.name in metadata:
                raise ValueError("Invalid image metadata in Docker save output.")
            metadata[entry.name] = archive.extractfile(entry).read()

    images = json.loads(metadata.get("manifest.json", b"[]"))
    if not isinstance(images, list) or len(images) != 1 or not isinstance(images[0], dict):
        return False
    path = images[0].get("Config")
    if not isinstance(path, str) or path not in config_paths or path not in metadata:
        return False
    raw_config = metadata[path]
    if hashlib.sha256(raw_config).hexdigest() != digest:
        return False
    config = json.loads(raw_config)
    return f"{config['os']}/{config['architecture']}" == target


def verification_time_left(deadline):
    if deadline is None:
        return None
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("Docker image verification timed out.")
    return remaining


class DockerExportReader:
    """Read a Docker export pipe without blocking beyond its shared deadline."""

    def __init__(self, pipe, selector, deadline):
        self.descriptor = pipe.fileno()
        self.selector = selector
        self.deadline = deadline
        selector.register(pipe, selectors.EVENT_READ)

    def read(self, size):
        if not self.selector.select(verification_time_left(self.deadline)):
            raise TimeoutError("Docker image verification timed out.")
        # A buffered pipe read can block while waiting to fill the requested size.
        return os.read(self.descriptor, size)


def verified_image(manifest, reference=None, *, known_id=None, timeout=None):
    deadline = time.monotonic() + timeout if timeout is not None else None
    expected, target = manifest["image_id"], manifest["platform"]
    image_id, actual_platform = output(
        "docker", "image", "inspect", "--format", "{{.Id}} {{.Os}}/{{.Architecture}}",
        reference or manifest["image_tag"], timeout=verification_time_left(deadline),
    ).split()
    verification_time_left(deadline)
    if actual_platform == target and image_id in (expected, known_id):
        return image_id
    if actual_platform == target and re.fullmatch(r"sha256:" + SHA256.pattern, image_id):
        # The containerd image store exposes the OCI descriptor in .Id. Bind
        # that immutable ID to the published config rather than trusting a tag.
        command = ["docker", "image", "save", image_id]
        with subprocess.Popen(command, stdout=subprocess.PIPE) as process:
            try:
                with ExitStack() as resources:
                    stream = process.stdout
                    if deadline is not None:
                        selector = resources.enter_context(selectors.DefaultSelector())
                        stream = DockerExportReader(stream, selector, deadline)
                    matches = saved_image_matches(stream, expected, target)
                    # Finish reading any tar padding before checking the export status.
                    while stream.read(1024 * 1024):
                        pass
                    status = process.wait(timeout=verification_time_left(deadline))
                    if status == 0 and matches:
                        return image_id
            finally:
                # Popen waits on exit. Stop the child first if reading or waiting failed.
                if process.poll() is None:
                    process.kill()
    raise ValueError("The Docker image does not match the manifest identity and platform.")


def local_image(manifest):
    image_tag = manifest["image_tag"]
    known_tags = output("docker", "image", "ls", "--format", "{{.Repository}}:{{.Tag}}").splitlines()
    if image_tag not in known_tags:
        return None
    return verified_image(manifest)


def container_info(name):
    if name not in output("docker", "container", "ls", "--all", "--format", "{{.Names}}").splitlines():
        return None
    info, = json.loads(output("docker", "container", "inspect", name))
    if info["Name"] != "/" + name:
        raise ValueError(f"Expected the exact container name {name}.")
    return info


def require_owned_data(info, name, volume):
    mounts = info["Mounts"]
    if (info["Config"]["Labels"].get(OWNER) != name or len(mounts) != 1
            or mounts[0].get("Name") != volume or mounts[0]["Type"] != "volume"
            or mounts[0]["Destination"] != "/data" or not mounts[0]["RW"]
            or info["HostConfig"]["NetworkMode"] != name + "-network"):
        raise ValueError(f"Expected an installer-managed container using {volume}.")


def check_source(name, info, target):
    volume = name + "-data"
    require_owned_data(info, name, volume)
    host = info["HostConfig"]
    if host["AutoRemove"] or host["RestartPolicy"]["Name"] not in ("", "no"):
        raise ValueError("Upgrade requires the installer's original container retention and restart policy.")
    resource, = json.loads(output("docker", "volume", "inspect", volume))
    labels = resource.get("Labels") or {}
    tag = labels.get(RELEASE)
    if (labels.get(OWNER) != name or tag not in UPGRADE_SOURCES
            or resource["Driver"] != "local" or resource.get("Options")
            or not verify_resource("network", name + "-network", {OWNER: name})):
        raise ValueError("Expected an owned local v0.7.1 or v0.8.0 volume and network.")
    expected = {"image_id": "sha256:" + UPGRADE_SOURCES[tag][target], "platform": target}
    verified_image(expected, reference=info["Image"], timeout=120)
    return tag


def require_exclusive_volume(name, original):
    users = output("docker", "container", "ls", "--all", "--no-trunc",
                   "--filter", f"volume={name}-data", "--format", "{{.ID}}")
    if users != original:
        raise ValueError("The original data volume must belong exclusively to this container.")


def source_options(info):
    bindings = info["HostConfig"]["PortBindings"]
    keys = ("5174/tcp", "4318/tcp")
    if (set(bindings) != set(keys) or any(len(b) != 1 or b[0]["HostIp"] != "127.0.0.1"
                                        for b in bindings.values())):
        raise ValueError("Expected only the installer's two loopback port bindings.")
    web, otlp = (int(bindings[key][0]["HostPort"]) for key in keys)
    env = info["Config"]["Env"]
    if (f"AIVISION_PUBLIC_BASE_URL=http://127.0.0.1:{web}" not in env
            or f"AIVISION_OTLP_INGEST_ENDPOINT=http://127.0.0.1:{otlp}" not in env):
        raise ValueError("The installed endpoints do not match the published ports.")
    return web, otlp, [item for item in env if item.partition("=")[0] in TELEMETRY_ENV]


def check_space(original):
    # Measure on the daemon's volume filesystem, not the Python host or image layer.
    used, free = output("docker", "exec", original, "sh", "-ec",
                        "test -s /data/settings.json && test -s /data/signoz/signoz.db && "
                        'test -n "$(ls -A /data/seekdb)" || exit 1; '
                        "du -s -B1 /data; df -B1 --output=avail /data | tail -1").splitlines()
    size = int(used.split()[0])
    required = size + max(size // 5, 1024 ** 3)
    if int(free) < required:
        raise ValueError(f"Insufficient disk space: need {required} free bytes for the copy and migrations.")
    return size


def clean_stop(container):
    output("docker", "stop", "--time", "120", container)
    state = json.loads(output("docker", "container", "inspect", "--format", "{{json .State}}", container))
    if state["Status"] != "exited" or state["ExitCode"] != 0 or state["OOMKilled"] or state["Error"]:
        raise ValueError("Container did not stop cleanly. Refusing to use its database snapshot.")


def upgrade_labels(name, original):
    return {OWNER: name, RELEASE: UPGRADE_TARGET, UPGRADE_FROM: original}


def matches_upgrade(labels, name, original):
    return upgrade_labels(name, original).items() <= (labels or {}).items()


def upgrade_origin(name):
    resource, = json.loads(output("docker", "volume", "inspect", upgraded_volume(name)))
    labels = resource.get("Labels") or {}
    original = labels.get(UPGRADE_FROM, "")
    if (not SHA256.fullmatch(original) or not matches_upgrade(labels, name, original)
            or resource["Driver"] != "local" or resource.get("Options")):
        raise ValueError("The upgraded volume does not belong to this instance.")
    return original


def migrate_copy(name, original, image, target, options, timeout):
    volume, network = upgraded_volume(name), name + "-upgrade-network"
    labels = upgrade_labels(name, original)
    flags = [arg for key, value in labels.items() for arg in ("--label", f"{key}={value}")]
    output("docker", "volume", "create", *flags, volume)
    if upgrade_origin(name) != original:
        raise ValueError("Refusing to copy over a foreign volume.")
    # Retain each container until the next one references the volume. A prune
    # during the handoff must never turn migration into a fresh install.
    output("docker", "run", "--pull", "never", "--platform", target, "--network", "none",
           "--name", name + "-upgrade-copy", *flags, "--entrypoint", "sh",
           "--mount", f"type=volume,source={name}-data,target=/source,readonly,volume-nocopy",
           "--mount", f"type=volume,source={volume},target=/copy,volume-nocopy",
           image, "-ec", 'test -z "$(ls -A /copy)"; cp -a /source/. /copy/; '
           'cmp /source/settings.json /copy/settings.json; sync -f /copy')
    # seekdb needs a non-loopback interface. Keep migrations off the serving
    # bridge, without published ports or outbound access.
    output("docker", "network", "create", "--internal", *flags, network)
    stage = name + "-upgrade-check"
    container = launch(stage, image, target, volume, network, *options,
                       owner=name, original=original, publish=False, create=True)
    if upgrade_origin(name) != original:
        raise ValueError("The migration volume was replaced before startup.")
    output("docker", "start", container)
    wait_healthy(container, stage, timeout, temporary=True)
    clean_stop(container)
    return container


def migration_events(container):
    # Docker forwards the app's stderr separately. Neither stream, including
    # tracebacks and SQL, is safe to print or persist verbatim.
    try:
        logs = subprocess.run(["docker", "logs", "--tail", "500", container], check=True,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=10,
                              encoding="utf-8", errors="replace").stdout
    except (OSError, subprocess.SubprocessError, KeyboardInterrupt):
        return ["logs unavailable"]
    # Keep only known supervisor milestones and Django exception classes.
    event = re.compile(
        r"^(?:\d{4}/\d\d/\d\d \d\d:\d\d:\d\d )?(?:django\.db\.utils\.)?"
        r"((?:seekdb and application schemas|seekdb|SigNoz|Collector|Django|AgentLens|Web)"
        r" (?:ready|exited|did not become ready)|integration bootstrap|"
        r"Running migrations|  Applying core|OperationalError|IntegrityError|ProgrammingError|"
        r"DatabaseError|RuntimeError|ValueError|PermissionError|OSError)(?=[:.]|$)"
    )
    return [match.group(1).strip() for line in logs.splitlines() if (match := event.match(line))]


def save_upgrade_diagnostics(name, helper):
    state = helper["State"]
    status = state["Status"]
    health = state.get("Health", {}).get("Status")
    # A running helper can time out with Docker reporting ExitCode 0. Record
    # the pre-cleanup state, never the forced removal's exit code.
    diagnostic = {
        "state": status if status in ("created", "running", "exited", "dead", "paused", "restarting") else "unknown",
        "health": health if health in ("starting", "healthy", "unhealthy") else "unknown",
        "exit_code": state["ExitCode"] if status in ("exited", "dead") and type(state.get("ExitCode")) is int else None,
        "oom_killed": state.get("OOMKilled") is True,
        "events": migration_events(helper["Id"]),
    }
    home = Path.home()
    if not home.is_absolute() or home.is_symlink():
        raise ValueError("Unsafe diagnostics directory.")
    with NamedTemporaryFile(mode="w", dir=home, prefix=f"aiv-{name}-upgrade-", suffix=".json",
                            encoding="utf-8", delete=False) as report:
        os.fchmod(report.fileno(), 0o600)
        json.dump(diagnostic, report, indent=2)
        report.write("\n")
    return report.name


def recover_upgrade(name, target, timeout):
    # Docker names are the durable journal, including after a host or installer
    # restart. Only the pre-cutover state permits discarding the unpublished copy.
    source = container_info(name + "-upgrading")
    live = container_info(name)
    if not source:
        backup = container_info(name + "-before-upgrade")
        if not backup or not live or backup["State"]["Running"]:
            raise ValueError("No recoverable upgrade found. Inspect the instance before proceeding.")
        require_owned_data(live, name, upgraded_volume(name))
        require_owned_data(backup, name, name + "-data")
        if live["Config"]["Labels"].get(UPGRADE_FROM) != backup["Id"] or upgrade_origin(name) != backup["Id"]:
            raise ValueError("The active container does not match the recorded upgrade.")
        if not live["State"]["Running"]:
            output("docker", "start", live["Id"])
        wait_healthy(live["Id"], name, timeout)
        print(f"Resumed {name} on {UPGRADE_TARGET}. The backup was not restored.")
        return

    original = source["Id"]
    check_source(name, source, target)
    if live:
        require_owned_data(live, name, upgraded_volume(name))
        if live["Config"]["Labels"].get(UPGRADE_FROM) != original or live["State"]["Status"] != "created":
            raise ValueError("An instance may already have accepted writes. Refusing to roll back.")
        output("docker", "container", "rm", live["Id"])
    for suffix in ("-upgrade-check", "-upgrade-copy"):
        helper = container_info(name + suffix)
        if helper:
            labels = helper["Config"]["Labels"]
            if labels.get(OWNER) != name or labels.get(UPGRADE_FROM) != original:
                raise ValueError("Refusing to remove a helper belonging to another upgrade.")
            if suffix == "-upgrade-check":
                try:
                    path = save_upgrade_diagnostics(name, helper)
                except (Exception, KeyboardInterrupt):
                    # Diagnostics are best effort, including during recovery
                    # after an interrupted installer or a full disk.
                    message = "Could not save upgrade diagnostics. Continuing recovery."
                else:
                    message = f"Upgrade diagnostics saved to {path}."
                with suppress(OSError, ValueError):
                    print(message, file=sys.stderr)
            output("docker", "container", "rm", "--force", helper["Id"])
    require_exclusive_volume(name, original)
    # A prior installer can have died while Docker was still stopping the
    # original. Wait for that operation before declaring recovery complete.
    if source["State"]["Running"]:
        output("docker", "stop", "--time", "120", original)
    # Copying or migrating can exhaust the free space measured at preflight.
    # Reclaim the unpublished copy before the original database needs to write.
    volume = upgraded_volume(name)
    if volume in output("docker", "volume", "ls", "--format", "{{.Name}}").splitlines():
        if upgrade_origin(name) != original:
            raise ValueError(f"Refusing to remove unrelated volume {volume}.")
        if output("docker", "container", "ls", "--all", "--filter", f"volume={volume}", "--format", "{{.ID}}"):
            raise ValueError(f"Refusing to remove volume {volume} while it is still in use.")
        output("docker", "volume", "rm", volume)
    try:
        output("docker", "start", original)
    except subprocess.CalledProcessError as error:
        raise ValueError(f"Could not restart {name}-upgrading. Check the original ports and run "
                         f"--recover-upgrade --name {name}.") from error
    wait_healthy(original, name + "-upgrading", max(timeout, 300))
    network = name + "-upgrade-network"
    if network in output("docker", "network", "ls", "--format", "{{.Name}}").splitlines():
        labels = json.loads(output("docker", "network", "inspect", "--format", "{{json .Labels}}", network))
        if not matches_upgrade(labels, name, original):
            raise ValueError(f"Refusing to remove unrelated network {network}.")
        output("docker", "network", "rm", network)
    output("docker", "rename", original, name)
    print(f"Restored the original {name} with {name}-data. Retry --upgrade when ready.")


def upgrade(args, manifest, image):
    name, target = args.name, manifest["platform"]
    env = json.loads(output("docker", "image", "inspect", "--format", "{{json .Config.Env}}", image))
    embedded, = [item.partition("=")[2] for item in env if item.startswith("AIVISION_RELEASE_MANIFEST_BASE64=")]
    product = json.loads(base64.b64decode(embedded, validate=True))
    if ({key: product[key] for key in SOURCE_KEYS} != manifest["source_candidate"]
            or product["product_version"] != UPGRADE_TARGET[1:]):
        raise ValueError("The target image and release manifest disagree.")
    info = container_info(name)
    if not info or not info["State"]["Running"] or info["State"]["Health"]["Status"] != "healthy":
        raise ValueError("Upgrade requires a healthy running source instance.")
    tag = check_source(name, info, target)
    original = info["Id"]
    options = source_options(info)
    require_exclusive_volume(name, original)
    for suffix in ("-before-upgrade", "-upgrading", "-upgrade-check", "-upgrade-copy"):
        if container_info(name + suffix):
            raise ValueError(f"Reserved container {name + suffix} already exists.")
    for kind, resource in (("volume", upgraded_volume(name)), ("network", name + "-upgrade-network")):
        if resource in output("docker", kind, "ls", "--format", "{{.Name}}").splitlines():
            raise ValueError(f"Reserved {kind} {resource} already exists.")
    size = check_space(original)
    print(f"Upgrading {name} from {tag} to {UPGRADE_TARGET}. Backup: {name}-data (original volume).\n"
          f"Downtime: copying {size} bytes, migration and two starts (up to {args.timeout}s each for readiness).\n"
          f"If interrupted, run --recover-upgrade --name {name}.", flush=True)

    output("docker", "rename", original, name + "-upgrading")
    try:
        clean_stop(original)
        require_exclusive_volume(name, original)
        stage = migrate_copy(name, original, image, target, options, args.timeout)
        live = launch(name, image, target, upgraded_volume(name), name + "-network", *options,
                      original=original, create=True)
        source = container_info(name + "-upgrading")
        if (not source or source["Id"] != original or source["State"]["Running"]
                or upgrade_origin(name) != original):
            raise ValueError("The source instance or migration volume changed before cutover.")
        output("docker", "container", "rm", stage, name + "-upgrade-copy")
        output("docker", "network", "rm", name + "-upgrade-network")
        # Another process may have taken either installed port during migration.
        # Check at the last reversible point. Docker binds them only on start.
        check_ports(*options[:2])
        # Commit the decision before Docker can publish either port. Recovery
        # after this rename always continues forward, even on an ambiguous start.
        output("docker", "rename", original, name + "-before-upgrade")
    except (Exception, KeyboardInterrupt):
        recover_upgrade(name, target, args.timeout)
        raise
    try:
        output("docker", "start", live)
        wait_healthy(live, name, args.timeout)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise ValueError(f"Cutover committed. Inspect {name} and use --recover-upgrade --name {name}. "
                         "Do not restart the stale backup.") from error
    print(f"{name} is ready at http://127.0.0.1:{options[0]}. OTLP HTTP: http://127.0.0.1:{options[1]}.")
    print(f"Active volume: {upgraded_volume(name)}. Retained backup: {name}-before-upgrade and {name}-data.")


def upgraded_volume(name):
    return name + "-data-" + UPGRADE_TARGET.replace(".", "-")


def instance_volume(name):
    """Keep the old volume's release label immutable across upgrades."""
    volumes = output("docker", "volume", "ls", "--format", "{{.Name}}").splitlines()
    if upgraded_volume(name) in volumes:
        return upgraded_volume(name)
    if container_info(name + "-before-upgrade"):
        raise ValueError("The upgraded volume is missing. Refusing to reuse a stale backup.")
    return name + "-data"


def check_resources(name, manifest):
    network_labels = {OWNER: name}
    volume_labels = {OWNER: name, RELEASE: manifest["release_tag"]}
    volume = instance_volume(name)
    verify_resource("network", name + "-network", network_labels)
    verify_resource("volume", volume, volume_labels)
    return network_labels, volume_labels, volume


def launch(name, image, target, volume, network, web_port, otlp_port, telemetry, *,
           owner=None, original=None, publish=True, create=False):
    ports = ("--publish", f"127.0.0.1:{web_port}:5174", "--publish", f"127.0.0.1:{otlp_port}:4318")
    return output(
        "docker", *(("create",) if create else ("run", "-d")), "--name", name,
        "--platform", target, "--pull", "never", "--label", f"{OWNER}={owner or name}",
        *(("--label", f"{UPGRADE_FROM}={original}") if original else ()), "--network", network,
        "--cpus", "2", "--memory", "6g", "--ulimit", "nofile=65536:65536",
        "--ulimit", "core=0", "--stop-timeout", "120",
        "--mount", f"type=volume,source={volume},target=/data",
        *(ports if publish else ()),
        "--env", f"AIVISION_PUBLIC_BASE_URL=http://127.0.0.1:{web_port}",
        "--env", f"AIVISION_OTLP_INGEST_ENDPOINT=http://127.0.0.1:{otlp_port}",
        *(arg for item in telemetry for arg in ("--env", item)), image,
    )


def wait_healthy(container, name, timeout, *, temporary=False):
    deadline = time.monotonic() + timeout
    print(f"Waiting for {name} to become healthy...", flush=True)
    while time.monotonic() < deadline:
        state = json.loads(output("docker", "inspect", "--format", "{{json .State}}", container))
        if not state["Running"]:
            break
        if state.get("Health", {}).get("Status") == "healthy":
            return
        time.sleep(3)
    if temporary:
        raise ValueError(f"{name} did not become ready during migration.")
    raise ValueError(f"{name} did not become ready. Inspect with docker logs {name}.")


def install(args, manifest, archive, labels, image=None):
    name, target = args.name, manifest["platform"]
    if archive is not None:
        print(f"Loading {archive.name} into Docker...", flush=True)
        subprocess.run(["docker", "load", "--input", str(archive)], check=True)
        image = verified_image(manifest, known_id=image)
    elif image is None:
        image = verified_image(manifest)

    if args.upgrade:
        upgrade(args, manifest, image)
        return

    network = name + "-network"
    network_labels, volume_labels, volume = labels
    prepare_resource("network", network, network_labels)
    telemetry = [key for key in TELEMETRY_ENV if key in os.environ]
    if volume == upgraded_volume(name):
        original = upgrade_origin(name)
        container = launch(name, image, target, volume, network, args.web_port, args.otlp_port, telemetry,
                           original=original, create=True)
        if upgrade_origin(name) != original:
            raise ValueError("The upgraded volume was replaced before recreation.")
        output("docker", "start", container)
    else:
        prepare_resource("volume", volume, volume_labels)
        container = launch(name, image, target, volume, network, args.web_port, args.otlp_port, telemetry)
    wait_healthy(container, name, args.timeout)
    print(f"AI Vision is ready at http://127.0.0.1:{args.web_port}. OTLP HTTP: http://127.0.0.1:{args.otlp_port}.")
    if "agent_cli" in manifest:
        client = manifest["agent_cli"]
        print(f"All-in-One release: {manifest['release_tag']} ({target}). Base release: {manifest['base_release']}.")
        print(f"Matching Agent CLI: {client['archive']} (aiv {client['version']}) from this release.")
    else:
        print(f"All-in-One release: {manifest['release_tag']}. Matching CLI release: {manifest['base_release']}.")
    print(f"Image: {image}. Persistent Docker volume: {volume}.")


def deploy(args, folder, tag, manifest, assets, zstd_supported):
    if args.upgrade and manifest["release_tag"] != UPGRADE_TARGET:
        raise ValueError(f"Select {UPGRADE_TARGET} for an in-place upgrade.")
    labels = None if args.upgrade else check_resources(args.name, manifest)
    source = args.image_source
    if source != "archive":
        image = pull_registry_image(manifest, source, args.dockerhub_namespace, args.image_reference)
        install(args, manifest, None, labels, image=image)
        return
    loaded = local_image(manifest)
    if tag and "agent_cli" in manifest:
        client = manifest["agent_cli"]
        verify_asset_metadata(assets, client["archive"], client["archive_sha256"], client["archive_bytes"])
        download(folder, tag, client["archive"])
    verify_client_archive(folder, manifest)
    archive = None
    if not loaded or args.archive_format != "auto" or tag is None:
        selected = image_archive(folder, manifest, assets if tag else None, args.archive_format, zstd_supported)
        archive = cached_image_archive(args.cache_dir, tag, *selected) if tag else folder / selected[0]
    else:
        print(f"Using verified local image {loaded}.", flush=True)
    install(args, manifest, archive, labels, image=loaded)


def registry_image(manifest, source, namespace=DOCKERHUB_NAMESPACE, reference=None):
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{2,29}", namespace):
        raise ValueError("Invalid Docker Hub namespace.")
    roots = {"dockerhub": f"docker.io/{namespace}", "ghcr": "ghcr.io/antgroup/ai-vision"}
    if source not in roots or not PRODUCT_TAG.fullmatch(manifest["release_tag"]):
        raise ValueError("Registry pulls require a versioned product Release and dockerhub or ghcr.")
    repository = roots[source] + "/all-in-one"
    if reference is not None:
        if not re.fullmatch(re.escape(repository) + r"@sha256:[a-f0-9]{64}", reference):
            raise ValueError("The image reference must pin the selected registry's all-in-one repository.")
        return reference
    return repository + ":" + manifest["release_tag"][1:]


def pull_registry_image(manifest, source, namespace=DOCKERHUB_NAMESPACE, reference=None):
    reference = registry_image(manifest, source, namespace, reference)
    print(f"Pulling {reference} ({manifest['platform']})...", flush=True)
    subprocess.run(["docker", "pull", "--platform", manifest["platform"], reference], check=True)
    # A version tag alone is not provenance: bind its config to the verified Release.
    return verified_image(manifest, reference=reference)


def sample_instance(name):
    template = '{{json .Config.Labels}}\n{{json .State.Health.Status}}\n{{json .NetworkSettings.Ports}}\n{{json .Mounts}}'
    labels, health, published, mounts = (json.loads(part) for part in output("docker", "inspect", "--format", template, name).splitlines())
    volume = instance_volume(name)
    if labels.get(OWNER) != name or health != "healthy" or not any(
        mount["Type"] == "volume" and mount["Name"] == volume and mount["Destination"] == "/data" for mount in mounts
    ):
        raise ValueError(f"{name} is not a healthy All-in-One container with its named data volume.")
    volume_labels = json.loads(output("docker", "volume", "inspect", "--format", "{{json .Labels}}", volume))
    tag = volume_labels.get(RELEASE, "")
    if volume_labels.get(OWNER) != name or not TAG.fullmatch(tag):
        raise ValueError(f"Docker volume {volume} does not identify the installed release.")
    ports = []
    for container_port in ("5174/tcp", "4318/tcp"):
        bindings = [int(entry["HostPort"]) for entry in (published.get(container_port) or [])
                    if entry["HostIp"] == "127.0.0.1"]
        if len(bindings) != 1:
            raise ValueError(f"{name} must publish {container_port} on one local IPv4 port.")
        ports.extend(bindings)
    return tag, ports


def sample_trace(args, target):
    tag, (web_port, otlp_port) = sample_instance(args.name)
    if args.tag and args.tag != tag:
        raise ValueError(f"{args.name} uses {tag}. Select that exact release for its sample Trace.")
    with (nullcontext(args.from_dir) if args.from_dir else TemporaryDirectory(prefix="aiv-sample-trace-")) as directory:
        folder = Path(directory).resolve()
        if args.from_dir:
            if preview_manifest(folder, None, target)[0]["release_tag"] != tag:
                raise ValueError(f"The local bundle does not match {args.name}'s release {tag}.")
            verify_file(folder / SAMPLE, sum_for(folder, SAMPLE))
        elif PRODUCT_TAG.fullmatch(tag):
            preview_manifest(folder, tag, target)
            download(folder, tag, SAMPLE)
            verify_file(folder / SAMPLE, sum_for(folder, SAMPLE))
        else:
            assets = published_assets(tag)
            digest, size = asset_identity(assets, SAMPLE)
            download(folder, tag, SAMPLE)
            verify_file(folder / SAMPLE, digest, size)
        subprocess.run([sys.executable, str(folder / SAMPLE), "--web-port", str(web_port),
                        "--otlp-port", str(otlp_port)], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--tag", help="Pin an exact published All-in-One release tag.")
    source.add_argument("--from-dir", type=Path, help="Install from a trusted local release asset directory.")
    operation = parser.add_mutually_exclusive_group()
    operation.add_argument("--resolve", action="store_true", help="Print the compatible published release tag.")
    operation.add_argument("--resolve-cli", action="store_true", help="Print the matching Agent CLI selection as JSON.")
    operation.add_argument("--install-cli", action="store_true", help="Install the matching Agent CLI without Docker.")
    operation.add_argument("--sample-trace", action="store_true", help="Send a synthetic Trace to a running local instance.")
    operation.add_argument("--upgrade", action="store_true",
                           help="Upgrade an installed v0.7.1 or v0.8.0 instance to v0.8.1, preserving its data and ports.")
    operation.add_argument("--recover-upgrade", action="store_true",
                           help="Restart the original before cutover or resume the upgraded instance after cutover.")
    parser.add_argument("--install-dir", type=Path, default=Path("~/.local/bin"), help="Directory for --install-cli.")
    parser.add_argument("--image-source", choices=("dockerhub", "ghcr", "archive"), default="archive",
                        help="Pull from a registry or use the Release archive (default).")
    parser.add_argument("--dockerhub-namespace", default=DOCKERHUB_NAMESPACE)
    parser.add_argument("--image-reference", help="Optional exact registry digest, still verified against the Release config.")
    parser.add_argument("--archive-format", choices=("auto", "gzip", "zstd"), default="auto",
                        help="Image archive format. Auto prefers zstd on compatible Docker servers.")
    parser.add_argument("--cache-dir", type=Path, default=Path(os.environ.get("XDG_CACHE_HOME") or "~/.cache") / "aivision/all-in-one",
                        help="Location of verified image downloads.")
    parser.add_argument("--name", default="aiv-all-in-one", help="Docker resource name prefix.")
    parser.add_argument("--web-port", type=int)
    parser.add_argument("--otlp-port", type=int)
    parser.add_argument("--timeout", type=int, default=300, help="Readiness timeout in seconds.")
    args = parser.parse_args()
    lock = None

    try:
        target = linux_platform(platform.system(), platform.machine())
        if args.tag is not None and not TAG.fullmatch(args.tag):
            raise ValueError("Specify an exact All-in-One release tag.")
        if args.resolve and args.from_dir:
            raise ValueError("--resolve selects a published release. Use --resolve-cli for a local CLI selection.")
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,47}", args.name):
            raise ValueError("Use a name of 2–48 lowercase letters, digits or hyphens, starting with a letter or digit.")
        if args.upgrade or args.recover_upgrade:
            if args.web_port is not None or args.otlp_port is not None:
                raise ValueError("Upgrades preserve both installed ports. Omit --web-port and --otlp-port.")
            if args.upgrade and not args.from_dir and args.tag != UPGRADE_TARGET:
                raise ValueError(f"Specify --tag {UPGRADE_TARGET} or --from-dir with the matching bundle.")
            if args.recover_upgrade and (args.tag or args.from_dir):
                raise ValueError("Recovery uses local containers. Omit --tag and --from-dir.")
        args.web_port = 5174 if args.web_port is None else args.web_port
        args.otlp_port = 4318 if args.otlp_port is None else args.otlp_port
        ports = {args.web_port, args.otlp_port}
        if len(ports) != 2 or min(ports) < 1 or max(ports) > 65535 or args.timeout < 1:
            raise ValueError("Specify distinct TCP ports in 1–65535 and a positive readiness timeout.")

        if args.sample_trace:
            sample_trace(args, target)
            return 0
        deploying = not (args.resolve or args.resolve_cli or args.install_cli)
        if args.image_reference and args.image_source not in ("dockerhub", "ghcr"):
            raise ValueError("--image-reference requires --image-source dockerhub or ghcr.")
        if args.archive_format != "auto" and args.image_source in ("dockerhub", "ghcr"):
            raise ValueError("--archive-format requires the archive image source.")
        if deploying:
            # Linux releases an abstract socket automatically on process exit.
            lock = socket.socket(socket.AF_UNIX)
            try:
                lock.bind("\0aivision-all-in-one-" + args.name)
            except OSError as error:
                raise ValueError(f"Cannot lock {args.name}. Check for another running installer.") from error
        zstd_supported = preflight(args, target) if deploying else False
        if args.recover_upgrade:
            recover_upgrade(args.name, target, args.timeout)
            return 0
        if args.from_dir:
            tag = None
        elif args.tag and PRODUCT_TAG.fullmatch(args.tag) and not args.resolve:
            # preview_manifest validates the exact product files before any installation.
            tag = args.tag
        else:
            tag = resolve_release(args.tag, target)
        if args.resolve:
            print(tag)
            return 0
        with (nullcontext(args.from_dir) if args.from_dir else TemporaryDirectory(prefix="aiv-all-in-one-")) as directory:
            folder = Path(directory).resolve()
            manifest, assets = preview_manifest(folder, tag, target)
            if args.resolve_cli or args.install_cli:
                selection = select_cli(folder, manifest, target, assets, tag is not None)
                if args.resolve_cli:
                    print(json.dumps(selection, sort_keys=True))
                else:
                    install_cli(folder, selection, args.install_dir, tag is not None)
                return 0
            deploy(args, folder, tag, manifest, assets, zstd_supported)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, tarfile.TarError, subprocess.SubprocessError) as error:
        parser.exit(1, f"All-in-One installation failed: {error}\n")
    finally:
        if lock is not None:
            lock.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
