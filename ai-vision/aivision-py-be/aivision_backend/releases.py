"""Read public release notes without sending any deployment information."""

import http.client
import json
import math
import os
import re
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

from django.core.cache import cache
from django.http import JsonResponse
from django.views.decorators.cache import never_cache
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_GET

PRODUCT_REPOSITORY = "antgroup/ai-vision"
API_URL = f"https://api.github.com/repos/{PRODUCT_REPOSITORY}/releases"
RELEASES_URL = f"https://github.com/{PRODUCT_REPOSITORY}/releases/tag/"
CACHE_KEY = f"aivision:latest-release:{PRODUCT_REPOSITORY}:v1"
HISTORY_CACHE_KEY = f"aivision:release-history:{PRODUCT_REPOSITORY}:v1"
COOLDOWN_CACHE_KEY = f"aivision:release-cooldown:{PRODUCT_REPOSITORY}:v1"
# Both views read the same public REST API quota from this backend process.
CHECK_LOCK = threading.Lock()
MAX_COOLDOWN_SECONDS = 3600
MAX_RESPONSE_BYTES = 1024 * 1024
MAX_NOTES_BYTES = 64 * 1024
# Public releases include roughly 40 KiB of GitHub metadata apiece with 20 assets.
PAGE_SIZE = 20
MAX_PAGES = 3
MAX_PAGE_BYTES = 2 * 1024 * 1024
NUMBER = r"(?:0|[1-9][0-9]*)"
# Match the formal version syntax in scripts/ci/release_plan.py.
RELEASE_TAG = re.compile(
    rf"v?(?P<version>{NUMBER}\.{NUMBER}\.{NUMBER}"
    r"(?:-(?P<suffix>[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*))?)"
)
DAILY_SUFFIX = re.compile(r"daily\.(?P<date>[0-9]{8})(?:\.(?:[2-9]|[1-9][0-9]+))?")
ASSET_NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}")
PUBLISHED_AT = re.compile(
    r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?"
    r"(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)"
)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        return None


def update_check_enabled():
    value = os.environ.get("AIVISION_UPDATE_CHECK_ENABLED", "true").strip().lower()
    return value not in {"false", "0", "off", "no"}


def _published_release(value, history):
    if not isinstance(value, dict):
        raise ValueError("Invalid release")
    if value.get("draft") is True:
        return None
    tag = value.get("tag_name")
    match = RELEASE_TAG.fullmatch(tag) if isinstance(tag, str) and len(tag) <= 64 else None
    if not match:
        return None
    version = match["version"]
    suffix = match["suffix"] or ""
    prerelease = bool(suffix)
    if (not history and prerelease) or value.get("prerelease") is not prerelease:
        return None
    channel = "rc" if prerelease else "stable"
    family = suffix.partition(".")[0].partition("-")[0]
    if family == "dev":
        return None
    if family == "daily":
        daily = DAILY_SUFFIX.fullmatch(suffix)
        if not daily:
            return None
        datetime.strptime(daily["date"], "%Y%m%d")
        channel = "daily"
    published_at = value.get("published_at")
    if (
        value.get("draft") is not False
        or not isinstance(published_at, str)
        or not PUBLISHED_AT.fullmatch(published_at)
    ):
        raise ValueError("Not a published product release")
    datetime.fromisoformat(published_at.replace("Z", "+00:00"))
    name = value.get("name") or tag
    body = value.get("body") if value.get("body") is not None else ""
    if not isinstance(name, str) or len(name) > 256 or not isinstance(body, str):
        raise ValueError("Invalid release notes")
    notes = body.encode("utf-8")
    release = {
        "version": version,
        "tag_name": tag,
        "name": name,
        "body": notes[:MAX_NOTES_BYTES].decode("utf-8", errors="ignore"),
        "url": RELEASES_URL + tag,
        "published_at": published_at,
    }
    if len(notes) > MAX_NOTES_BYTES:
        release["body_truncated"] = True
    if history:
        release["channel"] = channel
        assets = value.get("assets", [])
        if not isinstance(assets, list):
            raise ValueError("Invalid release assets")
        release["assets"] = sorted({
            asset["name"] for asset in assets
            if isinstance(asset, dict)
            and isinstance(asset.get("name"), str)
            and ASSET_NAME.fullmatch(asset["name"])
            and asset.get("state") == "uploaded"
            and type(asset.get("size")) is int
            and asset["size"] > 0
        })
    return release


def _fetch_json(url, limit, timeout):
    request = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": "AI-Vision-Update-Check",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    with urllib.request.build_opener(_NoRedirect()).open(request, timeout=timeout) as response:
        if response.status != 200:
            raise ValueError("Unexpected release response")
        raw = response.read(limit + 1)
        has_next = 'rel="next"' in response.headers.get("Link", "")
    if len(raw) > limit:
        raise ValueError("Release response too large")
    return json.loads(raw.decode("utf-8")), has_next


def _latest_stable(history):
    try:
        value, _ = _fetch_json(f"{API_URL}/latest", MAX_RESPONSE_BYTES, 3)
    except urllib.error.HTTPError as error:
        if error.code != 404:
            raise
        error.close()
        return None
    latest = _published_release(value, history)
    if latest is None or latest.get("channel", "stable") != "stable":
        raise ValueError("Invalid designated stable release")
    return latest


def _recent_releases(latest):
    releases = {}
    for page in range(1, MAX_PAGES + 1):
        values, has_next = _fetch_json(
            f"{API_URL}?per_page={PAGE_SIZE}&page={page}", MAX_PAGE_BYTES, 2
        )
        if not isinstance(values, list) or len(values) > PAGE_SIZE:
            raise ValueError("Invalid releases page")
        for value in values:
            release = _published_release(value, history=True)
            if release:
                releases[release["tag_name"]] = release
        if not has_next:
            break
    if latest:
        releases[latest["tag_name"]] = latest
    ordered = sorted(
        releases.values(),
        key=lambda item: datetime.fromisoformat(item["published_at"].replace("Z", "+00:00")),
        reverse=True,
    )
    return ordered, has_next


def _rate_limit_delay(error):
    if error.code not in {403, 429}:
        return None
    headers = {key.lower(): value.strip() for key, value in (error.headers or {}).items()}
    retry = headers.get("retry-after", "")
    exhausted = headers.get("x-ratelimit-remaining") == "0"
    now = time.time()
    if re.fullmatch(r"[0-9]{1,15}", retry):
        seconds = int(retry)
    else:
        try:
            deadline = parsedate_to_datetime(retry)
            seconds = math.ceil(deadline.timestamp() - now) if deadline.tzinfo else 0
        except (ValueError, TypeError, OverflowError, OSError):
            seconds = 0
    if error.code == 403 and not exhausted and seconds <= 0:
        return None
    if seconds <= 0:
        reset = headers.get("x-ratelimit-reset", "")
        if re.fullmatch(r"[0-9]{1,15}", reset):
            seconds = math.ceil(int(reset) - now)
    return min(seconds, MAX_COOLDOWN_SECONDS) if seconds > 0 else 60


def _check_release(history):
    result = {"status": "unavailable", "latest": None}
    cooldown = None
    if history:
        result["releases"] = []
    try:
        latest = _latest_stable(history)
        if history:
            releases, truncated = _recent_releases(latest)
            result.update(releases=releases, truncated=truncated)
            if truncated and not releases:
                raise ValueError("No visible product releases within the history window")
        result["latest"] = latest
        result["status"] = "available" if latest or result.get("releases") else "no_release"
    except urllib.error.HTTPError as error:
        cooldown = _rate_limit_delay(error)
        error.close()
    except (OSError, http.client.HTTPException, ValueError, UnicodeError, RecursionError):
        pass
    result["checked_at"] = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    return result, cooldown


def _cached_release(history):
    key = HISTORY_CACHE_KEY if history else CACHE_KEY
    data = cache.get(key)
    if data is not None:
        return data
    with CHECK_LOCK:
        data = cache.get(key)
        if data is not None:
            return data
        checked_at = cache.get(COOLDOWN_CACHE_KEY)
        if checked_at is not None:
            data = {"status": "unavailable", "latest": None, "checked_at": checked_at}
            if history:
                data["releases"] = []
            return data
        data, cooldown = _check_release(history)
        if cooldown is not None:
            cache.set(COOLDOWN_CACHE_KEY, data["checked_at"], cooldown)
        else:
            cache.set(key, data, 60 if data["status"] == "unavailable" else 300)
        return data


@csrf_exempt
@never_cache
@require_GET
def release_info(request):
    """A cached update reference; checking does not install or verify an upgrade."""
    history = request.GET.get("view") == "history"
    if not update_check_enabled():
        data = {"status": "disabled", "latest": None, "checked_at": None}
        if history:
            data["releases"] = []
    else:
        data = _cached_release(history)
    return JsonResponse({"code": 0, "message": "success", "data": data})
