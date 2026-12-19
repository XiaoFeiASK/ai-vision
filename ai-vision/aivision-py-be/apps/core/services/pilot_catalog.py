"""Read Agent definitions from the published LoongSuite Pilot package as data."""

import hashlib
import io
import json
import re
import tarfile

import requests

from ..models import PlatformConfig


STATE_CODE = "loongsuite-pilot-catalog"
REPOSITORY = "alibaba/loongsuite-pilot"
RELEASES_URL = f"https://github.com/{REPOSITORY}/releases"
RELEASE_API_URL = f"https://api.github.com/repos/{REPOSITORY}/releases/latest"
PACKAGE_NAME = "loongsuite-pilot.tar.gz"
RELEASE_TAG = re.compile(r"v?(\d+\.\d+\.\d+)")
MAX_PACKAGE_BYTES = 32 * 1024 * 1024
MAX_ARCHIVE_BYTES = 128 * 1024 * 1024
MAX_DEFINITION_BYTES = 128 * 1024
AGENT_ID = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
CLI_COMMAND = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
DEFINITION_PATH = re.compile(r"(?:loongsuite-pilot/)?agents\.d/([a-z0-9-]+)\.json")
PLATFORMS = {"darwin": "macos", "linux": "linux", "win32": "windows"}
# These installer identities share another Agent's configuration gate.
SHARED_CONFIG_IDS = {"cursor-cli", "qoder-jetbrains"}


def catalog_state():
    return PlatformConfig.objects.filter(
        platform_code=STATE_CODE,
    ).values_list("config", flat=True).first() or {}


def latest_release():
    response = requests.get(RELEASE_API_URL, timeout=(5, 10))
    response.raise_for_status()
    release = response.json()
    if release.get("draft") or release.get("prerelease"):
        raise ValueError("GitHub returned a non-stable Pilot release")
    asset = next((asset for asset in release["assets"] if asset["name"] == PACKAGE_NAME), None)
    digest = asset.get("digest") if asset else None
    if not digest or not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
        raise ValueError("The latest GitHub Pilot release has no install archive with a SHA-256 digest")
    return release["tag_name"], digest.removeprefix("sha256:")


def download_catalog(previous):
    tag, expected_digest = latest_release()
    match = RELEASE_TAG.fullmatch(tag)
    if not match:
        raise ValueError(f"Unexpected GitHub Pilot release tag: {tag}")
    version = match[1]
    installed = previous.get("version")
    if installed and tuple(map(int, version.split("."))) <= tuple(map(int, installed.split("."))):
        return None

    url = f"{RELEASES_URL}/download/{tag}/{PACKAGE_NAME}"
    return download_package(url, version, expected_digest)


def download_package(url, version, expected_digest):
    package = io.BytesIO()
    digest = hashlib.sha256()
    with requests.get(url, timeout=(5, 15), stream=True) as response:
        response.raise_for_status()
        for chunk in response.iter_content(chunk_size=64 * 1024):
            if package.tell() + len(chunk) > MAX_PACKAGE_BYTES:
                raise ValueError("Pilot release package is too large")
            package.write(chunk)
            digest.update(chunk)
    if digest.hexdigest() != expected_digest:
        raise ValueError("Pilot package SHA-256 does not match the GitHub release")
    package.seek(0)
    package_version, definitions = read_package(package)
    if package_version != version:
        raise ValueError("Pilot package version does not match the GitHub release tag")
    return {
        "version": version,
        "sha256": digest.hexdigest(),
        "definitions": definitions,
    }


def read_package(package):
    definitions = {}
    version = None
    expanded_size = 0
    with tarfile.open(fileobj=package, mode="r|gz") as archive:
        for member in archive:
            expanded_size += member.size + 512
            if expanded_size > MAX_ARCHIVE_BYTES:
                raise ValueError("Pilot release archive is too large")
            member_name = member.name.removeprefix("./")
            if member_name in ("package.json", "loongsuite-pilot/package.json"):
                manifest = read_json_member(archive, member)
                version = manifest.get("version")
                if manifest.get("name") != "loongsuite-pilot" or not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+", version):
                    raise ValueError("invalid Pilot release package metadata")
                continue
            match = DEFINITION_PATH.fullmatch(member_name)
            if not match:
                continue
            agent_id = match[1]
            if agent_id in definitions:
                raise ValueError(f"duplicate Pilot definition: {agent_id}")
            definition = read_json_member(archive, member)
            definitions[agent_id] = normalize_definition(agent_id, definition)
    if not version or not definitions:
        raise ValueError("Pilot release package is missing the version or Agent definitions")
    return version, definitions


def read_json_member(archive, member):
    if not member.isfile() or member.size > MAX_DEFINITION_BYTES:
        raise ValueError(f"invalid Pilot metadata member: {member.name}")
    with archive.extractfile(member) as stream:
        data = json.load(stream)
    if not isinstance(data, dict):
        raise ValueError(f"invalid Pilot metadata object: {member.name}")
    return data


def normalize_definition(agent_id, definition):
    if not isinstance(definition, dict) or definition.get("id") != agent_id or not AGENT_ID.fullmatch(agent_id):
        raise ValueError(f"Pilot definition ID does not match {agent_id}.json")
    name = definition.get("displayName")
    if not isinstance(name, str) or not name.strip() or len(name) > 128 or not name.isprintable():
        raise ValueError(f"invalid Pilot display name for {agent_id}")
    mode = definition.get("deployMode")
    result = {
        "name": name.strip(),
        "collects": bool(definition.get("input")) or (
            isinstance(mode, str) and mode not in ("", "detection-only")
        ),
    }
    platforms = definition.get("platforms")
    if platforms is not None:
        if not isinstance(platforms, list) or not all(isinstance(item, str) for item in platforms):
            raise ValueError(f"invalid Pilot platforms for {agent_id}")
        result["platforms"] = list(dict.fromkeys(PLATFORMS[item] for item in platforms if item in PLATFORMS))
    detection = definition.get("detection") or {}
    commands = detection.get("commands", []) if isinstance(detection, dict) else []
    if isinstance(commands, list):
        command = next(
            (item for item in commands if isinstance(item, str) and CLI_COMMAND.fullmatch(item)),
            None,
        )
        if command:
            result["cli_command"] = command
    return result


def catalog_with_release(bundled, definitions):
    """Overlay package metadata on stable AI Vision identities, then append new Agents."""
    catalog = []
    used_ids = {"kimi", "kimi-cli", *SHARED_CONFIG_IDS}
    for plugin in bundled:
        used_ids.update((plugin["key"].casefold(), plugin["product"].casefold()))
        if pilot := plugin.get("pilot"):
            agent_id = pilot["agent_id"]
            used_ids.add(agent_id)
            if definition := definitions.get(agent_id):
                pilot = {**pilot}
                for field in ("platforms", "cli_command"):
                    if definition.get(field):
                        pilot[field] = definition[field]
                plugin = {**plugin, "pilot": pilot}
        catalog.append(plugin)

    for agent_id, definition in sorted(definitions.items()):
        if agent_id in used_ids or len(agent_id) > 64 or not definition["collects"]:
            continue
        platforms = definition.get("platforms", ["macos", "linux"])
        if not platforms:
            continue
        pilot = {"agent_id": agent_id, "platforms": platforms}
        if command := definition.get("cli_command"):
            pilot["cli_command"] = command
        catalog.append({
            "key": agent_id,
            "product": agent_id,
            "runtime": "other",
            "name": definition["name"],
            "icon": None,
            "setup_mode": "OTHER",
            "pilot": pilot,
        })
    return catalog
