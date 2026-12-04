#!/usr/bin/env python3
"""Prove one real PowerContext Server stream reaches AI Vision.

This is a live acceptance probe, not a synthetic OTLP canary. It creates an
isolated Scope and one atomic memory, sends exactly one prepare_context and one
capture_content_source through the real Server, then checks the Memory API and
the same Trace chain. Run it against a quiet, dedicated Server identity so the
two-call assertion is meaningful.

The default target is 1.6.0. Pass --expected-version 1.5.0 for the regression
baseline; 1.5.x does not emit powercontext.scope.id, so the probe requires a
quiet period, then verifies the isolated marker and parent chain instead of
that attribute.

Credentials are read from options or environment variables and never printed.
Memory content and raw query text are not written to the summary.
"""

from __future__ import annotations

import argparse
import base64
import json
import math
import os
import secrets
import sys
import time
from datetime import datetime, timedelta, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen

AGENT_PRODUCT = "powercontext-server"
DEFAULT_VERSION = "1.6.0"
DEFAULT_MEMORY_INDEX_WAIT = 2.0
QUIET_PERIOD_SECONDS = 2.0
OPERATIONS = ("prepare_context", "capture_content_source")
LAYER_RANK = {"dependency": 0, "transport": 1, "application": 2}


class AcceptanceError(AssertionError):
    """A live acceptance failure safe to report without secrets."""


def _json_body(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


class HttpTransport:
    """Small stdlib transport so callers can inject an authenticated session."""

    def __init__(self, timeout=30):
        self.timeout = timeout

    def __call__(self, method, url, *, json_body=None, headers=None):
        data = None if json_body is None else _json_body(json_body)
        request = Request(
            url,
            data=data,
            method=method,
            headers={"Content-Type": "application/json", **(headers or {})},
        )
        try:
            with urlopen(request, timeout=self.timeout) as response:
                status, body = response.status, response.read()
        except HTTPError as error:
            status, body = error.code, error.read()
        except (URLError, TimeoutError, OSError) as error:
            path = urlsplit(url).path
            raise AcceptanceError(
                f"{method} {path} could not reach the service"
            ) from error
        try:
            payload = json.loads(body.decode("utf-8")) if body else {}
        except (UnicodeDecodeError, ValueError) as error:
            path = urlsplit(url).path
            raise AcceptanceError(f"{method} {path} returned non-JSON") from error
        return status, payload


def _attributes(span):
    attributes = span.get("attributes") or {}
    if isinstance(attributes, str):
        try:
            attributes = json.loads(attributes)
        except ValueError:
            attributes = {}
    result = dict(attributes) if isinstance(attributes, dict) else {}
    result.update(
        {
            key[len("attributes.") :]: value
            for key, value in span.items()
            if key.startswith("attributes.")
        }
    )
    return result


def _span_id(span):
    return str(span.get("span_id") or span.get("spanId") or span.get("id") or "")


def _parent_id(span):
    value = (
        span.get("parent_span_id")
        or span.get("parentSpanId")
        or span.get("parentObservationId")
    )
    if value is None or set(str(value)) == {"0"}:
        return None
    return str(value)


def _trace_id(span):
    return str(span.get("trace_id") or span.get("traceId") or "")


def _operation(span):
    return str(_attributes(span).get("powercontext.operation.name") or "")


def _unit(span):
    return str(_attributes(span).get("powercontext.operation.unit") or "")


def _scope_name(span):
    return str(_attributes(span).get("aivision.otlp.scope.name") or "")


def _scope_id(span):
    return str(_attributes(span).get("powercontext.scope.id") or "")


def _outcome(span):
    return str(_attributes(span).get("powercontext.operation.outcome") or "")


def _attribute_int(span, key):
    value = _attributes(span).get(key)
    if type(value) is int:
        return value
    if isinstance(value, str):
        try:
            return int(value)
        except ValueError:
            return None
    return None


def _iso(moment):
    return moment.astimezone(timezone.utc).isoformat().replace(  # noqa: UP017
        "+00:00", "Z"
    )


def _parse_timestamp(value):
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)  # noqa: UP017
    return parsed


def _call_error(payload):
    code = payload.get("code") if isinstance(payload, dict) else None
    return f", API {code}" if type(code) is int else ""


class PowerContextServerAcceptance:
    def __init__(
        self,
        request,
        *,
        ai_vision_url,
        powercontext_url,
        space_id,
        agent_uuid,
        space_key="",
        session_cookie="",
        powercontext_token="",
        signoz_version="",
        expected_version=DEFAULT_VERSION,
        skip_public_trace=False,
        memory_index_wait=DEFAULT_MEMORY_INDEX_WAIT,
        timeout=120,
        poll_interval=2,
        sleep=time.sleep,
        monotonic=time.monotonic,
        now=lambda: datetime.now(timezone.utc),  # noqa: UP017
    ):
        self.request = request
        self.ai_vision_url = ai_vision_url.rstrip("/")
        self.powercontext_url = powercontext_url.rstrip("/")
        self.space_id = space_id
        self.agent_uuid = agent_uuid
        self.space_key = space_key
        self.session_cookie = session_cookie
        self.powercontext_token = powercontext_token
        self.signoz_version = signoz_version
        self.expected_version = expected_version
        self.skip_public_trace = skip_public_trace
        self.memory_index_wait = memory_index_wait
        self.timeout = timeout
        self.poll_interval = poll_interval
        self.sleep = sleep
        self.monotonic = monotonic
        self.now = now

    def _call(
        self,
        method,
        url,
        *,
        json_body=None,
        headers=None,
        expected,
        label,
        unsupported_message=None,
    ):
        status, payload = self.request(
            method, url, json_body=json_body, headers=headers
        )
        if status not in expected:
            code = payload.get("code") if isinstance(payload, dict) else None
            if code == 3011 and unsupported_message:
                raise AcceptanceError(f"{unsupported_message} (API 3011)")
            raise AcceptanceError(
                f"{label} failed (HTTP {status}{_call_error(payload)})"
            )
        if not isinstance(payload, dict):
            raise AcceptanceError(f"{label} returned a non-object JSON payload")
        return payload

    def _powercontext_headers(self):
        if not self.powercontext_token:
            return {}
        return {"Authorization": f"Bearer {self.powercontext_token}"}

    def _ai_vision_headers(self):
        if not self.session_cookie:
            return {}
        return {"Cookie": self.session_cookie}

    def _public_headers(self):
        raw = f"{self.agent_uuid}:{self.space_key}".encode()
        return {"Authorization": "Basic " + base64.b64encode(raw).decode()}

    def check_ai_vision(self):
        payload = self._call(
            "GET",
            self.ai_vision_url + "/api/v1/version",
            expected={200},
            label="AI Vision version",
        )
        data = payload.get("data") or {}
        backend = data.get("backend") if isinstance(data, dict) else None
        expected = data.get("expected") if isinstance(data, dict) else None
        if not isinstance(backend, dict):
            raise AcceptanceError(
                "AI Vision version did not return backend build metadata"
            )
        return {
            "backend": backend,
            "expected": expected if isinstance(expected, dict) else None,
        }

    def check_server(self):
        readiness = self._call(
            "GET",
            self.powercontext_url + "/health/ready",
            headers=self._powercontext_headers(),
            expected={200},
            label="PowerContext readiness",
        )
        if readiness.get("status") != "ready":
            raise AcceptanceError("PowerContext readiness is not ready")

        info = self._call(
            "GET",
            self.powercontext_url + "/v1/server-info",
            headers=self._powercontext_headers(),
            expected={200},
            label="PowerContext server-info",
        )
        actual = str(info.get("package_version") or "")
        if info.get("product") != "powercontext":
            raise AcceptanceError("server-info did not identify a PowerContext Server")
        if actual != self.expected_version:
            raise AcceptanceError(
                f"PowerContext package version is {actual or 'missing'}; "
                f"expected {self.expected_version}"
            )
        return info

    def create_scope(self):
        marker = secrets.token_hex(16)
        payload = self._call(
            "POST",
            self.powercontext_url + "/v1/scopes",
            json_body={
                "title": f"AI Vision acceptance {marker}",
                "summary": "Isolated PowerContext Server acceptance Scope.",
                "idempotency_key": f"aivision-acceptance-{marker}",
            },
            headers=self._powercontext_headers(),
            expected={201},
            label="PowerContext Scope creation",
        )
        scope_id = str(payload.get("scope_id") or "")
        if not scope_id:
            raise AcceptanceError("Scope creation did not return scope_id")
        return scope_id, marker

    def seed_memory(self, scope_id, marker):
        payload = self._call(
            "POST",
            self.powercontext_url + f"/v1/scopes/{scope_id}/artifacts",
            json_body={
                "family": "atomic-memory",
                "content": {
                    "kind": "fact",
                    "text": f"AI Vision acceptance marker {marker}",
                },
            },
            headers=self._powercontext_headers(),
            expected={201},
            label="PowerContext memory write",
        )
        if payload.get("family") != "atomic-memory":
            raise AcceptanceError("memory write did not store atomic-memory")
        artifact_id = str(payload.get("artifact_id") or "")
        if not artifact_id:
            raise AcceptanceError("memory write did not return artifact_id")
        return artifact_id

    def prepare_context(self, scope_id, marker):
        payload = self._call(
            "POST",
            self.powercontext_url + "/v1/context/prepare",
            json_body={
                "scope_id": scope_id,
                "query": f"AI Vision acceptance marker {marker}",
                "max_bytes": 8000,
                "assembly": {"sections": [{"family": "memory", "limit": 1}]},
            },
            headers=self._powercontext_headers(),
            expected={200},
            label="PowerContext prepare_context",
        )
        content = payload.get("content")
        if payload.get("status") != "ready":
            raise AcceptanceError(
                "prepare_context did not return ready context; "
                "check the isolated memory, FTS/hybrid recall and data plane"
            )
        if not isinstance(content, str) or marker not in content:
            raise AcceptanceError(
                "prepare_context content did not contain the seeded marker"
            )
        content_bytes = payload.get("content_bytes")
        if type(content_bytes) is not int or content_bytes <= 0:
            raise AcceptanceError("prepare_context did not report positive content_bytes")
        if content_bytes != len(content.encode("utf-8")):
            raise AcceptanceError("prepare_context content_bytes did not match content")
        return payload

    def capture_content(self, scope_id, marker):
        source_id = f"aivision-acceptance-{marker}"
        payload = self._call(
            "POST",
            self.powercontext_url + "/v1/sources/content",
            json_body={
                "scope_id": scope_id,
                "source_id": source_id,
                "content": f"AI Vision acceptance capture {marker}",
            },
            headers=self._powercontext_headers(),
            expected={202},
            label="PowerContext capture_content_source",
        )
        if payload.get("status") != "accepted":
            raise AcceptanceError("capture_content_source was not accepted")
        source = payload.get("source") or {}
        if str(source.get("source_id") or "") != source_id:
            raise AcceptanceError("capture_content_source returned another source_id")
        return payload

    def _memory_url(self, from_time, to_time):
        query = urlencode(
            {
                "fromTimestamp": _iso(from_time),
                "toTimestamp": _iso(to_time),
                "agent_product": AGENT_PRODUCT,
                "agent_uuid": self.agent_uuid,
            }
        )
        return (
            f"{self.ai_vision_url}/api/v2/spaces/{self.space_id}"
            f"/labs/memory/observations?{query}"
        )

    @staticmethod
    def _memory_calls(data):
        calls = []
        for server in data.get("servers") or []:
            if server.get("serverId") != "powercontext":
                continue
            calls.extend(server.get("recentCalls") or [])
        return calls

    def _fresh_memory_calls(
        self,
        data,
        baseline_trace_ids,
        not_before,
        request_started_at,
    ):
        """Select calls that provably belong to this invocation.

        1.5.x has no Scope ID, so a delayed export of an older call can appear
        after the baseline read. A timestamp inside the clock-skew allowance
        but before this invocation is ambiguous: it could be a delayed call
        from an earlier attempt or a current call whose producer clock is slow.
        Return those separately so the caller can report an inconclusive run.
        """
        require_timestamp = self.expected_version.startswith("1.5")
        fresh = []
        ambiguous = []
        for call in self._memory_calls(data):
            if str(call.get("traceId") or "") in baseline_trace_ids:
                continue
            recorded_at = _parse_timestamp(call.get("timestamp"))
            if recorded_at is None:
                if require_timestamp:
                    continue
                fresh.append(call)
                continue
            if not_before is not None and recorded_at < not_before:
                continue
            if (
                require_timestamp
                and request_started_at is not None
                and recorded_at < request_started_at
            ):
                ambiguous.append(call)
                continue
            fresh.append(call)
        return fresh, ambiguous

    def _read_memory_data(self, from_time, to_time, *, label):
        payload = self._call(
            "GET",
            self._memory_url(from_time, to_time),
            headers=self._ai_vision_headers(),
            expected={200},
            label=label,
            unsupported_message=(
                "native memory observation is unavailable on this data plane"
            ),
        )
        return payload.get("data") or {}

    def read_memory_baseline(self, from_time, to_time):
        data = self._read_memory_data(
            from_time,
            to_time,
            label="AI Vision Memory baseline",
        )
        return {
            "traceIds": {
                str(call.get("traceId"))
                for call in self._memory_calls(data)
                if call.get("traceId")
            },
            "overview": data.get("overview") or {},
        }

    def confirm_quiet_before_request(
        self, from_time, to_time, baseline_trace_ids
    ):
        """Require an enforceable quiet window for versions without Scope IDs.

        A delayed export from an earlier retry can only be attributed from its
        timestamp on 1.5.x. Waiting here and confirming that no unseen call
        appeared keeps a previous invocation out of the clock-skew allowance.
        """
        quiet_started_at = self.now()
        self.sleep(QUIET_PERIOD_SECONDS)
        data = self._read_memory_data(
            from_time,
            to_time,
            label="AI Vision Memory quiet-period check",
        )
        unexpected = [
            call
            for call in self._memory_calls(data)
            if str(call.get("traceId") or "") not in baseline_trace_ids
        ]
        if unexpected:
            raise AcceptanceError(
                "cannot attribute new memory calls on PowerContext 1.5.x: "
                "a previously unseen call appeared during the required "
                f"{QUIET_PERIOD_SECONDS:g}-second quiet period. Use a quiet "
                "window or rerun with PowerContext 1.6.0 so Scope ID correlates "
                "the calls"
            )
        return max(
            self.now(),
            quiet_started_at + timedelta(seconds=QUIET_PERIOD_SECONDS),
        )

    def read_memory(
        self,
        from_time,
        to_time,
        baseline_trace_ids,
        not_before,
        request_started_at,
        scope_id,
        baseline_overview,
    ):
        deadline = self.monotonic() + self.timeout
        scope_version = not self.expected_version.startswith("1.5")
        while True:
            data = self._read_memory_data(
                from_time,
                to_time,
                label="AI Vision Memory observation read",
            )
            traces = {}
            candidates = [
                call
                for call in self._memory_calls(data)
                if str(call.get("traceId") or "") not in baseline_trace_ids
            ]
            if scope_version:
                fresh = []
                current_candidates = 0
                unresolved = []
                missing_scope_candidates = 0
                for call in candidates:
                    operation = call.get("toolName")
                    if operation not in OPERATIONS:
                        continue
                    try:
                        trace = self.read_trace(
                            call,
                            scope_id,
                            from_time,
                            to_time,
                            allow_other_scope=True,
                            defer_validation=True,
                        )
                    except AcceptanceError as error:
                        unresolved.append((call, str(error)))
                        continue
                    if trace.get("scopeMismatch") or trace.get("scopeMissing"):
                        if trace.get("scopeMissing"):
                            missing_scope_candidates += 1
                        continue
                    current_candidates += 1
                    if trace.get("unresolved"):
                        unresolved.append((call, trace["unresolved"]))
                        continue
                    fresh.append(call)
                    traces[operation] = trace
                if current_candidates > 2:
                    raise AcceptanceError(
                        "more than two new memory calls matched the current Scope "
                        "for this invocation; run the probe on an isolated Server "
                        "or quiet window"
                    )
            else:
                fresh, ambiguous = self._fresh_memory_calls(
                    data,
                    baseline_trace_ids,
                    not_before,
                    request_started_at,
                )
                if ambiguous:
                    raise AcceptanceError(
                        "cannot attribute new memory calls on PowerContext 1.5.x: "
                        "a call was recorded inside the 2-second clock-skew window "
                        "before this invocation, so a quick retry or delayed export "
                        "cannot be distinguished from this run. Use a quiet window "
                        "or rerun with PowerContext 1.6.0 so Scope ID correlates "
                        "the calls"
                    )
                if len(fresh) > 2:
                    raise AcceptanceError(
                        "more than two new memory calls were recorded for this "
                        "invocation; run the probe on an isolated Server or quiet window"
                    )
            if len(fresh) == 2:
                by_operation = {call.get("toolName"): call for call in fresh}
                prepare = by_operation.get("prepare_context") or {}
                if (
                    set(by_operation) == set(OPERATIONS)
                    and prepare.get("category") == "search"
                    and prepare.get("hits") == 1
                ):
                    break
            if self.monotonic() >= deadline:
                if scope_version:
                    if current_candidates > 2:
                        raise AcceptanceError(
                            "more than two new memory calls matched the current Scope "
                            "for this invocation; run the probe on an isolated Server "
                            "or quiet window"
                        )
                    if unresolved:
                        candidate, detail = unresolved[-1]
                        raise AcceptanceError(
                            f"Trace evidence for current-Scope "
                            f"{candidate.get('toolName') or 'memory call'} did not "
                            f"become complete within the polling budget: {detail}"
                        )
                if len(fresh) == 2:
                    raise AcceptanceError(
                        "two new memory calls arrived but search evidence is "
                        "incomplete; check the Server memory.search stage attributes"
                    )
                if not fresh:
                    if scope_version and candidates:
                        if missing_scope_candidates:
                            raise AcceptanceError(
                                "no new memory calls matched the current Scope; "
                                "current-era traces did not report a Scope. Check "
                                "that the Server exports this invocation with "
                                "powercontext.scope.id"
                            )
                        raise AcceptanceError(
                            "no new memory calls matched the current Scope; "
                            "previous-Scope calls do not count. Check that the "
                            "probe used the dedicated Agent credential and that "
                            "the Server exported this invocation's spans"
                        )
                    raise AcceptanceError(
                        "no new memory calls were recorded for this invocation; "
                        "previous calls in the overlapping window do not count. "
                        "Check that Server tracing is enabled, spans are exported, "
                        "and the probe used the dedicated Agent credential"
                    )
                raise AcceptanceError(
                    f"only {len(fresh)} of 2 new memory calls were recorded; check sampling, "
                    "export and concurrent traffic on this Agent"
                )
            self.sleep(self.poll_interval)

        evidence = data.get("evidence") or {}
        overview = data.get("overview") or {}
        all_calls = self._memory_calls(data)
        servers = data.get("servers") or []
        if (
            evidence.get("source") != "recorded_memory_spans"
            or evidence.get("complete") is not True
            or evidence.get("agentProduct") != AGENT_PRODUCT
            or evidence.get("agentUuid") != self.agent_uuid
        ):
            raise AcceptanceError("Memory API evidence did not identify this Agent")
        if len(servers) != 1 or servers[0].get("serverId") != "powercontext":
            raise AcceptanceError(
                "Memory API window contains another memory server; use an isolated identity"
            )
        if servers[0].get("stats", {}).get("durationSamples", 0) < 2:
            raise AcceptanceError("Memory API did not report both call durations")

        by_operation = {call["toolName"]: call for call in fresh}
        prepare = by_operation["prepare_context"]
        capture = by_operation["capture_content_source"]
        for call in (prepare, capture):
            duration = call.get("durationMs")
            if (
                type(duration) not in (int, float)
                or not math.isfinite(duration)
                or duration <= 0
            ):
                raise AcceptanceError("Memory API returned an invalid duration")
            if call.get("status") != "ok":
                raise AcceptanceError("Memory API did not report both calls as ok")
            if not call.get("traceId") or not call.get("spanId"):
                raise AcceptanceError("Memory API did not return trace/span identity")
        if prepare.get("category") != "search" or prepare.get("hits") != 1:
            raise AcceptanceError("prepare_context did not report one search hit")
        if capture.get("category") == "search" or capture.get("hits") is not None:
            raise AcceptanceError("capture_content_source entered the search metrics")
        if prepare.get("traceId") == capture.get("traceId"):
            raise AcceptanceError("prepare and capture shared one trace")

        limits = data.get("limits") or {}
        recent_limit = limits.get("recentCalls")
        rows_are_complete = not (
            type(recent_limit) is int
            and recent_limit > 0
            and len(all_calls) >= recent_limit
        )
        row_totals = {
            "calls": len(all_calls),
            "searchCalls": sum(
                call.get("category") == "search" for call in all_calls
            ),
            "totalHits": sum(
                call.get("hits") or 0
                for call in all_calls
                if type(call.get("hits")) is int
            ),
            "errors": sum(call.get("status") == "error" for call in all_calls),
            "unknownStatusCalls": sum(
                call.get("status") not in {"ok", "error"} for call in all_calls
            ),
        }
        server = servers[0]
        stats = server.get("stats") or {}
        memory_stats = server.get("memoryStats") or {}
        server_totals = {
            "calls": stats.get("calls"),
            "searchCalls": memory_stats.get("searchCalls"),
            "totalHits": memory_stats.get("totalHits"),
            "errors": stats.get("errors"),
            "unknownStatusCalls": stats.get("unknownStatusCalls"),
        }
        for field, expected_value in server_totals.items():
            if type(expected_value) is not int or expected_value < 0:
                raise AcceptanceError(
                    f"Memory API server totals.{field} is missing or invalid"
                )
            reported = overview.get(field)
            if reported != expected_value:
                raise AcceptanceError(
                    f"Memory API overview.{field}={reported!r} does not match "
                    f"the server total {expected_value}"
                )
        if rows_are_complete:
            for field, row_value in row_totals.items():
                if row_value != server_totals[field]:
                    raise AcceptanceError(
                        f"Memory API server totals.{field}={server_totals[field]} "
                        f"does not match the {row_value} calls returned in the "
                        "same window"
                    )
        else:
            for field, row_value in row_totals.items():
                if server_totals[field] < row_value:
                    raise AcceptanceError(
                        f"Memory API server totals.{field}={server_totals[field]} "
                        f"is below the {row_value} calls returned in the bounded "
                        "preview"
                    )

        baseline_calls = baseline_overview.get("calls")
        fresh_overview = {
            **overview,
            "baselineCallCount": (
                baseline_calls
                if type(baseline_calls) is int and baseline_calls >= 0
                else None
            ),
            "freshCalls": len(fresh),
            "freshSearchCalls": sum(
                call.get("category") == "search" for call in fresh
            ),
            "freshTotalHits": sum(
                call.get("hits") or 0
                for call in fresh
                if type(call.get("hits")) is int
            ),
            "freshErrors": sum(
                call.get("status") == "error" for call in fresh
            ),
            "freshUnknownStatusCalls": sum(
                call.get("status") not in {"ok", "error"} for call in fresh
            ),
        }
        fresh_overview["reportedDurationMs"] = {
            "prepare_context": prepare["durationMs"],
            "capture_content_source": capture["durationMs"],
        }
        return {"overview": fresh_overview, "calls": by_operation, "traces": traces}

    def _trace_url(self, trace_id, from_time, to_time):
        query = urlencode(
            {
                "fromTimestamp": _iso(from_time),
                "toTimestamp": _iso(to_time),
                "agent_product": AGENT_PRODUCT,
                "agent_uuid": self.agent_uuid,
            }
        )
        return (
            f"{self.ai_vision_url}/api/v1/spaces/{self.space_id}/signoz"
            f"/trace/{trace_id}/detail?{query}"
        )

    @staticmethod
    def _matching(spans, operation, unit):
        return [
            span
            for span in spans
            if _operation(span) == operation
            and _unit(span) == unit
            and _scope_name(span) == "powercontext.server"
        ]

    def read_trace(
        self,
        call,
        scope_id,
        from_time,
        to_time,
        *,
        allow_other_scope=False,
        defer_validation=False,
    ):
        operation = call["toolName"]
        trace_id = call["traceId"]
        payload = self._call(
            "GET",
            self._trace_url(trace_id, from_time, to_time),
            headers=self._ai_vision_headers(),
            expected={200},
            label=f"AI Vision Trace detail for {operation}",
        )
        data = payload.get("data") or {}
        spans = data.get("spans") or []
        if not spans:
            raise AcceptanceError(f"Trace detail for {operation} returned no spans")
        stored_trace_id = str(data.get("traceId") or data.get("trace_id") or "")
        if stored_trace_id != trace_id:
            raise AcceptanceError(f"Trace detail for {operation} returned another trace")

        reported_scope_ids = {_scope_id(span) for span in spans if _scope_id(span)}
        scope_relation = (
            "missing"
            if not reported_scope_ids
            else ("current" if scope_id in reported_scope_ids else "other")
        )
        if allow_other_scope and scope_relation == "other":
            return {
                "traceId": trace_id,
                "spans": spans,
                "scopeMismatch": True,
            }

        try:
            return self._validate_trace(
                call,
                scope_id,
                trace_id,
                spans,
                allow_other_scope=allow_other_scope,
            )
        except AcceptanceError as error:
            if not defer_validation:
                raise
            return {
                "traceId": trace_id,
                "spans": spans,
                "scopeCurrent": scope_relation == "current",
                "scopeMissing": scope_relation == "missing",
                "scopeMismatch": scope_relation == "other",
                "unresolved": str(error),
            }

    def _validate_trace(
        self,
        call,
        scope_id,
        trace_id,
        spans,
        *,
        allow_other_scope,
    ):
        operation = call["toolName"]
        candidates = [
            span
            for span in spans
            if _operation(span) == operation
            and _unit(span) in LAYER_RANK
            and _scope_name(span) == "powercontext.server"
        ]
        if not candidates:
            raise AcceptanceError(f"Trace detail for {operation} lacks native spans")
        canonical = min(candidates, key=lambda span: LAYER_RANK[_unit(span)])
        if _span_id(canonical) != call["spanId"]:
            raise AcceptanceError(
                f"Memory call spanId is not the canonical {operation} span"
            )

        dependency = self._matching(spans, operation, "dependency")
        transport = self._matching(spans, operation, "transport")
        application = self._matching(spans, operation, "application")
        stage_name = "memory.search" if operation == "prepare_context" else "memory.capture"
        stage = self._matching(spans, stage_name, "stage")
        if (
            len(dependency) > 1
            or len(transport) > 1
            or len(application) != 1
            or len(stage) != 1
        ):
            raise AcceptanceError(
                f"Trace detail for {operation} does not contain one "
                "application -> stage chain with at most one dependency "
                "and transport"
            )
        chain = [*dependency, *transport, *application, *stage]
        if _span_id(chain[0]) != _span_id(canonical):
            raise AcceptanceError(
                f"Trace detail for {operation} has an inconsistent canonical span"
            )
        for parent, child in zip(chain, chain[1:]):
            if _parent_id(child) != _span_id(parent):
                raise AcceptanceError(
                    f"Trace detail for {operation} has a broken parent chain"
                )

        for span in chain:
            unit = _unit(span)
            if unit == "dependency":
                continue
            if _scope_name(span) != "powercontext.server":
                raise AcceptanceError(f"Trace detail for {operation} lost its scope")
            if _operation(span) != (operation if unit != "stage" else stage_name):
                raise AcceptanceError(f"Trace detail for {operation} has a wrong operation")
            if _unit(span) != unit:
                raise AcceptanceError(f"Trace detail for {operation} has a wrong unit")
            if _outcome(span) != "success":
                raise AcceptanceError(f"Trace detail for {operation} did not report success")
        reported_scopes = {
            _scope_id(span) for span in (*application, *stage) if _scope_id(span)
        }
        if reported_scopes and reported_scopes != {scope_id}:
            if allow_other_scope:
                return {
                    "traceId": trace_id,
                    "spans": spans,
                    "scopeMismatch": True,
                }
            raise AcceptanceError(f"Trace detail for {operation} has another Scope")
        if not reported_scopes and self.expected_version.startswith("1.6"):
            if allow_other_scope:
                return {
                    "traceId": trace_id,
                    "spans": spans,
                    "scopeMismatch": True,
                    "scopeMissing": True,
                }
            raise AcceptanceError(
                f"Trace detail for {operation} did not report a Scope"
            )
        for span in (*application, *stage):
            reported_scope = _scope_id(span)
            if reported_scope and reported_scope != scope_id:
                raise AcceptanceError(f"Trace detail for {operation} has another Scope")
            if not reported_scope and self.expected_version.startswith("1.6"):
                raise AcceptanceError(
                    f"Trace detail for {operation} did not report a Scope"
                )

        if operation == "prepare_context":
            if _attribute_int(stage[0], "powercontext.memory.search.result_count") != 1:
                raise AcceptanceError("prepare trace did not report one search result")
        elif _attribute_int(stage[0], "powercontext.memory.capture.source_count") != 1:
            raise AcceptanceError("capture trace did not report one source")

        return {
            "traceId": trace_id,
            "spans": spans,
            "canonical": canonical,
            "chain": chain,
            "application": application[0],
            "stage": stage[0],
        }

    def verify_public_trace(self, call, operation, trace):
        if self.skip_public_trace:
            return None
        if not self.space_key:
            raise AcceptanceError(
                "public Trace verification requires a SpaceKey; "
                "pass --skip-public-trace to skip it explicitly"
            )
        trace_id = call["traceId"]
        payload = self._call(
            "GET",
            f"{self.ai_vision_url}/api/public/traces/{trace_id}",
            headers=self._public_headers(),
            expected={200},
            label=f"public Trace read for {operation}",
        )
        if payload.get("id") != trace_id:
            raise AcceptanceError("public Trace read returned another trace")
        observations = payload.get("observations") or []
        by_id = {
            str(item.get("id") or ""): item
            for item in observations
            if isinstance(item, dict)
        }
        canonical = by_id.get(call["spanId"])
        if canonical is None:
            raise AcceptanceError(
                f"public Trace read lacks the canonical {operation} span"
            )
        if operation not in str(canonical.get("name") or ""):
            raise AcceptanceError(
                f"public Trace read has another canonical {operation} span"
            )
        stage_name = "memory.search" if operation == "prepare_context" else "memory.capture"
        application_id = _span_id(trace["application"])
        stage_id = _span_id(trace["stage"])
        stage = by_id.get(stage_id)
        if stage is None or stage_name not in str(stage.get("name") or ""):
            raise AcceptanceError(f"public Trace read lacks the {operation} stage")
        expected_ids = [_span_id(span) for span in trace["chain"]]

        path = []
        seen = set()
        current = stage
        while current is not None:
            observation_id = str(current.get("id") or "")
            if not observation_id or observation_id in seen:
                raise AcceptanceError(
                    f"public Trace read has a broken {operation} parent chain"
                )
            seen.add(observation_id)
            path.append(observation_id)
            if observation_id == call["spanId"]:
                break
            current = by_id.get(str(current.get("parentObservationId") or ""))
        path.reverse()
        if path != expected_ids:
            raise AcceptanceError(
                f"public Trace read has a broken {operation} parent chain"
            )
        return {
            "traceId": trace_id,
            "canonicalSpanId": call["spanId"],
            "applicationSpanId": application_id,
            "stageSpanId": stage_id,
        }

    def run(self):
        ai_vision = self.check_ai_vision()
        server = self.check_server()
        from_time = self.now() - timedelta(seconds=30)
        baseline = self.read_memory_baseline(
            from_time,
            self.now() + timedelta(seconds=30),
        )
        scope_id, marker = self.create_scope()
        artifact_id = self.seed_memory(scope_id, marker)
        if self.memory_index_wait > 0:
            self.sleep(self.memory_index_wait)

        quiet_until = None
        if self.expected_version.startswith("1.5"):
            quiet_until = self.confirm_quiet_before_request(
                from_time,
                self.now() + timedelta(seconds=30),
                baseline["traceIds"],
            )
        request_started_at = self.now()
        if quiet_until is not None and request_started_at < quiet_until:
            request_started_at = quiet_until
        self.prepare_context(scope_id, marker)
        self.capture_content(scope_id, marker)
        to_time = self.now() + timedelta(seconds=30)

        memory = self.read_memory(
            from_time,
            to_time,
            baseline["traceIds"],
            request_started_at - timedelta(seconds=2),
            request_started_at,
            scope_id,
            baseline["overview"],
        )
        traces = memory.get("traces") or {}
        prepare_trace = traces.get("prepare_context") or self.read_trace(
            memory["calls"]["prepare_context"], scope_id, from_time, to_time
        )
        capture_trace = traces.get("capture_content_source") or self.read_trace(
            memory["calls"]["capture_content_source"], scope_id, from_time, to_time
        )

        application_calls = [
            span
            for trace in (prepare_trace, capture_trace)
            for span in trace["spans"]
            if _unit(span) == "application" and _operation(span) in OPERATIONS
        ]
        if len(application_calls) != 2:
            raise AcceptanceError(
                "two traces did not contain exactly two application business spans"
            )

        public = {}
        if not self.skip_public_trace:
            traces = {
                "prepare_context": prepare_trace,
                "capture_content_source": capture_trace,
            }
            for operation in OPERATIONS:
                result = self.verify_public_trace(
                    memory["calls"][operation], operation, traces[operation]
                )
                if result is not None:
                    public[operation] = result

        return {
            "aiVisionVersion": ai_vision,
            "signozVersion": self.signoz_version or "unknown",
            "packageVersion": server["package_version"],
            "scopeId": scope_id,
            "artifactId": artifact_id,
            "memory": memory["overview"],
            "traces": {
                "prepare_context": {
                    "traceId": prepare_trace["traceId"],
                    "spanId": _span_id(prepare_trace["canonical"]),
                },
                "capture_content_source": {
                    "traceId": capture_trace["traceId"],
                    "spanId": _span_id(capture_trace["canonical"]),
                },
            },
            "publicTraceChecked": not self.skip_public_trace,
            "publicTrace": public,
        }


def _env_or_option(options, option, variable):
    return getattr(options, option) or os.environ.get(variable, "")


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Run the real PowerContext Server acceptance probe (default 1.6.0)."
    )
    parser.add_argument("--ai-vision", required=True, help="AI Vision base URL")
    parser.add_argument("--powercontext", required=True, help="PowerContext Server URL")
    parser.add_argument(
        "--space-id",
        required=True,
        help="Space UUID used to represent the whole Server stream",
    )
    parser.add_argument("--agent-uuid", required=True, help="Dedicated Agent UUID")
    parser.add_argument(
        "--session-cookie",
        help="AI Vision session Cookie header (or AIVISION_SESSION_COOKIE)",
    )
    parser.add_argument(
        "--space-key",
        help="Dedicated Agent SpaceKey for public Trace read (or AIVISION_SPACE_KEY)",
    )
    parser.add_argument(
        "--skip-public-trace",
        action="store_true",
        help=(
            "Accept without the public Trace check; the summary records "
            "publicTraceChecked=false"
        ),
    )
    parser.add_argument(
        "--powercontext-token",
        help="PowerContext bearer token (or POWERCONTEXT_SERVER_TOKEN)",
    )
    parser.add_argument(
        "--signoz-version",
        help="SigNoz data-plane version for the receipt (or SIGNOZ_VERSION)",
    )
    parser.add_argument(
        "--expected-version",
        default=DEFAULT_VERSION,
        help="Expected package version; use 1.5.0 for the regression baseline",
    )
    parser.add_argument(
        "--memory-index-wait",
        type=float,
        default=DEFAULT_MEMORY_INDEX_WAIT,
        help="Seconds to wait after the memory write before recall",
    )
    parser.add_argument("--timeout", type=int, default=120)
    parser.add_argument("--poll-interval", type=float, default=2)
    parser.add_argument("--json", action="store_true", help="Print JSON only")
    options = parser.parse_args(argv)
    signoz_version = _env_or_option(options, "signoz_version", "SIGNOZ_VERSION")
    if not signoz_version:
        parser.error(
            "--signoz-version or SIGNOZ_VERSION is required for a reproducible receipt"
        )
    space_key = _env_or_option(options, "space_key", "AIVISION_SPACE_KEY")
    if not space_key and not options.skip_public_trace:
        parser.error(
            "--space-key or AIVISION_SPACE_KEY is required for the public Trace "
            "check; pass --skip-public-trace to skip it explicitly"
        )

    acceptance = PowerContextServerAcceptance(
        HttpTransport(),
        ai_vision_url=options.ai_vision,
        powercontext_url=options.powercontext,
        space_id=options.space_id,
        agent_uuid=options.agent_uuid,
        space_key=space_key,
        session_cookie=_env_or_option(
            options, "session_cookie", "AIVISION_SESSION_COOKIE"
        ),
        powercontext_token=_env_or_option(
            options, "powercontext_token", "POWERCONTEXT_SERVER_TOKEN"
        ),
        signoz_version=signoz_version,
        expected_version=options.expected_version,
        skip_public_trace=options.skip_public_trace,
        memory_index_wait=options.memory_index_wait,
        timeout=options.timeout,
        poll_interval=options.poll_interval,
    )
    try:
        summary = acceptance.run()
    except AcceptanceError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1

    if options.json:
        print(json.dumps(summary, indent=2, sort_keys=True))
    else:
        memory = summary["memory"]
        backend = summary["aiVisionVersion"]["backend"]
        if summary["publicTraceChecked"]:
            print("PowerContext Server acceptance passed")
        else:
            print(
                "PowerContext Server acceptance passed without public Trace "
                "verification"
            )
        print(
            f"  ai-vision: {backend.get('product_version') or 'unknown'} "
            f"({backend.get('source_sha') or 'no-sha'})"
        )
        print(f"  signoz: {summary['signozVersion']}")
        print(f"  version: {summary['packageVersion']}")
        print(f"  scope: {summary['scopeId']}")
        print(
            f"  memory calls: {memory['calls']} "
            f"(fresh {memory.get('freshCalls')})"
        )
        print(
            f"  search: calls={memory['searchCalls']} "
            f"hits={memory['totalHits']} errors={memory['errors']} "
            f"(fresh calls={memory.get('freshSearchCalls')} "
            f"hits={memory.get('freshTotalHits')})"
        )
        print(
            "  public trace: "
            + ("checked" if summary["publicTraceChecked"] else "skipped")
        )
        for operation in OPERATIONS:
            trace = summary["traces"][operation]
            print(f"  {operation}: trace={trace['traceId']} span={trace['spanId']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
