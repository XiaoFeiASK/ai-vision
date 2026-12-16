"""Pure-Python local Langfuse v3 read-only REST API server for real-HTTP testing.

Serves:
- GET /api/public/projects
- GET /api/public/traces (fromTimestamp, toTimestamp, page, limit)
- GET /api/public/traces/{id}
- GET /api/public/observations (traceId, page, limit)
- GET /api/public/v2/scores (fromTimestamp, toTimestamp, page, limit)
- GET /api/public/scores (fromTimestamp, toTimestamp, page, limit)

Supports multi-project Basic Auth, pagination, and deterministic fault
injection (429 with Retry-After, 503 with/without Retry-After, 413 when limit
exceeds a threshold, simulated timeouts, v4-only 404, v1-only scores, etc.).
"""

from __future__ import annotations

import base64
import binascii
import json
import math
import threading
import time
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Mapping
from urllib.parse import parse_qs, unquote, urlsplit

from apps.core.trace_query.semantics.observations import timestamp_ns


@dataclass
class ProjectDataset:
    project_id: str
    project_name: str
    public_key: str
    secret_key: str
    traces: list[dict[str, Any]] = field(default_factory=list)
    observations: list[dict[str, Any]] = field(default_factory=list)
    scores: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class FaultRule:
    """Configurable fault injected on matching requests."""

    path_prefix: str
    status_code: int
    headers: dict[str, str] = field(default_factory=dict)
    body: Any = field(default_factory=lambda: {"error": "injected fault"})
    remaining: int | None = None  # None = always match
    min_limit: int | None = None  # Match only when query `limit >= min_limit`
    delay_seconds: float = 0.0
    only_page: int | None = None


class LocalLangfuseV3Server:
    """Thread-safe local HTTP server emulating self-hosted Langfuse v3."""

    def __init__(
        self,
        projects: list[ProjectDataset],
        *,
        host: str = "127.0.0.1",
        port: int = 0,
        legacy_traces_enabled: bool = True,
        legacy_observations_enabled: bool = True,
        scores_v2_enabled: bool = True,
        scores_v1_enabled: bool = True,
        faults: list[FaultRule] | None = None,
    ) -> None:
        self._projects_by_auth: dict[tuple[str, str], ProjectDataset] = {
            (p.public_key, p.secret_key): p for p in projects
        }
        self.legacy_traces_enabled = legacy_traces_enabled
        self.legacy_observations_enabled = legacy_observations_enabled
        self.scores_v2_enabled = scores_v2_enabled
        self.scores_v1_enabled = scores_v1_enabled
        self.faults: list[FaultRule] = list(faults or [])
        self.request_log: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        self._server = ThreadingHTTPServer((host, port), self._make_handler())
        self._thread: threading.Thread | None = None

    @property
    def host(self) -> str:
        return str(self._server.server_address[0])

    @property
    def port(self) -> int:
        return int(self._server.server_address[1])

    @property
    def base_url(self) -> str:
        return f"http://{self.host}:{self.port}"

    def start(self) -> LocalLangfuseV3Server:
        if self._thread is not None:
            return self
        self._thread = threading.Thread(
            target=self._server.serve_forever,
            kwargs={"poll_interval": 0.05},
            daemon=True,
        )
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._thread is None:
            return
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5.0)
        self._thread = None

    def __enter__(self) -> LocalLangfuseV3Server:
        return self.start()

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.stop()

    def _authenticate(self, auth_header: str | None) -> ProjectDataset | None:
        if not auth_header or not auth_header.startswith("Basic "):
            return None
        try:
            decoded = base64.b64decode(auth_header[6:], validate=True).decode("utf-8")
            pk, sk = decoded.split(":", 1)
        except (binascii.Error, UnicodeDecodeError, ValueError):
            return None
        return self._projects_by_auth.get((pk, sk))

    def _match_fault(
        self, path: str, query: Mapping[str, list[str]]
    ) -> FaultRule | None:
        limit_val = self._parse_int_query(query, "limit")
        page_val = self._parse_int_query(query, "page")
        with self._lock:
            for rule in self.faults:
                if rule.remaining is not None and rule.remaining <= 0:
                    continue
                if not path.startswith(rule.path_prefix):
                    continue
                if rule.min_limit is not None and (
                    limit_val is None or limit_val < rule.min_limit
                ):
                    continue
                if rule.only_page is not None and page_val != rule.only_page:
                    continue
                if rule.remaining is not None:
                    rule.remaining -= 1
                return rule
        return None

    @staticmethod
    def _parse_int_query(
        query: Mapping[str, list[str]], key: str, default: int | None = None
    ) -> int | None:
        values = query.get(key)
        if not values:
            return default
        try:
            return int(values[0])
        except ValueError:
            return default

    @staticmethod
    def _paginate(
        items: list[dict[str, Any]], *, page: int, limit: int
    ) -> dict[str, Any]:
        total_items = len(items)
        total_pages = math.ceil(total_items / limit) if total_items > 0 else 0
        start = (page - 1) * limit
        end = start + limit
        return {
            "data": items[start:end],
            "meta": {
                "page": page,
                "limit": limit,
                "totalItems": total_items,
                "totalPages": total_pages,
            },
        }

    @staticmethod
    def _filter_by_timestamp(
        items: list[dict[str, Any]],
        *,
        field_name: str,
        from_ts: str | None,
        to_ts: str | None,
    ) -> list[dict[str, Any]]:
        from_ns = timestamp_ns(from_ts) if from_ts else None
        to_ns = timestamp_ns(to_ts) if to_ts else None
        result: list[dict[str, Any]] = []
        for item in items:
            item_ns = timestamp_ns(item.get(field_name))
            if item_ns is None:
                continue
            if from_ns is not None and item_ns < from_ns:
                continue
            # Deliberately inclusive upper bound to verify adapter enforces [from, to)
            if to_ns is not None and item_ns > to_ns:
                continue
            result.append(item)
        return result

    def _make_handler(self) -> type[BaseHTTPRequestHandler]:
        server_ref = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return

            def _send_json(
                self,
                status: int,
                payload: Any,
                extra_headers: Mapping[str, str] | None = None,
            ) -> None:
                raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Connection", "close")
                for key, value in (extra_headers or {}).items():
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:
                parsed = urlsplit(self.path)
                path = parsed.path
                query = parse_qs(parsed.query)
                with server_ref._lock:
                    server_ref.request_log.append(
                        {
                            "method": "GET",
                            "path": path,
                            "query": {k: v[0] for k, v in query.items()},
                        }
                    )

                fault = server_ref._match_fault(path, query)
                if fault is not None:
                    if fault.delay_seconds > 0:
                        time.sleep(fault.delay_seconds)
                    self._send_json(fault.status_code, fault.body, fault.headers)
                    return

                project = server_ref._authenticate(self.headers.get("Authorization"))
                if project is None:
                    self._send_json(401, {"message": "Invalid credentials"})
                    return

                if path == "/api/public/projects":
                    self._send_json(
                        200,
                        {
                            "data": [
                                {
                                    "id": project.project_id,
                                    "name": project.project_name,
                                }
                            ]
                        },
                    )
                    return

                if path == "/api/public/traces":
                    if not server_ref.legacy_traces_enabled:
                        self._send_json(
                            404, {"message": "Legacy traces endpoint disabled"}
                        )
                        return
                    from_ts = (query.get("fromTimestamp") or [None])[0]
                    to_ts = (query.get("toTimestamp") or [None])[0]
                    page = max(1, server_ref._parse_int_query(query, "page", 1) or 1)
                    limit = max(
                        1, server_ref._parse_int_query(query, "limit", 50) or 50
                    )
                    filtered = server_ref._filter_by_timestamp(
                        project.traces,
                        field_name="timestamp",
                        from_ts=from_ts,
                        to_ts=to_ts,
                    )
                    self._send_json(
                        200, server_ref._paginate(filtered, page=page, limit=limit)
                    )
                    return

                if path.startswith("/api/public/traces/"):
                    if not server_ref.legacy_traces_enabled:
                        self._send_json(
                            404, {"message": "Legacy traces endpoint disabled"}
                        )
                        return
                    trace_id = unquote(path[len("/api/public/traces/") :])
                    for trace in project.traces:
                        if trace.get("id") == trace_id:
                            self._send_json(200, trace)
                            return
                    self._send_json(404, {"message": "Trace not found"})
                    return

                if path == "/api/public/observations":
                    if not server_ref.legacy_observations_enabled:
                        self._send_json(
                            404, {"message": "Legacy observations endpoint disabled"}
                        )
                        return
                    trace_id = (query.get("traceId") or [None])[0]
                    page = max(1, server_ref._parse_int_query(query, "page", 1) or 1)
                    limit = max(
                        1, server_ref._parse_int_query(query, "limit", 50) or 50
                    )
                    items = (
                        [
                            obs
                            for obs in project.observations
                            if obs.get("traceId") == trace_id
                        ]
                        if trace_id
                        else list(project.observations)
                    )
                    self._send_json(
                        200, server_ref._paginate(items, page=page, limit=limit)
                    )
                    return

                if path in ("/api/public/v2/scores", "/api/public/scores"):
                    if (
                        path == "/api/public/v2/scores"
                        and not server_ref.scores_v2_enabled
                    ) or (
                        path == "/api/public/scores"
                        and not server_ref.scores_v1_enabled
                    ):
                        self._send_json(404, {"message": "Scores endpoint disabled"})
                        return
                    from_ts = (query.get("fromTimestamp") or [None])[0]
                    to_ts = (query.get("toTimestamp") or [None])[0]
                    page = max(1, server_ref._parse_int_query(query, "page", 1) or 1)
                    limit = max(
                        1, server_ref._parse_int_query(query, "limit", 50) or 50
                    )
                    filtered = server_ref._filter_by_timestamp(
                        project.scores,
                        field_name="timestamp",
                        from_ts=from_ts,
                        to_ts=to_ts,
                    )
                    self._send_json(
                        200, server_ref._paginate(filtered, page=page, limit=limit)
                    )
                    return

                self._send_json(404, {"message": f"Unknown path {path}"})

            def do_POST(self) -> None:
                self._send_json(405, {"message": "Read-only server"})

        return Handler
