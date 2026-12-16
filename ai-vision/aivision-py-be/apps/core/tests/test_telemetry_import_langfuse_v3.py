"""End-to-end tests for RFC 0005 / #309 self-hosted Langfuse v3 extraction & OTLP mapping."""

from __future__ import annotations

import json
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlsplit

from django.test import SimpleTestCase, TestCase, override_settings
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)

from apps.core.models import (
    Agent,
    AgentTypeConfig,
    DataSource,
    ObservationSubjectBinding,
    Space,
    User,
)
from apps.core.telemetry_import.adapters.langfuse_v3 import (
    IMPORT_SCOPE_NAME,
    LangfuseImportAdapter,
)
from apps.core.telemetry_import.contracts import (
    SOURCE_API_GENERATION_UNSUPPORTED,
    SOURCE_CREDENTIALS_INVALID,
    SOURCE_INVALID_CREDENTIALS,
    SOURCE_UNREACHABLE,
    AdapterContext,
    KnownUsage,
    SourceConnectionError,
    SourceFetchError,
    SourceNamespace,
    UnsupportedSourceTypeError,
    VerificationExpectation,
    VerificationLimitExceededError,
)
from apps.core.telemetry_import.expectation import (
    build_verification_expectation_from_detail,
    build_verification_expectation_from_otlp,
    otlp_bytes_to_trace_detail,
)
from apps.core.telemetry_import.fixtures.langfuse_v3_sample import (
    DEFAULT_AGENT_UUID,
    LONG_METADATA_TEXT,
    LONG_TRACE_METADATA_TEXT,
    MEDIA_TOKEN_SAMPLE,
    PRIMARY_WINDOW_FROM,
    PRIMARY_WINDOW_TO,
    SECONDARY_WINDOW_FROM,
    SECONDARY_WINDOW_TO,
    build_expected_manifest,
    build_langfuse_v3_sample_dataset,
    seed_langfuse_v3_instance,
)
from apps.core.telemetry_import.fixtures.langfuse_v3_server import (
    FaultRule,
    LocalLangfuseV3Server,
    ProjectDataset,
)
from apps.core.telemetry_import.id_mapping import (
    TelemetryIdMapper,
    canonicalize_source_origin,
)
from apps.core.telemetry_import.registry import (
    create_source_http_client,
    default_registry,
    get_adapter,
)
from apps.core.trace_query.canonical_sessions import CanonicalSessionWindow
from apps.core.trace_query.semantics.observations import (
    project_native_trace,
    timestamp_ns,
)
from apps.core.trace_query.semantics.sdk_metadata import (
    OTLP_SCOPE_NAME,
    langfuse_metadata_is_json,
)


class _FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0
        self.sleeps: list[float] = []

    def clock(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += max(0.0, seconds)


def _make_context(
    server: LocalLangfuseV3Server,
    *,
    public_key: str,
    secret_key: str,
    source_config: dict[str, Any] | None = None,
    window_from: datetime | None = PRIMARY_WINDOW_FROM,
    window_to: datetime | None = PRIMARY_WINDOW_TO,
    build_version: str = "0.8.0-test",
    clock: _FakeClock | None = None,
    rate_limit_rps: float = 100.0,
) -> AdapterContext:
    fake_clock = clock or _FakeClock()
    http_client = create_source_http_client(
        "langfuse",
        allowed_hosts=["http://127.0.0.1"],
    )
    return AdapterContext(
        source_type="langfuse",
        source_host=server.base_url,
        credentials={
            "host": server.base_url,
            "public_key": public_key,
            "secret_key": secret_key,
        },
        source_config=dict(source_config or {}),
        http_client=http_client,
        rate_limit_rps=rate_limit_rps,
        window_from=window_from,
        window_to=window_to,
        build_version=build_version,
        project_id="space-test-uuid",
        clock=fake_clock.clock,
        sleeper=fake_clock.sleep,
        rng=lambda: 0.5,
    )


def _detail_with_collector_stamps(
    normalized_otlp_bytes: bytes,
    *,
    space_uuid: str = "space-test-uuid",
    agent_uuid: str = DEFAULT_AGENT_UUID,
    agent_product: str = "langfuse-agent",
    job_key_id: str = "langfuse-import:job-001",
    stringify_provenance: bool = False,
) -> dict[str, Any]:
    detail = otlp_bytes_to_trace_detail(normalized_otlp_bytes)
    for idx, span in enumerate(detail["spans"]):
        res = span["resource_attributes"]
        res["aivision.space.id"] = space_uuid
        res["aivision.agent.id"] = agent_uuid
        res["ant.agent.product"] = agent_product
        res["aivision.ingest.key_id"] = job_key_id
        span["source_row_revision"] = f"rev-{idx}"
        if stringify_provenance:
            if "aivision.import.mapping_version" in res:
                res["aivision.import.mapping_version"] = str(
                    res["aivision.import.mapping_version"]
                )
            for key in ("aivision.import.end_time_missing", "aivision.import.end_time_clamped"):
                if key in span["attributes"]:
                    span["attributes"][key] = (
                        "true" if span["attributes"][key] else "false"
                    )
    return detail


class LangfuseV3ExtractionAndMappingTests(SimpleTestCase):
    def setUp(self) -> None:
        self.alpha, self.beta = build_langfuse_v3_sample_dataset()
        self.server = LocalLangfuseV3Server([self.alpha, self.beta]).start()
        self.addCleanup(self.server.stop)
        self.adapter = LangfuseImportAdapter()

    def _mapper(
        self,
        *,
        project_id: str | None = None,
        agent_uuid: str = DEFAULT_AGENT_UUID,
    ) -> TelemetryIdMapper:
        return TelemetryIdMapper(
            SourceNamespace(
                source_type="langfuse",
                canonical_source_origin=canonicalize_source_origin(self.server.base_url),
                source_project_id=project_id or self.alpha.project_id,
                target_agent_uuid=agent_uuid,
            )
        )

    def test_registry_and_sdk_metadata_registration(self) -> None:
        self.assertTrue(default_registry.has("langfuse"))
        self.assertIsInstance(get_adapter("langfuse"), LangfuseImportAdapter)
        self.assertEqual(get_adapter("langfuse").allowed_http_methods, frozenset({"GET"}))
        with self.assertRaises(UnsupportedSourceTypeError) as ctx:
            get_adapter("langsmith")
        self.assertEqual(ctx.exception.code, "unsupported_source_type")

        self.assertIs(
            langfuse_metadata_is_json({OTLP_SCOPE_NAME: IMPORT_SCOPE_NAME}), True
        )
        self.assertIsNone(langfuse_metadata_is_json({OTLP_SCOPE_NAME: "unknown-scope"}))

    def test_connection_probe_success_auth_failure_v4_unsupported_and_scores_versions(
        self,
    ) -> None:
        client = create_source_http_client("langfuse", allowed_hosts=["http://127.0.0.1"])
        creds = {
            "host": self.server.base_url,
            "public_key": self.alpha.public_key,
            "secret_key": self.alpha.secret_key,
        }
        info = self.adapter.test_connection(creds, {}, client)
        self.assertEqual(info.api_generation, "legacy")
        self.assertEqual(info.scores_api_generation, "v2")
        self.assertEqual(len(info.projects), 1)
        self.assertEqual(info.projects[0].id, self.alpha.project_id)
        self.assertGreaterEqual(info.rtt_ms, 0.0)

        # Bad credentials -> source_invalid_credentials (never misclassified!)
        with self.assertRaises(SourceConnectionError) as bad_auth:
            self.adapter.test_connection(
                {**creds, "secret_key": "wrong-secret"}, {}, client
            )
        self.assertEqual(bad_auth.exception.code, SOURCE_INVALID_CREDENTIALS)

        # v4-only server (legacy observations disabled) -> source_api_generation_unsupported
        v4_server = LocalLangfuseV3Server(
            [self.alpha], legacy_observations_enabled=False
        ).start()
        self.addCleanup(v4_server.stop)
        with self.assertRaises(SourceConnectionError) as v4_err:
            self.adapter.test_connection(
                {**creds, "host": v4_server.base_url}, {}, client
            )
        self.assertEqual(v4_err.exception.code, SOURCE_API_GENERATION_UNSUPPORTED)

        # 500 on probe -> source_unreachable (NOT misclassified as unsupported!)
        err_server = LocalLangfuseV3Server(
            [self.alpha],
            faults=[FaultRule(path_prefix="/api/public/observations", status_code=500)],
        ).start()
        self.addCleanup(err_server.stop)
        with self.assertRaises(SourceConnectionError) as unreach:
            self.adapter.test_connection(
                {**creds, "host": err_server.base_url}, {}, client
            )
        self.assertEqual(unreach.exception.code, SOURCE_UNREACHABLE)

        # Scores v1 fallback when v2 scores endpoint returns 404
        v1_scores_srv = LocalLangfuseV3Server(
            [self.alpha], scores_v2_enabled=False, scores_v1_enabled=True
        ).start()
        self.addCleanup(v1_scores_srv.stop)
        v1_info = self.adapter.test_connection(
            {**creds, "host": v1_scores_srv.base_url}, {}, client
        )
        self.assertEqual(v1_info.scores_api_generation, "v1")

        # Scores unavailable -> "none"
        no_scores_srv = LocalLangfuseV3Server(
            [self.alpha], scores_v2_enabled=False, scores_v1_enabled=False
        ).start()
        self.addCleanup(no_scores_srv.stop)
        none_info = self.adapter.test_connection(
            {**creds, "host": no_scores_srv.base_url}, {}, client
        )
        self.assertEqual(none_info.scores_api_generation, "none")

    def test_estimate_window_stratified_slices_and_media_detection(self) -> None:
        ctx = _make_context(
            self.server,
            public_key=self.alpha.public_key,
            secret_key=self.alpha.secret_key,
            rate_limit_rps=5.0,
        )
        estimate = self.adapter.estimate_window(
            ctx, PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO
        )
        self.assertEqual(estimate.sample_slices, 5)
        self.assertGreaterEqual(estimate.estimated_traces, 8)
        self.assertTrue(estimate.media_references_detected)
        self.assertGreater(estimate.estimated_raw_bytes, 0)
        self.assertGreater(estimate.estimated_duration_seconds, 0.0)
        self.assertTrue(estimate.notices)

    def test_paginated_discovery_half_open_boundary_and_dedup(self) -> None:
        # Add a trace at the exact exclusive upper bound PRIMARY_WINDOW_TO: must be excluded!
        boundary_trace = {
            "id": "trace-at-exact-upper-bound",
            "timestamp": PRIMARY_WINDOW_TO.isoformat().replace("+00:00", "Z"),
            "name": "exact-to-bound",
        }
        ds = ProjectDataset(
            project_id=self.alpha.project_id,
            project_name=self.alpha.project_name,
            public_key=self.alpha.public_key,
            secret_key=self.alpha.secret_key,
            traces=[*self.alpha.traces, boundary_trace],
            observations=list(self.alpha.observations),
            scores=list(self.alpha.scores),
        )
        srv = LocalLangfuseV3Server([ds]).start()
        self.addCleanup(srv.stop)

        ctx = _make_context(
            srv,
            public_key=ds.public_key,
            secret_key=ds.secret_key,
            source_config={"initial_page_limit": 2},
        )
        discovered: list[str] = []
        cursor: str | None = None
        pages = 0
        while True:
            page = self.adapter.discover_stage(
                ctx, PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO, cursor=cursor
            )
            discovered.extend(page.source_trace_ids)
            pages += 1
            cursor = page.next_cursor
            if cursor is None:
                break

        self.assertGreaterEqual(pages, 4)
        self.assertEqual(len(discovered), len(set(discovered)))
        self.assertNotIn("trace-at-exact-upper-bound", discovered)
        self.assertNotIn("trace-high-turn-2", discovered)
        self.assertEqual(
            set(discovered),
            {
                "trace-high-turn-1",
                "trace-missing-usage",
                "trace-boundary-crossing",
                "trace-missing-parent",
                "trace-zero-observations",
                "trace-degraded-timing",
                "trace-billing-and-media",
                "trace-iso-alpha",
            },
        )

    def test_end_to_end_extraction_mapping_fidelity_and_byte_identical_replay(
        self,
    ) -> None:
        ctx = _make_context(
            self.server,
            public_key=self.alpha.public_key,
            secret_key=self.alpha.secret_key,
            build_version="0.8.0-frozen",
        )
        mapper = self._mapper()
        window = (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO)

        # 1. Multi-turn high-token turn 1: children-first order, root error + failing tool, NO invented error.type
        turn1 = self.adapter.fetch_and_build_trace(
            ctx, "trace-high-turn-1", window, mapper
        )
        self.assertEqual(turn1.completeness, "complete")
        self.assertEqual(turn1.source_observation_count, 3)
        assert turn1.expectation is not None
        assert turn1.normalized_otlp_bytes is not None
        self.assertEqual(turn1.expectation.known_usage.total, 6200)
        self.assertEqual(turn1.expectation.known_usage.input, 5000)
        self.assertEqual(turn1.expectation.known_usage.output, 1200)
        self.assertEqual(turn1.expectation.usage_coverage.billable_calls, 1)
        self.assertEqual(turn1.expectation.usage_coverage.known_calls, 1)

        # Byte-identical replay with frozen build version
        turn1_replay = self.adapter.fetch_and_build_trace(
            ctx, "trace-high-turn-1", window, mapper
        )
        self.assertEqual(
            turn1.to_export_request_bytes(), turn1_replay.to_export_request_bytes()
        )
        self.assertEqual(turn1.normalized_otlp_bytes, turn1_replay.normalized_otlp_bytes)
        self.assertEqual(turn1.expectation.to_dict(), turn1_replay.expectation.to_dict())

        # Verify parent links survived children-first ordering & error.type NOT invented
        turn1_detail = _detail_with_collector_stamps(turn1.normalized_otlp_bytes)
        projected_t1 = project_native_trace(turn1_detail, project_id="space-test-uuid", prices=[])
        obs_by_src = {
            obs["attributes"]["langfuse.observation.id"]: obs
            for obs in projected_t1["observations"]
        }
        root_id = obs_by_src["obs-high-1-root"]["id"]
        self.assertEqual(obs_by_src["obs-high-1-tool"]["parentObservationId"], root_id)
        self.assertEqual(obs_by_src["obs-high-1-gen"]["parentObservationId"], root_id)
        self.assertEqual(obs_by_src["obs-high-1-root"]["otelStatus"]["code"], 2)
        self.assertEqual(obs_by_src["obs-high-1-tool"]["otelStatus"]["code"], 2)
        for obs in projected_t1["observations"]:
            self.assertNotIn("error.type", obs["attributes"])
            self.assertNotIn("langfuse.internal.as_root", obs["attributes"])
            self.assertNotIn("service.name", obs["resourceAttributes"])

        # 2. Missing-usage trace: usageDetails absent -> stays None
        missing_usage = self.adapter.fetch_and_build_trace(
            ctx, "trace-missing-usage", window, mapper
        )
        assert missing_usage.expectation is not None
        self.assertIsNone(missing_usage.expectation.known_usage.input)
        self.assertIsNone(missing_usage.expectation.known_usage.output)
        self.assertIsNone(missing_usage.expectation.known_usage.total)
        self.assertEqual(missing_usage.expectation.usage_coverage.billable_calls, 1)
        self.assertEqual(missing_usage.expectation.usage_coverage.known_calls, 0)
        self.assertEqual(
            missing_usage.expectation.usage_coverage.unknown_reason, "usage_missing"
        )

        # 3. Boundary-crossing trace: child observation AFTER PRIMARY_WINDOW_TO fetched intact
        boundary = self.adapter.fetch_and_build_trace(
            ctx, "trace-boundary-crossing", window, mapper
        )
        self.assertEqual(boundary.completeness, "complete")
        self.assertEqual(boundary.source_observation_count, 2)
        assert boundary.expectation is not None
        self.assertGreater(
            boundary.expectation.expected_end_ns,
            timestamp_ns(PRIMARY_WINDOW_TO.isoformat()),
        )
        self.assertEqual(boundary.expectation.known_usage.total, 400)

        # 4. Missing-parent trace: dangling parentObservationId mapped deterministically
        orphan = self.adapter.fetch_and_build_trace(
            ctx, "trace-missing-parent", window, mapper
        )
        self.assertEqual(orphan.completeness, "missing_parent")
        assert orphan.normalized_otlp_bytes is not None
        orphan_detail = _detail_with_collector_stamps(orphan.normalized_otlp_bytes)
        expected_missing_parent = mapper.map_span_id(
            "trace-missing-parent", "obs-nonexistent-parent-999"
        )
        self.assertEqual(
            orphan_detail["spans"][0]["parent_span_id"], expected_missing_parent
        )

        # 5. Zero-observation trace: no synthetic root span!
        empty = self.adapter.fetch_and_build_trace(
            ctx, "trace-zero-observations", window, mapper
        )
        self.assertEqual(empty.completeness, "trace_without_observations")
        self.assertEqual(empty.source_observation_count, 0)
        self.assertEqual(empty.resource_spans, ())
        self.assertIsNone(empty.expectation)
        self.assertIsNone(empty.normalized_otlp_bytes)

        # 6. Degraded timing: missing endTime + endTime < startTime clamped
        degraded = self.adapter.fetch_and_build_trace(
            ctx, "trace-degraded-timing", window, mapper
        )
        self.assertEqual(degraded.completeness, "complete")
        self.assertEqual(degraded.anomalies.get("end_time_missing"), 1)
        self.assertEqual(degraded.anomalies.get("end_time_before_start"), 1)
        assert degraded.normalized_otlp_bytes is not None
        deg_detail = _detail_with_collector_stamps(degraded.normalized_otlp_bytes)
        spans_by_src = {
            s["attributes"]["langfuse.observation.id"]: s for s in deg_detail["spans"]
        }
        s_missing = spans_by_src["obs-missing-end"]
        self.assertEqual(s_missing["end_time_unix_nano"], s_missing["start_time_unix_nano"])
        self.assertIs(s_missing["attributes"]["aivision.import.end_time_missing"], True)

        s_inv = spans_by_src["obs-inverted-end"]
        self.assertEqual(s_inv["end_time_unix_nano"], s_inv["start_time_unix_nano"])
        self.assertIs(s_inv["attributes"]["aivision.import.end_time_clamped"], True)

        # 7. Billing metadata promotion + read-side JSON decoding + >200 char + media token + trace I/O placement
        billing = self.adapter.fetch_and_build_trace(
            ctx, "trace-billing-and-media", window, mapper
        )
        self.assertEqual(billing.completeness, "complete")
        self.assertEqual(billing.anomalies.get("trace_io_placement:single_parentless"), 1)
        self.assertEqual(billing.anomalies.get("unresolved_media"), 2)
        assert billing.normalized_otlp_bytes is not None

        billing_detail = _detail_with_collector_stamps(billing.normalized_otlp_bytes)
        billing_proj = project_native_trace(
            billing_detail, project_id="space-test-uuid", prices=[]
        )
        billing_obs = {
            obs["attributes"]["langfuse.observation.id"]: obs
            for obs in billing_proj["observations"]
        }
        gen = billing_obs["obs-billing-gen"]
        # Write-side _normalize_billing_metadata promoted both attributes!
        self.assertEqual(gen["attributes"].get("aivision.billing.mode"), "subscription")
        self.assertEqual(gen["attributes"].get("gen_ai.provider.name"), "anthropic")
        # Read-side JSON metadata decoding recovered exact Python types & >200-char value!
        self.assertEqual(gen["metadata"]["aivisionBillingMode"], "subscription")
        self.assertEqual(gen["metadata"]["longNotes"], LONG_METADATA_TEXT)
        self.assertEqual(gen["metadata"]["nested"], {"flags": [True, False, 42], "ratio": 0.75})
        # Media reference kept intact
        self.assertIn(MEDIA_TOKEN_SAMPLE, json.dumps(gen["input"]))
        self.assertIn(MEDIA_TOKEN_SAMPLE, str(billing_proj["input"]))
        # Trace-level metadata decoded on root
        self.assertEqual(billing_proj["metadata"]["traceNote"], "legacy-v3-trace-meta")
        self.assertEqual(billing_proj["metadata"]["longTraceField"], LONG_TRACE_METADATA_TEXT)

    def test_trace_io_placement_rules_earliest_parentless_and_earliest_observation(
        self,
    ) -> None:
        multi_root_ds = ProjectDataset(
            project_id="proj-roots",
            project_name="Roots",
            public_key="pk-r",
            secret_key="sk-r",
            traces=[
                {
                    "id": "trace-two-roots",
                    "timestamp": "2026-11-10T01:00:00Z",
                    "input": "trace-level-two-roots",
                },
                {
                    "id": "trace-all-parented",
                    "timestamp": "2026-11-10T02:00:00Z",
                    "input": "trace-level-cycle",
                },
            ],
            observations=[
                {
                    "id": "r-late",
                    "traceId": "trace-two-roots",
                    "parentObservationId": None,
                    "type": "SPAN",
                    "name": "late",
                    "startTime": "2026-11-10T01:00:05Z",
                    "endTime": "2026-11-10T01:00:06Z",
                },
                {
                    "id": "r-early",
                    "traceId": "trace-two-roots",
                    "parentObservationId": None,
                    "type": "SPAN",
                    "name": "early",
                    "startTime": "2026-11-10T01:00:01Z",
                    "endTime": "2026-11-10T01:00:02Z",
                },
                {
                    "id": "c-2",
                    "traceId": "trace-all-parented",
                    "parentObservationId": "c-1",
                    "type": "SPAN",
                    "name": "c2",
                    "startTime": "2026-11-10T02:00:05Z",
                    "endTime": "2026-11-10T02:00:06Z",
                },
                {
                    "id": "c-1",
                    "traceId": "trace-all-parented",
                    "parentObservationId": "c-2",
                    "type": "SPAN",
                    "name": "c1",
                    "startTime": "2026-11-10T02:00:01Z",
                    "endTime": "2026-11-10T02:00:02Z",
                },
            ],
        )
        srv = LocalLangfuseV3Server([multi_root_ds]).start()
        self.addCleanup(srv.stop)
        ctx = _make_context(srv, public_key="pk-r", secret_key="sk-r")
        mapper = TelemetryIdMapper(
            SourceNamespace(
                source_type="langfuse",
                canonical_source_origin=canonicalize_source_origin(srv.base_url),
                source_project_id="proj-roots",
                target_agent_uuid=DEFAULT_AGENT_UUID,
            )
        )

        two_roots = self.adapter.fetch_and_build_trace(
            ctx, "trace-two-roots", (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO), mapper
        )
        self.assertEqual(two_roots.anomalies.get("trace_io_placement:earliest_parentless"), 1)
        assert two_roots.normalized_otlp_bytes is not None
        detail_two = otlp_bytes_to_trace_detail(two_roots.normalized_otlp_bytes)
        by_src = {s["attributes"]["langfuse.observation.id"]: s for s in detail_two["spans"]}
        self.assertEqual(by_src["r-early"]["attributes"]["langfuse.trace.input"], "trace-level-two-roots")
        self.assertNotIn("langfuse.trace.input", by_src["r-late"]["attributes"])

        cycle = self.adapter.fetch_and_build_trace(
            ctx, "trace-all-parented", (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO), mapper
        )
        self.assertEqual(cycle.anomalies.get("trace_io_placement:earliest_observation"), 1)
        assert cycle.normalized_otlp_bytes is not None
        detail_cycle = otlp_bytes_to_trace_detail(cycle.normalized_otlp_bytes)
        by_src_c = {s["attributes"]["langfuse.observation.id"]: s for s in detail_cycle["spans"]}
        self.assertEqual(by_src_c["c-1"]["attributes"]["langfuse.trace.input"], "trace-level-cycle")
        self.assertNotIn("langfuse.trace.input", by_src_c["c-2"]["attributes"])

    def test_two_project_session_isolation_live_separation_and_multi_window_continuity(
        self,
    ) -> None:
        ctx_alpha = _make_context(
            self.server,
            public_key=self.alpha.public_key,
            secret_key=self.alpha.secret_key,
        )
        ctx_beta = _make_context(
            self.server,
            public_key=self.beta.public_key,
            secret_key=self.beta.secret_key,
        )
        mapper_alpha = self._mapper(project_id=self.alpha.project_id)
        mapper_beta = self._mapper(project_id=self.beta.project_id)

        built_alpha_iso = self.adapter.fetch_and_build_trace(
            ctx_alpha, "trace-iso-alpha", (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO), mapper_alpha
        )
        built_beta_iso = self.adapter.fetch_and_build_trace(
            ctx_beta, "trace-iso-beta", (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO), mapper_beta
        )
        assert built_alpha_iso.normalized_otlp_bytes and built_beta_iso.normalized_otlp_bytes

        # Live SDK trace with raw `session-1` stays separate from both imported projects
        live_detail = {
            "traceId": "aa" * 16,
            "spans": [
                {
                    "trace_id": "aa" * 16,
                    "span_id": "bb" * 8,
                    "parent_span_id": None,
                    "name": "live-llm",
                    "status_code": 1,
                    "status": {"code": 1, "message": ""},
                    "start_time_unix_nano": timestamp_ns("2026-11-10T15:00:00Z"),
                    "end_time_unix_nano": timestamp_ns("2026-11-10T15:00:02Z"),
                    "attributes": {
                        "langfuse.observation.type": "generation",
                        "gen_ai.conversation.id": "session-1",
                        "gen_ai.request.model": "gpt-4o",
                        "gen_ai.usage.input_tokens": 5000,
                        "gen_ai.usage.output_tokens": 2000,
                        "gen_ai.usage.total_tokens": 7000,
                    },
                    "resource_attributes": {
                        "aivision.space.id": "space-test-uuid",
                        "aivision.agent.id": DEFAULT_AGENT_UUID,
                        "ant.agent.product": "langfuse-agent",
                    },
                }
            ],
        }

        details = [
            _detail_with_collector_stamps(built_alpha_iso.normalized_otlp_bytes),
            _detail_with_collector_stamps(built_beta_iso.normalized_otlp_bytes),
            live_detail,
        ]
        window = CanonicalSessionWindow.from_details(
            details, project_id="space-test-uuid", prices=[]
        )
        all_sessions = window.list({"session_semantics": "canonical-trace-v1"})
        # Three distinct Sessions: Project A imported, Project B imported, and Live raw `session-1`
        self.assertEqual(len(all_sessions["data"]), 3)
        session_ids = {row["session_id"] for row in all_sessions["data"]}
        self.assertIn("session-1", session_ids)
        self.assertIn(built_alpha_iso.mapped_session_id, session_ids)
        self.assertIn(built_beta_iso.mapped_session_id, session_ids)

        # Critical RFC check: Project A (error, 4k) + Project B (ok, 7k) must NOT merge into 11k error session!
        filtered = window.list(
            {
                "session_semantics": "canonical-trace-v1",
                "session_status": "error",
                "min_total_tokens": 10000,
            }
        )
        self.assertEqual(filtered["data"], [])

        # Multi-window high-token session (`sess-high-token-01`: 6,200 + 5,300 = 11,500 tokens, root error)
        turn1 = self.adapter.fetch_and_build_trace(
            ctx_alpha, "trace-high-turn-1", (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO), mapper_alpha
        )
        turn2 = self.adapter.fetch_and_build_trace(
            ctx_alpha, "trace-high-turn-2", (SECONDARY_WINDOW_FROM, SECONDARY_WINDOW_TO), mapper_alpha
        )
        assert turn1.normalized_otlp_bytes and turn2.normalized_otlp_bytes
        self.assertEqual(turn1.mapped_session_id, turn2.mapped_session_id)

        high_window = CanonicalSessionWindow.from_details(
            [
                _detail_with_collector_stamps(turn1.normalized_otlp_bytes),
                _detail_with_collector_stamps(turn2.normalized_otlp_bytes),
            ],
            project_id="space-test-uuid",
            prices=[],
        )
        high_match = high_window.list(
            {
                "session_semantics": "canonical-trace-v1",
                "session_status": "error",
                "min_total_tokens": 10000,
            }
        )
        self.assertEqual(len(high_match["data"]), 1)
        self.assertEqual(high_match["data"][0]["total_tokens"], 11500)
        self.assertEqual(high_match["data"][0]["trace_count"], 2)

    def test_backoff_on_429_503_adaptive_413_halving_and_failed_page_never_complete(
        self,
    ) -> None:
        # 1. 429 with Retry-After + 503 without Retry-After + 413 when limit >= 3
        many_obs = [
            {
                "id": f"obs-paged-{i}",
                "traceId": "trace-paged",
                "parentObservationId": None if i == 0 else "obs-paged-0",
                "type": "SPAN",
                "name": f"step-{i}",
                "startTime": f"2026-11-10T05:00:0{i}.000Z",
                "endTime": f"2026-11-10T05:00:0{i}.500Z",
            }
            for i in range(6)
        ]
        ds = ProjectDataset(
            project_id="proj-faults",
            project_name="Faults",
            public_key="pk-f",
            secret_key="sk-f",
            traces=[{"id": "trace-paged", "timestamp": "2026-11-10T05:00:00Z", "name": "paged"}],
            observations=many_obs,
        )
        faults = [
            FaultRule(
                path_prefix="/api/public/observations",
                status_code=429,
                headers={"Retry-After": "2"},
                remaining=1,
            ),
            FaultRule(
                path_prefix="/api/public/observations",
                status_code=503,
                remaining=1,
            ),
            FaultRule(
                path_prefix="/api/public/observations",
                status_code=413,
                min_limit=3,
            ),
        ]
        srv = LocalLangfuseV3Server([ds], faults=faults).start()
        self.addCleanup(srv.stop)

        fake_clock = _FakeClock()
        ctx = _make_context(
            srv,
            public_key="pk-f",
            secret_key="sk-f",
            source_config={"initial_page_limit": 8},
            clock=fake_clock,
        )
        mapper = TelemetryIdMapper(
            SourceNamespace(
                source_type="langfuse",
                canonical_source_origin=canonicalize_source_origin(srv.base_url),
                source_project_id="proj-faults",
                target_agent_uuid=DEFAULT_AGENT_UUID,
            )
        )
        built = self.adapter.fetch_and_build_trace(
            ctx, "trace-paged", (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO), mapper
        )
        self.assertEqual(built.completeness, "complete")
        self.assertEqual(built.source_observation_count, 6)
        # Retry-After=2 honored, plus exponential backoff for 503
        self.assertIn(2.0, fake_clock.sleeps)
        self.assertGreaterEqual(len(fake_clock.sleeps), 2)

        # 2. Persistent 500 on page 2 of observations MUST raise SourceFetchError, NEVER return complete!
        fail_p2_srv = LocalLangfuseV3Server(
            [ds],
            faults=[
                FaultRule(
                    path_prefix="/api/public/observations",
                    status_code=500,
                    only_page=2,
                )
            ],
        ).start()
        self.addCleanup(fail_p2_srv.stop)
        ctx_fail = _make_context(
            fail_p2_srv,
            public_key="pk-f",
            secret_key="sk-f",
            source_config={"initial_page_limit": 2, "max_retries": 1},
        )
        with self.assertRaises(SourceFetchError) as err:
            self.adapter.fetch_and_build_trace(
                ctx_fail, "trace-paged", (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO), mapper
            )
        self.assertEqual(err.exception.code, "source_failed")

    def test_scores_audit_left_behind_v2_v1_fallback_and_unavailable(self) -> None:
        imported_traces = {"trace-high-turn-1", "trace-billing-and-media"}
        lookup_batches: list[list[str]] = []

        def lookup(trace_ids):
            batch = list(trace_ids)
            lookup_batches.append(batch)
            return {tid for tid in batch if tid in imported_traces}

        # 1. Scores v2
        ctx_v2 = _make_context(
            self.server,
            public_key=self.alpha.public_key,
            secret_key=self.alpha.secret_key,
            source_config={"scores_api_generation": "v2"},
        )
        audit_v2 = self.adapter.audit_left_behind(ctx_v2, lookup)
        self.assertEqual(audit_v2, {"scores_left_behind": 2, "window_bounded": True})
        self.assertEqual(len(lookup_batches), 1)

        # 2. Scores v1 fallback when v2 endpoint returns 404
        v1_srv = LocalLangfuseV3Server(
            [self.alpha], scores_v2_enabled=False, scores_v1_enabled=True
        ).start()
        self.addCleanup(v1_srv.stop)
        ctx_v1 = _make_context(
            v1_srv,
            public_key=self.alpha.public_key,
            secret_key=self.alpha.secret_key,
            source_config={"scores_api_generation": "v2"},
        )
        audit_v1 = self.adapter.audit_left_behind(ctx_v1, lookup)
        self.assertEqual(audit_v1, {"scores_left_behind": 2, "window_bounded": True})

        # 3. Scores unavailable -> None (never fabricate 0!)
        err_srv = LocalLangfuseV3Server(
            [self.alpha],
            faults=[FaultRule(path_prefix="/api/public/v2/scores", status_code=500)],
        ).start()
        self.addCleanup(err_srv.stop)
        ctx_err = _make_context(
            err_srv,
            public_key=self.alpha.public_key,
            secret_key=self.alpha.secret_key,
            source_config={"scores_api_generation": "v2", "max_retries": 0},
        )
        audit_err = self.adapter.audit_left_behind(ctx_err, lookup)
        self.assertEqual(
            audit_err,
            {
                "scores_left_behind": None,
                "window_bounded": True,
                "reason": "scores_count_unavailable",
            },
        )

    def test_verification_expectation_roundtrip_parity_and_budget_limits(self) -> None:
        ctx = _make_context(
            self.server,
            public_key=self.alpha.public_key,
            secret_key=self.alpha.secret_key,
        )
        mapper = self._mapper()
        built = self.adapter.fetch_and_build_trace(
            ctx, "trace-degraded-timing", (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO), mapper
        )
        assert built.expectation is not None and built.normalized_otlp_bytes is not None

        # Write-side expectation matches readback-side expectation even with collector
        # resource stamps, source_row_revision, and stringified provenance attributes!
        readback_detail = _detail_with_collector_stamps(
            built.normalized_otlp_bytes,
            stringify_provenance=True,
        )
        readback_exp = build_verification_expectation_from_detail(
            readback_detail, project_id="space-test-uuid"
        )
        self.assertEqual(built.expectation.to_dict(), readback_exp.to_dict())
        self.assertEqual(built.expectation.payload_digest, readback_exp.payload_digest)

        # Serialization round-trip preserves None vs 0 and NEVER stores raw prompts/outputs
        billing = self.adapter.fetch_and_build_trace(
            ctx, "trace-billing-and-media", (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO), mapper
        )
        assert billing.expectation is not None
        serialized = json.dumps(billing.expectation.to_dict())
        self.assertNotIn("Inspect screenshot", serialized)
        self.assertNotIn(MEDIA_TOKEN_SAMPLE, serialized)
        self.assertNotIn(LONG_METADATA_TEXT, serialized)
        restored = VerificationExpectation.from_dict(json.loads(serialized))
        self.assertEqual(restored.to_dict(), billing.expectation.to_dict())

        # Explicit zero vs None preservation
        zero_usage = KnownUsage(input=0, output=0, total=0, cacheReadInput=None)
        restored_usage = KnownUsage.from_dict(zero_usage.to_dict())
        self.assertEqual(restored_usage.input, 0)
        self.assertIsNone(restored_usage.cacheReadInput)

        # Budget enforcement: max_spans and max_bytes raise verification_limit_exceeded
        with self.assertRaises(VerificationLimitExceededError) as span_lim:
            build_verification_expectation_from_otlp(
                built.normalized_otlp_bytes, project_id="space-test-uuid", max_spans=1
            )
        self.assertEqual(span_lim.exception.code, "verification_limit_exceeded")

        with self.assertRaises(VerificationLimitExceededError) as byte_lim:
            build_verification_expectation_from_otlp(
                built.normalized_otlp_bytes, project_id="space-test-uuid", max_bytes=64
            )
        self.assertEqual(byte_lim.exception.code, "verification_limit_exceeded")

        # Corrupted expectation with missing span digest rejected by from_dict
        corrupted = built.expectation.to_dict()
        corrupted["span_digests"] = {}
        with self.assertRaises(ValueError):
            VerificationExpectation.from_dict(corrupted)

        # Mutating billingMode on readback changes the span digest (proving coverage)
        assert billing.normalized_otlp_bytes is not None
        tampered_billing = _detail_with_collector_stamps(billing.normalized_otlp_bytes)
        for sp in tampered_billing["spans"]:
            if sp["attributes"].get("aivision.billing.mode") == "subscription":
                sp["attributes"]["aivision.billing.mode"] = "pay_as_you_go"
        tampered_exp = build_verification_expectation_from_detail(
            tampered_billing, project_id="space-test-uuid"
        )
        self.assertNotEqual(
            tampered_exp.payload_digest, billing.expectation.payload_digest
        )

    def test_sample_manifest_is_deterministic_and_complete(self) -> None:
        manifest_a = build_expected_manifest()
        manifest_b = build_expected_manifest()
        self.assertEqual(manifest_a, manifest_b)
        self.assertEqual(manifest_a["id_scheme"], 1)
        by_trace = {row["source_trace_id"]: row for row in manifest_a["traces"]}
        self.assertIsNone(by_trace["trace-missing-usage"]["known_total_tokens"])
        self.assertEqual(by_trace["trace-high-turn-1"]["known_total_tokens"], 6200)
        self.assertEqual(by_trace["trace-zero-observations"]["observation_count"], 0)
        by_session = {row["source_session_id"]: row for row in manifest_a["sessions"]}
        self.assertEqual(by_session["sess-high-token-01"]["known_total_tokens"], 11500)


class _ScriptedHttpServer:
    """Minimal real HTTP server for scripted pagination and ingestion responses."""

    def __init__(self, responder: Any) -> None:
        self._responder = responder
        self.requests: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        server_ref = self

        class _Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return

            def _handle(self, method: str) -> None:
                parsed = urlsplit(self.path)
                query = {k: v[0] for k, v in parse_qs(parsed.query).items()}
                length = int(self.headers.get("Content-Length") or "0")
                raw_body = self.rfile.read(length) if length > 0 else b""
                with server_ref._lock:
                    server_ref.requests.append(
                        {"method": method, "path": parsed.path, "query": query}
                    )
                    call_index = len(server_ref.requests)
                status, payload = server_ref._responder(
                    method, parsed.path, query, raw_body, call_index
                )
                body = (
                    payload.encode("utf-8")
                    if isinstance(payload, str)
                    else json.dumps(payload, ensure_ascii=False).encode("utf-8")
                )
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self) -> None:
                self._handle("GET")

            def do_POST(self) -> None:
                self._handle("POST")

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self._thread: threading.Thread | None = None

    @property
    def base_url(self) -> str:
        host, port = self._server.server_address
        return f"http://{host}:{port}"

    def __enter__(self) -> _ScriptedHttpServer:
        self._thread = threading.Thread(
            target=self._server.serve_forever,
            kwargs={"poll_interval": 0.05},
            daemon=True,
        )
        self._thread.start()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self._server.shutdown()
        self._server.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5.0)


def _make_scripted_context(
    base_url: str,
    *,
    source_config: dict[str, Any] | None = None,
    max_verification_spans: int = 2000,
) -> AdapterContext:
    clock = _FakeClock()
    client = create_source_http_client(
        "langfuse",
        allowed_hosts=["http://127.0.0.1"],
    )
    return AdapterContext(
        source_type="langfuse",
        source_host=base_url,
        http_client=client,
        credentials={
            "host": base_url,
            "public_key": "pk-test",
            "secret_key": "sk-test",
        },
        source_config=dict(source_config or {}),
        rate_limit_rps=1000.0,
        project_id="space-test-uuid",
        build_version="0.8.0-test",
        max_verification_spans=max_verification_spans,
        clock=clock.clock,
        sleeper=clock.sleep,
        rng=lambda: 0.5,
    )


def _obs_row(obs_id: str, trace_id: str, start: str = "2026-11-10T01:00:00.000Z") -> dict[str, Any]:
    return {
        "id": obs_id,
        "traceId": trace_id,
        "type": "SPAN",
        "name": f"span-{obs_id}",
        "startTime": start,
        "endTime": "2026-11-10T01:00:01.000Z",
    }


def _trace_row(trace_id: str, ts: str = "2026-11-10T01:00:00.000Z") -> dict[str, Any]:
    return {
        "id": trace_id,
        "timestamp": ts,
        "name": f"trace-{trace_id}",
    }


class LangfusePaginationDigestAndSeedRegressionTests(SimpleTestCase):
    def setUp(self) -> None:
        self.adapter = LangfuseImportAdapter()

    def _mapper(self, base_url: str) -> TelemetryIdMapper:
        ns = SourceNamespace(
            source_type="langfuse",
            canonical_source_origin=canonicalize_source_origin(base_url),
            source_project_id="proj-regress",
            target_agent_uuid=DEFAULT_AGENT_UUID,
        )
        return TelemetryIdMapper(ns)

    def test_incomplete_observation_pagination_missing_total_items_raises(self) -> None:
        """Duplicate rows across pages returning 3 distinct spans when totalItems=4 must fail."""
        pages = {
            1: [_obs_row("a", "tr-dup"), _obs_row("b", "tr-dup")],
            2: [_obs_row("b", "tr-dup"), _obs_row("d", "tr-dup")],
        }

        def responder(method, path, query, raw_body, idx):
            if path == "/api/public/observations":
                page = int(query["page"])
                return 200, {
                    "data": pages.get(page, []),
                    "meta": {"page": page, "limit": 2, "totalItems": 4, "totalPages": 2},
                }
            return 404, {"error": "not found"}

        with _ScriptedHttpServer(responder) as server:
            ctx = _make_scripted_context(
                server.base_url,
                source_config={"initial_page_limit": 2, "max_retries": 2},
            )
            with self.assertRaises(SourceFetchError) as err:
                self.adapter.fetch_and_build_trace(
                    ctx,
                    "tr-dup",
                    (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO),
                    self._mapper(server.base_url),
                    trace_data=_trace_row("tr-dup"),
                )
            self.assertIn("meta.totalItems=4", str(err.exception))
            # Bounded retry: initial pass (2 calls) + 1 zero-progress retry pass (2 calls)
            self.assertLessEqual(len(server.requests), 4)

    def test_empty_first_page_with_nonzero_total_pages_raises_and_never_classifies_empty(self) -> None:
        """Empty page 1 with totalPages=3 must raise SourceFetchError, not trace_without_observations."""

        def responder(method, path, query, raw_body, idx):
            if path == "/api/public/observations":
                return 200, {
                    "data": [],
                    "meta": {"page": 1, "limit": 100, "totalItems": 0, "totalPages": 3},
                }
            return 404, {"error": "not found"}

        with _ScriptedHttpServer(responder) as server:
            ctx = _make_scripted_context(
                server.base_url,
                source_config={"max_retries": 2},
            )
            with self.assertRaises(SourceFetchError):
                self.adapter.fetch_and_build_trace(
                    ctx,
                    "tr-empty-contradict",
                    (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO),
                    self._mapper(server.base_url),
                    trace_data=_trace_row("tr-empty-contradict"),
                )
            self.assertEqual(len(server.requests), 3)

    def test_genuinely_empty_observations_with_total_pages_zero_or_one_still_classifies(self) -> None:
        for total_pages in (0, 1):
            with self.subTest(total_pages=total_pages):
                def responder(method, path, query, raw_body, idx, tp=total_pages):
                    return 200, {
                        "data": [],
                        "meta": {"page": 1, "limit": 100, "totalItems": 0, "totalPages": tp},
                    }

                with _ScriptedHttpServer(responder) as server:
                    ctx = _make_scripted_context(server.base_url)
                    built = self.adapter.fetch_and_build_trace(
                        ctx,
                        "tr-genuinely-empty",
                        (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO),
                        self._mapper(server.base_url),
                        trace_data=_trace_row("tr-genuinely-empty"),
                    )
                    self.assertEqual(built.completeness, "trace_without_observations")
                    self.assertEqual(built.source_observation_count, 0)

    def test_short_non_final_page_advances_without_stalling_in_observations_and_discovery(self) -> None:
        """limit=100 returning 1 row on page 1 with totalPages=2 must advance to page 2."""

        def responder(method, path, query, raw_body, idx):
            page = int(query["page"])
            if path == "/api/public/observations":
                row = _obs_row(f"obs-{page}", "tr-short")
                return 200, {
                    "data": [row],
                    "meta": {"page": page, "limit": 100, "totalItems": 2, "totalPages": 2},
                }
            if path == "/api/public/traces":
                row = _trace_row(f"tr-short-{page}")
                return 200, {
                    "data": [row],
                    "meta": {"page": page, "limit": 100, "totalItems": 2, "totalPages": 2},
                }
            return 404, {"error": "not found"}

        with _ScriptedHttpServer(responder) as server:
            ctx = _make_scripted_context(server.base_url)
            built = self.adapter.fetch_and_build_trace(
                ctx,
                "tr-short",
                (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO),
                self._mapper(server.base_url),
                trace_data=_trace_row("tr-short"),
            )
            self.assertEqual(built.completeness, "complete")
            self.assertEqual(built.source_observation_count, 2)
            obs_pages = [
                int(req["query"]["page"])
                for req in server.requests
                if req["path"] == "/api/public/observations"
            ]
            self.assertEqual(obs_pages, [1, 2])

            page1 = self.adapter.discover_stage(
                ctx, PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO
            )
            self.assertEqual(page1.source_trace_ids, ("tr-short-1",))
            self.assertIsNotNone(page1.next_cursor)
            page2 = self.adapter.discover_stage(
                ctx, PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO, cursor=page1.next_cursor
            )
            self.assertEqual(page2.source_trace_ids, ("tr-short-2",))
            self.assertIsNone(page2.next_cursor)
            disc_pages = [
                int(req["query"]["page"])
                for req in server.requests
                if req["path"] == "/api/public/traces"
            ]
            self.assertEqual(disc_pages, [1, 2])

    def test_discover_stage_empty_intermediate_page_raises_instead_of_truncating(self) -> None:
        def responder(method, path, query, raw_body, idx):
            page = int(query["page"])
            if page == 1:
                return 200, {
                    "data": [_trace_row("tr-p1")],
                    "meta": {"page": 1, "limit": 1, "totalItems": 3, "totalPages": 3},
                }
            return 200, {
                "data": [],
                "meta": {"page": page, "limit": 1, "totalItems": 3, "totalPages": 3},
            }

        with _ScriptedHttpServer(responder) as server:
            ctx = _make_scripted_context(
                server.base_url,
                source_config={"initial_page_limit": 1, "max_retries": 1},
            )
            first = self.adapter.discover_stage(
                ctx, PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO
            )
            self.assertIsNotNone(first.next_cursor)
            with self.assertRaises(SourceFetchError):
                self.adapter.discover_stage(
                    ctx,
                    PRIMARY_WINDOW_FROM,
                    PRIMARY_WINDOW_TO,
                    cursor=first.next_cursor,
                )

    def test_observations_pagination_aborts_early_when_exceeding_max_verification_spans(self) -> None:
        """A 10,000-span trace must abort right after exceeding max_verification_spans, not fetch all 100 pages."""
        total_items = 10_000

        def responder(method, path, query, raw_body, idx):
            page = int(query["page"])
            limit = int(query["limit"])
            start = (page - 1) * limit
            rows = [
                _obs_row(f"obs-{i:05d}", "tr-huge")
                for i in range(start, min(start + limit, total_items))
            ]
            return 200, {
                "data": rows,
                "meta": {
                    "page": page,
                    "limit": limit,
                    "totalItems": total_items,
                    "totalPages": 100,
                },
            }

        with _ScriptedHttpServer(responder) as server:
            ctx = _make_scripted_context(
                server.base_url,
                max_verification_spans=250,
            )
            with self.assertRaises(VerificationLimitExceededError):
                self.adapter.fetch_and_build_trace(
                    ctx,
                    "tr-huge",
                    (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO),
                    self._mapper(server.base_url),
                    trace_data=_trace_row("tr-huge"),
                )
            # 3 pages (300 spans > 250) instead of all 100 pages
            self.assertEqual(len(server.requests), 3)

    def test_digest_detects_non_dict_metadata_and_literal_null_io_presence(self) -> None:
        """Array/scalar metadata changes and missing vs literal 'null' I/O must alter span digests."""
        mapper = self._mapper("https://langfuse.example.internal")

        def build_exp(obs_patch: dict[str, Any], trace_patch: dict[str, Any] | None = None) -> VerificationExpectation:
            trace = _trace_row("tr-digest")
            if trace_patch:
                trace.update(trace_patch)
            obs = _obs_row("obs-1", "tr-digest")
            obs.update(obs_patch)

            def responder(method, path, query, raw_body, idx):
                return 200, {
                    "data": [obs],
                    "meta": {"page": 1, "limit": 100, "totalItems": 1, "totalPages": 1},
                }

            with _ScriptedHttpServer(responder) as server:
                ctx = _make_scripted_context(server.base_url)
                built = self.adapter.fetch_and_build_trace(
                    ctx,
                    "tr-digest",
                    (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO),
                    mapper,
                    trace_data=trace,
                )
                assert built.expectation is not None
                return built.expectation

        # 1. Non-dict observation metadata: reordered array & scalar changes
        exp_arr_ab = build_exp({"metadata": ["a", "b"]})
        exp_arr_ba = build_exp({"metadata": ["b", "a"]})
        exp_scalar_1 = build_exp({"metadata": "scalar-v1"})
        exp_scalar_2 = build_exp({"metadata": "scalar-v2"})
        exp_no_meta = build_exp({})
        self.assertEqual(
            len({
                exp_arr_ab.payload_digest,
                exp_arr_ba.payload_digest,
                exp_scalar_1.payload_digest,
                exp_scalar_2.payload_digest,
                exp_no_meta.payload_digest,
            }),
            5,
        )

        # 2. Non-dict trace metadata: reordered array & scalar changes
        exp_t_ab = build_exp({}, {"metadata": ["x", "y"]})
        exp_t_ba = build_exp({}, {"metadata": ["y", "x"]})
        exp_t_scalar = build_exp({}, {"metadata": "trace-scalar"})
        self.assertEqual(
            len({
                exp_t_ab.payload_digest,
                exp_t_ba.payload_digest,
                exp_t_scalar.payload_digest,
                exp_no_meta.payload_digest,
            }),
            4,
        )

        # 3. Missing observation input/output vs literal "null" vs empty string ""
        exp_missing_io = build_exp({})
        exp_literal_null_in = build_exp({"input": "null"})
        exp_empty_str_in = build_exp({"input": ""})
        exp_literal_null_out = build_exp({"output": "null"})
        self.assertEqual(
            len({
                exp_missing_io.payload_digest,
                exp_literal_null_in.payload_digest,
                exp_empty_str_in.payload_digest,
                exp_literal_null_out.payload_digest,
            }),
            4,
        )

        # 4. Missing trace input vs literal "null"
        exp_trace_null_in = build_exp({}, {"input": "null"})
        self.assertNotEqual(exp_missing_io.payload_digest, exp_trace_null_in.payload_digest)

    def test_empty_signoz_session_id_column_matches_missing_session_expectation(self) -> None:
        """SigNoz readback rows with `session_id=''` must match write-side None session."""
        alpha, _beta = build_langfuse_v3_sample_dataset()
        with LocalLangfuseV3Server([alpha]) as server:
            ctx = _make_context(
                server,
                public_key=alpha.public_key,
                secret_key=alpha.secret_key,
            )
            mapper = self._mapper(server.base_url)
            for trace_id in ("trace-missing-parent", "trace-degraded-timing"):
                with self.subTest(trace_id=trace_id):
                    built = self.adapter.fetch_and_build_trace(
                        ctx,
                        trace_id,
                        (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO),
                        mapper,
                    )
                    assert built.expectation is not None
                    assert built.normalized_otlp_bytes is not None
                    self.assertIsNone(built.expectation.mapped_session_id)

                    detail = otlp_bytes_to_trace_detail(built.normalized_otlp_bytes)
                    for span in detail["spans"]:
                        span["session_id"] = ""

                    readback_exp = build_verification_expectation_from_detail(
                        detail, project_id="space-test-uuid"
                    )
                    self.assertIsNone(readback_exp.mapped_session_id)
                    self.assertEqual(
                        readback_exp.span_digests, built.expectation.span_digests
                    )
                    self.assertEqual(
                        readback_exp.payload_digest, built.expectation.payload_digest
                    )

    def test_seed_langfuse_v3_instance_fails_on_207_errors_and_confirms_successes(self) -> None:
        """HTTP 207 with per-event errors or missing successes must raise, not return success."""

        def make_responder(mode: str):
            def responder(method, path, query, raw_body, idx):
                if path == "/api/public/projects":
                    return 200, {"data": [{"id": "proj-seed-1", "name": "Seed"}]}
                if path == "/api/public/ingestion":
                    payload = json.loads(raw_body.decode("utf-8"))
                    batch = payload["batch"]
                    if mode == "errors":
                        return 207, {
                            "successes": [],
                            "errors": [
                                {
                                    "id": "evt-obs-1",
                                    "status": 400,
                                    "message": "Invalid observation body",
                                }
                            ],
                        }
                    if mode == "missing_success":
                        return 207, {
                            "successes": [
                                {"id": ev["id"], "status": 201}
                                for ev in batch[:-1]
                            ],
                            "errors": [],
                        }
                    return 207, {
                        "successes": [
                            {"id": ev["id"], "status": 201}
                            for ev in batch
                        ],
                        "errors": [],
                    }
                return 404, {"error": "not found"}

            return responder

        with _ScriptedHttpServer(make_responder("errors")) as server:
            with self.assertRaises(RuntimeError) as err:
                seed_langfuse_v3_instance(
                    host=server.base_url,
                    public_key="pk-seed",
                    secret_key="sk-seed",
                )
            self.assertIn("evt-obs-1", str(err.exception))

        with _ScriptedHttpServer(make_responder("missing_success")) as server:
            with self.assertRaises(RuntimeError) as err:
                seed_langfuse_v3_instance(
                    host=server.base_url,
                    public_key="pk-seed",
                    secret_key="sk-seed",
                )
            self.assertIn("omitted", str(err.exception))

        with _ScriptedHttpServer(make_responder("ok")) as server:
            result = seed_langfuse_v3_instance(
                host=server.base_url,
                public_key="pk-seed",
                secret_key="sk-seed",
            )
            self.assertEqual(result["ingestion"]["status"], 207)
            self.assertEqual(result["ingestion"]["error_count"], 0)
            self.assertEqual(
                result["ingestion"]["accepted_events"],
                result["ingestion"]["submitted_events"],
            )
            self.assertGreater(result["ingestion"]["accepted_events"], 0)
            self.assertEqual(
                result["expected_manifest"]["namespace"]["source_project_id"],
                "proj-seed-1",
            )

    def test_discover_stage_detects_missing_traces_and_recovers_or_fails(self) -> None:
        """Discovery reconciles coverage against meta.totalItems for drift, short pages, exclusions, and overlap."""

        def run_discovery(responder, *, initial_limit: int = 2, max_retries: int = 1) -> tuple[list[str], list[dict[str, Any]]]:
            with _ScriptedHttpServer(responder) as server:
                ctx = _make_scripted_context(
                    server.base_url,
                    source_config={
                        "initial_page_limit": initial_limit,
                        "max_retries": max_retries,
                    },
                )
                collected: list[str] = []
                skipped: list[dict[str, Any]] = []
                cursor: str | None = None
                while True:
                    page = self.adapter.discover_stage(
                        ctx, PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO, cursor=cursor
                    )
                    collected.extend(page.source_trace_ids)
                    skipped.extend(dict(r) for r in page.skipped_records)
                    cursor = page.next_cursor
                    if cursor is None:
                        break
                return collected, skipped

        # 1a. Duplicate shift [a,b] then [b,d] with totalItems=4 -> persistent failure raises SourceFetchError
        def drift_persistent(method, path, query, raw_body, idx):
            page = int(query["page"])
            if page == 1:
                return 200, {
                    "data": [_trace_row("tr-a"), _trace_row("tr-b")],
                    "meta": {"page": 1, "limit": 2, "totalItems": 4, "totalPages": 2},
                }
            return 200, {
                "data": [_trace_row("tr-b"), _trace_row("tr-d")],
                "meta": {"page": 2, "limit": 2, "totalItems": 4, "totalPages": 2},
            }

        with self.assertRaises(SourceFetchError):
            run_discovery(drift_persistent, max_retries=1)

        # 1b. Duplicate shift [a,b] [b,d] recovers on bounded retry pass [a,b] [c,d]
        drift_pass = [0]

        def drift_recovers(method, path, query, raw_body, idx):
            page = int(query["page"])
            if page == 1:
                drift_pass[0] += 1
                return 200, {
                    "data": [_trace_row("tr-a"), _trace_row("tr-b")],
                    "meta": {"page": 1, "limit": 2, "totalItems": 4, "totalPages": 2},
                }
            if drift_pass[0] == 1:
                return 200, {
                    "data": [_trace_row("tr-b"), _trace_row("tr-d")],
                    "meta": {"page": 2, "limit": 2, "totalItems": 4, "totalPages": 2},
                }
            return 200, {
                "data": [_trace_row("tr-c"), _trace_row("tr-d")],
                "meta": {"page": 2, "limit": 2, "totalItems": 4, "totalPages": 2},
            }

        recovered_ids, _ = run_discovery(drift_recovers, max_retries=1)
        self.assertEqual(set(recovered_ids), {"tr-a", "tr-b", "tr-c", "tr-d"})
        self.assertEqual(len(recovered_ids), 4)

        # 2a. Short first page [a] then [c,d] with totalItems=4 -> persistent failure raises SourceFetchError
        def short_first_persistent(method, path, query, raw_body, idx):
            page = int(query["page"])
            if page == 1:
                return 200, {
                    "data": [_trace_row("tr-a")],
                    "meta": {"page": 1, "limit": 2, "totalItems": 4, "totalPages": 2},
                }
            return 200, {
                "data": [_trace_row("tr-c"), _trace_row("tr-d")],
                "meta": {"page": 2, "limit": 2, "totalItems": 4, "totalPages": 2},
            }

        with self.assertRaises(SourceFetchError):
            run_discovery(short_first_persistent, max_retries=1)

        # 2b. Short first page [a] [c,d] recovers when retry pass returns [a,b] [c,d]
        short_pass = [0]

        def short_first_recovers(method, path, query, raw_body, idx):
            page = int(query["page"])
            if page == 1:
                short_pass[0] += 1
                rows = (
                    [_trace_row("tr-a")]
                    if short_pass[0] == 1
                    else [_trace_row("tr-a"), _trace_row("tr-b")]
                )
                return 200, {
                    "data": rows,
                    "meta": {"page": 1, "limit": 2, "totalItems": 4, "totalPages": 2},
                }
            return 200, {
                "data": [_trace_row("tr-c"), _trace_row("tr-d")],
                "meta": {"page": 2, "limit": 2, "totalItems": 4, "totalPages": 2},
            }

        recovered_short, _ = run_discovery(short_first_recovers, max_retries=1)
        self.assertEqual(set(recovered_short), {"tr-a", "tr-b", "tr-c", "tr-d"})
        self.assertEqual(len(recovered_short), 4)

        # 3. Control: intentional exclusions (out-of-window + invalid timestamp) + adaptive 413 overlap succeed
        injected_413 = [False]
        dataset = [
            _trace_row("tr-1"),
            _trace_row("tr-out", ts="2026-11-11T00:00:00.000Z"),  # == stage_to (excluded)
            {"id": "tr-bad-ts", "timestamp": "not-a-timestamp"},  # invalid timestamp (excluded)
            _trace_row("tr-2"),
        ]

        def exclusions_and_overlap(method, path, query, raw_body, idx):
            page = int(query["page"])
            limit = int(query["limit"])
            if page == 2 and limit == 3 and not injected_413[0]:
                injected_413[0] = True
                return 413, {"error": "payload too large"}
            start = (page - 1) * limit
            rows = dataset[start : start + limit]
            total_pages = (len(dataset) + limit - 1) // limit
            return 200, {
                "data": rows,
                "meta": {
                    "page": page,
                    "limit": limit,
                    "totalItems": len(dataset),
                    "totalPages": total_pages,
                },
            }

        control_ids, control_skipped = run_discovery(
            exclusions_and_overlap, initial_limit=3, max_retries=1
        )
        self.assertEqual(control_ids, ["tr-1", "tr-2"])
        self.assertEqual(len(control_skipped), 1)
        self.assertEqual(control_skipped[0]["reason"], "invalid_timestamp")

    def test_observations_retry_isolates_passes_for_replacement_and_empty_snapshots(self) -> None:
        """Each observation retry pass must be isolated so prior-pass rows never leak."""
        # Case 1: pass 1 returns [a,b] [b,d] (totalItems=4), pass 2 returns [b,c] [d,e] (totalItems=4)
        pass_counter = [0]

        def replacement_responder(method, path, query, raw_body, idx):
            page = int(query["page"])
            if page == 1:
                pass_counter[0] += 1
            if pass_counter[0] == 1:
                rows = (
                    [_obs_row("obs-a", "tr-iso"), _obs_row("obs-b", "tr-iso")]
                    if page == 1
                    else [_obs_row("obs-b", "tr-iso"), _obs_row("obs-d", "tr-iso")]
                )
            else:
                rows = (
                    [_obs_row("obs-b", "tr-iso"), _obs_row("obs-c", "tr-iso")]
                    if page == 1
                    else [_obs_row("obs-d", "tr-iso"), _obs_row("obs-e", "tr-iso")]
                )
            return 200, {
                "data": rows,
                "meta": {"page": page, "limit": 2, "totalItems": 4, "totalPages": 2},
            }

        with _ScriptedHttpServer(replacement_responder) as server:
            ctx = _make_scripted_context(
                server.base_url,
                source_config={"initial_page_limit": 2, "max_retries": 2},
            )
            mapper = self._mapper(server.base_url)
            built = self.adapter.fetch_and_build_trace(
                ctx,
                "tr-iso",
                (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO),
                mapper,
                trace_data=_trace_row("tr-iso"),
            )
            assert built.expectation is not None
            self.assertEqual(built.source_observation_count, 4)
            expected_ids = {
                mapper.map_span_id("tr-iso", oid)
                for oid in ("obs-b", "obs-c", "obs-d", "obs-e")
            }
            self.assertEqual(set(built.expectation.expected_span_ids), expected_ids)
            self.assertNotIn(
                mapper.map_span_id("tr-iso", "obs-a"),
                set(built.expectation.expected_span_ids),
            )

        # Case 2: pass 1 returns [a,b] [b,d] (totalItems=4), pass 2 returns [] (totalItems=0)
        empty_pass_counter = [0]

        def empty_retry_responder(method, path, query, raw_body, idx):
            page = int(query["page"])
            if page == 1:
                empty_pass_counter[0] += 1
            if empty_pass_counter[0] == 1:
                rows = (
                    [_obs_row("obs-a", "tr-empty"), _obs_row("obs-b", "tr-empty")]
                    if page == 1
                    else [_obs_row("obs-b", "tr-empty"), _obs_row("obs-d", "tr-empty")]
                )
                return 200, {
                    "data": rows,
                    "meta": {"page": page, "limit": 2, "totalItems": 4, "totalPages": 2},
                }
            return 200, {
                "data": [],
                "meta": {"page": 1, "limit": 2, "totalItems": 0, "totalPages": 0},
            }

        with _ScriptedHttpServer(empty_retry_responder) as server:
            ctx = _make_scripted_context(
                server.base_url,
                source_config={"initial_page_limit": 2, "max_retries": 2},
            )
            mapper = self._mapper(server.base_url)
            built_empty = self.adapter.fetch_and_build_trace(
                ctx,
                "tr-empty",
                (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO),
                mapper,
                trace_data=_trace_row("tr-empty"),
            )
            self.assertEqual(built_empty.source_observation_count, 0)
            self.assertEqual(built_empty.completeness, "trace_without_observations")
            self.assertIsNone(built_empty.expectation)

    def test_io_canonicalization_preserves_numeric_precision_and_non_json_constants(self) -> None:
        """High-precision floats must not collide and plain NaN/Infinity text must freeze cleanly."""
        mapper = self._mapper("https://langfuse.example.internal")

        def build_exp(obs_patch: dict[str, Any]) -> VerificationExpectation:
            trace = _trace_row("tr-precision")
            obs = _obs_row("obs-prec", "tr-precision")
            obs.update(obs_patch)

            def responder(method, path, query, raw_body, idx):
                return 200, {
                    "data": [obs],
                    "meta": {"page": 1, "limit": 100, "totalItems": 1, "totalPages": 1},
                }

            with _ScriptedHttpServer(responder) as server:
                ctx = _make_scripted_context(server.base_url)
                built = self.adapter.fetch_and_build_trace(
                    ctx,
                    "tr-precision",
                    (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO),
                    mapper,
                    trace_data=trace,
                )
                assert built.expectation is not None
                return built.expectation

        exp_992 = build_exp({"output": '{"total":9007199254740992.0}'})
        exp_993 = build_exp({"output": '{"total":9007199254740993.0}'})
        exp_992_equivalent = build_exp({"output": '{ "total" : 9007199254740992.00 }'})
        exp_992_str = build_exp({"output": '{"total":"9007199254740992.0"}'})

        self.assertNotEqual(exp_992.payload_digest, exp_993.payload_digest)
        self.assertNotEqual(exp_992.span_digests, exp_993.span_digests)
        self.assertEqual(exp_992.payload_digest, exp_992_equivalent.payload_digest)
        self.assertNotEqual(exp_992.payload_digest, exp_992_str.payload_digest)

        # Plain text NaN / Infinity / -Infinity and non-standard JSON text freeze cleanly as strings
        exp_nan = build_exp({"output": "NaN"})
        exp_inf = build_exp({"output": "Infinity"})
        exp_neg_inf = build_exp({"output": "-Infinity"})
        exp_nan_json = build_exp({"output": '{"total":NaN}', "metadata": {"raw": "NaN"}})
        self.assertEqual(
            len({
                exp_nan.payload_digest,
                exp_inf.payload_digest,
                exp_neg_inf.payload_digest,
                exp_nan_json.payload_digest,
            }),
            4,
        )

    def test_span_name_boundary_511_512_513_matches_signoz_truncation(self) -> None:
        """Span names up to 512 runes stay verbatim; 513+ runes truncate deterministically with anomaly."""
        mapper = self._mapper("https://langfuse.example.internal")

        for label, raw_name, expect_truncated in (
            ("ascii-511", "a" * 511, False),
            ("ascii-512", "b" * 512, False),
            ("ascii-513", "c" * 512 + "Z", True),
            ("unicode-513", "中" * 512 + "尾", True),
        ):
            with self.subTest(label=label):
                trace = _trace_row(f"tr-{label}")
                obs = _obs_row(f"obs-{label}", f"tr-{label}")
                obs["name"] = raw_name

                def responder(method, path, query, raw_body, idx, row=obs):
                    return 200, {
                        "data": [row],
                        "meta": {"page": 1, "limit": 100, "totalItems": 1, "totalPages": 1},
                    }

                with _ScriptedHttpServer(responder) as server:
                    ctx = _make_scripted_context(server.base_url)
                    built = self.adapter.fetch_and_build_trace(
                        ctx,
                        f"tr-{label}",
                        (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO),
                        mapper,
                        trace_data=trace,
                    )
                    assert built.expectation is not None
                    assert built.normalized_otlp_bytes is not None

                    detail = otlp_bytes_to_trace_detail(built.normalized_otlp_bytes)
                    stored_span = detail["spans"][0]
                    if expect_truncated:
                        self.assertEqual(len(stored_span["name"]), 512)
                        self.assertEqual(stored_span["name"], raw_name[:512])
                        self.assertEqual(built.anomalies.get("span_name_truncated"), 1)
                        self.assertTrue(
                            stored_span["attributes"].get("aivision.import.span_name_truncated")
                        )
                    else:
                        self.assertEqual(stored_span["name"], raw_name)
                        self.assertNotIn("span_name_truncated", built.anomalies)
                        self.assertNotIn(
                            "aivision.import.span_name_truncated",
                            stored_span["attributes"],
                        )

                    # Simulate SigNoz mapper.go `truncate(span.Name(), 512)` + stringified bool attrs
                    readback_detail = {
                        "traceId": detail["traceId"],
                        "spans": [
                            {
                                **stored_span,
                                "name": stored_span["name"][:512],
                                "attributes": {
                                    k: ("true" if v is True else v)
                                    for k, v in stored_span["attributes"].items()
                                },
                            }
                        ],
                    }
                    readback_exp = build_verification_expectation_from_detail(
                        readback_detail, project_id="space-test-uuid"
                    )
                    self.assertEqual(
                        readback_exp.span_digests, built.expectation.span_digests
                    )
                    self.assertEqual(
                        readback_exp.payload_digest, built.expectation.payload_digest
                    )

    def test_discover_stage_whole_stage_coverage_beyond_cursor_bound_2101(self) -> None:
        """2,101-row 15-min stage catches ID 0 repeated on page 22 while keeping cursor bounded."""
        stage_start = datetime(2026, 11, 10, 1, 0, 0, tzinfo=timezone.utc)
        stage_end = datetime(2026, 11, 10, 1, 15, 0, tzinfo=timezone.utc)
        total_items = 2101
        limit = 100
        total_pages = 22

        def run_stage(mode: str, *, restore: bool) -> list[str]:
            final_page_reads = 0

            def responder(method, path, query, raw_body, idx):
                nonlocal final_page_reads
                page = int(query["page"])
                req_limit = int(query["limit"])
                if page < total_pages:
                    start = (page - 1) * req_limit
                    rows = [
                        _trace_row(f"tr-{i:04d}", ts="2026-11-10T01:05:00.000Z")
                        for i in range(start, start + req_limit)
                    ]
                    if mode == "changed_prefix" and page == 1 and idx > 1:
                        rows[0]["id"] = "tr-replaced"
                else:
                    final_page_reads += 1
                    if mode == "complete" or (mode == "recovers" and final_page_reads >= 2):
                        rows = [_trace_row("tr-2100", ts="2026-11-10T01:05:00.000Z")]
                    else:
                        # Repeat ID 0 after it has fallen out of cursor["seen"][-2000:]
                        rows = [_trace_row("tr-0000", ts="2026-11-10T01:05:00.000Z")]
                return 200, {
                    "data": rows,
                    "meta": {
                        "page": page,
                        "limit": req_limit,
                        "totalItems": total_items,
                        "totalPages": total_pages,
                    },
                }

            with _ScriptedHttpServer(responder) as server:
                config = {"initial_page_limit": limit, "max_retries": 1}
                ctx = _make_scripted_context(server.base_url, source_config=config)
                collected: list[str] = []
                cursor: str | None = None
                while True:
                    res = self.adapter.discover_stage(
                        ctx, stage_start, stage_end, cursor=cursor
                    )
                    collected.extend(res.source_trace_ids)
                    cursor = res.next_cursor
                    if cursor is None:
                        break
                    cursor_state = json.loads(cursor)
                    self.assertLessEqual(len(cursor_state["seen"]), 2000)
                    self.assertLessEqual(len(cursor_state.get("pass_seen", ())), 2000)
                    if restore and cursor_state["page"] == total_pages:
                        ctx = _make_scripted_context(server.base_url, source_config=config)
                        restore = False
                self.assertEqual(final_page_reads, 1 if mode == "complete" else 2)
                return collected

        expected = [f"tr-{i:04d}" for i in range(total_items)]
        for restore in (False, True):
            with self.subTest(mode="persistent_dup", restore=restore):
                with self.assertRaisesRegex(SourceFetchError, "covered 2100 .*totalItems=2101"):
                    run_stage("persistent_dup", restore=restore)
            for mode in ("complete", "recovers"):
                with self.subTest(mode=mode, restore=restore):
                    self.assertEqual(run_stage(mode, restore=restore), expected)

        with self.assertRaisesRegex(SourceFetchError, "prefix changed"):
            run_stage("changed_prefix", restore=True)

    def test_digest_table_prevents_duplicate_keys_model_params_and_metadata_sentinel_collisions(
        self,
    ) -> None:
        """Ambiguous duplicate JSON keys, high-precision model params, and metadata sentinel dicts must never collide."""
        mapper = self._mapper("https://langfuse.example.internal")

        def build_exp(obs_patch: dict[str, Any]) -> VerificationExpectation:
            trace = _trace_row("tr-table-digest")
            obs = _obs_row("obs-table", "tr-table-digest")
            obs.update(obs_patch)

            def responder(method, path, query, raw_body, idx):
                return 200, {
                    "data": [obs],
                    "meta": {"page": 1, "limit": 100, "totalItems": 1, "totalPages": 1},
                }

            with _ScriptedHttpServer(responder) as server:
                ctx = _make_scripted_context(server.base_url)
                built = self.adapter.fetch_and_build_trace(
                    ctx,
                    "tr-table-digest",
                    (PRIMARY_WINDOW_FROM, PRIMARY_WINDOW_TO),
                    mapper,
                    trace_data=trace,
                )
                assert built.expectation is not None
                return built.expectation

        cases = [
            (
                "duplicate-key-output",
                {"output": '{"answer":"A","answer":"B"}'},
                {"output": '{"answer":"C","answer":"B"}'},
            ),
            (
                "high-precision-model-parameters",
                {"modelParameters": '{"cost":9007199254740992.0}'},
                {"modelParameters": '{"cost":9007199254740993.0}'},
            ),
            (
                "metadata-decimal-sentinel-collision",
                {"metadata": {"cost": 1.2}},
                {"metadata": {"cost": {"$aivision_decimal": "12e-1"}}},
            ),
        ]

        for name, stored_patch, replacement_patch in cases:
            with self.subTest(case=name):
                exp_stored = build_exp(stored_patch)
                exp_stored_same = build_exp(stored_patch)
                exp_replacement = build_exp(replacement_patch)
                self.assertEqual(exp_stored.span_digests, exp_stored_same.span_digests)
                self.assertEqual(
                    exp_stored.payload_digest, exp_stored_same.payload_digest
                )
                self.assertNotEqual(
                    exp_stored.span_digests, exp_replacement.span_digests
                )
                self.assertNotEqual(
                    exp_stored.payload_digest, exp_replacement.payload_digest
                )


class LangfuseCredentialResolutionDbTests(TestCase):
    def setUp(self) -> None:
        self.adapter = LangfuseImportAdapter()
        self.user = User.objects.create(
            email="import-admin@example.com",
            normalized_email="import-admin@example.com",
            name="Import Admin",
            status=1,
        )
        self.space = Space.objects.create(
            name="Import Space",
            type=2,
            scope=1,
            creator=self.user,
            status=1,
        )
        self.binding = ObservationSubjectBinding.objects.create(
            space=self.space,
            user=self.user,
            subject_id="subj-import-1",
            status=1,
        )
        self.agent_type = AgentTypeConfig.objects.create(
            agent_name="external-langfuse-agent",
            agent_product="external-langfuse-agent",
            setup_mode="LANGFUSE",
            category="CUSTOM",
            status=1,
        )
        self.agent = Agent.objects.create(
            space=self.space,
            agent_type=self.agent_type,
            agent_product="external-langfuse-agent",
            observation_subject_binding=self.binding,
            name="External Langfuse Agent",
            status=1,
        )
        self.datasource = DataSource.objects.create(
            agent_type=self.agent_type,
            datasource_type="traces",
            source_system="langfuse",
            enabled=1,
            is_default=1,
            config={
                "langfuse_host": "https://langfuse.corp.internal/",
                "langfuse_public_key": "pk-lf-ds-123",
                "langfuse_secret_key": "sk-lf-ds-secret",
            },
        )

    def test_resolve_credentials_manual_and_space_datasource(self) -> None:
        manual = self.adapter.resolve_credentials(
            self.space,
            {
                "host": "https://manual.langfuse.test/",
                "public_key": "pk-manual",
                "secret_key": "sk-manual",
            },
        )
        self.assertEqual(
            manual,
            {
                "host": "https://manual.langfuse.test",
                "public_key": "pk-manual",
                "secret_key": "sk-manual",
            },
        )

        # Reuse Space DataSource without mutating it
        reused = self.adapter.resolve_credentials(
            self.space, {"use_space_datasource": True}
        )
        self.assertEqual(
            reused,
            {
                "host": "https://langfuse.corp.internal",
                "public_key": "pk-lf-ds-123",
                "secret_key": "sk-lf-ds-secret",
            },
        )
        self.datasource.refresh_from_db()
        self.assertEqual(
            self.datasource.config["langfuse_secret_key"], "sk-lf-ds-secret"
        )

        # Invalid source_datasource_id types raise clean SourceConnectionError (never raw ORM ValueError)
        for bad_ds_id in ("not-an-int", "", True, 0, -5):
            with self.subTest(bad_ds_id=bad_ds_id):
                with self.assertRaises(SourceConnectionError) as bad_ctx:
                    self.adapter.resolve_credentials(
                        self.space,
                        {
                            "use_space_datasource": True,
                            "source_datasource_id": bad_ds_id,
                        },
                    )
                self.assertEqual(bad_ctx.exception.code, SOURCE_CREDENTIALS_INVALID)

        # Disabled datasource fails cleanly without leaking secrets
        self.datasource.enabled = 0
        self.datasource.save(update_fields=["enabled"])
        with self.assertRaises(SourceConnectionError) as ctx:
            self.adapter.resolve_credentials(self.space, {"use_space_datasource": True})
        self.assertEqual(ctx.exception.code, SOURCE_CREDENTIALS_INVALID)
        self.assertNotIn("sk-lf-ds-secret", ctx.exception.message)
