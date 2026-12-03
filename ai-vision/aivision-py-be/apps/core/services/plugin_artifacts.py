"""Local production plugin catalog. No credentials or upstream downloads."""
from __future__ import annotations

import json
import hashlib
import re
from ipaddress import IPv4Address, IPv6Address
from pathlib import Path
from urllib.parse import urlsplit

from ada_url import idna_to_ascii, idna_to_unicode
from django.conf import settings

SUPPORT_FILES = {
    "native_config.py": "scripts/native_config.py",
    "hook_runtime.py": "scripts/hook_runtime.py",
    "register-opencode.mjs": "opencode/scripts/register-opencode-plugin.mjs",
    "configure-pi.mjs": "pi/scripts/configure-local-install.mjs",
    "register-dsh.mjs": "deepseek/scripts/install-profile.mjs",
}


def support_files(base: str) -> list[dict]:
    result = []
    for name, relative in SUPPORT_FILES.items():
        if name.endswith(".py") and native_onboarding_enabled():
            continue
        try:
            content = (plugins_root() / relative).read_bytes()
        except OSError:
            # Native distributions intentionally omit readable helper modules.
            continue
        result.append({"name": name, "url": f"{base}/api/public/onboarding/support/{name}",
                       "sha256": hashlib.sha256(content).hexdigest()})
    return result


def plugins_root() -> Path:
    override = settings.AIVISION_AGENT_PLUGINS_DIR or settings.AIVISION_OBSERV_AGENTS_DIR
    return Path(override).expanduser().resolve() if override else Path(settings.BASE_DIR).parent / "agent-plugins"


def native_onboarding_enabled() -> bool:
    root = plugins_root() / "native-onboarding"
    return root.exists() or root.is_symlink()


def native_installer_path(platform: str, arch: str) -> Path | None:
    if platform not in {"linux-gnu", "darwin"} or arch not in {"x64", "arm64"}:
        return None
    root = (plugins_root() / "native-onboarding").resolve()
    candidate = (root / f"{platform}-{arch}" / "connect.tar.gz").resolve()
    return candidate if candidate.is_relative_to(root) and candidate.is_file() else None


def artifacts_root() -> Path:
    override = settings.AIVISION_PLUGIN_ARTIFACTS_DIR
    return Path(override).expanduser().resolve() if override else plugins_root() / "dist"


def plugin_catalog() -> list[dict]:
    return json.loads((plugins_root() / "agents.json").read_text())


def public_base_url(request) -> str:
    return (settings.AIVISION_PUBLIC_BASE_URL or request.build_absolute_uri("/")).rstrip("/")


def _minimax_desktop_url(value) -> bool:
    """Desktop accepts HTTPS or HTTP on its three loopback hosts."""
    if not isinstance(value, str) or re.search(r"[\x00-\x20\x7f\\?#]", value):
        return False
    try:
        parsed = urlsplit(value)
        host = parsed.hostname
        if not host or parsed.username is not None or parsed.password is not None:
            return False
        # Accessing port also rejects malformed and out-of-range values.
        _ = parsed.port
        if parsed.netloc.startswith("["):
            if not re.fullmatch(r"\[[0-9a-fA-F:.]+\](?::[0-9]*)?", parsed.netloc):
                return False
            host = str(IPv6Address(host))
        else:
            # Use the same non-transitional UTS #46 mapping as the Mini App's URL parser.
            host = idna_to_ascii(host).decode("ascii")
            # ToASCII can pass ASCII straight through. ToUnicode leaves an invalid
            # A-label unchanged; a valid A-label decodes to its Unicode label.
            if any(label.startswith("xn--") and idna_to_unicode(label).isascii() for label in host.split(".")):
                return False
            if not re.fullmatch(r"[A-Za-z0-9._-]+", host):
                return False
            if re.fullmatch(r"(?:[0-9]+|0[xX][0-9a-fA-F]*)", host.rstrip(".").split(".")[-1]):
                host = str(IPv4Address(host.rstrip(".")))
        return parsed.scheme == "https" or (parsed.scheme == "http" and host in {"localhost", "127.0.0.1", "::1"})
    except (ValueError, UnicodeError):
        return False


def minimax_desktop_authorization(request) -> dict:
    destinations = {"base_url": public_base_url(request), "endpoint": settings.AIVISION_OTLP_INGEST_ENDPOINT}
    invalid = [field for field, url in destinations.items() if not _minimax_desktop_url(url)]
    return {"available": not invalid, "invalid_fields": invalid}


def safe_component(value: str) -> bool:
    return len(value) <= 255 and ".." not in value and bool(
        re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", value)
    )


def _artifact_names(plugin: dict, version: str):
    """Names produced by agent-plugins/scripts/build_plugins.py, including older builds."""
    if binary := plugin.get("binary"):
        for system in ("darwin", "linux-gnu", "linux-musl", "windows"):
            extension = ".exe" if system == "windows" else ""
            for arch in ("arm64", "x64"):
                yield f"{binary}-{version}-{system}-{arch}{extension}"
    elif package := plugin.get("package"):
        yield f"{package}-{version}.tgz"
        if plugin["key"] == "minimax-code":
            yield f"aivision-minimax-{version}.zip"


def artifact_path(key: str, version: str, filename: str) -> Path | None:
    if not all(safe_component(value) for value in (key, version, filename)):
        return None
    plugin = next((item for item in plugin_catalog() if item["key"] == key), None)
    if plugin is None or plugin.get("source_install"):
        return None
    try:
        plugin_dir = artifacts_root().resolve() / plugin["key"]
        if plugin_dir.is_symlink():
            return None
        version_dir = next(
            (entry for entry in plugin_dir.iterdir() if entry.name == version), None
        )
        if version_dir is None or version_dir.is_symlink() or not version_dir.is_dir():
            return None
        name = next(
            (name for name in _artifact_names(plugin, version_dir.name) if name == filename),
            None,
        )
        if name is None:
            return None
        candidate = version_dir / name
        return candidate if not candidate.is_symlink() and candidate.is_file() else None
    except OSError:
        return None


def latest_plugin(plugin: dict, base: str) -> dict:
    key = plugin["key"]
    prefix = f"{base}/api/public/onboarding/plugins/{key}"
    result = {"key": key, "display_name": plugin["name"], "version": None,
              "latest_url": f"{prefix}/latest.txt", "downloads": [],
              "install_url": None if plugin.get("source_install") or native_onboarding_enabled() else f"{base}/api/public/onboarding/install-{key}.py"}
    result["plugin"] = {k: v for k, v in plugin.items() if k not in {"source", "features"}}
    try:
        manifest = json.loads((artifacts_root() / key / "latest.json").read_text())
        version = manifest["version"]
        if not safe_component(version):
            return result
        for item in manifest["downloads"]:
            filename = item["filename"]
            path = artifact_path(key, version, filename)
            if path is None or not re.fullmatch(r"[a-f0-9]{64}", item["sha256"]):
                continue
            result["downloads"].append({
                "label": item["label"], "platform": item["platform"], "arch": item["arch"],
                "url": f"{prefix}/{version}/{filename}",
                "url_template": f"{prefix}/{{version}}/{filename.replace(version, '{version}', 1)}",
                "target_filename": item["target_filename"], "executable": bool(plugin.get("binary")),
                "sha256": item["sha256"], "size": path.stat().st_size,
                "collection_modes": [mode for mode in item.get("collection_modes", ["full"]) if mode in ("full", "privacy")],
            })
        if result["downloads"]:
            result["version"] = version
            desktop = manifest.get("desktop_download")
            if key == "minimax-code" and isinstance(desktop, dict):
                filename = f"aivision-minimax-{version}.zip"
                if (desktop.get("filename") == filename
                        and re.fullmatch(r"[a-f0-9]{64}", str(desktop.get("sha256", "")))
                        and artifact_path(key, version, filename)):
                    result["desktop_download"] = {"url": f"{prefix}/{version}/{filename}", "sha256": desktop["sha256"]}
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return result


def _preview_artifact(guide):
    try:
        for plugin in plugin_catalog():
            if plugin.get("preview") and plugin["key"] == guide.get("plugin_key"):
                return latest_plugin(plugin, "")
    except (OSError, ValueError):
        pass
    return {}


def preview_plugin_available(guide) -> bool:
    if not isinstance(guide, dict) or guide.get("preview") is not True:
        return True
    return bool(_preview_artifact(guide).get("downloads"))


def minimax_windows_cli_available(artifact: dict) -> bool:
    # Windows x64 aiv uses the source-compatible connect script. Native
    # installer bundles target macOS and Linux only.
    if not artifact.get("install_url") or not (plugins_root() / "scripts" / "connect").is_file():
        return False
    return any(
        (item["platform"], item["arch"]) in {("all", "all"), ("windows", "x64")}
        for item in artifact.get("downloads", [])
    )


def market_display_fields(display_scope, guide, request):
    # Existing Agent bindings survive withdrawal of one or both preview artifacts.
    if isinstance(guide, dict) and guide.get("preview") is True:
        available = _preview_artifact(guide)
        if not available.get("downloads"):
            display_scope = "HIDDEN"
        if guide.get("plugin_key") == "minimax-code":
            guide = {**guide, "windows_cli_install": minimax_windows_cli_available(available)}
            guide.pop("minimax_desktop", None)
            if desktop := available.get("desktop_download"):
                guide["minimax_desktop"] = {**desktop, "authorization": minimax_desktop_authorization(request)}
    return {"display_scope": display_scope, "config_guide": guide}
