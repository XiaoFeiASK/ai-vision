"""Self-hosted Langfuse v3 historical trace extraction and OTLP Mapping v1 adapter.

Implements RFC 0005 for self-hosted Langfuse v3 public REST APIs:
- Strictly read-only (`GET` only) via the core SSRF-guarded `SourceHttpClient`.
- Paginated discovery via `GET /api/public/traces` with `[stage_from, stage_to)`
  filtering and per-stage cursor deduplication.
- Unclipped per-trace observation fetch via `GET /api/public/observations?traceId=...`
  with token-bucket rate limiting, `Retry-After` / exponential jitter backoff,
  and adaptive page-size halving on 413 / timeout / near-5MB responses.
- Deterministic OTLP Mapping v1 (`scope.name = "aivision-langfuse-import"`)
  producing byte-identical payloads for fixed input, namespace, and build.
- Bounded Scores audit (`v2` -> `v1` fallback, `O(page_size)` memory).
"""

from __future__ import annotations

import base64
import email.utils
import hashlib
import json
import re
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence
from urllib.parse import quote

from opentelemetry.proto.trace.v1.trace_pb2 import ResourceSpans, Status

from apps.core.trace_query.semantics.observations import timestamp_ns

from ..contracts import (
    SOURCE_ADDRESS_BLOCKED,
    SOURCE_API_GENERATION_UNSUPPORTED,
    SOURCE_CREDENTIALS_INVALID,
    SOURCE_INVALID_CREDENTIALS,
    SOURCE_UNREACHABLE,
    AdapterContext,
    BuiltTrace,
    DiscoveryPage,
    IdCollisionError,
    SourceConnectionError,
    SourceConnectionInfo,
    SourceFetchError,
    SourceHttpClient,
    SourceHttpResponse,
    SourceIdMapper,
    SourceProjectInfo,
    VerificationLimitExceededError,
    WindowEstimate,
)
from ..expectation import (
    DEFAULT_MAX_EXPECTATION_BYTES,
    DEFAULT_MAX_EXPECTATION_SPANS,
    build_verification_expectation_from_otlp,
)
from ..id_mapping import canonicalize_source_origin
from ..outbound_guard import ResponseSizeLimitError

IMPORT_SOURCE_TYPE = "langfuse"
IMPORT_SCOPE_NAME = "aivision-langfuse-import"
MAPPING_VERSION = 1

DEFAULT_PAGE_LIMIT = 100
MIN_PAGE_LIMIT = 1
NEAR_CLOUD_CAP_BYTES = 4_500_000
COMFORTABLE_PAGE_BYTES = 2_500_000
RECOVERY_SUCCESS_THRESHOLD = 3
DEFAULT_MAX_RETRIES = 4
MAX_RETRY_AFTER_SECONDS = 60.0
BACKOFF_BASE_SECONDS = 0.5
# Pinned SigNoz mapper (`pkg/ingest/mapper.go`) truncates span.Name() to 512 Unicode runes.
MAX_STORED_SPAN_NAME_CHARS = 512

_MEDIA_TOKEN_RE = re.compile(r"@@@langfuseMedia:[^@]+@@@")
_UNSUPPORTED_GENERATION_STATUSES = frozenset({404, 405, 410, 501})
_TRANSIENT_HTTP_STATUSES = frozenset({429, 500, 502, 503, 504})


def _resolve_default_build_version() -> str:
    try:
        from django.conf import settings as django_settings

        if django_settings.configured:
            from aivision_backend.build_info import read_build_info

            info = read_build_info()
            for key in ("product_version", "component_version"):
                value = info.get(key)
                if isinstance(value, str) and value.strip():
                    return value.strip()
    except (ImportError, OSError):
        pass

    current = Path(__file__).resolve()
    for parent in current.parents:
        version_file = parent / "VERSION"
        if version_file.is_file():
            try:
                content = version_file.read_text(encoding="utf-8").strip()
                if content:
                    return content
            except OSError:
                pass
            break
    return "0.0.0-dev"


def _ensure_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _format_iso_utc(value: datetime) -> str:
    utc = _ensure_utc(value)
    return utc.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _parse_datetime_ns(value: Any) -> int | None:
    if isinstance(value, datetime):
        utc = _ensure_utc(value)
        epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
        delta = utc - epoch
        return (delta.days * 86400 + delta.seconds) * 1_000_000_000 + delta.microseconds * 1000
    return timestamp_ns(value)


def _basic_auth_headers(credentials: Mapping[str, Any]) -> dict[str, str]:
    public_key = credentials.get("public_key")
    secret_key = credentials.get("secret_key")
    if not isinstance(public_key, str) or not public_key:
        raise SourceConnectionError(
            SOURCE_CREDENTIALS_INVALID, "Langfuse public_key is required"
        )
    if not isinstance(secret_key, str) or not secret_key:
        raise SourceConnectionError(
            SOURCE_CREDENTIALS_INVALID, "Langfuse secret_key is required"
        )
    token = base64.b64encode(f"{public_key}:{secret_key}".encode("utf-8")).decode(
        "ascii"
    )
    return {
        "Authorization": f"Basic {token}",
        "Accept": "application/json",
    }


def _normalized_base_url(raw_host: Any) -> tuple[str, str]:
    if not isinstance(raw_host, str) or not raw_host.strip():
        raise SourceConnectionError(
            SOURCE_CREDENTIALS_INVALID, "Langfuse host URL is required"
        )
    cleaned = raw_host.strip().rstrip("/")
    canonical_origin = canonicalize_source_origin(cleaned)
    return cleaned, canonical_origin


def _parse_retry_after(header_value: str | None) -> float | None:
    if not header_value:
        return None
    stripped = header_value.strip()
    if not stripped:
        return None
    try:
        seconds = float(stripped)
        if seconds >= 0:
            return min(seconds, MAX_RETRY_AFTER_SECONDS)
    except ValueError:
        pass
    try:
        dt = email.utils.parsedate_to_datetime(stripped)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        delta = (dt - datetime.now(timezone.utc)).total_seconds()
        return min(max(0.0, delta), MAX_RETRY_AFTER_SECONDS)
    except (TypeError, ValueError, OverflowError):
        return None


def _count_media_tokens(value: Any) -> int:
    if value is None:
        return 0
    if isinstance(value, str):
        return len(_MEDIA_TOKEN_RE.findall(value))
    if isinstance(value, Mapping):
        return sum(_count_media_tokens(v) for v in value.values())
    if isinstance(value, (list, tuple)):
        return sum(_count_media_tokens(item) for item in value)
    return 0


def _json_dumps_canonical(value: Any) -> str:
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    )


def _encode_io_value(value: Any) -> str:
    if isinstance(value, str):
        return value
    return _json_dumps_canonical(value)


def _set_otlp_attr(attributes: Any, key: str, value: Any) -> None:
    item = attributes.add()
    item.key = key
    if isinstance(value, bool):
        item.value.bool_value = value
    elif isinstance(value, int):
        item.value.int_value = value
    elif isinstance(value, float):
        item.value.double_value = value
    elif isinstance(value, (list, tuple)):
        for element in value:
            arr_item = item.value.array_value.values.add()
            arr_item.string_value = str(element)
    else:
        item.value.string_value = str(value)


class _TokenBucket:
    """Deterministic per-job token bucket backed by injectable clock and sleeper."""

    def __init__(
        self,
        rate_rps: float,
        *,
        clock: Callable[[], float],
        sleeper: Callable[[float], None],
    ) -> None:
        self._rate = max(float(rate_rps), 0.1)
        self._capacity = max(1.0, self._rate)
        self._tokens = self._capacity
        self._clock = clock
        self._sleeper = sleeper
        self._last_refill = clock()

    def acquire(self) -> None:
        now = self._clock()
        elapsed = max(0.0, now - self._last_refill)
        self._tokens = min(self._capacity, self._tokens + elapsed * self._rate)
        self._last_refill = now
        if self._tokens >= 1.0:
            self._tokens -= 1.0
            return
        wait_seconds = (1.0 - self._tokens) / self._rate
        self._sleeper(wait_seconds)
        self._last_refill = self._clock()
        self._tokens = 0.0


class _AdaptivePageSizer:
    """Halves page size on 413 / timeout / near-5MB responses and recovers gradually."""

    def __init__(
        self,
        *,
        initial_limit: int = DEFAULT_PAGE_LIMIT,
        min_limit: int = MIN_PAGE_LIMIT,
        max_limit: int = DEFAULT_PAGE_LIMIT,
    ) -> None:
        self._limit = max(min_limit, min(initial_limit, max_limit))
        self._min_limit = min_limit
        self._max_limit = max_limit
        self._consecutive_successes = 0

    @property
    def limit(self) -> int:
        return self._limit

    def on_pressure(self) -> bool:
        """Halve limit; return True if limit was reduced, False if already at minimum."""
        self._consecutive_successes = 0
        if self._limit <= self._min_limit:
            return False
        self._limit = max(self._min_limit, self._limit // 2)
        return True

    def on_success(self, body_bytes: int, *, allow_growth: bool = True) -> None:
        if body_bytes >= NEAR_CLOUD_CAP_BYTES:
            self.on_pressure()
            return
        if allow_growth and body_bytes < COMFORTABLE_PAGE_BYTES:
            self._consecutive_successes += 1
            if (
                self._consecutive_successes >= RECOVERY_SUCCESS_THRESHOLD
                and self._limit < self._max_limit
            ):
                self._limit = min(self._max_limit, self._limit * 2)
                self._consecutive_successes = 0
        elif body_bytes >= COMFORTABLE_PAGE_BYTES:
            self._consecutive_successes = 0


def _is_contradictory_empty_page(
    rows: Sequence[Any],
    *,
    page: int,
    total_pages: Any,
    total_items: Any,
) -> bool:
    """Return True when an empty page contradicts pagination metadata."""
    if rows:
        return False
    if type(total_items) is int and total_items > 0:
        if type(total_pages) is int and total_pages >= 0:
            return page <= total_pages or page == 1
        return page == 1
    if type(total_pages) is int and total_pages > 0:
        if total_pages > 1 and page <= total_pages:
            return True
        if page > 1 and page <= total_pages:
            return True
    return False


def _advance_page_after_success(
    *,
    page: int,
    current_limit: int,
    next_limit: int,
    row_count: int,
) -> tuple[int, int]:
    """Compute `(next_page, next_offset)` with strict forward progress on fixed limits."""
    if next_limit == current_limit:
        next_page = page + 1
        return next_page, (next_page - 1) * next_limit
    covered_offset = (page - 1) * current_limit + max(row_count, 0)
    next_page = (covered_offset // next_limit) + 1
    return next_page, covered_offset


def _extend_prefix_digest(digest: str, trace_id: str) -> str:
    """Chain distinct IDs in discovery order, independent of page boundaries."""
    return hashlib.sha256(digest.encode("ascii") + trace_id.encode("utf-8")).hexdigest()


def _get_token_bucket(ctx: AdapterContext) -> _TokenBucket:
    bucket = ctx.state.get("token_bucket")
    if isinstance(bucket, _TokenBucket):
        return bucket
    bucket = _TokenBucket(
        ctx.rate_limit_rps,
        clock=ctx.clock,
        sleeper=ctx.sleeper,
    )
    ctx.state["token_bucket"] = bucket
    return bucket


def _get_page_sizer(ctx: AdapterContext, key: str) -> _AdaptivePageSizer:
    sizers = ctx.state.setdefault("page_sizers", {})
    sizer = sizers.get(key)
    if isinstance(sizer, _AdaptivePageSizer):
        return sizer
    initial = int(ctx.source_config.get("initial_page_limit", DEFAULT_PAGE_LIMIT))
    sizer = _AdaptivePageSizer(
        initial_limit=initial,
        min_limit=MIN_PAGE_LIMIT,
        max_limit=DEFAULT_PAGE_LIMIT,
    )
    sizers[key] = sizer
    return sizer


class LangfuseImportAdapter:
    """Self-hosted Langfuse v3 historical trace import adapter."""

    source_type: str = IMPORT_SOURCE_TYPE
    allowed_http_methods: frozenset[str] = frozenset({"GET"})
    supported_api_generations: tuple[str, ...] = ("legacy",)

    def resolve_credentials(
        self, space: Any, payload: Mapping[str, Any]
    ) -> dict[str, Any]:
        """Resolve manual credentials or reuse an attached Space Langfuse DataSource."""
        if payload.get("use_space_datasource") is True:
            return self._resolve_space_datasource_credentials(space, payload)

        host_raw = payload.get("host")
        public_key = payload.get("public_key")
        secret_key = payload.get("secret_key")

        if not isinstance(host_raw, str) or not host_raw.strip():
            raise SourceConnectionError(
                SOURCE_CREDENTIALS_INVALID, "Langfuse host is required"
            )
        if not isinstance(public_key, str) or not public_key.strip():
            raise SourceConnectionError(
                SOURCE_CREDENTIALS_INVALID, "Langfuse public_key is required"
            )
        if not isinstance(secret_key, str) or not secret_key.strip():
            raise SourceConnectionError(
                SOURCE_CREDENTIALS_INVALID, "Langfuse secret_key is required"
            )

        base_url, _canonical = _normalized_base_url(host_raw)
        return {
            "host": base_url,
            "public_key": public_key.strip(),
            "secret_key": secret_key.strip(),
        }

    def _resolve_space_datasource_credentials(
        self, space: Any, payload: Mapping[str, Any]
    ) -> dict[str, Any]:
        from apps.core.models import DataSource
        from apps.core.services.agent_installation import active_ingest_agents

        agents = list(active_ingest_agents(space))
        agent_type_ids = [
            agent.agent_type_id
            for agent in agents
            if getattr(agent, "agent_type_id", None) is not None
        ]
        if not agent_type_ids:
            raise SourceConnectionError(
                SOURCE_CREDENTIALS_INVALID,
                "No enabled external Langfuse DataSource is attached to this Space",
            )

        queryset = DataSource.objects.filter(
            datasource_type="traces",
            source_system="langfuse",
            enabled=1,
            gmt_deleted__isnull=True,
            agent_type_id__in=agent_type_ids,
            agent_type__status=1,
            agent_type__gmt_deleted__isnull=True,
        ).order_by("-is_default", "id")

        datasource_id = (
            payload.get("source_datasource_id")
            if payload.get("source_datasource_id") is not None
            else payload.get("datasource_id")
        )
        if datasource_id is not None:
            if isinstance(datasource_id, bool):
                raise SourceConnectionError(
                    SOURCE_CREDENTIALS_INVALID, "Invalid source_datasource_id"
                )
            if isinstance(datasource_id, int):
                parsed_ds_id = datasource_id
            elif isinstance(datasource_id, str) and datasource_id.strip().isdigit():
                parsed_ds_id = int(datasource_id.strip())
            else:
                raise SourceConnectionError(
                    SOURCE_CREDENTIALS_INVALID, "Invalid source_datasource_id"
                )
            if parsed_ds_id <= 0:
                raise SourceConnectionError(
                    SOURCE_CREDENTIALS_INVALID, "Invalid source_datasource_id"
                )
            queryset = queryset.filter(id=parsed_ds_id)

        for datasource in queryset:
            config = datasource.config if isinstance(datasource.config, Mapping) else {}
            host = config.get("langfuse_host")
            pk = config.get("langfuse_public_key")
            sk = config.get("langfuse_secret_key")
            if all(isinstance(v, str) and v.strip() for v in (host, pk, sk)):
                base_url, _canonical = _normalized_base_url(host)
                return {
                    "host": base_url,
                    "public_key": pk.strip(),
                    "secret_key": sk.strip(),
                }

        raise SourceConnectionError(
            SOURCE_CREDENTIALS_INVALID,
            "No enabled external Langfuse DataSource with credentials is attached to this Space",
        )

    def test_connection(
        self,
        credentials: Mapping[str, Any],
        source_config: Mapping[str, Any],
        http_client: SourceHttpClient,
    ) -> SourceConnectionInfo:
        """Validate credentials, project access, v3 legacy endpoints, and Scores API."""
        base_url, canonical_origin = _normalized_base_url(credentials.get("host"))
        headers = _basic_auth_headers(credentials)

        # 1. Validate credentials & fetch accessible projects
        projects_resp = http_client.request(
            "GET",
            f"{base_url}/api/public/projects",
            headers=headers,
        )
        rtt_ms = projects_resp.rtt_ms
        if projects_resp.status_code in (401, 403):
            raise SourceConnectionError(
                SOURCE_INVALID_CREDENTIALS,
                "Langfuse rejected the provided API credentials",
            )
        if projects_resp.status_code >= 500 or projects_resp.status_code != 200:
            raise SourceConnectionError(
                SOURCE_UNREACHABLE,
                f"Langfuse projects endpoint returned HTTP {projects_resp.status_code}",
            )
        try:
            projects_payload = projects_resp.json()
        except ValueError as exc:
            raise SourceConnectionError(
                SOURCE_UNREACHABLE,
                "Langfuse projects endpoint returned invalid JSON",
            ) from exc

        raw_projects = (
            projects_payload.get("data")
            if isinstance(projects_payload, Mapping)
            else projects_payload
        )
        if not isinstance(raw_projects, list) or not raw_projects:
            raise SourceConnectionError(
                SOURCE_INVALID_CREDENTIALS,
                "Langfuse credentials did not return any accessible projects",
            )
        projects: list[SourceProjectInfo] = []
        for item in raw_projects:
            if isinstance(item, Mapping) and item.get("id"):
                pid = str(item["id"])
                pname = str(item.get("name") or pid)
                projects.append(SourceProjectInfo(id=pid, name=pname))
        if not projects:
            raise SourceConnectionError(
                SOURCE_INVALID_CREDENTIALS,
                "Langfuse projects response contained no valid project IDs",
            )

        # 2. Probe v3 legacy traces and observations endpoints independently
        for endpoint in ("/api/public/traces", "/api/public/observations"):
            probe_resp = http_client.request(
                "GET",
                f"{base_url}{endpoint}",
                params={"limit": 1},
                headers=headers,
            )
            if probe_resp.status_code in (401, 403):
                raise SourceConnectionError(
                    SOURCE_INVALID_CREDENTIALS,
                    f"Langfuse denied access to {endpoint}",
                )
            if probe_resp.status_code in _UNSUPPORTED_GENERATION_STATUSES:
                raise SourceConnectionError(
                    SOURCE_API_GENERATION_UNSUPPORTED,
                    f"Self-hosted Langfuse v3 legacy endpoint {endpoint} is unsupported "
                    f"(HTTP {probe_resp.status_code})",
                )
            if probe_resp.status_code >= 500 or probe_resp.status_code == 429:
                raise SourceConnectionError(
                    SOURCE_UNREACHABLE,
                    f"Langfuse endpoint {endpoint} is temporarily unavailable "
                    f"(HTTP {probe_resp.status_code})",
                )
            if probe_resp.status_code != 200:
                raise SourceConnectionError(
                    SOURCE_API_GENERATION_UNSUPPORTED,
                    f"Unexpected HTTP {probe_resp.status_code} probing Langfuse v3 endpoint {endpoint}",
                )
            try:
                probe_json = probe_resp.json()
            except ValueError as exc:
                raise SourceConnectionError(
                    SOURCE_UNREACHABLE,
                    f"Langfuse endpoint {endpoint} returned invalid JSON",
                ) from exc
            if not isinstance(probe_json, Mapping) or not isinstance(
                probe_json.get("data"), list
            ):
                raise SourceConnectionError(
                    SOURCE_API_GENERATION_UNSUPPORTED,
                    f"Langfuse endpoint {endpoint} did not return a v3 list payload",
                )

        # 3. Probe Scores API (v2 -> v1 fallback -> none)
        scores_api_generation = self._probe_scores_api(base_url, headers, http_client)

        return SourceConnectionInfo(
            canonical_origin=canonical_origin,
            projects=tuple(projects),
            api_generation="legacy",
            scores_api_generation=scores_api_generation,
            capabilities={
                "traces_v1": True,
                "observations_v1": True,
                "scores_api": scores_api_generation,
            },
            rtt_ms=rtt_ms,
        )

    def _probe_scores_api(
        self,
        base_url: str,
        headers: Mapping[str, str],
        http_client: SourceHttpClient,
    ) -> str:
        for generation, endpoint in (
            ("v2", "/api/public/v2/scores"),
            ("v1", "/api/public/scores"),
        ):
            try:
                resp = http_client.request(
                    "GET",
                    f"{base_url}{endpoint}",
                    params={"limit": 1},
                    headers=headers,
                )
            except SourceConnectionError as exc:
                if exc.code == SOURCE_ADDRESS_BLOCKED:
                    raise
                return "none"

            if resp.status_code in (401, 403):
                raise SourceConnectionError(
                    SOURCE_INVALID_CREDENTIALS,
                    f"Langfuse denied access to {endpoint}",
                )
            if resp.status_code == 200:
                try:
                    payload = resp.json()
                except ValueError:
                    continue
                if isinstance(payload, Mapping) and isinstance(
                    payload.get("data"), list
                ):
                    return generation
            elif resp.status_code in _UNSUPPORTED_GENERATION_STATUSES:
                continue
            else:
                return "none"
        return "none"

    def _request_json(
        self,
        ctx: AdapterContext,
        endpoint: str,
        *,
        params: Mapping[str, Any] | None = None,
        allow_404: bool = False,
        allow_unsupported_status: bool = False,
        allow_413_signal: bool = False,
    ) -> tuple[Any, int, int]:
        """Execute a rate-limited, retry-resilient GET returning `(json_data, status, body_len)`.

        When `allow_413_signal=True` and HTTP 413 or a response-size/timeout
        pressure occurs, returns `(None, 413|408, 0)` so paginated callers can
        halve page size without losing progress.
        """
        base_url, _ = _normalized_base_url(
            ctx.credentials.get("host") or ctx.source_host
        )
        headers = _basic_auth_headers(ctx.credentials)
        bucket = _get_token_bucket(ctx)
        max_retries = int(ctx.source_config.get("max_retries", DEFAULT_MAX_RETRIES))
        url = f"{base_url}{endpoint}"

        last_error: str = "unknown error"
        for attempt in range(max_retries + 1):
            bucket.acquire()
            try:
                resp: SourceHttpResponse = ctx.http_client.request(
                    "GET",
                    url,
                    params=params,
                    headers=headers,
                )
            except ResponseSizeLimitError as exc:
                if allow_413_signal:
                    return None, 413, 0
                raise SourceFetchError(str(exc)) from exc
            except SourceConnectionError as exc:
                if exc.code == SOURCE_ADDRESS_BLOCKED:
                    raise
                if allow_413_signal and exc.details.get("timeout"):
                    return None, 408, 0
                last_error = exc.message
                if attempt < max_retries:
                    delay = BACKOFF_BASE_SECONDS * (2**attempt) * (0.5 + 0.5 * ctx.rng())
                    ctx.sleeper(delay)
                    continue
                raise SourceFetchError(
                    f"Exhausted retries calling {endpoint}: {last_error}"
                ) from exc

            status = resp.status_code
            if status in (401, 403):
                raise SourceConnectionError(
                    SOURCE_INVALID_CREDENTIALS,
                    f"Langfuse rejected credentials calling {endpoint} (HTTP {status})",
                )
            if status == 404 and allow_404:
                return None, 404, len(resp.body)
            if allow_unsupported_status and status in _UNSUPPORTED_GENERATION_STATUSES:
                return None, status, len(resp.body)
            if status == 413:
                if allow_413_signal:
                    return None, 413, len(resp.body)
                raise SourceFetchError(
                    f"Langfuse returned HTTP 413 Payload Too Large for {endpoint}"
                )
            if status in _TRANSIENT_HTTP_STATUSES:
                last_error = f"HTTP {status}"
                if attempt < max_retries:
                    retry_after = (
                        _parse_retry_after(resp.get_header("Retry-After"))
                        if status in (429, 503)
                        else None
                    )
                    delay = (
                        retry_after
                        if retry_after is not None
                        else BACKOFF_BASE_SECONDS
                        * (2**attempt)
                        * (0.5 + 0.5 * ctx.rng())
                    )
                    ctx.sleeper(delay)
                    continue
                raise SourceFetchError(
                    f"Exhausted retries calling {endpoint}: {last_error}"
                )
            if status != 200:
                raise SourceFetchError(
                    f"Unexpected HTTP {status} from Langfuse endpoint {endpoint}"
                )
            try:
                data = resp.json()
            except ValueError as exc:
                raise SourceFetchError(
                    f"Invalid JSON payload from Langfuse endpoint {endpoint}"
                ) from exc
            return data, 200, len(resp.body)

        raise SourceFetchError(f"Exhausted retries calling {endpoint}: {last_error}")

    def estimate_window(
        self, ctx: AdapterContext, from_ts: datetime, to_ts: datetime
    ) -> WindowEstimate:
        """Stratified multi-point sampling across `[from_ts, to_ts)` (3-5 slices)."""
        start_utc = _ensure_utc(from_ts)
        end_utc = _ensure_utc(to_ts)
        if end_utc <= start_utc:
            raise ValueError("to_ts must be strictly greater than from_ts")

        total_seconds = (end_utc - start_utc).total_seconds()
        num_slices = 3 if total_seconds <= 3600 else 5
        slice_delta = (end_utc - start_utc) / num_slices
        sample_limit = 10

        estimated_traces = 0
        sampled_traces = 0
        sampled_bytes = 0
        media_detected = False

        for idx in range(num_slices):
            slice_start = start_utc + slice_delta * idx
            slice_end = end_utc if idx == num_slices - 1 else start_utc + slice_delta * (idx + 1)
            payload, _status, _body_len = self._request_json(
                ctx,
                "/api/public/traces",
                params={
                    "fromTimestamp": _format_iso_utc(slice_start),
                    "toTimestamp": _format_iso_utc(slice_end),
                    "page": 1,
                    "limit": sample_limit,
                },
            )
            if not isinstance(payload, Mapping):
                continue
            rows = payload.get("data")
            if not isinstance(rows, list):
                rows = []
            meta = payload.get("meta") if isinstance(payload.get("meta"), Mapping) else {}
            total_items = meta.get("totalItems")
            if type(total_items) is int and total_items >= 0:
                estimated_traces += total_items
            else:
                estimated_traces += len(rows)

            for trace in rows:
                if not isinstance(trace, Mapping):
                    continue
                sampled_traces += 1
                try:
                    encoded = _json_dumps_canonical(trace).encode("utf-8")
                    sampled_bytes += len(encoded)
                except (TypeError, ValueError):
                    pass
                if not media_detected and _count_media_tokens(trace) > 0:
                    media_detected = True

        avg_trace_bytes = (
            max(1, sampled_bytes // sampled_traces) if sampled_traces > 0 else 0
        )
        # Account conservatively for observation payloads alongside trace rows.
        estimated_raw_bytes = estimated_traces * avg_trace_bytes * 2
        rate = max(float(ctx.rate_limit_rps), 0.1)
        estimated_duration_seconds = round((estimated_traces * 2.0) / rate, 2)

        notices: list[str] = []
        if media_detected:
            notices.append(
                "Media references (@@@langfuseMedia:…@@@) detected; external references are kept intact in 0.8."
            )

        return WindowEstimate(
            estimated_traces=estimated_traces,
            estimated_raw_bytes=estimated_raw_bytes,
            estimated_duration_seconds=estimated_duration_seconds,
            sample_slices=num_slices,
            sampled_traces=sampled_traces,
            media_references_detected=media_detected,
            notices=tuple(notices),
        )

    def _fetch_discovery_page(
        self,
        ctx: AdapterContext,
        stage_key: tuple[str, str],
        sizer: _AdaptivePageSizer,
        page: int,
        page_start_offset: int,
        *,
        allow_growth: bool,
    ) -> tuple[list[Any], Mapping[str, Any], int, int]:
        from_iso, to_iso = stage_key
        max_retries = int(ctx.source_config.get("max_retries", DEFAULT_MAX_RETRIES))
        max_empty_retries = min(max_retries, 2)
        timeout_attempts = 0
        empty_page_attempts = 0

        while True:
            current_limit = sizer.limit
            payload, status, body_len = self._request_json(
                ctx,
                "/api/public/traces",
                params={
                    "fromTimestamp": from_iso,
                    "toTimestamp": to_iso,
                    "page": page,
                    "limit": current_limit,
                },
                allow_413_signal=True,
            )
            if status == 413:
                if sizer.on_pressure():
                    page = (page_start_offset // sizer.limit) + 1
                    continue
                raise SourceFetchError(
                    f"Langfuse trace discovery failed with HTTP 413 even at limit={current_limit}"
                )
            if status == 408:
                reduced = sizer.on_pressure()
                if reduced or timeout_attempts < max_retries:
                    delay = (
                        BACKOFF_BASE_SECONDS
                        * (2**min(timeout_attempts, 6))
                        * (0.5 + 0.5 * ctx.rng())
                    )
                    ctx.sleeper(delay)
                    timeout_attempts += 1
                    if reduced:
                        page = (page_start_offset // sizer.limit) + 1
                    continue
                raise SourceFetchError(
                    f"Langfuse trace discovery timed out after retries at limit={current_limit}"
                )
            if not isinstance(payload, Mapping) or not isinstance(
                payload.get("data"), list
            ):
                raise SourceFetchError("Langfuse traces list response missing 'data' list")

            rows = payload["data"]
            meta = payload.get("meta") if isinstance(payload.get("meta"), Mapping) else {}
            total_pages = meta.get("totalPages")
            total_items = meta.get("totalItems")
            if _is_contradictory_empty_page(
                rows,
                page=page,
                total_pages=total_pages,
                total_items=total_items,
            ):
                if empty_page_attempts < max_empty_retries:
                    delay = (
                        BACKOFF_BASE_SECONDS
                        * (2**min(empty_page_attempts, 4))
                        * (0.5 + 0.5 * ctx.rng())
                    )
                    ctx.sleeper(delay)
                    empty_page_attempts += 1
                    continue
                raise SourceFetchError(
                    f"Langfuse trace discovery returned an empty page {page} "
                    f"contradicting meta (totalPages={total_pages!r}, totalItems={total_items!r})"
                )

            sizer.on_success(
                body_len,
                allow_growth=(allow_growth and len(rows) >= current_limit),
            )
            return rows, meta, page, current_limit

    def _restore_discovery_prefix(
        self,
        ctx: AdapterContext,
        stage_key: tuple[str, str],
        *,
        count: int,
        digest: str,
        stop_offset: int,
    ) -> set[str]:
        """Rebuild evicted IDs in one scan bounded by the saved offset."""
        sizer = _AdaptivePageSizer(initial_limit=_get_page_sizer(ctx, "discover").limit)
        restored: set[str] = set()
        actual_digest = ""
        offset = 0
        while offset < stop_offset:
            rows, _, page, limit = self._fetch_discovery_page(
                ctx, stage_key, sizer, offset // sizer.limit + 1, offset, allow_growth=False
            )
            if not rows:
                break
            page_start = (page - 1) * limit
            for row in rows[:stop_offset - page_start]:
                tid = row.get("id") if isinstance(row, Mapping) else None
                if not isinstance(tid, str) or not tid or tid in restored:
                    continue
                restored.add(tid)
                actual_digest = _extend_prefix_digest(actual_digest, tid)
                if len(restored) == count:
                    if actual_digest != digest:
                        raise SourceFetchError("Langfuse discovery prefix changed during restore")
                    return restored
            offset = page * limit
        raise SourceFetchError("Langfuse discovery prefix incomplete during restore")

    def discover_stage(
        self,
        ctx: AdapterContext,
        stage_from: datetime,
        stage_to: datetime,
        cursor: str | None = None,
    ) -> DiscoveryPage:
        """Paginate `GET /api/public/traces` with `[stage_from, stage_to)` dedup."""
        start_ns = _parse_datetime_ns(stage_from)
        end_ns = _parse_datetime_ns(stage_to)
        if start_ns is None or end_ns is None or end_ns <= start_ns:
            raise ValueError("Invalid stage window: stage_to must be after stage_from")

        sizer = _get_page_sizer(ctx, "discover")
        page = 1
        page_start_offset = 0
        seen_order: list[str] = []
        seen_ids: set[str] = set()
        pass_attempt = 0
        pass_covered = 0
        pass_id_count = 0
        prefix_digest = ""
        pass_expected_total: int | None = None
        pass_seen_order: list[str] = []
        pass_seen_ids: set[str] = set()
        if cursor:
            try:
                state = json.loads(cursor)
                if not isinstance(state, Mapping):
                    raise ValueError("cursor must be a JSON object")
                raw_page = state.get("page")
                raw_limit = state.get("limit")
                raw_offset = state.get("offset")
                if (
                    type(raw_page) is int
                    and raw_page >= 1
                    and type(raw_limit) is int
                    and raw_limit == sizer.limit
                ):
                    page = raw_page
                    page_start_offset = (page - 1) * sizer.limit
                elif type(raw_offset) is int and raw_offset >= 0:
                    page_start_offset = raw_offset
                    page = (page_start_offset // sizer.limit) + 1
                elif type(raw_page) is int and raw_page >= 1:
                    prev_limit = max(MIN_PAGE_LIMIT, int(raw_limit or sizer.limit))
                    page_start_offset = (raw_page - 1) * prev_limit
                    page = (page_start_offset // sizer.limit) + 1
                elif "offset" in state or "page" in state:
                    raise ValueError("invalid cursor page/offset")
                for tid in state.get("seen", ()):
                    tid_str = str(tid)
                    if tid_str not in seen_ids:
                        seen_ids.add(tid_str)
                        seen_order.append(tid_str)
                raw_pass_attempt = state.get("pass_attempt", 0)
                if type(raw_pass_attempt) is not int or raw_pass_attempt < 0:
                    raise ValueError("invalid cursor pass_attempt")
                pass_attempt = raw_pass_attempt
                raw_pass_covered = state.get("pass_covered", len(seen_ids))
                if type(raw_pass_covered) is not int or raw_pass_covered < 0:
                    raise ValueError("invalid cursor pass_covered")
                pass_covered = raw_pass_covered
                pass_id_count = state.get("pass_id_count", pass_covered)
                if type(pass_id_count) is not int or not 0 <= pass_id_count <= pass_covered:
                    raise ValueError("invalid cursor pass_id_count")
                prefix_digest = state.get("pass_prefix_digest", "")
                if not isinstance(prefix_digest, str) or (
                    prefix_digest and not re.fullmatch(r"[0-9a-f]{64}", prefix_digest)
                ):
                    raise ValueError("invalid cursor pass_prefix_digest")
                raw_expected_total = state.get("pass_expected_total")
                if raw_expected_total is not None:
                    if type(raw_expected_total) is not int or raw_expected_total < 0:
                        raise ValueError("invalid cursor pass_expected_total")
                    pass_expected_total = raw_expected_total
                if pass_attempt == 0 and "pass_seen" not in state:
                    pass_seen_ids = set(seen_ids)
                    pass_seen_order = list(seen_order)
                else:
                    for tid in state.get("pass_seen", ()):
                        tid_str = str(tid)
                        if tid_str not in pass_seen_ids:
                            pass_seen_ids.add(tid_str)
                            pass_seen_order.append(tid_str)
            except (ValueError, TypeError) as exc:
                raise ValueError(f"Invalid discovery cursor: {exc}") from exc

        from_iso = _format_iso_utc(stage_from)
        to_iso = _format_iso_utc(stage_to)
        stage_key = (from_iso, to_iso)
        tracking = ctx.state.get("discover_stage_tracking")
        if (
            cursor is None
            or not isinstance(tracking, dict)
            or tracking.get("stage_key") != stage_key
            or tracking.get("next_cursor") != cursor
        ):
            # Coverage includes malformed rows without IDs. Only distinct IDs
            # can be replayed, and a count alone cannot prove their identity.
            evicted = pass_id_count - len(pass_seen_ids)
            if evicted > 0:
                if not prefix_digest:
                    raise SourceFetchError("Langfuse cursor lacks discovery prefix evidence")
                restored = self._restore_discovery_prefix(
                    ctx,
                    stage_key,
                    count=evicted,
                    digest=prefix_digest,
                    stop_offset=page_start_offset,
                )
                pass_seen_ids.update(restored)
            if len(pass_seen_ids) != pass_id_count:
                raise SourceFetchError("Langfuse discovery cursor has inconsistent ID coverage")
            seen_ids.update(pass_seen_ids)
            tracking = {
                "stage_key": stage_key,
                "seen_ids": seen_ids,
                "pass_attempt": pass_attempt,
                "pass_seen_ids": pass_seen_ids,
            }
            ctx.state["discover_stage_tracking"] = tracking
        elif tracking["pass_attempt"] != pass_attempt:
            tracking["pass_attempt"] = pass_attempt
            tracking["pass_seen_ids"] = pass_seen_ids

        stage_seen_ids: set[str] = tracking["seen_ids"]
        stage_pass_seen_ids: set[str] = tracking["pass_seen_ids"]

        max_retries = int(ctx.source_config.get("max_retries", DEFAULT_MAX_RETRIES))
        max_recovery_passes = min(max_retries, 2)
        rows, meta, page, current_limit = self._fetch_discovery_page(
            ctx, stage_key, sizer, page, page_start_offset, allow_growth=pass_attempt == 0
        )
        total_pages = meta.get("totalPages")
        total_items = meta.get("totalItems")
        if type(total_items) is int and total_items >= 0:
            pass_expected_total = (
                total_items
                if pass_expected_total is None
                else max(pass_expected_total, total_items)
            )

        ordered_ids: list[str] = []
        skipped_records: list[dict[str, Any]] = []
        summaries: dict[str, Mapping[str, Any]] = {}

        for row in rows:
            if not isinstance(row, Mapping):
                skipped_records.append({"reason": "malformed_trace_row"})
                pass_covered += 1
                continue
            trace_id = row.get("id")
            if not isinstance(trace_id, str) or not trace_id:
                skipped_records.append({"reason": "missing_trace_id"})
                pass_covered += 1
                continue
            if trace_id not in stage_pass_seen_ids:
                stage_pass_seen_ids.add(trace_id)
                pass_seen_order.append(trace_id)
                pass_covered += 1
            trace_ts_ns = _parse_datetime_ns(row.get("timestamp"))
            if trace_ts_ns is None:
                if trace_id not in stage_seen_ids:
                    stage_seen_ids.add(trace_id)
                    seen_order.append(trace_id)
                    skipped_records.append(
                        {"source_trace_id": trace_id, "reason": "invalid_timestamp"}
                    )
                continue
            # Half-open [stage_from, stage_to) boundary guard
            if not (start_ns <= trace_ts_ns < end_ns):
                if trace_id not in stage_seen_ids:
                    stage_seen_ids.add(trace_id)
                    seen_order.append(trace_id)
                continue
            if trace_id in stage_seen_ids:
                continue
            stage_seen_ids.add(trace_id)
            seen_order.append(trace_id)
            ordered_ids.append(trace_id)
            summaries[trace_id] = dict(row)

        next_page, next_offset = _advance_page_after_success(
            page=page,
            current_limit=current_limit,
            next_limit=sizer.limit,
            row_count=len(rows),
        )
        if type(total_pages) is int and total_pages >= 0:
            has_more = page < total_pages and bool(rows)
        else:
            has_more = len(rows) >= current_limit and bool(rows)

        # Keep cursor memory bounded even in high-volume minimum-length stages
        # while retaining ample overlap history for boundary-shift dedup.
        max_cursor_seen = max(2000, current_limit * 4)
        bounded_seen = seen_order[-max_cursor_seen:]

        if has_more:
            for tid in pass_seen_order[:-max_cursor_seen]:
                prefix_digest = _extend_prefix_digest(prefix_digest, tid)
            cursor_payload: dict[str, Any] = {
                "offset": next_offset,
                "page": next_page,
                "limit": sizer.limit,
                "seen": bounded_seen,
                "pass_attempt": pass_attempt,
                "pass_covered": pass_covered,
                "pass_id_count": len(stage_pass_seen_ids),
                "pass_prefix_digest": prefix_digest,
                "pass_expected_total": pass_expected_total,
            }
            if pass_attempt > 0:
                cursor_payload["pass_seen"] = pass_seen_order[-max_cursor_seen:]
            next_cursor: str | None = json.dumps(
                cursor_payload,
                separators=(",", ":"),
            )
        elif (
            pass_expected_total is not None
            and pass_covered < pass_expected_total
        ):
            if pass_attempt < max_recovery_passes:
                delay = (
                    BACKOFF_BASE_SECONDS
                    * (2**min(pass_attempt, 4))
                    * (0.5 + 0.5 * ctx.rng())
                )
                ctx.sleeper(delay)
                next_cursor = json.dumps(
                    {
                        "offset": 0,
                        "page": 1,
                        "limit": sizer.limit,
                        "seen": bounded_seen,
                        "pass_attempt": pass_attempt + 1,
                        "pass_covered": 0,
                        "pass_expected_total": None,
                        "pass_seen": [],
                    },
                    separators=(",", ":"),
                )
            else:
                ctx.state.pop("discover_stage_tracking", None)
                raise SourceFetchError(
                    f"Langfuse trace discovery covered {pass_covered} distinct traces/exclusions, "
                    f"fewer than meta.totalItems={pass_expected_total} after {pass_attempt + 1} pass(es)"
                )
        else:
            ctx.state.pop("discover_stage_tracking", None)
            next_cursor = None

        tracking["next_cursor"] = next_cursor
        return DiscoveryPage(
            source_trace_ids=tuple(ordered_ids),
            next_cursor=next_cursor,
            skipped_records=tuple(skipped_records),
            trace_summaries=summaries,
        )

    def _fetch_trace_metadata(
        self, ctx: AdapterContext, source_trace_id: str
    ) -> dict[str, Any]:
        payload, status, _body_len = self._request_json(
            ctx,
            f"/api/public/traces/{quote(source_trace_id, safe='')}",
            allow_404=True,
        )
        if status == 404 or not isinstance(payload, Mapping):
            raise SourceFetchError(
                f"Langfuse trace {source_trace_id!r} not found or malformed"
            )
        return dict(payload)

    def _fetch_all_observations(
        self, ctx: AdapterContext, source_trace_id: str
    ) -> list[dict[str, Any]]:
        """Fetch every observation for `source_trace_id` without window clipping."""
        sizer = _get_page_sizer(ctx, "observations")
        max_retries = int(ctx.source_config.get("max_retries", DEFAULT_MAX_RETRIES))
        max_empty_retries = min(max_retries, 2)
        max_completeness_passes = 1 + min(max_retries, 2)
        max_spans = int(ctx.max_verification_spans)
        prev_pass_ids: frozenset[str] | None = None

        for pass_idx in range(max_completeness_passes):
            # Isolate each full pass so retries never mix observations across snapshots.
            observations_by_id: dict[str, dict[str, Any]] = {}
            page = 1
            page_start_offset = 0
            visited_requests: set[tuple[int, int]] = set()
            expected_total_items: int | None = None
            timeout_attempts = 0
            empty_page_attempts = 0

            while True:
                current_limit = sizer.limit
                request_key = (page, current_limit)
                if request_key in visited_requests:
                    raise SourceFetchError(
                        f"Langfuse observations pagination stalled repeating "
                        f"page={page}, limit={current_limit} for trace {source_trace_id!r}"
                    )

                payload, status, body_len = self._request_json(
                    ctx,
                    "/api/public/observations",
                    params={
                        "traceId": source_trace_id,
                        "page": page,
                        "limit": current_limit,
                    },
                    allow_413_signal=True,
                )
                if status == 413:
                    if sizer.on_pressure():
                        page = (page_start_offset // sizer.limit) + 1
                        continue
                    raise SourceFetchError(
                        f"Langfuse observations fetch for trace {source_trace_id!r} "
                        f"failed with HTTP 413 even at limit={current_limit}"
                    )
                if status == 408:
                    reduced = sizer.on_pressure()
                    if reduced or timeout_attempts < max_retries:
                        delay = (
                            BACKOFF_BASE_SECONDS
                            * (2**min(timeout_attempts, 6))
                            * (0.5 + 0.5 * ctx.rng())
                        )
                        ctx.sleeper(delay)
                        timeout_attempts += 1
                        if reduced:
                            page = (page_start_offset // sizer.limit) + 1
                        continue
                    raise SourceFetchError(
                        f"Langfuse observations fetch for trace {source_trace_id!r} "
                        f"timed out after retries at limit={current_limit}"
                    )
                timeout_attempts = 0

                if not isinstance(payload, Mapping) or not isinstance(
                    payload.get("data"), list
                ):
                    raise SourceFetchError(
                        f"Langfuse observations response for trace {source_trace_id!r} "
                        "missing 'data' list"
                    )

                rows = payload["data"]
                meta = (
                    payload.get("meta")
                    if isinstance(payload.get("meta"), Mapping)
                    else {}
                )
                total_pages = meta.get("totalPages")
                total_items = meta.get("totalItems")

                if _is_contradictory_empty_page(
                    rows,
                    page=page,
                    total_pages=total_pages,
                    total_items=total_items,
                ):
                    if empty_page_attempts < max_empty_retries:
                        delay = (
                            BACKOFF_BASE_SECONDS
                            * (2**min(empty_page_attempts, 4))
                            * (0.5 + 0.5 * ctx.rng())
                        )
                        ctx.sleeper(delay)
                        empty_page_attempts += 1
                        continue
                    raise SourceFetchError(
                        f"Langfuse observations pagination for trace {source_trace_id!r} "
                        f"returned an empty page {page} contradicting meta "
                        f"(totalPages={total_pages!r}, totalItems={total_items!r})"
                    )
                empty_page_attempts = 0
                visited_requests.add(request_key)
                sizer.on_success(
                    body_len,
                    allow_growth=(pass_idx == 0 and len(rows) >= current_limit),
                )

                if type(total_items) is int and total_items >= 0:
                    expected_total_items = (
                        total_items
                        if expected_total_items is None
                        else max(expected_total_items, total_items)
                    )

                for item in rows:
                    if not isinstance(item, Mapping):
                        raise SourceFetchError(
                            f"Malformed observation row in trace {source_trace_id!r}"
                        )
                    obs_id = item.get("id")
                    if not isinstance(obs_id, str) or not obs_id:
                        raise SourceFetchError(
                            f"Observation missing 'id' in trace {source_trace_id!r}"
                        )
                    observations_by_id[obs_id] = dict(item)

                if max_spans > 0 and len(observations_by_id) > max_spans:
                    raise VerificationLimitExceededError(
                        f"Trace {source_trace_id!r} has more than {max_spans} observations "
                        f"(fetched {len(observations_by_id)} so far), exceeding verification limit",
                        details={
                            "source_trace_id": source_trace_id,
                            "fetched_observations": len(observations_by_id),
                            "max_spans": max_spans,
                        },
                    )

                if type(total_pages) is int and total_pages >= 0:
                    if page >= total_pages or not rows:
                        break
                elif len(rows) < current_limit or not rows:
                    break

                page, page_start_offset = _advance_page_after_success(
                    page=page,
                    current_limit=current_limit,
                    next_limit=sizer.limit,
                    row_count=len(rows),
                )

            if (
                expected_total_items is None
                or len(observations_by_id) == expected_total_items
            ):
                return list(observations_by_id.values())

            current_pass_ids = frozenset(observations_by_id.keys())
            if (
                (prev_pass_ids is not None and current_pass_ids == prev_pass_ids)
                or pass_idx + 1 >= max_completeness_passes
            ):
                raise SourceFetchError(
                    f"Langfuse observations pagination for trace {source_trace_id!r} "
                    f"collected {len(observations_by_id)} distinct observations, mismatching "
                    f"meta.totalItems={expected_total_items}"
                )
            prev_pass_ids = current_pass_ids
            delay = (
                BACKOFF_BASE_SECONDS
                * (2**min(pass_idx, 4))
                * (0.5 + 0.5 * ctx.rng())
            )
            ctx.sleeper(delay)

        raise SourceFetchError(
            f"Langfuse observations pagination for trace {source_trace_id!r} failed to "
            "produce a complete pass"
        )

    def fetch_and_build_trace(
        self,
        ctx: AdapterContext,
        source_trace_id: str,
        stage_window: tuple[datetime, datetime],
        id_mapper: SourceIdMapper,
        *,
        agent: Any = None,
        trace_data: Mapping[str, Any] | None = None,
    ) -> BuiltTrace:
        """Fetch trace + unclipped observations and build deterministic OTLP v1."""
        del stage_window  # Legacy v3 fetches all observations by traceId unclipped.

        trace_obj = (
            dict(trace_data)
            if trace_data is not None
            else self._fetch_trace_metadata(ctx, source_trace_id)
        )
        observations = self._fetch_all_observations(ctx, source_trace_id)

        mapped_trace_id = id_mapper.map_trace_id(source_trace_id)
        raw_session_id = trace_obj.get("sessionId")
        if not isinstance(raw_session_id, str) or raw_session_id == "":
            raw_session_id = None
        mapped_session_id = id_mapper.map_session_id(raw_session_id)

        # Zero-observation traces are classified only AFTER the final page succeeded.
        if not observations:
            return BuiltTrace(
                source_trace_id=source_trace_id,
                mapped_trace_id=mapped_trace_id,
                mapped_session_id=mapped_session_id,
                source_observation_count=0,
                completeness="trace_without_observations",
                resource_spans=(),
                anomalies={},
                expectation=None,
                normalized_otlp_bytes=None,
            )

        # Pre-compute ALL mapped span IDs before emitting any span so children-first
        # arrival order preserves parent links and collisions fail explicitly.
        obs_ids = [obs["id"] for obs in observations]
        span_id_map = id_mapper.map_span_ids(source_trace_id, obs_ids)
        reverse_span_map = {mapped: src for src, mapped in span_id_map.items()}

        has_missing_parent = False
        parent_mapped_by_obs: dict[str, str | None] = {}
        for obs in observations:
            obs_id = obs["id"]
            raw_parent = obs.get("parentObservationId")
            if isinstance(raw_parent, str) and raw_parent:
                if raw_parent in span_id_map:
                    parent_mapped_by_obs[obs_id] = span_id_map[raw_parent]
                else:
                    has_missing_parent = True
                    mapped_parent = id_mapper.map_span_id(source_trace_id, raw_parent)
                    conflict = reverse_span_map.get(mapped_parent)
                    if conflict is not None and conflict != raw_parent:
                        raise IdCollisionError(
                            f"Dangling parentObservationId {raw_parent!r} collided with "
                            f"observation {conflict!r} on span ID {mapped_parent}",
                            details={
                                "source_trace_id": source_trace_id,
                                "mapped_span_id": mapped_parent,
                                "conflicting_observation_ids": [conflict, raw_parent],
                            },
                        )
                    reverse_span_map[mapped_parent] = raw_parent
                    parent_mapped_by_obs[obs_id] = mapped_parent
            else:
                parent_mapped_by_obs[obs_id] = None

        completeness = "missing_parent" if has_missing_parent else "complete"

        anomalies: dict[str, int] = {}
        prepared: list[tuple[int, str, dict[str, Any], int, bool, bool]] = []
        unresolved_media_count = _count_media_tokens(trace_obj.get("input")) + _count_media_tokens(
            trace_obj.get("output")
        ) + _count_media_tokens(trace_obj.get("metadata"))

        for obs in observations:
            obs_id = obs["id"]
            mapped_span_id = span_id_map[obs_id]
            start_ns = _parse_datetime_ns(obs.get("startTime"))
            if start_ns is None:
                raise SourceFetchError(
                    f"Observation {obs_id!r} in trace {source_trace_id!r} has missing or invalid startTime"
                )
            raw_end = obs.get("endTime")
            end_time_missing = False
            end_time_clamped = False
            if raw_end is None or raw_end == "":
                end_ns = start_ns
                end_time_missing = True
                anomalies["end_time_missing"] = anomalies.get("end_time_missing", 0) + 1
            else:
                parsed_end = _parse_datetime_ns(raw_end)
                if parsed_end is None:
                    end_ns = start_ns
                    end_time_missing = True
                    anomalies["end_time_missing"] = (
                        anomalies.get("end_time_missing", 0) + 1
                    )
                elif parsed_end < start_ns:
                    end_ns = start_ns
                    end_time_clamped = True
                    anomalies["end_time_before_start"] = (
                        anomalies.get("end_time_before_start", 0) + 1
                    )
                else:
                    end_ns = parsed_end

            unresolved_media_count += (
                _count_media_tokens(obs.get("input"))
                + _count_media_tokens(obs.get("output"))
                + _count_media_tokens(obs.get("metadata"))
            )
            prepared.append(
                (start_ns, mapped_span_id, obs, end_ns, end_time_missing, end_time_clamped)
            )

        if unresolved_media_count > 0:
            anomalies["unresolved_media"] = unresolved_media_count

        # Canonical deterministic span ordering: (start_time_unix_nano, mapped_span_id)
        prepared.sort(key=lambda item: (item[0], item[1]))

        # Legacy v3 trace-level I/O & metadata root placement rule
        trace_has_input = trace_obj.get("input") is not None
        trace_has_output = trace_obj.get("output") is not None
        trace_meta = trace_obj.get("metadata")
        trace_has_metadata = (
            bool(trace_meta)
            if isinstance(trace_meta, Mapping)
            else trace_meta is not None
        )
        trace_has_io_or_meta = trace_has_input or trace_has_output or trace_has_metadata

        parentless = [
            item for item in prepared if parent_mapped_by_obs[item[2]["id"]] is None
        ]
        if len(parentless) == 1:
            selected_root_span_id = parentless[0][1]
            placement_rule = "single_parentless"
        elif len(parentless) > 1:
            selected_root_span_id = parentless[0][1]
            placement_rule = "earliest_parentless"
        else:
            selected_root_span_id = prepared[0][1]
            placement_rule = "earliest_observation"

        if trace_has_io_or_meta:
            anomalies[f"trace_io_placement:{placement_rule}"] = 1

        # Build deterministic OTLP ResourceSpans
        resource_spans = ResourceSpans()
        resource_attrs: dict[str, Any] = {
            "aivision.import.mapping_version": MAPPING_VERSION,
            "aivision.import.source": IMPORT_SOURCE_TYPE,
        }
        for key in sorted(resource_attrs):
            _set_otlp_attr(resource_spans.resource.attributes, key, resource_attrs[key])

        scope_spans = resource_spans.scope_spans.add()
        scope_spans.scope.name = IMPORT_SCOPE_NAME
        scope_spans.scope.version = ctx.build_version or _resolve_default_build_version()

        trace_name = trace_obj.get("name")
        trace_tags = trace_obj.get("tags")
        clean_tags = (
            [tag for tag in trace_tags if isinstance(tag, str)]
            if isinstance(trace_tags, list)
            else []
        )
        trace_release = trace_obj.get("release")
        trace_user_id = trace_obj.get("userId")
        trace_env = trace_obj.get("environment")
        trace_version = trace_obj.get("version")

        trace_id_bytes = bytes.fromhex(mapped_trace_id)

        for (
            start_ns,
            mapped_span_id,
            obs,
            end_ns,
            end_time_missing,
            end_time_clamped,
        ) in prepared:
            span = scope_spans.spans.add()
            span.trace_id = trace_id_bytes
            span.span_id = bytes.fromhex(mapped_span_id)
            mapped_parent_id = parent_mapped_by_obs[obs["id"]]
            if mapped_parent_id:
                span.parent_span_id = bytes.fromhex(mapped_parent_id)
            raw_span_name = str(obs.get("name") or "")
            span_name_truncated = len(raw_span_name) > MAX_STORED_SPAN_NAME_CHARS
            if span_name_truncated:
                span.name = raw_span_name[:MAX_STORED_SPAN_NAME_CHARS]
                anomalies["span_name_truncated"] = (
                    anomalies.get("span_name_truncated", 0) + 1
                )
            else:
                span.name = raw_span_name
            span.start_time_unix_nano = start_ns
            span.end_time_unix_nano = end_ns

            attrs: dict[str, Any] = {
                "langfuse.trace.id": source_trace_id,
                "langfuse.observation.id": obs["id"],
            }
            if span_name_truncated:
                attrs["aivision.import.span_name_truncated"] = True

            obs_type = obs.get("type")
            if isinstance(obs_type, str) and obs_type.strip():
                attrs["langfuse.observation.type"] = obs_type.strip().lower()

            obs_level = obs.get("level")
            normalized_level = (
                obs_level.strip().upper()
                if isinstance(obs_level, str) and obs_level.strip()
                else None
            )
            if normalized_level:
                attrs["langfuse.observation.level"] = normalized_level

            status_message = obs.get("statusMessage")
            if status_message is not None:
                attrs["langfuse.observation.status_message"] = str(status_message)

            if normalized_level == "ERROR":
                span.status.code = Status.STATUS_CODE_ERROR
                if isinstance(status_message, str) and status_message:
                    span.status.message = status_message

            if obs.get("input") is not None:
                attrs["langfuse.observation.input"] = _encode_io_value(obs["input"])
            if obs.get("output") is not None:
                attrs["langfuse.observation.output"] = _encode_io_value(obs["output"])

            obs_meta = obs.get("metadata")
            if isinstance(obs_meta, Mapping):
                for meta_key in sorted(obs_meta.keys(), key=str):
                    attrs[f"langfuse.observation.metadata.{meta_key}"] = (
                        _json_dumps_canonical(obs_meta[meta_key])
                    )
            elif obs_meta is not None:
                attrs["langfuse.observation.metadata"] = _json_dumps_canonical(obs_meta)

            model = obs.get("model")
            if isinstance(model, str) and model:
                attrs["langfuse.observation.model.name"] = model

            model_params = obs.get("modelParameters")
            if model_params is not None:
                if isinstance(model_params, Mapping) and not model_params:
                    pass
                else:
                    attrs["langfuse.observation.model.parameters"] = (
                        model_params
                        if isinstance(model_params, str)
                        else _json_dumps_canonical(model_params)
                    )

            usage_details = obs.get("usageDetails")
            if usage_details is not None:
                if isinstance(usage_details, Mapping):
                    if usage_details:
                        attrs["langfuse.observation.usage_details"] = (
                            _json_dumps_canonical(usage_details)
                        )
                elif isinstance(usage_details, str) and usage_details.strip():
                    attrs["langfuse.observation.usage_details"] = usage_details

            cost_details = obs.get("costDetails")
            if cost_details is not None:
                if isinstance(cost_details, Mapping):
                    if cost_details:
                        attrs["langfuse.observation.cost_details"] = (
                            _json_dumps_canonical(cost_details)
                        )
                elif isinstance(cost_details, str) and cost_details.strip():
                    attrs["langfuse.observation.cost_details"] = cost_details

            completion_start = obs.get("completionStartTime")
            if isinstance(completion_start, str) and completion_start.strip():
                attrs["langfuse.observation.completion_start_time"] = completion_start

            prompt_name = obs.get("promptName")
            if isinstance(prompt_name, str) and prompt_name:
                attrs["langfuse.observation.prompt.name"] = prompt_name

            prompt_version = obs.get("promptVersion")
            if prompt_version is not None:
                if isinstance(prompt_version, int) and not isinstance(
                    prompt_version, bool
                ):
                    attrs["langfuse.observation.prompt.version"] = prompt_version
                else:
                    attrs["langfuse.observation.prompt.version"] = str(prompt_version)

            obs_env = obs.get("environment")
            resolved_env = (
                obs_env
                if isinstance(obs_env, str) and obs_env.strip()
                else (
                    trace_env
                    if isinstance(trace_env, str) and trace_env.strip()
                    else None
                )
            )
            if resolved_env:
                attrs["langfuse.environment"] = resolved_env

            obs_ver = obs.get("version")
            resolved_ver = (
                obs_ver
                if isinstance(obs_ver, str) and obs_ver.strip()
                else (
                    trace_version
                    if isinstance(trace_version, str) and trace_version.strip()
                    else None
                )
            )
            if resolved_ver:
                attrs["langfuse.version"] = resolved_ver

            if isinstance(trace_name, str) and trace_name:
                attrs["langfuse.trace.name"] = trace_name
            if clean_tags:
                attrs["langfuse.trace.tags"] = clean_tags
            if isinstance(trace_release, str) and trace_release:
                attrs["langfuse.release"] = trace_release
            if isinstance(trace_user_id, str) and trace_user_id:
                attrs["user.id"] = trace_user_id
            if mapped_session_id is not None:
                attrs["session.id"] = mapped_session_id
            if raw_session_id is not None:
                attrs["aivision.import.source_session_id"] = raw_session_id

            if end_time_missing:
                attrs["aivision.import.end_time_missing"] = True
            if end_time_clamped:
                attrs["aivision.import.end_time_clamped"] = True

            if mapped_span_id == selected_root_span_id:
                if trace_has_input:
                    attrs["langfuse.trace.input"] = _encode_io_value(trace_obj["input"])
                if trace_has_output:
                    attrs["langfuse.trace.output"] = _encode_io_value(
                        trace_obj["output"]
                    )
                if isinstance(trace_meta, Mapping):
                    for meta_key in sorted(trace_meta.keys(), key=str):
                        attrs[f"langfuse.trace.metadata.{meta_key}"] = (
                            _json_dumps_canonical(trace_meta[meta_key])
                        )
                elif trace_meta is not None:
                    attrs["langfuse.trace.metadata"] = _json_dumps_canonical(trace_meta)

            for attr_key in sorted(attrs):
                _set_otlp_attr(span.attributes, attr_key, attrs[attr_key])

        built = BuiltTrace(
            source_trace_id=source_trace_id,
            mapped_trace_id=mapped_trace_id,
            mapped_session_id=mapped_session_id,
            source_observation_count=len(observations),
            completeness=completeness,
            resource_spans=(resource_spans,),
            anomalies=anomalies,
            expectation=None,
            normalized_otlp_bytes=None,
        )

        project_id = (
            str(getattr(agent.space, "uuid", ""))
            if agent is not None and getattr(agent, "space", None) is not None
            else (ctx.project_id or id_mapper.namespace.source_project_id)
        )
        return self.normalize_and_finalize_trace(
            built,
            agent=agent,
            agent_product=ctx.source_config.get("agent_product_filter"),
            project_id=project_id,
            max_spans=ctx.max_verification_spans,
            max_bytes=ctx.max_verification_bytes,
        )

    def normalize_and_finalize_trace(
        self,
        built: BuiltTrace,
        *,
        agent: Any = None,
        agent_product: str | None = None,
        project_id: str = "",
        max_spans: int = DEFAULT_MAX_EXPECTATION_SPANS,
        max_bytes: int = DEFAULT_MAX_EXPECTATION_BYTES,
    ) -> BuiltTrace:
        """Run OTLP normalization and freeze the canonical `VerificationExpectation`."""
        if not built.resource_spans:
            return built
        from apps.core.views.langfuse_ingest import normalize_langfuse_otlp_payload

        raw_bytes = built.to_export_request_bytes()
        if agent is not None:
            normalized_bytes = self.normalize_batch(raw_bytes, agent)
        else:
            normalized_bytes = normalize_langfuse_otlp_payload(
                raw_bytes, None, agent_product=agent_product
            )
        expectation = build_verification_expectation_from_otlp(
            normalized_bytes,
            project_id=project_id,
            max_spans=max_spans,
            max_bytes=max_bytes,
        )
        return replace(
            built,
            expectation=expectation,
            normalized_otlp_bytes=normalized_bytes,
        )

    def normalize_batch(self, raw_otlp_bytes: bytes, agent: Any) -> bytes:
        """Normalize an OTLP batch via the live Langfuse ingress normalizer."""
        from apps.core.views.langfuse_ingest import normalize_langfuse_otlp_payload

        return normalize_langfuse_otlp_payload(raw_otlp_bytes, None, agent=agent)

    def audit_left_behind(
        self,
        ctx: AdapterContext,
        lookup_imported_traces: Callable[[Sequence[str]], set[str]],
    ) -> dict[str, Any]:
        """Count window-bounded Scores attached to imported traces in O(page_size) memory."""
        generation = str(ctx.source_config.get("scores_api_generation") or "v2").lower()
        if (
            generation == "none"
            or ctx.window_from is None
            or ctx.window_to is None
        ):
            return {
                "scores_left_behind": None,
                "window_bounded": True,
                "reason": "scores_count_unavailable",
            }

        start_ns = _parse_datetime_ns(ctx.window_from)
        end_ns = _parse_datetime_ns(ctx.window_to)
        if start_ns is None or end_ns is None or end_ns <= start_ns:
            return {
                "scores_left_behind": None,
                "window_bounded": True,
                "reason": "scores_count_unavailable",
            }

        endpoints = (
            ("/api/public/v2/scores", "/api/public/scores")
            if generation == "v2"
            else ("/api/public/scores",)
        )
        from_iso = _format_iso_utc(ctx.window_from)
        to_iso = _format_iso_utc(ctx.window_to)

        for idx, endpoint in enumerate(endpoints):
            count = 0
            page = 1
            fallback_needed = False
            try:
                while True:
                    payload, status, _body_len = self._request_json(
                        ctx,
                        endpoint,
                        params={
                            "fromTimestamp": from_iso,
                            "toTimestamp": to_iso,
                            "page": page,
                            "limit": DEFAULT_PAGE_LIMIT,
                        },
                        allow_unsupported_status=True,
                    )
                    if status in _UNSUPPORTED_GENERATION_STATUSES:
                        if idx + 1 < len(endpoints) and page == 1:
                            fallback_needed = True
                            break
                        return {
                            "scores_left_behind": None,
                            "window_bounded": True,
                            "reason": "scores_count_unavailable",
                        }
                    if not isinstance(payload, Mapping) or not isinstance(
                        payload.get("data"), list
                    ):
                        return {
                            "scores_left_behind": None,
                            "window_bounded": True,
                            "reason": "scores_count_unavailable",
                        }

                    rows = payload["data"]
                    meta = (
                        payload.get("meta")
                        if isinstance(payload.get("meta"), Mapping)
                        else {}
                    )
                    total_pages = meta.get("totalPages")

                    in_window_trace_ids: list[str] = []
                    for score in rows:
                        if not isinstance(score, Mapping):
                            continue
                        trace_id = score.get("traceId")
                        if not isinstance(trace_id, str) or not trace_id:
                            continue
                        score_ts = score.get("timestamp")
                        if score_ts is not None:
                            score_ts_ns = _parse_datetime_ns(score_ts)
                            if score_ts_ns is not None and not (
                                start_ns <= score_ts_ns < end_ns
                            ):
                                continue
                        in_window_trace_ids.append(trace_id)

                    if in_window_trace_ids:
                        unique_page_ids = list(dict.fromkeys(in_window_trace_ids))
                        matched = set(lookup_imported_traces(unique_page_ids))
                        count += sum(
                            1 for tid in in_window_trace_ids if tid in matched
                        )

                    if type(total_pages) is int and total_pages >= 0:
                        if page >= total_pages or not rows:
                            break
                    elif len(rows) < DEFAULT_PAGE_LIMIT or not rows:
                        break
                    page += 1
            except (SourceConnectionError, SourceFetchError):
                return {
                    "scores_left_behind": None,
                    "window_bounded": True,
                    "reason": "scores_count_unavailable",
                }

            if not fallback_needed:
                return {
                    "scores_left_behind": count,
                    "window_bounded": True,
                }

        return {
            "scores_left_behind": None,
            "window_bounded": True,
            "reason": "scores_count_unavailable",
        }
