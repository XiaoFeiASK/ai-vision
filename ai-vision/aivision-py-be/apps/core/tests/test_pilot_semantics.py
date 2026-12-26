import json
from datetime import timedelta
from io import StringIO
from types import SimpleNamespace
from unittest.mock import patch

from django.core.management import call_command
from django.db import connection
from django.test import SimpleTestCase, TestCase
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)

from apps.core.models.observation import PilotToolEvidence
from apps.core.services.pilot_evidence import (
    _key,
    prefetch_tool_evidence,
    reconcile_tool_outcome,
    retire_pilot_traces,
    stored_tool_evidence,
)
from apps.core.trace_query.semantics.pilot import PilotTool, pilot_tool_fields
from apps.core.trace_query.semantics.observations import project_observation
from apps.core.trace_query.semantics.usage import aggregate_usage, normalize_usage
from apps.core.views.labs_mcp import (
    _mcp_call,
    _mcp_span_info,
    _serialize_scanned_observations,
)
from apps.core.views.labs_memory import _scan_memory_window
from apps.core.views.langfuse_ingest import _attribute_values, _normalize_otlp_request
from apps.core.views.pilot_ingest import (
    _export_batch,
    _model_call_attributes,
    _tool_call_attributes,
)
from apps.core.views.v2_query import AgentDashboardQueryView


def tool(name, result="", **extra):
    return {
        "gen_ai.session.id": "session",
        "gen_ai.turn.id": "turn",
        "gen_ai.agent.id": "instance",
        "gen_ai.span.kind": "TOOL",
        "gen_ai.tool.type": "function",
        "gen_ai.tool.name": name,
        "gen_ai.tool.call.result": result,
        **extra,
    }


def discovery(server):
    return tool(
        "tool_search",
        json.dumps(
            {
                "status": "completed",
                "tools": [
                    {
                        "type": "namespace",
                        "name": f"mcp__{server}",
                        "tools": [{"name": "lookup", "type": "function"}],
                    }
                ],
            }
        ),
    )


def result_blocks(message):
    return json.dumps(
        [
            {"type": "text", "content": "Wall time: 0.12 seconds\nOutput:"},
            {"type": "text", "content": message},
        ]
    )


class PilotDeliveryTests(TestCase):
    project = ("space", "agent")
    trace_hex = "ab" * 16
    call_id = "call"

    def http_tool_result(
        self, outcome, *, call_id=None, tool_name="mcp__notes__lookup"
    ):
        call_id = call_id or self.call_id
        entry = {
            **tool(
                tool_name,
                **{
                    "gen_ai.tool.call.id": call_id,
                    "gen_ai.tool.call.duration": 250,
                },
            ),
            "trace_id": self.trace_hex,
            "time_unix_nano": "1250000000",
            "event.id": call_id,
            "event.name": "tool.result",
            "tool.result.status": outcome,
        }
        return _tool_call_attributes([entry], project=self.project)

    def normalize_pilot_tool(
        self,
        *,
        status_code=0,
        call_id=None,
        end_ns=1_250_000_000,
        tool_name="mcp__notes__lookup",
    ):
        call_id = call_id or self.call_id
        request = ExportTraceServiceRequest()
        resource_spans = request.resource_spans.add()
        attributes = resource_spans.resource.attributes
        attributes.add(key="service.namespace").value.string_value = "loongsuite-pilot"
        span = resource_spans.scope_spans.add().spans.add(
            trace_id=bytes.fromhex(self.trace_hex),
            span_id=(1).to_bytes(8),
            start_time_unix_nano=1_000_000_000,
            end_time_unix_nano=end_ns,
        )
        span.status.code = status_code
        for key, value in {
            **tool(
                tool_name,
                **{
                    "gen_ai.tool.call.id": call_id,
                    "gen_ai.tool.call.duration": 250,
                },
            ),
            "gen_ai.operation.name": "execute_tool",
        }.items():
            attribute = span.attributes.add(key=key).value
            if type(value) is int:
                attribute.int_value = value
            else:
                attribute.string_value = value
        agent = SimpleNamespace(
            agent_product="Codex",
            space=SimpleNamespace(uuid=self.project[0]),
            uuid=self.project[1],
        )
        with patch(
            "apps.core.views.langfuse_ingest.native_agent_product_filter",
            return_value="Codex",
        ):
            payload = _normalize_otlp_request(request, "", agent=agent)
        normalized = ExportTraceServiceRequest.FromString(payload)
        resource_spans = normalized.resource_spans[0]
        span = resource_spans.scope_spans[0].spans[0]
        resource = _attribute_values(resource_spans.resource.attributes)
        # Stored spans carry the authenticated project identity stamped by the
        # ingest gateway from the token envelope.
        resource["aivision.space.id"] = self.project[0]
        resource["aivision.agent.id"] = self.project[1]
        return {
            "span_id": span.span_id.hex(),
            "trace_id": span.trace_id.hex(),
            "attributes": _attribute_values(span.attributes),
            "resource": resource,
            "status": {"code": span.status.code, "message": span.status.message},
            "start_time_unix_nano": span.start_time_unix_nano,
            "end_time_unix_nano": span.end_time_unix_nano,
        }

    def unresolved_span(self, span):
        attributes = {
            key: value
            for key, value in span["attributes"].items()
            if key not in ("pilot.tool.outcome", "error.type")
        }
        return {**span, "attributes": attributes}

    def mcp_call_count(self, span):
        return _serialize_scanned_observations(
            [{"spans": [span]}], frozenset(), summary=True
        )["overview"]["calls"]

    def test_split_delivery_is_project_scoped_and_ambiguous_names_are_not_reused(self):
        project = (1, "project")
        other = (2, "project")
        declaration = PilotTool(discovery("notebook"), b"x" * 16, 1, 2)
        call = PilotTool(tool("lookup"), b"x" * 16, 3, 4)
        list(pilot_tool_fields([declaration], project=project))
        self.assertNotIn(
            "mcp.server_id", next(pilot_tool_fields([call], project=other))
        )
        self.assertEqual(
            next(pilot_tool_fields([call], project=project))["mcp.server_id"],
            "notebook",
        )
        previous = PilotTool(call.attributes, call.trace_id, 1, 2)
        self.assertNotIn(
            "mcp.server_id", next(pilot_tool_fields([previous], project=project))
        )
        list(
            pilot_tool_fields(
                [PilotTool(discovery("other"), call.trace_id, 2, 3)], project=project
            )
        )
        self.assertNotIn(
            "mcp.server_id", next(pilot_tool_fields([call], project=project))
        )
        PilotToolEvidence.objects.update(expires_at="2020-01-01T00:00:00Z")
        list(pilot_tool_fields([declaration], project=project))
        self.assertEqual(
            next(pilot_tool_fields([call], project=project))["mcp.server_id"],
            "notebook",
        )

    def test_http_outcome_requires_matching_call_id(self):
        project = (1, "project")
        fields = tool("lookup", **{"gen_ai.tool.call.id": "one"})
        entry = {
            **fields,
            "trace_id": "ab" * 16,
            "time_unix_nano": "150",
            "tool.result.status": "success",
            "event.id": "event",
            "event.name": "tool.result",
        }
        _tool_call_attributes([entry], project=project)
        for call_id, expected in (("one", "ok"), ("other", None), ("", None)):
            call = PilotTool(
                {**fields, "gen_ai.tool.call.id": call_id},
                bytes.fromhex("ab" * 16),
                120,
                150,
            )
            self.assertEqual(
                next(pilot_tool_fields([call], project=project)).get(
                    "pilot.tool.outcome"
                ),
                expected,
            )

    def test_late_terminal_mcp_outcomes_survive_reordering_replay_and_expiry(self):
        now = timezone.now()

        def clock():
            return now

        for outcome in ("cancelled", "blocked"):
            for sequence in ("http-otlp", "otlp-http", "otlp-http-otlp"):
                with self.subTest(outcome=outcome, sequence=sequence):
                    PilotToolEvidence.objects.all().delete()
                    now = timezone.now()
                    with patch(
                        "apps.core.services.pilot_evidence.timezone.now",
                        side_effect=clock,
                    ):
                        spans = []
                        if sequence == "http-otlp":
                            http_fields = self.http_tool_result(outcome)
                            self.assertEqual(
                                http_fields[self.call_id]["pilot.tool.outcome"],
                                outcome,
                            )
                            span = self.normalize_pilot_tool()
                            self.assertEqual(
                                span["attributes"]["pilot.tool.outcome"], outcome
                            )
                            spans.append(span)
                        else:
                            initial = self.normalize_pilot_tool()
                            self.assertNotIn(
                                "pilot.tool.outcome", initial["attributes"]
                            )
                            self.assertEqual(
                                _mcp_call(initial, "Codex")["status"], "unknown"
                            )
                            spans.append(initial)
                            http_fields = self.http_tool_result(outcome)
                            self.assertEqual(
                                http_fields[self.call_id]["pilot.tool.outcome"],
                                outcome,
                            )
                            self.assertIsNone(_mcp_call(initial, "Codex"))
                            if sequence == "otlp-http-otlp":
                                replayed = self.normalize_pilot_tool()
                                self.assertEqual(
                                    replayed["attributes"]["pilot.tool.outcome"],
                                    outcome,
                                )
                                spans.append(replayed)
                        unresolved = self.unresolved_span(spans[-1])
                        for span in (*spans, unresolved):
                            self.assertIsNone(_mcp_call(span, "Codex"))
                            self.assertEqual(self.mcp_call_count(span), 0)

                        row = PilotToolEvidence.objects.get()
                        self.assertEqual(row.value, outcome)
                        self.assertIsNone(row.expires_at)
                        expires_before_replay = row.expires_at

                        now += timedelta(minutes=31)
                        for span in (*spans, unresolved):
                            self.assertIsNone(_mcp_call(span, "Codex"))
                            self.assertEqual(self.mcp_call_count(span), 0)
                        replayed = self.normalize_pilot_tool()
                        self.assertEqual(
                            replayed["attributes"]["pilot.tool.outcome"], outcome
                        )
                        self.assertIsNone(_mcp_call(replayed, "Codex"))
                        self.http_tool_result(outcome)
                        self.assertEqual(
                            PilotToolEvidence.objects.get().expires_at,
                            expires_before_replay,
                        )

    def test_normal_mcp_outcomes_duration_and_evidence_ttl_are_stable(self):
        now = timezone.now()

        def clock():
            return now

        for outcome, status_code, delivered in (
            ("ok", 1, "success"),
            ("error", 2, "error"),
        ):
            for sequence in ("http-otlp", "otlp-http"):
                with self.subTest(outcome=outcome, sequence=sequence):
                    PilotToolEvidence.objects.all().delete()
                    now = timezone.now()
                    with patch(
                        "apps.core.services.pilot_evidence.timezone.now",
                        side_effect=clock,
                    ):
                        if sequence == "http-otlp":
                            self.http_tool_result(delivered)
                            span = self.normalize_pilot_tool(status_code=status_code)
                        else:
                            span = self.normalize_pilot_tool(status_code=status_code)
                            self.http_tool_result(delivered)
                        self.assertEqual(
                            span["attributes"]["pilot.tool.outcome"], outcome
                        )
                        call = _mcp_call(span, "Codex")
                        self.assertIsNotNone(call)
                        self.assertEqual(call["status"], outcome)
                        self.assertEqual(call["durationMs"], 250)
                        self.assertEqual(self.mcp_call_count(span), 1)
                        row = PilotToolEvidence.objects.get()
                        self.assertLessEqual(
                            row.expires_at, now + timedelta(minutes=30)
                        )
                        self.assertGreater(row.expires_at, now)

                        now += timedelta(minutes=31)
                        call = _mcp_call(span, "Codex")
                        self.assertIsNotNone(call)
                        self.assertEqual(call["status"], outcome)
                        self.assertEqual(call["durationMs"], 250)
                        self.assertEqual(self.mcp_call_count(span), 1)

    def test_terminal_outcome_dominates_conflicting_span_status(self):
        now = timezone.now()

        def clock():
            return now

        for outcome in ("cancelled", "blocked"):
            for sequence in ("http-otlp", "otlp-http"):
                with self.subTest(outcome=outcome, sequence=sequence):
                    PilotToolEvidence.objects.all().delete()
                    now = timezone.now()
                    with patch(
                        "apps.core.services.pilot_evidence.timezone.now",
                        side_effect=clock,
                    ):
                        if sequence == "http-otlp":
                            self.http_tool_result(outcome)
                            span = self.normalize_pilot_tool(
                                status_code=2, end_ns=1_500_000_000
                            )
                        else:
                            span = self.normalize_pilot_tool(
                                status_code=2, end_ns=1_500_000_000
                            )
                            self.http_tool_result(outcome)
                        expected_span_outcome = (
                            outcome if sequence == "http-otlp" else "error"
                        )
                        self.assertEqual(
                            span["attributes"]["pilot.tool.outcome"],
                            expected_span_outcome,
                        )
                        self.assertIsNone(_mcp_call(span, "Codex"))
                        self.assertEqual(self.mcp_call_count(span), 0)
                        row = PilotToolEvidence.objects.get()
                        self.assertEqual(row.value, outcome)
                        self.assertIsNone(row.expires_at)

                        replayed = self.normalize_pilot_tool(
                            status_code=2, end_ns=1_500_000_000
                        )
                        self.assertEqual(
                            replayed["attributes"]["pilot.tool.outcome"], outcome
                        )
                        self.assertIsNone(_mcp_call(replayed, "Codex"))
                        now += timedelta(minutes=31)
                        self.assertIsNone(_mcp_call(span, "Codex"))
                        self.assertEqual(self.mcp_call_count(span), 0)

    def test_retained_trace_after_pruning_and_replay(self):
        for outcome in ("cancelled", "blocked"):
            for http_first in (True, False):
                with self.subTest(outcome=outcome, http_first=http_first):
                    PilotToolEvidence.objects.all().delete()
                    if http_first:
                        self.http_tool_result(outcome)
                    span = self.unresolved_span(self.normalize_pilot_tool())
                    if not http_first:
                        self.http_tool_result(outcome)
                    with patch(
                        "apps.core.services.pilot_evidence.timezone.now",
                        return_value=timezone.now() + timedelta(days=16),
                    ):
                        call_command("prune_pilot_tool_evidence", stdout=StringIO())
                        for replay in (False, True):
                            if replay:
                                replayed = self.normalize_pilot_tool()
                                self.assertEqual(
                                    replayed["attributes"]["pilot.tool.outcome"], outcome
                                )
                            for code in (0, 2):
                                projected = {**span, "status": {"code": code}}
                                self.assertEqual(self.mcp_call_count(projected), 0)
                                result = _scan_memory_window([projected], {"notes": {}})
                                self.assertEqual(result["overview"]["calls"], 0)

    def test_retirement_is_scoped_idempotent_and_fences_replay(self):
        self.http_tool_result("cancelled")
        self.http_tool_result("success", call_id="normal")
        with patch.object(self, "trace_hex", "cd" * 16):
            self.http_tool_result("blocked")
        with patch.object(self, "project", ("space", "other")):
            self.http_tool_result("cancelled")
        for _ in range(2):
            retire_pilot_traces(self.project, [self.trace_hex])
        self.http_tool_result("blocked")
        self.assertNotIn("pilot.tool.outcome", self.normalize_pilot_tool()["attributes"])
        self.assertCountEqual(
            PilotToolEvidence.objects.values_list("value", flat=True),
            ["blocked", "cancelled"],
        )

    def test_terminal_retention_boundary_and_bounded_pruning(self):
        start = timezone.now()
        now = start

        def clock():
            return now

        scope = (bytes.fromhex(self.trace_hex), "session", "turn", "instance")
        name = "mcp__notes__lookup"
        with patch(
            "apps.core.services.pilot_evidence.timezone.now",
            side_effect=clock,
        ):
            self.http_tool_result("cancelled", call_id="terminal")
            self.http_tool_result("success", call_id="normal")
            self.http_tool_result("success", call_id="upgraded")
            self.http_tool_result("cancelled", call_id="upgraded")
            terminal_key = _key(self.project, scope, "outcome", name, "terminal")
            terminal = PilotToolEvidence.objects.get(pk=terminal_key)
            upgraded = PilotToolEvidence.objects.get(
                pk=_key(self.project, scope, "outcome", name, "upgraded")
            )
            normal = PilotToolEvidence.objects.get(value="ok")
            self.assertIsNone(terminal.expires_at)
            self.assertEqual(upgraded.value, "cancelled")
            self.assertIsNone(upgraded.expires_at)
            self.assertAlmostEqual(
                (normal.expires_at - (start + timedelta(minutes=30))).total_seconds(),
                0,
                delta=1,
            )
            self.assertEqual(
                stored_tool_evidence(self.project, scope, name, "terminal"),
                ("cancelled", 1250000000),
            )

            now += timedelta(minutes=31)
            self.http_tool_result("cancelled", call_id="terminal")
            self.assertEqual(
                PilotToolEvidence.objects.get(pk=terminal_key).expires_at,
                terminal.expires_at,
            )

            now = start + timedelta(days=365)
            self.assertEqual(
                stored_tool_evidence(self.project, scope, name, "terminal"),
                ("cancelled", 1250000000),
            )
            self.http_tool_result("blocked", call_id="live")
            self.assertTrue(
                PilotToolEvidence.objects.filter(
                    pk=_key(self.project, scope, "outcome", name, "live")
                ).exists()
            )
            self.assertEqual(PilotToolEvidence.objects.count(), 3)

            for index in range(3):
                PilotToolEvidence.objects.create(
                    pk=f"{index:064x}",
                    value="ok",
                    observed_ns=1,
                    expires_at=now - timedelta(minutes=1),
                )
            output = StringIO()
            call_command(
                "prune_pilot_tool_evidence",
                batch_size=2,
                max_batches=1,
                stdout=output,
            )
            self.assertIn("Deleted 2", output.getvalue())
            self.assertEqual(
                PilotToolEvidence.objects.filter(expires_at__lte=now).count(), 1
            )
            output = StringIO()
            call_command(
                "prune_pilot_tool_evidence",
                batch_size=2,
                max_batches=10,
                stdout=output,
            )
            self.assertIn("Deleted 1", output.getvalue())
            self.assertEqual(PilotToolEvidence.objects.count(), 3)

    def test_memory_observation_reconciles_late_terminal_mcp_outcomes(self):
        declared = {"powercontext": {"searchTools": ["search_memory"]}}
        tool_name = "mcp__powercontext__search_memory"
        now = timezone.now()

        def clock():
            return now

        for outcome in ("cancelled", "blocked"):
            for sequence in ("http-otlp", "otlp-http", "otlp-http-otlp"):
                with self.subTest(outcome=outcome, sequence=sequence):
                    PilotToolEvidence.objects.all().delete()
                    now = timezone.now()
                    with patch(
                        "apps.core.services.pilot_evidence.timezone.now",
                        side_effect=clock,
                    ):
                        spans = []
                        if sequence == "http-otlp":
                            self.http_tool_result(outcome, tool_name=tool_name)
                            spans.append(
                                self.normalize_pilot_tool(tool_name=tool_name)
                            )
                            self.assertEqual(
                                _scan_memory_window(spans, declared)["overview"][
                                    "calls"
                                ],
                                0,
                            )
                        else:
                            initial = self.normalize_pilot_tool(tool_name=tool_name)
                            spans.append(initial)
                            self.assertEqual(
                                _scan_memory_window(spans, declared)["overview"][
                                    "calls"
                                ],
                                1,
                            )
                            self.http_tool_result(outcome, tool_name=tool_name)
                            self.assertEqual(
                                _scan_memory_window(spans, declared)["overview"][
                                    "calls"
                                ],
                                0,
                            )
                            if sequence == "otlp-http-otlp":
                                spans.append(
                                    self.normalize_pilot_tool(tool_name=tool_name)
                                )
                                self.assertEqual(
                                    _scan_memory_window(spans, declared)["overview"][
                                        "calls"
                                    ],
                                    0,
                                )

                        unresolved = self.unresolved_span(spans[-1])
                        for span in (*spans, unresolved):
                            self.assertEqual(
                                _scan_memory_window([span], declared)["overview"][
                                    "calls"
                                ],
                                0,
                            )
                        expires_before_replay = (
                            PilotToolEvidence.objects.get().expires_at
                        )

                        now += timedelta(minutes=31)
                        for span in (*spans, unresolved):
                            self.assertEqual(
                                _scan_memory_window([span], declared)["overview"][
                                    "calls"
                                ],
                                0,
                            )
                        replayed = self.normalize_pilot_tool(tool_name=tool_name)
                        self.assertEqual(
                            _scan_memory_window([replayed], declared)["overview"][
                                "calls"
                            ],
                            0,
                        )
                        self.http_tool_result(outcome, tool_name=tool_name)
                        self.assertEqual(
                            PilotToolEvidence.objects.get().expires_at,
                            expires_before_replay,
                        )

    def test_memory_observation_keeps_normal_mcp_outcomes_and_durations(self):
        declared = {"powercontext": {"searchTools": ["search_memory"]}}
        tool_name = "mcp__powercontext__search_memory"
        now = timezone.now()

        def clock():
            return now

        for outcome, status_code, delivered in (
            ("ok", 1, "success"),
            ("error", 2, "error"),
        ):
            for sequence in ("http-otlp", "otlp-http"):
                with self.subTest(outcome=outcome, sequence=sequence):
                    PilotToolEvidence.objects.all().delete()
                    now = timezone.now()
                    with patch(
                        "apps.core.services.pilot_evidence.timezone.now",
                        side_effect=clock,
                    ):
                        if sequence == "http-otlp":
                            self.http_tool_result(delivered, tool_name=tool_name)
                            span = self.normalize_pilot_tool(
                                status_code=status_code, tool_name=tool_name
                            )
                        else:
                            span = self.normalize_pilot_tool(
                                status_code=status_code, tool_name=tool_name
                            )
                            self.http_tool_result(delivered, tool_name=tool_name)

                        for elapsed in (0, 31, 16 * 24 * 60):
                            if elapsed:
                                now += timedelta(minutes=elapsed)
                            result = _scan_memory_window([span], declared)
                            self.assertEqual(result["overview"]["calls"], 1)
                            self.assertEqual(
                                result["overview"]["errors"],
                                1 if outcome == "error" else 0,
                            )
                            recent = result["servers"][0]["recentCalls"][0]
                            self.assertEqual(recent["status"], outcome)
                            self.assertEqual(recent["durationMs"], 250)

    def test_read_time_reconciliation_accepts_flattened_resource_attributes(self):
        declared = {"notes": {"searchTools": ["lookup"]}}
        for outcome in ("cancelled", "blocked"):
            with self.subTest(outcome=outcome):
                PilotToolEvidence.objects.all().delete()
                self.http_tool_result(outcome)
                span = self.unresolved_span(self.normalize_pilot_tool())
                flat = {
                    key: value
                    for key, value in span.items()
                    if key not in ("resource", "resource_attributes")
                }
                flat["resource.attributes.aivision.space.id"] = self.project[0]
                flat["resource.attributes.aivision.agent.id"] = self.project[1]
                self.assertIsNone(_mcp_call(flat, "Codex"))
                self.assertEqual(
                    _scan_memory_window([flat], declared)["overview"]["calls"], 0
                )

    def test_memory_scan_batches_evidence_reads_and_preserves_isolation(self):
        declared = {"powercontext": {"searchTools": ["search_memory"]}}
        tool_name = "mcp__powercontext__search_memory"
        self.http_tool_result("cancelled", call_id="hit", tool_name=tool_name)
        hit = self.unresolved_span(
            self.normalize_pilot_tool(call_id="hit", tool_name=tool_name)
        )
        miss = self.unresolved_span(
            self.normalize_pilot_tool(call_id="miss", tool_name=tool_name)
        )
        foreign_space = {
            **hit,
            "resource": {
                **hit["resource"],
                "aivision.space.id": "other-space",
            },
        }
        foreign_agent = {
            **hit,
            "resource": {
                **hit["resource"],
                "aivision.agent.id": "other-agent",
            },
        }
        spans = [hit, miss, foreign_space, foreign_agent]
        with CaptureQueriesContext(connection) as queries:
            result = _scan_memory_window(spans, declared)
        evidence_queries = [
            entry["sql"]
            for entry in queries
            if "aivision_pilot_tool_evidence" in entry["sql"].lower()
        ]
        self.assertEqual(len(evidence_queries), 1, evidence_queries)
        self.assertIn(" IN ", evidence_queries[0].upper())
        self.assertEqual(result["overview"]["calls"], 3)
        self.assertEqual(result["overview"]["reportedStatusCalls"], 0)
        self.assertEqual(result["overview"]["unknownStatusCalls"], 3)

    def test_prefetch_tool_evidence_batches_reads_and_caches_misses(self):
        tool_name = "mcp__powercontext__search_memory"
        self.http_tool_result("cancelled", call_id="hit-1", tool_name=tool_name)
        self.http_tool_result("blocked", call_id="hit-2", tool_name=tool_name)
        call_ids = ["hit-1", "hit-2", "miss-1", "miss-2", "miss-3"]
        spans = [
            self.unresolved_span(
                self.normalize_pilot_tool(call_id=call_id, tool_name=tool_name)
            )
            for call_id in call_ids
        ]
        with CaptureQueriesContext(connection) as queries:
            cache = prefetch_tool_evidence(spans, batch_size=2)
        evidence_queries = [
            entry["sql"]
            for entry in queries
            if "aivision_pilot_tool_evidence" in entry["sql"].lower()
        ]
        self.assertEqual(len(evidence_queries), 3, evidence_queries)
        self.assertIn(" IN ", evidence_queries[0].upper())
        self.assertEqual(len(cache), len(call_ids))
        self.assertEqual(sum(value is not None for value in cache.values()), 2)

        with CaptureQueriesContext(connection) as queries:
            outcomes = [
                reconcile_tool_outcome(span, "unknown", evidence_cache=cache)
                for span in spans
            ]
        evidence_queries = [
            entry["sql"]
            for entry in queries
            if "aivision_pilot_tool_evidence" in entry["sql"].lower()
        ]
        self.assertEqual(evidence_queries, [])
        self.assertEqual(
            outcomes,
            ["cancelled", "blocked", "unknown", "unknown", "unknown"],
        )


class PilotSemanticsTests(SimpleTestCase):
    def test_http_model_pair_rejects_conflicting_trace_or_instance(self):
        base = {
            "event.id": "request",
            "event.name": "llm.request",
            "time_unix_nano": "1000000000",
            "gen_ai.session.id": "session",
            "gen_ai.turn.id": "turn",
            "gen_ai.step.id": "step",
            "trace_id": "aa" * 16,
            "gen_ai.agent.id": "agent-a",
        }
        response = {
            **base,
            "event.id": "response",
            "event.name": "llm.response",
            "time_unix_nano": "1400000000",
            "http.response.status_code": "503",
        }
        for field, value in (
            ("trace_id", "bb" * 16),
            ("gen_ai.agent.id", "agent-b"),
        ):
            with self.subTest(field=field):
                self.assertEqual(
                    _model_call_attributes(
                        [base, {**response, field: value}], "codex"
                    ),
                    {},
                )
        matches = _model_call_attributes([base, response], "codex")
        self.assertEqual(matches["request"]["duration_ms"], 400.0)
        self.assertEqual(matches["request"]["http.response.status_code"], 503)

    def test_http_model_pair_preserves_explicit_request_status(self):
        request = {
            "event.id": "request",
            "event.name": "llm.request",
            "time_unix_nano": "1000000000",
            "gen_ai.session.id": "session",
            "gen_ai.turn.id": "turn",
            "gen_ai.step.id": "step",
            "trace_id": "aa" * 16,
            "gen_ai.agent.id": "agent-a",
            "http.response.status_code": "200",
        }
        response = {
            **request,
            "event.id": "response",
            "event.name": "llm.response",
            "time_unix_nano": "1400000000",
            "http.response.status_code": "503",
        }
        matches = _model_call_attributes([request, response], "codex")
        self.assertEqual(matches["request"]["duration_ms"], 400.0)
        self.assertNotIn("http.response.status_code", matches["request"])
        payload = _export_batch(
            [request],
            project=("space", "agent"),
            product_filter="Codex",
            app="codex",
            topic=None,
            call_attributes={
                "request": {
                    "duration_ms": 400.0,
                    "http.response.status_code": 503,
                }
            },
        )
        fields = _attribute_values(
            payload.resource_logs[0].scope_logs[0].log_records[0].attributes
        )
        self.assertEqual(fields["http.response.status_code"], 200)

    def test_usage_aggregation_of_http_and_otlp_call_evidence_in_both_orders(self):
        start = 1796969440028000000
        spans = self.normalize([
            {
                "gen_ai.span.kind": kind,
                "gen_ai.usage.input_tokens": inputs,
                "gen_ai.usage.output_tokens": outputs,
                "gen_ai.usage.cache_read.input_tokens": 10,
                "gen_ai.usage.reasoning_tokens": 5,
            }
            for kind, inputs, outputs in (
                ("AGENT", 300, 80), ("LLM", 100, 30), ("LLM", 200, 50),
            )
        ])
        otlp = [
            project_observation(
                {
                    **span,
                    "start_time_unix_nano": start,
                    "parent_span_id": spans[0]["span_id"] if index else None,
                },
                project_id="agent",
            )
            for index, span in enumerate(spans)
        ]
        self.assertEqual([item["type"] for item in otlp], ["AGENT", "GENERATION", "GENERATION"])
        payload = _export_batch(
            [
                {
                    "event.id": f"response-{index}",
                    "event.name": "llm.response",
                    "time_unix_nano": str(start + index),
                    "trace_id": span["trace_id"],
                    "span_id": span["span_id"],
                    **{key: str(value) for key, value in span["attributes"].items()
                       if key.startswith("gen_ai.usage.")},
                }
                for index, span in enumerate(spans[1:])
            ],
            project=("space", "agent"), product_filter="NewAgent", app="opencode",
            topic=None, call_attributes={},
        )
        http = [
            {
                "traceId": record.trace_id.hex(),
                "id": record.span_id.hex(),
                "type": "GENERATION",
                "attributes": _attribute_values(record.attributes),
            }
            for record in payload.resource_logs[0].scope_logs[0].log_records
        ]
        for order in ((otlp, http), (http, otlp)):
            observations = []
            for batch in order * 4:
                observations.extend(batch)
                usage = aggregate_usage(observations)
                self.assertEqual(
                    (usage["observationCount"], usage["input"], usage["output"], usage["total"]),
                    (2, 300, 80, 380),
                )

    def test_http_usage_matches_otlp_aliases_and_preserves_zero(self):
        cases = (
            ("codex", "gen_ai.usage.reasoning_tokens", "reasoning_token_count"),
            (
                "codex",
                "gen_ai.usage.reasoning_output_tokens",
                "reasoning_token_count",
            ),
            (
                "openclaw",
                "gen_ai.usage.reasoning_tokens",
                "agentic.usage.reasoning_tokens",
            ),
        )
        for index, (app, alias, legacy) in enumerate(cases):
            for value in (7, 0):
                with self.subTest(app=app, alias=alias, value=value):
                    record = {
                        "gen_ai.span.kind": "LLM",
                        alias: value,
                    }
                    entry = {
                        **record,
                        "event.name": "llm.response",
                        "event.id": f"event-{index}-{value}",
                        "trace_id": "ab" * 16,
                        "time_unix_nano": str(10_000_000 * (index + 1)),
                    }
                    request = _export_batch(
                        [entry],
                        project=("space", "agent"),
                        product_filter="Example",
                        app=app,
                        topic=None,
                        call_attributes={},
                    )
                    fields = _attribute_values(
                        request.resource_logs[0]
                        .scope_logs[0]
                        .log_records[0]
                        .attributes
                    )
                    self.assertEqual(fields["gen_ai.usage.reasoning_tokens"], value)
                    self.assertEqual(fields[legacy], value)
                    self.assertEqual(
                        normalize_usage(self.normalize([record])[0]["attributes"])[
                            "reasoning"
                        ],
                        value,
                    )

        legacy_only = {
            "gen_ai.span.kind": "LLM",
            "input_token_count": 12,
            "output_token_count": 4,
            "cached_token_count": 0,
        }
        for record in (
            legacy_only,
            {
                **legacy_only,
                "gen_ai.usage.input_tokens": 0,
                "gen_ai.usage.cache_read.input_tokens": 5,
            },
        ):
            entry = {
                **record,
                "event.name": "llm.response",
                "event.id": "legacy-input",
                "trace_id": "ab" * 16,
                "time_unix_nano": "100000000",
            }
            fields = _attribute_values(
                _export_batch(
                    [entry],
                    project=("space", "agent"),
                    product_filter="Example",
                    app="codex",
                    topic=None,
                    call_attributes={},
                )
                .resource_logs[0]
                .scope_logs[0]
                .log_records[0]
                .attributes
            )
            expected_input = record.get("gen_ai.usage.input_tokens", 12)
            expected_cache = record.get("gen_ai.usage.cache_read.input_tokens", 0)
            self.assertEqual(fields["gen_ai.usage.input_tokens"], expected_input)
            self.assertEqual(fields["input_token_count"], expected_input)
            self.assertEqual(fields["gen_ai.usage.output_tokens"], 4)
            self.assertEqual(fields["gen_ai.usage.cache_read.input_tokens"], expected_cache)
            self.assertEqual(fields["cached_token_count"], expected_cache)

    def test_background_dispatch_does_not_confirm_completion(self):
        message = (
            "Created At: 2026-12-14T12:00:01+08:00\n"
            "Tool is running as a background task with task id: group/task-1\n"
            "Task Details"
        )
        record = tool("run", message, **{"tool.result.status": "success"})
        self.assertEqual(self.normalize([record])[0]["status"]["code"], 0)
        self.assertNotIn(
            "pilot.tool.outcome", next(pilot_tool_fields([PilotTool(record, b"x", 1, 2)]))
        )

    def test_exit_metadata_overrides_transport_success_but_not_free_text(self):
        wrapped = [
            "Created At: 2026-12-14T12:00:01+08:00\nCompleted At: 2026-12-14T12:00:02+08:00\nCommand exited with code 1.\n\nDetails",
            '[{"role":"tool","parts":[{"type":"text","content":"(no output)\\n[exit code: 1]"}]}]',
            '[{"type":"text","content":"(no output)"},{"type":"text","content":"Exit code: 1"}]',
        ]
        for result in wrapped:
            record = tool("run", result, **{"tool.result.status": "success"})
            span = self.normalize([{**record, "status": 1}])[0]
            self.assertEqual(span["status"]["code"], 1)
            self.assertNotIn("pilot.original.status_code", span["attributes"])
            self.assertEqual(
                span["attributes"]["pilot.tool.outcome"],
                "error",
            )
        for text in ("Exit code: 1", "log\n" + wrapped[0], "text\n[exit code: 1]"):
            span = self.normalize([tool("run", text)])[0]
            self.assertEqual(span["status"]["code"], 0)
            self.assertNotIn("pilot.tool.outcome", span["attributes"])

    def test_script_stdout_is_not_a_transport_exit_code(self):
        header = "Script completed\nWall time 0.1 seconds\nOutput:\n"
        for line, status, expected in (
            ("Exit code: 1", "success", "ok"),
            ("Exit code: 0", None, None),
            ("Exit code: 1", "failed", "error"),
        ):
            with self.subTest(line=line, status=status):
                blocks = [
                    {"type": "text", "content": header},
                    {"type": "text", "content": line},
                ]
                record = tool("exec", json.dumps(blocks))
                if status:
                    record["tool.result.status"] = status
                fields = self.normalize([record], product="Codex")[0]["attributes"]
                self.assertEqual(fields.get("pilot.tool.outcome"), expected)
                self.assertNotIn("code.tool.exit_code", fields)

    def test_wrapped_failure_and_cancelled_attempts(self):
        error = '{"error":"controlled"}'
        for raw in (
            result_blocks(error),
            "Wall time: 0.0063 seconds\nOutput:\n" + error,
        ):
            fields = tool("lookup", raw, **{"tool.result.status": "success"})
            span = self.normalize([fields])[0]
            self.assertEqual(span["status"]["code"], 0)
            self.assertEqual(span["attributes"]["pilot.tool.outcome"], "error")
        sample = tool("lookup", "sample\nWall time: 1 seconds\nOutput:\n" + error)
        span = self.normalize([sample])[0]
        self.assertEqual(span["status"]["code"], 0)
        self.assertNotIn("pilot.tool.outcome", span["attributes"])
        for status in (0, 1, 2):
            attempt = tool(
                "mcp__notes__lookup",
                result_blocks("MCP tool call cancelled: no approval"),
                status=status,
            )
            span = self.normalize([attempt])[0]
            self.assertEqual(_mcp_span_info(span), ("notes", "lookup"))
            self.assertIsNone(_mcp_call(span, "Codex"))
            self.assertEqual(span["attributes"]["pilot.tool.outcome"], "cancelled")
            self.assertEqual(span["status"]["code"], status)

    def test_wrapper_failure_keeps_original_status_and_mcp_outcome(self):
        message = result_blocks("Error calling tool 'lookup': HTTP error 404")
        for status in (0, 1, 2):
            span = self.normalize(
                [tool("mcp__notes__lookup", message, status=status)]
            )[0]
            self.assertEqual(span["status"]["code"], status)
            self.assertEqual(span["attributes"]["pilot.tool.outcome"], "error")
            self.assertEqual(_mcp_call(span, "Codex")["status"], "error")
        ok = self.normalize(
            [tool("mcp__notes__lookup", "lookup completed; error count is 0", status=1)]
        )[0]
        self.assertEqual(ok["status"]["code"], 1)
        self.assertEqual(ok["attributes"]["pilot.tool.outcome"], "ok")
        self.assertEqual(_mcp_call(ok, "Codex")["status"], "ok")

    def test_service_and_business_counts_are_distinct(self):
        spans = self.normalize(
            [
                tool("mcp__notes__" + name)
                for name in ("lookup", "save", "clean", "scope")
            ]
        )
        stats = _scan_memory_window(
            spans,
            {
                "notes": {
                    "searchTools": ["lookup"],
                    "writeTools": ["save"],
                    "manageTools": ["clean"],
                }
            },
        )["overview"]
        self.assertEqual(
            [
                stats[key]
                for key in ("calls", "operationCalls", "managementCalls", "otherCalls")
            ],
            [4, 2, 1, 1],
        )

    def normalize(self, records, product="NewAgent", namespace="loongsuite-pilot"):
        request = ExportTraceServiceRequest()
        resource = request.resource_spans.add()
        resource.resource.attributes.add(
            key="service.namespace"
        ).value.string_value = namespace
        scope = resource.scope_spans.add()
        for index, record in enumerate(records):
            span = scope.spans.add(
                trace_id=record.get("trace_id", b"x" * 16),
                span_id=(index + 1).to_bytes(8),
                start_time_unix_nano=record.get("start", 10 * index + 1),
                end_time_unix_nano=record.get("end", 10 * index + 2),
            )
            span.status.code = record.get("status", 0)
            for key, value in record.items():
                if key not in {"trace_id", "start", "end", "status"}:
                    attribute = span.attributes.add(key=key).value
                    if type(value) is int:
                        attribute.int_value = value
                    else:
                        attribute.string_value = value
        with patch(
            "apps.core.views.langfuse_ingest.native_agent_product_filter",
            return_value=product,
        ):
            payload = _normalize_otlp_request(
                request, "", agent=SimpleNamespace(agent_product=product)
            )
        normalized = ExportTraceServiceRequest.FromString(payload)
        return [
            {
                "span_id": span.span_id.hex(),
                "trace_id": span.trace_id.hex(),
                "attributes": _attribute_values(span.attributes),
                "status": {"code": span.status.code},
            }
            for span in normalized.resource_spans[0].scope_spans[0].spans
        ]

    def test_memory_and_mcp_consume_the_same_pilot_identity_for_any_agent(self):
        header = "Wall time: 0.1 seconds\nOutput:\n"
        records = [
            tool(
                "lookup",
                header + '{"hits":[{"memory":{"text":"sample"}}]}',
                start=15,
                end=17,
            ),
            discovery("notebook"),
            tool("lookup", header + json.dumps({"result": '{"hits":[]}'})),
            tool(
                "lookup", result_blocks("Error calling tool 'lookup': HTTP error 404")
            ),
            tool("other", **{"mcp.server_id": "catalog"}),
            tool("mcp__another__other"),
        ]
        for product in ("Cursor", "OpenCode", "NewAgent"):
            with self.subTest(product=product):
                spans = self.normalize(records, product)
                self.assertEqual(_mcp_span_info(spans[0]), ("notebook", "lookup"))
                self.assertEqual(_mcp_span_info(spans[-2]), ("catalog", "other"))
                self.assertEqual(_mcp_span_info(spans[-1]), ("another", "other"))
                self.assertEqual(spans[0]["attributes"]["gen_ai.tool.name"], "lookup")
                self.assertEqual(
                    spans[0]["attributes"]["gen_ai.tool.call.result"],
                    records[0]["gen_ai.tool.call.result"],
                )
                result = _scan_memory_window(
                    spans, {"notebook": {"searchTools": ["lookup"]}}
                )
                overview = result["overview"]
                self.assertEqual(overview["calls"], 3)
                self.assertEqual(overview["searchResultCalls"], 2)
                self.assertEqual(overview["searchHitCalls"], 1)
                self.assertEqual(overview["errors"], 1)
                self.assertEqual(overview["unknownStatusCalls"], 2)

    def test_ambiguous_future_and_unrelated_declarations_are_not_evidence(self):
        records = [
            tool("lookup"),
            discovery("one"),
            tool("lookup", trace_id=b"y" * 16),
            tool("lookup", **{"gen_ai.turn.id": "another"}),
            tool("lookup", **{"gen_ai.session.id": "another"}),
            tool("lookup", **{"gen_ai.agent.id": "another"}),
            tool("lookup", **{"gen_ai.tool.type": "builtin"}),
            tool("lookup", result_blocks("MCP tool call cancelled: no approval")),
            tool(
                "lookup",
                result_blocks("MCP tool call requires approval, but policy denied"),
            ),
        ]
        spans = self.normalize(records)
        self.assertFalse(any(_mcp_span_info(span) for span in spans))
        self.assertEqual(
            [span["attributes"]["pilot.tool.outcome"] for span in spans[-2:]],
            ["cancelled", "blocked"],
        )
        for batch in (
            [discovery("one"), discovery("two"), tool("lookup")],
            [{**discovery("one"), "status": 2}, tool("lookup")],
            [tool("tool_search", "{bad json"), tool("lookup")],
            [
                tool("unrelated", discovery("one")["gen_ai.tool.call.result"]),
                tool("lookup"),
            ],
        ):
            self.assertIsNone(_mcp_span_info(self.normalize(batch)[-1]))
        blocked = self.normalize(
            [tool("mcp__one__lookup", **{"tool.result.status": "blocked"})]
        )[0]
        self.assertEqual(_mcp_span_info(blocked), ("one", "lookup"))
        self.assertIsNone(_mcp_call(blocked, "Codex"))
        unrelated = self.normalize(
            [discovery("one"), tool("lookup")], namespace="unrelated"
        )
        self.assertIsNone(_mcp_span_info(unrelated[-1]))

    def test_exit_headers_and_structured_errors_do_not_promote_unknown_to_success(self):
        header = (
            "Chunk ID: abc0\nWall time: 1 seconds\nProcess exited with code 7\nOutput:"
        )
        spans = self.normalize(
            [
                tool("run", header),
                tool("run", "Exit code: 0\nOutput:\n" + header),
                tool("run", "sample\n" + header),
                tool("run", '{"isError":true}'),
                tool("run", header, status=1),
                tool("run", '{"exit_code":0}', status=2),
                tool("run", "[REDACTED]"),
            ]
        )
        self.assertEqual(
            [span["status"]["code"] for span in spans], [0, 0, 0, 0, 1, 2, 0]
        )
        self.assertEqual(
            [span["attributes"].get("pilot.tool.outcome") for span in spans],
            ["error", "ok", None, "error", "error", "error", None],
        )

    def test_http_and_traces_preserve_raw_events_and_explicit_cache_zero(self):
        alias = "gen_ai.usage.cache_write_input_tokens"
        canonical = "gen_ai.usage.cache_creation.input_tokens"
        records = [
            discovery("one"),
            tool("lookup", '{"exit_code":1}'),
            {"gen_ai.span.kind": "LLM", alias: "42"},
            {"gen_ai.span.kind": "LLM", alias: "42", canonical: "0"},
        ]
        entries = [
            {
                **record,
                "event.name": "tool.result" if index < 2 else "llm.response",
                "event.id": str(index),
                "trace_id": "ab" * 16,
                "time_unix_nano": str(10_000_000 * (index + 1)),
            }
            for index, record in enumerate(records)
        ]
        request = _export_batch(
            entries,
            project=("space", "agent"),
            product_filter="Example",
            app="example",
            topic=None,
            call_attributes=_tool_call_attributes(entries),
        )
        fields = [
            _attribute_values(log.attributes)
            for resource in request.resource_logs
            for scope in resource.scope_logs
            for log in scope.log_records
        ]
        spans = self.normalize(records)
        self.assertNotIn("pilot.raw_event", fields[1])
        self.assertEqual(fields[1]["agentic.tool.type"], "mcp")
        self.assertEqual(fields[1]["mcp.server_id"], "one")
        self.assertEqual(fields[1]["error.type"], "tool.error")
        self.assertEqual([entry[canonical] for entry in fields[2:]], [42, 0])
        self.assertEqual(
            [int(span["attributes"][canonical]) for span in spans[2:]], [42, 0]
        )

    @patch("apps.core.views.v2_query.requests.post")
    def test_event_stream_has_a_bounded_default_and_respects_caller_limits(self, post):
        post.return_value.status_code = 200
        post.return_value.headers = {}
        post.return_value.text = ""
        post.return_value.json.return_value = {"rows": [], "columns": []}
        for key, params, expected in (
            ("example.overview.event_stream", {}, {"limit": 1000}),
            ("other.overview.event_stream", {"limit": 10}, {"limit": 10}),
            ("example.tokens.timeseries", {}, {}),
        ):
            AgentDashboardQueryView._execute_query(
                endpoint="http://example.invalid",
                access_token="",
                query_key=key,
                params=params,
            )
            self.assertEqual(post.call_args.kwargs["json"]["params"], expected)
