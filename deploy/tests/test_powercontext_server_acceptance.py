"""Offline checks for the real PowerContext Server acceptance probe."""

import io
import json
import os
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
from unittest import mock
from urllib.parse import urlsplit

import powercontext_server_acceptance as probe

SPACE_ID = "space-1"
AGENT_UUID = "agent-1"


def _span(trace_id, span_id, parent, operation, unit, **extra):
    attributes = {
        "aivision.otlp.scope.name": "powercontext.server",
        "powercontext.operation.name": operation,
        "powercontext.operation.unit": unit,
        "powercontext.operation.outcome": "success",
        **extra,
    }
    return {
        "trace_id": trace_id,
        "span_id": span_id,
        "parent_span_id": parent,
        "attributes": attributes,
    }


def _spans(
    trace_id,
    operation,
    stage,
    *,
    include_scope=True,
    include_dependency=False,
    include_transport=True,
    scope_id="scope-1",
    **stage_attributes,
):
    scope = {"powercontext.scope.id": scope_id} if include_scope else {}
    spans = []
    parent = None
    if include_dependency:
        dependency = _span(
            trace_id, f"{operation}-dependency", None, operation, "dependency"
        )
        spans.append(dependency)
        parent = dependency["span_id"]
    if include_transport:
        transport = _span(
            trace_id, f"{operation}-transport", parent, operation, "transport"
        )
        spans.append(transport)
        parent = transport["span_id"]
    application = _span(
        trace_id,
        f"{operation}-application",
        parent,
        operation,
        "application",
        **scope,
    )
    stage_span = _span(
        trace_id,
        f"{operation}-stage",
        application["span_id"],
        stage,
        "stage",
        **{**scope, **stage_attributes},
    )
    return [*spans, application, stage_span]


def _main_argv(*extra):
    return [
        "--ai-vision",
        "https://ai-vision.example",
        "--powercontext",
        "http://powercontext.example",
        "--space-id",
        SPACE_ID,
        "--agent-uuid",
        AGENT_UUID,
        "--signoz-version",
        "signoz-1.6.0",
        *extra,
    ]


def _memory_payload(*, calls=None, overview=None, evidence=None, servers=None):
    if calls is None:
        calls = [
            {
                "toolName": "prepare_context",
                "category": "search",
                "hits": 1,
                "status": "ok",
                "durationMs": 12.345,
                "traceId": "trace-prepare",
                "spanId": "prepare_context-transport",
            },
            {
                "toolName": "capture_content_source",
                "category": None,
                "hits": None,
                "status": "ok",
                "durationMs": 8.5,
                "traceId": "trace-capture",
                "spanId": "capture_content_source-transport",
            },
        ]
    if evidence is None:
        evidence = {
            "source": "recorded_memory_spans",
            "complete": True,
            "agentProduct": probe.AGENT_PRODUCT,
            "agentUuid": AGENT_UUID,
        }
    if overview is None:
        overview = {
            "calls": len(calls),
            "searchCalls": sum(call.get("category") == "search" for call in calls),
            "totalHits": sum(
                call.get("hits") or 0
                for call in calls
                if type(call.get("hits")) is int
            ),
            "errors": sum(call.get("status") == "error" for call in calls),
            "unknownStatusCalls": sum(
                call.get("status") not in {"ok", "error"} for call in calls
            ),
        }
    if servers is None:
        servers = [
            {
                "serverId": "powercontext",
                "stats": {
                    "calls": len(calls),
                    "durationSamples": 2,
                    "errors": sum(call.get("status") == "error" for call in calls),
                    "unknownStatusCalls": sum(
                        call.get("status") not in {"ok", "error"} for call in calls
                    ),
                },
                "memoryStats": {
                    "searchCalls": sum(
                        call.get("category") == "search" for call in calls
                    ),
                    "totalHits": sum(
                        call.get("hits") or 0
                        for call in calls
                        if type(call.get("hits")) is int
                    ),
                },
                "recentCalls": calls,
            }
        ]
    return {
        "data": {
            "evidence": evidence,
            "overview": overview,
            "servers": servers,
        }
    }


def _timestamp_calls(payload, at):
    stamp = at.isoformat().replace("+00:00", "Z")
    for call in payload["data"]["servers"][0]["recentCalls"]:
        call["timestamp"] = stamp
    return payload


class FakeServer:
    def __init__(
        self,
        *,
        version="1.6.0",
        memory_status=200,
        memory_payload=None,
        baseline_memory_status=None,
        baseline_memory_payload=None,
        prepare_status="ready",
        spans=None,
        public_spans=None,
        quiet_memory_payload=None,
        trace_sequences=None,
    ):
        self.version = version
        self.memory_status = memory_status
        self.memory_payload = memory_payload or _memory_payload()
        self.baseline_memory_status = (
            memory_status if baseline_memory_status is None else baseline_memory_status
        )
        if baseline_memory_payload is None:
            baseline_memory_payload = (
                self.memory_payload
                if memory_status != 200
                else _memory_payload(calls=[])
            )
        self.baseline_memory_payload = baseline_memory_payload
        self.memory_reads = 0
        self.prepare_status = prepare_status
        self.quiet_memory_payload = quiet_memory_payload or _memory_payload(calls=[])
        self.trace_sequences = trace_sequences or {}
        self.trace_reads = {}
        self.spans = spans or {
            "trace-prepare": _spans(
                "trace-prepare",
                "prepare_context",
                "memory.search",
                **{"powercontext.memory.search.result_count": 1},
            ),
            "trace-capture": _spans(
                "trace-capture",
                "capture_content_source",
                "memory.capture",
                **{"powercontext.memory.capture.source_count": 1},
            ),
        }
        self.public_spans = public_spans
        self.marker = None
        self.requests = []

    def __call__(self, method, url, *, json_body=None, headers=None):
        path = urlsplit(url).path
        self.requests.append((method, path, headers or {}, json_body))
        if path == "/health/ready":
            return 200, {"status": "ready"}
        if path == "/v1/server-info":
            return 200, {
                "product": "powercontext",
                "package_version": self.version,
            }
        if path == "/v1/scopes" and method == "POST":
            self.marker = json_body["idempotency_key"].removeprefix(
                "aivision-acceptance-"
            )
            return 201, {"scope_id": "scope-1"}
        if path == "/v1/scopes/scope-1/artifacts":
            return 201, {
                "family": "atomic-memory",
                "artifact_id": "artifact-1",
                "revision": 1,
            }
        if path == "/v1/context/prepare":
            content = f"recalled {self.marker}"
            if self.prepare_status != "ready":
                return 200, {
                    "status": self.prepare_status,
                    "content": None,
                    "content_bytes": 0,
                }
            return 200, {
                "status": "ready",
                "content": content,
                "content_bytes": len(content.encode()),
            }
        if path == "/v1/sources/content":
            return 202, {
                "status": "accepted",
                "source": {"source_id": json_body["source_id"]},
            }
        if path == "/api/v1/version":
            return 200, {
                "code": 0,
                "message": "success",
                "data": {
                    "backend": {
                        "schema_version": 1,
                        "component": "aivision-be",
                        "product_version": "0.1.0",
                        "component_version": "0.1.0",
                        "source_sha": "a" * 40,
                        "build_id": "build-1",
                        "built_at": "2026-11-30T00:00:00Z",
                        "target_channel": "stable",
                        "dirty": False,
                    },
                    "observed_at": "2026-11-30T00:00:00Z",
                    "scope": "responding_instance",
                    "expected": {
                        "product_version": "0.1.0",
                        "channel": "stable",
                        "source_sha": "e" * 40,
                        "build_id": "release-1",
                        "components": {},
                    },
                },
            }
        if path.startswith("/api/v2/spaces/space-1/labs/memory/observations"):
            self.memory_reads += 1
            if self.memory_reads == 1:
                return self.baseline_memory_status, self.baseline_memory_payload
            if self.version.startswith("1.5") and self.memory_reads == 2:
                return 200, self.quiet_memory_payload
            return self.memory_status, self.memory_payload
        if path.startswith("/api/v1/spaces/space-1/signoz/trace/"):
            trace_id = path.split("/trace/", 1)[1].removesuffix("/detail")
            sequence = self.trace_sequences.get(trace_id)
            if sequence:
                read_index = self.trace_reads.get(trace_id, 0)
                self.trace_reads[trace_id] = read_index + 1
                spans = sequence[min(read_index, len(sequence) - 1)]
            else:
                spans = self.spans.get(trace_id)
            if spans is None:
                return 404, {"detail": "trace not found"}
            return 200, {
                "code": 0,
                "data": {"traceId": trace_id, "spans": spans},
            }
        if path.startswith("/api/public/traces/"):
            trace_id = path.rsplit("/", 1)[-1]
            source = (
                self.public_spans[trace_id]
                if self.public_spans is not None
                else self.spans[trace_id]
            )
            return 200, {
                "id": trace_id,
                "observations": [
                    {
                        "id": span["span_id"],
                        "parentObservationId": span["parent_span_id"],
                        "name": span["attributes"]["powercontext.operation.name"],
                    }
                    for span in source
                ],
            }
        raise AssertionError(f"unexpected request {method} {path}")


def _run(fake, **overrides):
    values = {
        "ai_vision_url": "https://ai-vision.example",
        "powercontext_url": "http://powercontext.example",
        "space_id": SPACE_ID,
        "agent_uuid": AGENT_UUID,
        "session_cookie": "session=private",
        "space_key": "sk-aiv-private",
        "powercontext_token": "private-token",
        "signoz_version": "signoz-1.6.0",
        "timeout": 0,
        "sleep": lambda _seconds: None,
    }
    values.update(overrides)
    return probe.PowerContextServerAcceptance(fake, **values)


class PowerContextServerAcceptanceTests(unittest.TestCase):
    def test_happy_path_checks_two_calls_and_the_same_trace_chain(self):
        fake = FakeServer()

        summary = _run(fake).run()

        self.assertEqual(summary["packageVersion"], "1.6.0")
        self.assertEqual(
            summary["aiVisionVersion"]["backend"]["build_id"], "build-1"
        )
        self.assertEqual(summary["signozVersion"], "signoz-1.6.0")
        self.assertEqual(summary["scopeId"], "scope-1")
        self.assertEqual(summary["artifactId"], "artifact-1")
        self.assertEqual(summary["memory"]["calls"], 2)
        self.assertEqual(summary["memory"]["searchCalls"], 1)
        self.assertEqual(summary["memory"]["totalHits"], 1)
        self.assertEqual(
            summary["memory"]["reportedDurationMs"],
            {"prepare_context": 12.345, "capture_content_source": 8.5},
        )
        self.assertEqual(
            summary["traces"]["prepare_context"]["spanId"],
            "prepare_context-transport",
        )
        self.assertEqual(
            summary["traces"]["capture_content_source"]["spanId"],
            "capture_content_source-transport",
        )
        self.assertEqual(
            set(summary["publicTrace"]),
            {"prepare_context", "capture_content_source"},
        )
        paths = [path for _method, path, _headers, _body in fake.requests]
        self.assertEqual(paths.count("/v1/context/prepare"), 1)
        self.assertEqual(paths.count("/v1/sources/content"), 1)
        self.assertNotIn("/v1/memory/flush", paths)

    def test_contradictory_overview_totals_are_rejected(self):
        payload = _memory_payload(
            overview={
                "calls": 0,
                "searchCalls": 0,
                "totalHits": 0,
                "errors": 0,
                "unknownStatusCalls": 0,
                "reportedStatusCalls": 0,
            }
        )
        fake = FakeServer(memory_payload=payload)

        with self.assertRaisesRegex(
            probe.AcceptanceError,
            "overview.calls=0 does not match the server total 2",
        ):
            _run(fake).run()

    def test_contradictory_overview_totals_are_rejected_at_the_preview_limit(self):
        previous_calls = []
        for index in range(198):
            prepare = index % 2 == 0
            previous_calls.append(
                {
                    "toolName": (
                        "prepare_context" if prepare else "capture_content_source"
                    ),
                    "category": "search" if prepare else None,
                    "hits": 1 if prepare else None,
                    "status": "ok",
                    "durationMs": 1,
                    "traceId": f"trace-previous-{index}",
                    "spanId": f"previous-{index}",
                }
            )
        calls = [
            *previous_calls,
            *_memory_payload()["data"]["servers"][0]["recentCalls"],
        ]
        payload = _memory_payload(
            calls=calls,
            overview={
                "calls": 999,
                "searchCalls": 500,
                "totalHits": 500,
                "errors": 64,
                "unknownStatusCalls": 0,
            },
        )
        payload["data"]["limits"] = {"recentCalls": 200}
        fake = FakeServer(memory_payload=payload)

        with self.assertRaisesRegex(
            probe.AcceptanceError,
            "overview.calls=999 does not match the server total 200",
        ):
            _run(fake).run()

    def test_capped_preview_rejects_totals_below_the_returned_rows(self):
        previous_calls = []
        for index in range(198):
            prepare = index % 2 == 0
            previous_calls.append(
                {
                    "toolName": (
                        "prepare_context" if prepare else "capture_content_source"
                    ),
                    "category": "search" if prepare else None,
                    "hits": 1 if prepare else None,
                    "status": "ok",
                    "durationMs": 1,
                    "traceId": f"trace-previous-{index}",
                    "spanId": f"previous-{index}",
                }
            )
        calls = [
            *previous_calls,
            *_memory_payload()["data"]["servers"][0]["recentCalls"],
        ]
        payload = _memory_payload(
            calls=calls,
            overview={
                "calls": 2,
                "searchCalls": 1,
                "totalHits": 1,
                "errors": 0,
                "unknownStatusCalls": 0,
            },
            servers=[
                {
                    "serverId": "powercontext",
                    "stats": {
                        "calls": 2,
                        "durationSamples": 2,
                        "errors": 0,
                        "unknownStatusCalls": 0,
                    },
                    "memoryStats": {
                        "searchCalls": 1,
                        "totalHits": 1,
                    },
                    "recentCalls": calls,
                }
            ],
        )
        payload["data"]["limits"] = {"recentCalls": 200}
        fake = FakeServer(memory_payload=payload)

        with self.assertRaisesRegex(
            probe.AcceptanceError,
            "server totals.calls=2 is below the 200 calls returned",
        ):
            _run(fake).run()

    def test_dependency_layer_is_accepted_as_the_canonical_span(self):
        payload = _memory_payload()
        for call in payload["data"]["servers"][0]["recentCalls"]:
            call["spanId"] = f"{call['toolName']}-dependency"
        fake = FakeServer(
            memory_payload=payload,
            spans={
                "trace-prepare": _spans(
                    "trace-prepare",
                    "prepare_context",
                    "memory.search",
                    include_dependency=True,
                    **{"powercontext.memory.search.result_count": 1},
                ),
                "trace-capture": _spans(
                    "trace-capture",
                    "capture_content_source",
                    "memory.capture",
                    include_dependency=True,
                    **{"powercontext.memory.capture.source_count": 1},
                ),
            },
        )

        summary = _run(fake).run()

        self.assertTrue(summary["publicTraceChecked"])
        self.assertEqual(set(summary["publicTrace"]), set(probe.OPERATIONS))
        self.assertEqual(
            summary["publicTrace"]["prepare_context"]["canonicalSpanId"],
            "prepare_context-dependency",
        )

    def test_transport_layer_is_optional_for_detail_and_public_trace(self):
        payload = _memory_payload()
        for call in payload["data"]["servers"][0]["recentCalls"]:
            call["spanId"] = f"{call['toolName']}-application"
        fake = FakeServer(
            memory_payload=payload,
            spans={
                "trace-prepare": _spans(
                    "trace-prepare",
                    "prepare_context",
                    "memory.search",
                    include_transport=False,
                    **{"powercontext.memory.search.result_count": 1},
                ),
                "trace-capture": _spans(
                    "trace-capture",
                    "capture_content_source",
                    "memory.capture",
                    include_transport=False,
                    **{"powercontext.memory.capture.source_count": 1},
                ),
            },
        )

        summary = _run(fake).run()

        self.assertTrue(summary["publicTraceChecked"])
        self.assertEqual(set(summary["publicTrace"]), set(probe.OPERATIONS))
        self.assertEqual(
            summary["publicTrace"]["prepare_context"]["canonicalSpanId"],
            "prepare_context-application",
        )

    def test_transport_can_be_omitted_between_dependency_and_application(self):
        payload = _memory_payload()
        for call in payload["data"]["servers"][0]["recentCalls"]:
            call["spanId"] = f"{call['toolName']}-dependency"
        fake = FakeServer(
            memory_payload=payload,
            spans={
                "trace-prepare": _spans(
                    "trace-prepare",
                    "prepare_context",
                    "memory.search",
                    include_dependency=True,
                    include_transport=False,
                    **{"powercontext.memory.search.result_count": 1},
                ),
                "trace-capture": _spans(
                    "trace-capture",
                    "capture_content_source",
                    "memory.capture",
                    include_dependency=True,
                    include_transport=False,
                    **{"powercontext.memory.capture.source_count": 1},
                ),
            },
        )

        summary = _run(fake).run()

        self.assertEqual(set(summary["publicTrace"]), set(probe.OPERATIONS))
        self.assertEqual(
            summary["publicTrace"]["prepare_context"]["canonicalSpanId"],
            "prepare_context-dependency",
        )

    def test_public_trace_accepts_a_canonical_span_below_an_outer_http_span(self):
        spans = {
            "trace-prepare": _spans(
                "trace-prepare",
                "prepare_context",
                "memory.search",
                include_dependency=True,
                **{"powercontext.memory.search.result_count": 1},
            ),
            "trace-capture": _spans(
                "trace-capture",
                "capture_content_source",
                "memory.capture",
                include_dependency=True,
                **{"powercontext.memory.capture.source_count": 1},
            ),
        }
        for trace_id, trace_spans in spans.items():
            outer = _span(trace_id, f"{trace_id}-outer", None, "", "gateway")
            trace_spans[0]["parent_span_id"] = outer["span_id"]
            trace_spans.insert(0, outer)
        payload = _memory_payload()
        for call in payload["data"]["servers"][0]["recentCalls"]:
            call["spanId"] = f"{call['toolName']}-dependency"

        summary = _run(FakeServer(memory_payload=payload, spans=spans)).run()

        self.assertEqual(set(summary["publicTrace"]), set(probe.OPERATIONS))

    def test_public_trace_must_match_the_dependency_chain_exactly(self):
        detail = _spans(
            "trace-prepare",
            "prepare_context",
            "memory.search",
            include_dependency=True,
            **{"powercontext.memory.search.result_count": 1},
        )
        payload = _memory_payload()
        payload["data"]["servers"][0]["recentCalls"][0]["spanId"] = (
            "prepare_context-dependency"
        )
        fake = FakeServer(
            memory_payload=payload,
            spans={
                "trace-prepare": detail,
                "trace-capture": _spans(
                    "trace-capture",
                    "capture_content_source",
                    "memory.capture",
                    **{"powercontext.memory.capture.source_count": 1},
                ),
            },
            public_spans={
                "trace-prepare": [detail[0], detail[2], detail[3]],
                "trace-capture": _spans(
                    "trace-capture",
                    "capture_content_source",
                    "memory.capture",
                    **{"powercontext.memory.capture.source_count": 1},
                ),
            },
        )

        with self.assertRaisesRegex(
            probe.AcceptanceError, "broken prepare_context parent chain"
        ):
            _run(fake).run()

    def test_1_5_trace_without_scope_id_is_accepted(self):
        now = datetime.now(timezone.utc)
        fake = FakeServer(
            version="1.5.0",
            memory_payload=_timestamp_calls(
                _memory_payload(), now + timedelta(seconds=3)
            ),
            spans={
                "trace-prepare": _spans(
                    "trace-prepare",
                    "prepare_context",
                    "memory.search",
                    include_scope=False,
                    **{"powercontext.memory.search.result_count": 1},
                ),
                "trace-capture": _spans(
                    "trace-capture",
                    "capture_content_source",
                    "memory.capture",
                    include_scope=False,
                    **{"powercontext.memory.capture.source_count": 1},
                ),
            },
        )

        summary = _run(
            fake,
            expected_version="1.5.0",
            now=lambda: now,
        ).run()

        self.assertEqual(summary["packageVersion"], "1.5.0")

    def test_1_5_delayed_previous_calls_do_not_satisfy_a_run(self):
        now = datetime.now(timezone.utc)
        previous = _timestamp_calls(
            _memory_payload(),
            now - timedelta(seconds=20),
        )
        fake = FakeServer(
            version="1.5.0",
            memory_payload=previous,
            spans={
                "trace-prepare": _spans(
                    "trace-prepare",
                    "prepare_context",
                    "memory.search",
                    include_scope=False,
                    **{"powercontext.memory.search.result_count": 1},
                ),
                "trace-capture": _spans(
                    "trace-capture",
                    "capture_content_source",
                    "memory.capture",
                    include_scope=False,
                    **{"powercontext.memory.capture.source_count": 1},
                ),
            },
        )

        with self.assertRaisesRegex(
            probe.AcceptanceError,
            "no new memory calls.*previous calls.*do not count",
        ):
            _run(
                fake,
                expected_version="1.5.0",
                now=lambda: now,
            ).run()

    def test_1_5_quick_retry_inside_clock_tolerance_is_inconclusive(self):
        now = datetime.now(timezone.utc)
        previous = _memory_payload()
        for index, call in enumerate(
            previous["data"]["servers"][0]["recentCalls"]
        ):
            call["timestamp"] = (
                now + timedelta(seconds=1 + index * 0.12)
            ).isoformat().replace("+00:00", "Z")

        fake = FakeServer(
            version="1.5.0",
            memory_payload=previous,
            spans={
                "trace-prepare": _spans(
                    "trace-prepare",
                    "prepare_context",
                    "memory.search",
                    include_scope=False,
                    **{"powercontext.memory.search.result_count": 1},
                ),
                "trace-capture": _spans(
                    "trace-capture",
                    "capture_content_source",
                    "memory.capture",
                    include_scope=False,
                    **{"powercontext.memory.capture.source_count": 1},
                ),
            },
        )

        with self.assertRaisesRegex(
            probe.AcceptanceError,
            "cannot attribute.*clock-skew.*quick retry.*quiet window",
        ):
            _run(
                fake,
                expected_version="1.5.0",
                now=lambda: now,
            ).run()

    def test_1_5_fast_retry_without_index_wait_stays_inconclusive(self):
        now = datetime.now(timezone.utc)
        previous = _memory_payload()
        for index, call in enumerate(
            previous["data"]["servers"][0]["recentCalls"]
        ):
            call["timestamp"] = (
                now + timedelta(seconds=1.5 + index * 0.12)
            ).isoformat().replace("+00:00", "Z")
        fake = FakeServer(version="1.5.0", memory_payload=previous)

        with self.assertRaisesRegex(
            probe.AcceptanceError,
            "cannot attribute.*clock-skew.*quick retry.*quiet window",
        ):
            _run(
                fake,
                expected_version="1.5.0",
                memory_index_wait=0,
                now=lambda: now,
            ).run()

    def test_1_6_selects_the_current_scope_before_the_two_call_limit(self):
        now = datetime.now(timezone.utc)
        current_calls = _memory_payload()["data"]["servers"][0]["recentCalls"]
        payload = _memory_payload(
            calls=[
                {
                    "toolName": "prepare_context",
                    "category": "search",
                    "hits": 1,
                    "status": "ok",
                    "durationMs": 1,
                    "traceId": "trace-old-prepare",
                    "spanId": "prepare_context-transport",
                },
                *current_calls,
            ]
        )
        _timestamp_calls(payload, now - timedelta(seconds=3))
        fake = FakeServer(
            memory_payload=payload,
            spans={
                "trace-prepare": _spans(
                    "trace-prepare",
                    "prepare_context",
                    "memory.search",
                    **{"powercontext.memory.search.result_count": 1},
                ),
                "trace-capture": _spans(
                    "trace-capture",
                    "capture_content_source",
                    "memory.capture",
                    **{"powercontext.memory.capture.source_count": 1},
                ),
                "trace-old-prepare": _spans(
                    "trace-old-prepare",
                    "prepare_context",
                    "memory.search",
                    scope_id="scope-old",
                    **{"powercontext.memory.search.result_count": 1},
                ),
            },
        )

        summary = _run(fake, now=lambda: now).run()

        self.assertEqual(summary["memory"]["calls"], 3)
        self.assertEqual(summary["memory"]["freshCalls"], 2)
        self.assertEqual(
            summary["traces"]["prepare_context"]["traceId"], "trace-prepare"
        )
        self.assertEqual(
            summary["traces"]["capture_content_source"]["traceId"], "trace-capture"
        )

    def test_1_6_ignores_another_scope_before_structural_validation(self):
        now = datetime.now(timezone.utc)
        current_calls = _memory_payload()["data"]["servers"][0]["recentCalls"]
        payload = _memory_payload(
            calls=[
                {
                    "toolName": "prepare_context",
                    "category": "search",
                    "hits": 1,
                    "status": "ok",
                    "durationMs": 1,
                    "traceId": "trace-old-incomplete",
                    "spanId": "prepare_context-transport",
                },
                *current_calls,
            ]
        )
        _timestamp_calls(payload, now - timedelta(seconds=3))
        old_spans = [
            span
            for span in _spans(
                "trace-old-incomplete",
                "prepare_context",
                "memory.search",
                scope_id="scope-old",
                **{"powercontext.memory.search.result_count": 1},
            )
            if span["attributes"]["powercontext.operation.unit"] != "stage"
        ]
        fake = FakeServer(
            memory_payload=payload,
            spans={
                "trace-prepare": _spans(
                    "trace-prepare",
                    "prepare_context",
                    "memory.search",
                    **{"powercontext.memory.search.result_count": 1},
                ),
                "trace-capture": _spans(
                    "trace-capture",
                    "capture_content_source",
                    "memory.capture",
                    **{"powercontext.memory.capture.source_count": 1},
                ),
                "trace-old-incomplete": old_spans,
            },
        )

        summary = _run(fake, now=lambda: now).run()

        self.assertEqual(summary["memory"]["freshCalls"], 2)
        self.assertEqual(
            summary["traces"]["prepare_context"]["traceId"], "trace-prepare"
        )

    def test_1_6_waits_for_a_current_scope_stage_to_appear(self):
        capture_spans = _spans(
            "trace-capture",
            "capture_content_source",
            "memory.capture",
            **{"powercontext.memory.capture.source_count": 1},
        )
        incomplete_capture = [
            span
            for span in capture_spans
            if span["attributes"]["powercontext.operation.unit"] != "stage"
        ]
        elapsed = [0.0]

        def monotonic():
            return elapsed[0]

        def sleep(seconds):
            elapsed[0] += seconds

        fake = FakeServer(
            trace_sequences={
                "trace-capture": [incomplete_capture, capture_spans],
            }
        )

        summary = _run(
            fake,
            timeout=2,
            monotonic=monotonic,
            sleep=sleep,
        ).run()

        self.assertEqual(summary["memory"]["freshCalls"], 2)
        self.assertEqual(
            summary["traces"]["capture_content_source"]["traceId"],
            "trace-capture",
        )

    def test_1_6_current_pair_survives_an_uncorrelated_missing_scope_trace(self):
        current_calls = _memory_payload()["data"]["servers"][0]["recentCalls"]
        payload = _memory_payload(
            calls=[
                {
                    "toolName": "prepare_context",
                    "category": "search",
                    "hits": 1,
                    "status": "ok",
                    "durationMs": 1,
                    "traceId": "trace-pre-upgrade",
                    "spanId": "prepare_context-transport",
                },
                *current_calls,
            ]
        )
        fake = FakeServer(
            memory_payload=payload,
            spans={
                "trace-prepare": _spans(
                    "trace-prepare",
                    "prepare_context",
                    "memory.search",
                    **{"powercontext.memory.search.result_count": 1},
                ),
                "trace-capture": _spans(
                    "trace-capture",
                    "capture_content_source",
                    "memory.capture",
                    **{"powercontext.memory.capture.source_count": 1},
                ),
                "trace-pre-upgrade": _spans(
                    "trace-pre-upgrade",
                    "prepare_context",
                    "memory.search",
                    include_scope=False,
                    **{"powercontext.memory.search.result_count": 1},
                ),
            },
        )

        summary = _run(fake).run()

        self.assertEqual(summary["memory"]["freshCalls"], 2)
        self.assertEqual(
            summary["traces"]["prepare_context"]["traceId"], "trace-prepare"
        )

    def test_1_6_trace_without_scope_id_is_rejected(self):
        fake = FakeServer(
            spans={
                "trace-prepare": _spans(
                    "trace-prepare",
                    "prepare_context",
                    "memory.search",
                    include_scope=False,
                    **{"powercontext.memory.search.result_count": 1},
                ),
                "trace-capture": _spans(
                    "trace-capture",
                    "capture_content_source",
                    "memory.capture",
                    include_scope=False,
                    **{"powercontext.memory.capture.source_count": 1},
                ),
            },
        )

        with self.assertRaisesRegex(probe.AcceptanceError, "did not report a Scope"):
            _run(fake).run()

    def test_waits_for_memory_indexing_after_seed(self):
        sleeps = []

        _run(FakeServer(), sleep=sleeps.append).run()

        self.assertEqual(sleeps, [probe.DEFAULT_MEMORY_INDEX_WAIT])

    def test_memory_and_trace_reads_use_the_session_and_public_read_uses_basic(self):
        fake = FakeServer()

        _run(fake).run()

        for _method, path, headers, _body in fake.requests:
            if path.startswith(("/api/v2/spaces/", "/api/v1/spaces/")):
                self.assertEqual(headers.get("Cookie"), "session=private")
            if path.startswith("/api/public/traces/"):
                self.assertTrue(headers["Authorization"].startswith("Basic "))

    def test_unsupported_data_plane_is_not_reported_as_an_empty_window(self):
        fake = FakeServer(
            memory_status=400,
            memory_payload={"code": 3011, "message": "not configured"},
        )

        with self.assertRaisesRegex(
            probe.AcceptanceError, "data plane.*3011"
        ):
            _run(fake).run()
        self.assertFalse(
            any(
                path.startswith("/api/v1/spaces/")
                for _method, path, _headers, _body in fake.requests
            )
        )

    def test_more_than_two_calls_fails_instead_of_waiting(self):
        calls = _memory_payload()["data"]["servers"][0]["recentCalls"]
        payload = _memory_payload(
            calls=[
                *calls,
                {
                    "toolName": "prepare_context",
                    "category": "search",
                    "hits": 1,
                    "status": "ok",
                    "durationMs": 1,
                    "traceId": "trace-extra",
                    "spanId": "prepare_context-transport",
                },
            ],
        )
        fake = FakeServer(
            memory_payload=payload,
            spans={
                "trace-prepare": _spans(
                    "trace-prepare",
                    "prepare_context",
                    "memory.search",
                    **{"powercontext.memory.search.result_count": 1},
                ),
                "trace-capture": _spans(
                    "trace-capture",
                    "capture_content_source",
                    "memory.capture",
                    **{"powercontext.memory.capture.source_count": 1},
                ),
                "trace-extra": _spans(
                    "trace-extra",
                    "prepare_context",
                    "memory.search",
                    **{"powercontext.memory.search.result_count": 1},
                ),
            },
        )

        with self.assertRaisesRegex(
            probe.AcceptanceError, "more than two.*isolated"
        ):
            _run(fake).run()

    def test_version_mismatch_fails_before_creating_a_scope(self):
        fake = FakeServer(version="1.5.1")

        with self.assertRaisesRegex(probe.AcceptanceError, "1.5.1.*1.6.0"):
            _run(fake).run()
        self.assertFalse(
            any(
                method == "POST" and path == "/v1/scopes"
                for method, path, _headers, _body in fake.requests
            )
        )

    def test_empty_prepare_is_not_accepted_as_success(self):
        fake = FakeServer(prepare_status="empty")

        with self.assertRaisesRegex(probe.AcceptanceError, "ready context"):
            _run(fake).run()
        self.assertFalse(
            any(
                path == "/v1/sources/content"
                for _method, path, _headers, _body in fake.requests
            )
        )

    def test_two_calls_without_search_evidence_fail_with_a_specific_error(self):
        payload = _memory_payload()
        payload["data"]["servers"][0]["recentCalls"][0].update(
            category=None,
            hits=None,
        )
        fake = FakeServer(memory_payload=payload)

        with self.assertRaisesRegex(
            probe.AcceptanceError, "two new memory calls.*search evidence"
        ):
            _run(fake).run()

    def test_zero_calls_reports_tracing_and_export_hint(self):
        payload = _memory_payload(calls=[])
        fake = FakeServer(memory_payload=payload)

        with self.assertRaisesRegex(
            probe.AcceptanceError, "no new memory calls.*previous calls.*tracing"
        ):
            _run(fake).run()

    def test_one_call_reports_sampling_and_export_hint(self):
        calls = _memory_payload()["data"]["servers"][0]["recentCalls"][:1]
        payload = _memory_payload(calls=calls)
        fake = FakeServer(memory_payload=payload)

        with self.assertRaisesRegex(
            probe.AcceptanceError, "only 1 of 2 new.*sampling"
        ):
            _run(fake).run()

    def test_overlapping_previous_calls_do_not_satisfy_a_run_without_fresh_export(
        self,
    ):
        previous = _memory_payload(
            calls=[
                {
                    "toolName": "prepare_context",
                    "category": "search",
                    "hits": 1,
                    "status": "ok",
                    "durationMs": 12.345,
                    "traceId": "trace-old-prepare",
                    "spanId": "old-prepare",
                },
                {
                    "toolName": "capture_content_source",
                    "category": None,
                    "hits": None,
                    "status": "ok",
                    "durationMs": 8.5,
                    "traceId": "trace-old-capture",
                    "spanId": "old-capture",
                },
            ],
            overview={
                "calls": 2,
                "searchCalls": 1,
                "totalHits": 1,
                "errors": 0,
                "unknownStatusCalls": 0,
            },
        )
        fake = FakeServer(
            baseline_memory_payload=previous,
            memory_payload=previous,
        )

        with self.assertRaisesRegex(
            probe.AcceptanceError,
            "no new memory calls.*previous calls.*do not count",
        ):
            _run(fake).run()

    def test_overlapping_previous_calls_are_ignored_when_two_fresh_calls_arrive(
        self,
    ):
        previous = _memory_payload(
            calls=[
                {
                    "toolName": "prepare_context",
                    "category": "search",
                    "hits": 1,
                    "status": "ok",
                    "durationMs": 12.345,
                    "traceId": "trace-old-prepare",
                    "spanId": "old-prepare",
                },
                {
                    "toolName": "capture_content_source",
                    "category": None,
                    "hits": None,
                    "status": "ok",
                    "durationMs": 8.5,
                    "traceId": "trace-old-capture",
                    "spanId": "old-capture",
                },
            ],
            overview={
                "calls": 2,
                "searchCalls": 1,
                "totalHits": 1,
                "errors": 0,
                "unknownStatusCalls": 0,
            },
        )
        current_calls = _memory_payload()["data"]["servers"][0]["recentCalls"]
        current = _memory_payload(
            calls=[
                *previous["data"]["servers"][0]["recentCalls"],
                *current_calls,
            ]
        )
        fake = FakeServer(
            baseline_memory_payload=previous,
            memory_payload=current,
        )

        summary = _run(fake).run()

        self.assertEqual(summary["memory"]["calls"], 4)
        self.assertEqual(summary["memory"]["freshCalls"], 2)
        self.assertEqual(summary["memory"]["baselineCallCount"], 2)

    def test_memory_span_must_match_the_canonical_trace_span(self):
        payload = _memory_payload()
        payload["data"]["servers"][0]["recentCalls"][0]["spanId"] = "wrong-span"
        fake = FakeServer(memory_payload=payload)

        with self.assertRaisesRegex(probe.AcceptanceError, "canonical"):
            _run(fake).run()

    def test_capture_must_not_enter_search_metrics(self):
        payload = _memory_payload()
        capture = payload["data"]["servers"][0]["recentCalls"][1]
        capture["category"] = "search"
        capture["hits"] = 0
        fake = FakeServer(memory_payload=payload)

        with self.assertRaisesRegex(
            probe.AcceptanceError, "entered the search metrics"
        ):
            _run(fake).run()

    def test_public_trace_must_contain_the_same_canonical_span(self):
        fake = FakeServer(
            public_spans={
                "trace-prepare": _spans(
                    "trace-prepare",
                    "prepare_context",
                    "memory.search",
                    **{"powercontext.memory.search.result_count": 1},
                )[1:],
                "trace-capture": _spans(
                    "trace-capture",
                    "capture_content_source",
                    "memory.capture",
                    **{"powercontext.memory.capture.source_count": 1},
                ),
            }
        )

        with self.assertRaisesRegex(probe.AcceptanceError, "canonical"):
            _run(fake).run()

    def test_missing_space_key_fails_instead_of_skipping_public_trace(self):
        fake = FakeServer()

        with self.assertRaisesRegex(probe.AcceptanceError, "requires a SpaceKey"):
            _run(fake, space_key="").run()
        self.assertFalse(
            any(
                path.startswith("/api/public/")
                for _method, path, _headers, _body in fake.requests
            )
        )

    def test_explicit_skip_records_unchecked_public_trace(self):
        fake = FakeServer()

        summary = _run(fake, space_key="", skip_public_trace=True).run()

        self.assertFalse(summary["publicTraceChecked"])
        self.assertEqual(summary["publicTrace"], {})
        self.assertFalse(
            any(
                path.startswith("/api/public/")
                for _method, path, _headers, _body in fake.requests
            )
        )

    def test_errors_do_not_disclose_credentials_or_memory_content(self):
        fake = FakeServer(
            memory_status=400,
            memory_payload={"code": 3011, "message": "not configured"},
        )

        with self.assertRaises(probe.AcceptanceError) as error:
            _run(fake).run()

        message = str(error.exception)
        self.assertNotIn("private-token", message)
        self.assertNotIn("session=private", message)
        self.assertNotIn("sk-aiv-private", message)
        self.assertNotIn(fake.marker or "marker", message)

    def test_main_requires_a_space_key_unless_public_trace_is_skipped(self):
        with (
            mock.patch.dict(os.environ, {}, clear=True),
            self.assertRaises(SystemExit) as error,
        ):
            probe.main(_main_argv())

        self.assertEqual(error.exception.code, 2)

    def test_main_reports_an_explicit_public_trace_skip_as_incomplete(self):
        fake = FakeServer()
        stdout = io.StringIO()

        with (
            mock.patch.dict(os.environ, {}, clear=True),
            mock.patch.object(probe, "HttpTransport", lambda: fake),
            redirect_stdout(stdout),
        ):
            code = probe.main(_main_argv("--skip-public-trace"))

        self.assertEqual(code, 0)
        self.assertIn(
            "acceptance passed without public Trace verification",
            stdout.getvalue(),
        )
        self.assertIn("public trace: skipped", stdout.getvalue())
        self.assertNotIn(
            "PowerContext Server acceptance passed\n", stdout.getvalue()
        )

    def test_main_json_records_whether_public_trace_was_checked(self):
        fake = FakeServer()
        stdout = io.StringIO()

        with (
            mock.patch.dict(os.environ, {}, clear=True),
            mock.patch.object(probe, "HttpTransport", lambda: fake),
            redirect_stdout(stdout),
        ):
            code = probe.main(_main_argv("--skip-public-trace", "--json"))

        self.assertEqual(code, 0)
        summary = json.loads(stdout.getvalue())
        self.assertFalse(summary["publicTraceChecked"])
        self.assertEqual(summary["publicTrace"], {})


if __name__ == "__main__":
    unittest.main()
