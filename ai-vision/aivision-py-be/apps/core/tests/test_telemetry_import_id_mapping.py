"""Tests for RFC 0005 canonical origin normalization and deterministic ID mapping."""

from __future__ import annotations

import hashlib

from django.test import SimpleTestCase

from apps.core.telemetry_import.contracts import (
    SOURCE_ADDRESS_BLOCKED,
    IdCollisionError,
    SourceConnectionError,
    SourceNamespace,
)
from apps.core.telemetry_import.id_mapping import (
    ID_SCHEME_V1,
    TelemetryIdMapper,
    canonicalize_source_origin,
    encode_length_prefixed,
)


def _ns(
    *,
    source_type: str = "langfuse",
    origin: str = "https://langfuse.example.com",
    project_id: str = "proj-a",
    agent_uuid: str = "agent-1",
) -> SourceNamespace:
    return SourceNamespace(
        source_type=source_type,
        canonical_source_origin=canonicalize_source_origin(origin),
        source_project_id=project_id,
        target_agent_uuid=agent_uuid,
    )


class CanonicalSourceOriginTests(SimpleTestCase):
    def test_normalizes_scheme_host_default_ports_and_strips_path(self) -> None:
        self.assertEqual(
            canonicalize_source_origin("HTTPS://LangFuse.Example.COM:443/project/abc?x=1#frag"),
            "https://langfuse.example.com",
        )
        self.assertEqual(
            canonicalize_source_origin("HTTP://LocalHost:80/api/public/"),
            "http://localhost",
        )
        self.assertEqual(
            canonicalize_source_origin("https://langfuse.internal:8443/sub/path"),
            "https://langfuse.internal:8443",
        )
        self.assertEqual(
            canonicalize_source_origin("http://[::1]:3000/"),
            "http://[::1]:3000",
        )
        self.assertEqual(
            canonicalize_source_origin("https://[2001:db8::1]:443/"),
            "https://[2001:db8::1]",
        )
        self.assertEqual(
            canonicalize_source_origin("https://langfuse.example.com./"),
            "https://langfuse.example.com",
        )

    def test_rejects_malformed_credentials_and_forbidden_chars(self) -> None:
        invalid_urls = [
            "",
            "https://./",
            "ftp://langfuse.example.com",
            "https://user:pass@langfuse.example.com",
            "https://langfuse.example.com/path with space",
            "https://langfuse.example.com\\evil",
            "https://langfuse.example.com\r\nX-Injected: 1",
            "https://",
            "https://langfuse.example.com:99999",
        ]
        for bad in invalid_urls:
            with self.subTest(url=bad):
                with self.assertRaises(SourceConnectionError) as ctx:
                    canonicalize_source_origin(bad)
                self.assertEqual(ctx.exception.code, SOURCE_ADDRESS_BLOCKED)


class TelemetryIdMapperTests(SimpleTestCase):
    def test_handles_otel_hex_zero_uuid_arbitrary_and_uppercase_ids(self) -> None:
        mapper = TelemetryIdMapper(_ns())
        self.assertEqual(mapper.id_scheme, ID_SCHEME_V1)

        source_ids = [
            "0123456789abcdef0123456789abcdef",  # valid 32-hex OTel trace ID
            "00000000000000000000000000000000",  # all-zero hex ID
            "550e8400-e29b-41d4-a716-446655440000",  # UUID
            "arbitrary/trace:id with spaces & 中文",  # arbitrary UTF-8
            "ABCDEF0123456789ABCDEF0123456789",  # uppercase hex
        ]
        mapped_traces = set()
        for sid in source_ids:
            trace_hex = mapper.map_trace_id(sid)
            self.assertEqual(len(trace_hex), 32)
            self.assertEqual(trace_hex, trace_hex.lower())
            self.assertNotEqual(trace_hex, "0" * 32)
            bytes.fromhex(trace_hex)
            mapped_traces.add(trace_hex)

            span_hex = mapper.map_span_id(sid, sid)
            self.assertEqual(len(span_hex), 16)
            self.assertEqual(span_hex, span_hex.lower())
            self.assertNotEqual(span_hex, "0" * 16)
            bytes.fromhex(span_hex)

        # Case-sensitive distinction: uppercase and lowercase hex map distinctly
        self.assertEqual(len(mapped_traces), len(source_ids))
        self.assertNotEqual(
            mapper.map_trace_id("abcdef0123456789abcdef0123456789"),
            mapper.map_trace_id("ABCDEF0123456789ABCDEF0123456789"),
        )

    def test_exact_length_prefixed_sha256_vector(self) -> None:
        ns = _ns(
            source_type="langfuse",
            origin="https://lf.example.test:443/",
            project_id="proj-1",
            agent_uuid="agent-1",
        )
        mapper = TelemetryIdMapper(ns)
        expected_trace = hashlib.sha256(
            encode_length_prefixed(
                (
                    "aivision-telemetry-import:v1:trace",
                    "langfuse",
                    "https://lf.example.test",
                    "proj-1",
                    "agent-1",
                    "trace-xyz",
                )
            )
        ).digest()[:16].hex()
        self.assertEqual(mapper.map_trace_id("trace-xyz"), expected_trace)

        expected_span = hashlib.sha256(
            encode_length_prefixed(
                (
                    "aivision-telemetry-import:v1:span",
                    "langfuse",
                    "https://lf.example.test",
                    "proj-1",
                    "agent-1",
                    "trace-xyz",
                    "obs-1",
                )
            )
        ).digest()[:8].hex()
        self.assertEqual(mapper.map_span_id("trace-xyz", "obs-1"), expected_span)

        expected_session = "imp1-" + hashlib.sha256(
            encode_length_prefixed(
                (
                    "aivision-telemetry-import:v1:session",
                    "langfuse",
                    "https://lf.example.test",
                    "proj-1",
                    "agent-1",
                    "Session 1 ",
                )
            )
        ).hexdigest()
        self.assertEqual(mapper.map_session_id("Session 1 "), expected_session)

    def test_deterministic_nonzero_suffix_loop_on_all_zero_prefix(self) -> None:
        calls: list[bytes] = []

        def fake_digest(data: bytes) -> bytes:
            calls.append(data)
            if len(calls) <= 2:
                return b"\x00" * 32
            return b"\x00" * 7 + b"\x01" + b"\x00" * 24

        mapper = TelemetryIdMapper(_ns(), _digest_fn=fake_digest)
        span_id = mapper.map_span_id("t-1", "o-1")
        self.assertEqual(span_id, "0000000000000001")
        self.assertEqual(len(calls), 3)
        self.assertIn(b":nonzero", calls[1])
        self.assertEqual(calls[2].count(b":nonzero"), 2)

        # Deterministic: replaying with identical digest sequence yields identical ID
        calls.clear()
        self.assertEqual(mapper.map_span_id("t-1", "o-1"), "0000000000000001")

    def test_in_trace_span_collision_raises_id_collision_error(self) -> None:
        # Force all distinct inputs to the same non-zero 8-byte prefix
        mapper = TelemetryIdMapper(_ns(), _digest_fn=lambda _data: b"\xaa" * 32)
        with self.assertRaises(IdCollisionError) as ctx:
            mapper.map_span_ids("trace-1", ["obs-a", "obs-b"])
        self.assertEqual(ctx.exception.code, "id_collision")
        self.assertEqual(
            ctx.exception.details["conflicting_observation_ids"], ["obs-a", "obs-b"]
        )

        # Duplicate identical source ID is idempotent, not a collision
        single = mapper.map_span_ids("trace-1", ["obs-a", "obs-a"])
        self.assertEqual(single, {"obs-a": "aaaaaaaaaaaaaaaa"})

    def test_cross_project_agent_origin_and_source_type_isolation_and_replay_stability(
        self,
    ) -> None:
        base_a = TelemetryIdMapper(_ns(project_id="proj-a", agent_uuid="agent-prod"))
        replay_a = TelemetryIdMapper(_ns(project_id="proj-a", agent_uuid="agent-prod"))
        other_project = TelemetryIdMapper(
            _ns(project_id="proj-b", agent_uuid="agent-prod")
        )
        pilot_agent = TelemetryIdMapper(
            _ns(project_id="proj-a", agent_uuid="agent-pilot")
        )
        other_origin = TelemetryIdMapper(
            _ns(
                origin="https://other-cluster.example.com",
                project_id="proj-a",
                agent_uuid="agent-prod",
            )
        )
        other_source_type = TelemetryIdMapper(
            _ns(source_type="langsmith", project_id="proj-a", agent_uuid="agent-prod")
        )

        # (a) Replay into same namespace is identical
        self.assertEqual(
            base_a.map_trace_id("t-1"), replay_a.map_trace_id("t-1")
        )
        self.assertEqual(
            base_a.map_span_id("t-1", "o-1"), replay_a.map_span_id("t-1", "o-1")
        )
        self.assertEqual(
            base_a.map_session_id("session-1"), replay_a.map_session_id("session-1")
        )

        # (b)/(c) Every distinct namespace dimension yields disjoint Trace, Span, and Session IDs
        peers = (other_project, pilot_agent, other_origin, other_source_type)
        for peer in peers:
            self.assertNotEqual(base_a.map_trace_id("t-1"), peer.map_trace_id("t-1"))
            self.assertNotEqual(
                base_a.map_span_id("t-1", "o-1"), peer.map_span_id("t-1", "o-1")
            )
            self.assertNotEqual(
                base_a.map_session_id("session-1"),
                peer.map_session_id("session-1"),
            )

    def test_session_id_preserves_case_whitespace_continuity_and_unsets_empty(self) -> None:
        mapper = TelemetryIdMapper(_ns())
        self.assertIsNone(mapper.map_session_id(None))
        self.assertIsNone(mapper.map_session_id(""))

        # Exact case and whitespace preservation (no stripping or casefolding)
        s_plain = mapper.map_session_id("Session-1")
        s_lower = mapper.map_session_id("session-1")
        s_padded = mapper.map_session_id(" Session-1 ")
        s_space = mapper.map_session_id(" ")

        assert s_plain and s_lower and s_padded and s_space
        self.assertTrue(s_plain.startswith("imp1-"))
        self.assertEqual(len(s_plain), 5 + 64)
        self.assertEqual(len({s_plain, s_lower, s_padded, s_space}), 4)

        # Multi-window continuity: Session ID depends only on namespace + raw sessionId
        second_job_mapper = TelemetryIdMapper(_ns())
        self.assertEqual(
            mapper.map_session_id("Session-1"),
            second_job_mapper.map_session_id("Session-1"),
        )
