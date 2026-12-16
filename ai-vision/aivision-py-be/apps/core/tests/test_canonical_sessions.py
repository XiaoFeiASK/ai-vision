"""Canonical session filtering keeps complete turns and consistent measurements."""
from types import SimpleNamespace
from copy import deepcopy
from unittest.mock import Mock, patch

from django.test import SimpleTestCase, override_settings

from apps.core.tests.test_native_sessions import detail, span, usage
from apps.core.trace_query.signoz.provider import SignozTraceProvider
from apps.core.trace_query.types import SessionListQuery, SessionDetailQuery, SessionUsageBatchQuery, TraceQueryServiceError
from apps.core.trace_query.canonical_sessions import CanonicalSessionWindow, _root_evidence_counts, prepare_params
from apps.core.trace_query.native_query import NativeTraceWindow
from apps.core.trace_query.semantics.usage import aggregate_usage
from apps.core.trace_query.signoz.read_model import projection_context
from apps.core.trace_query.signoz.session_read_model import CONTRACT


class CanonicalSessionTests(SimpleTestCase):
    def setUp(self):
        self.provider = SignozTraceProvider()
        snapshot = patch('apps.core.trace_query.signoz.snapshot_window.query_snapshot_window', return_value=None)
        snapshot.start()
        self.addCleanup(snapshot.stop)
        self.space = SimpleNamespace(uuid="space-a", type=2)
        self.params = {"session_semantics": "canonical-trace-v1", "agent_uuid": "agent-a",
                       "agent_product": "sdk-agent", "from": 1790980000000, "to": 1790990000000,
                       "page": 1, "limit": 20}

    def read(self, details, **params):
        with override_settings(AIVISION_QUERY_MODE="raw"), patch.object(
            self.provider, "collect_traces", return_value={"data": details, "meta": {"complete": True}}
        ):
            try:
                return self.provider.list_sessions(SessionListQuery(self.space, None, {**self.params, **params}))
            except TraceQueryServiceError as exc:
                self.fail(f"Canonical session query failed: {exc}")

    def test_selecting_one_matching_turn_keeps_every_turn_and_usage(self):
        first = detail("conversation", 0, attrs={**usage(4, 1, 5), "gen_ai.user.id": "alice",
                         "langfuse.trace.input": "needle", "langfuse.trace.tags": ["review"]})
        second = detail("conversation", 1, attrs={**usage(6, 2, 8), "gen_ai.user.id": "bob",
                          "langfuse.trace.input": "other", "langfuse.trace.output": "last answer"})
        second["spans"][0]["status_code"] = 0
        result = self.read([first, second], username="alice", keyword="NEEDLE", searchType="input")
        self.assertEqual(result["meta"]["sessionSemantics"], "canonical-trace-v1")
        self.assertEqual(len(result["data"]), 1)
        row = result["data"][0]
        self.assertEqual((row["trace_count"], row["span_count"], row["total_tokens"]), (2, 2, 13))
        self.assertEqual(row["matched_trace_ids"], ["trace-0"])
        self.assertEqual(row["user_ids"], ["alice", "bob"])
        self.assertEqual(row["tags"], ["review"])
        self.assertEqual(row.get("trace_status_counts"), {"unset": 1, "ok": 1, "error": 0})
        self.assertEqual(row["session_status"], "unset")

    def test_trace_status_counts_preserve_each_root_status_and_aggregate_precedence(self):
        cases = [
            ([0, 0], "unset", {"unset": 2, "ok": 0, "error": 0}),
            ([1, 1], "ok", {"unset": 0, "ok": 2, "error": 0}),
            ([2, 0], "error", {"unset": 1, "ok": 0, "error": 1}),
            ([1, 0], "unset", {"unset": 1, "ok": 1, "error": 0}),
        ]
        for codes, status, counts in cases:
            traces = [detail("conversation", index) for index in range(len(codes))]
            for trace, code in zip(traces, codes):
                trace["spans"][0]["status_code"] = code
            with self.subTest(codes=codes):
                row = self.read(traces)["data"][0]
                self.assertEqual(row.get("trace_status_counts"), counts)
                self.assertEqual(row["session_status"], status)
                self.assertEqual(sum(row["trace_status_counts"].values()), row["trace_count"])

    def test_trace_status_counts_exclude_failed_child_retries(self):
        trace = detail("conversation")
        child = span("trace-0", "conversation", "retry", parent="span-0", kind="TOOL")
        child["status_code"] = 2
        trace["spans"].append(child)
        row = self.read([trace])["data"][0]
        self.assertEqual(row.get("trace_status_counts"), {"unset": 0, "ok": 1, "error": 0})
        self.assertEqual((row["session_status"], row["trace_count"], row["span_count"]), ("ok", 1, 2))

    def test_root_evidence_distinguishes_completed_unset_from_unfinished_roots(self):
        completed = detail("conversation", 0)
        completed["spans"][0]["status_code"] = 0
        unfinished = detail("conversation", 1, end=False)
        unfinished["spans"][0]["status_code"] = 0
        row = self.read([completed, unfinished])["data"][0]
        self.assertEqual(row["trace_status_counts"], {"unset": 2, "ok": 0, "error": 0})
        self.assertEqual(row["root_status_counts"], {"unset": 2, "ok": 0, "error": 0, "unknown": 0})
        self.assertEqual(row["root_ended_counts"], {"ended": 1, "unfinished": 1})
        self.assertEqual(row["root_error_marked_count"], 0)
        self.assertEqual(row["session_status"], "unset")

    def test_root_evidence_preserves_missing_unrecognized_and_error_marked_roots(self):
        ok = detail("conversation", 0)
        error = detail("conversation", 1)
        error["spans"][0]["status_code"] = 2
        unset_error = detail("conversation", 2, attrs={"langfuse.observation.level": "ERROR"})
        unset_error["spans"][0]["status_code"] = 0
        missing = detail("conversation", 3)
        missing["spans"][0].pop("status_code")
        unrecognized = detail("conversation", 4)
        unrecognized["spans"][0]["status_code"] = "FUTURE"
        row = self.read([ok, error, unset_error, missing, unrecognized])["data"][0]
        self.assertEqual(row["trace_status_counts"], {"unset": 3, "ok": 1, "error": 1})
        self.assertEqual(row["root_status_counts"], {"unset": 1, "ok": 1, "error": 1, "unknown": 2})
        self.assertEqual(row["root_ended_counts"], {"ended": 5, "unfinished": 0})
        self.assertEqual(row["root_error_marked_count"], 2)
        self.assertEqual(row["session_status"], "error")

    def test_root_end_evidence_uses_root_time_not_latest_child_end(self):
        trace = detail("conversation")
        root = trace["spans"][0]
        child = span("trace-0", "conversation", "child", second=3, parent="span-0", kind="TOOL")
        trace["spans"].append(child)
        window = NativeTraceWindow([trace], project_id="space-a", prices=[], include_previews=True)
        row = window.rows[0]
        self.assertEqual(row["root_end_time_unix_nano"], root["end_time_unix_nano"])
        self.assertEqual(row["end_time_unix_nano"], child["end_time_unix_nano"])
        self.assertGreater(int(row["end_time_unix_nano"]), int(row["root_end_time_unix_nano"]))

    def test_root_completion_uses_root_bounds_with_enclosing_child_times(self):
        trace = detail("conversation")
        root = trace["spans"][0]
        root["status_code"] = 0
        root_start = int(root["start_time_unix_nano"])
        root["start_time_unix_nano"] = str(root_start + 900_000_000)
        root["end_time_unix_nano"] = str(root_start + 700_000_000)
        trace["spans"].append(span(
            "trace-0", "conversation", "child", second=0, parent="span-0", kind="TOOL",
        ))

        reversed_row = NativeTraceWindow(
            [trace], project_id="space-a", prices=[], include_previews=True,
        ).rows[0]
        self.assertIsNone(reversed_row["root_end_time_unix_nano"])
        reversed_session = CanonicalSessionWindow(
            [{**reversed_row, "_traceTags": []}],
        ).list(self.params)["data"][0]
        self.assertEqual(reversed_session["root_status_counts"], {
            "unset": 1, "ok": 0, "error": 0, "unknown": 0,
        })
        self.assertEqual(reversed_session["root_ended_counts"], {
            "ended": 0, "unfinished": 1,
        })
        self.assertEqual(reversed_session["session_status"], "unset")

        root["end_time_unix_nano"] = str(root_start + 900_000_000)
        completed_row = NativeTraceWindow(
            [trace], project_id="space-a", prices=[], include_previews=True,
        ).rows[0]
        self.assertEqual(completed_row["root_end_time_unix_nano"], str(root_start + 900_000_000))
        completed_session = CanonicalSessionWindow(
            [{**completed_row, "_traceTags": []}],
        ).list(self.params)["data"][0]
        self.assertEqual(completed_session["root_status_counts"], {
            "unset": 1, "ok": 0, "error": 0, "unknown": 0,
        })
        self.assertEqual(completed_session["root_ended_counts"], {
            "ended": 1, "unfinished": 0,
        })
        self.assertEqual(completed_session["session_status"], "unset")

    def test_legacy_or_partial_rows_omit_root_evidence_without_changing_raw_counts(self):
        trace = detail("conversation")
        trace["spans"][0]["status_code"] = 0
        window = NativeTraceWindow([trace], project_id="space-a", prices=[], include_previews=True)
        row = {**window.rows[0], "_traceTags": []}
        legacy = {key: value for key, value in row.items()
                  if key not in {"root_status", "root_end_time_unix_nano", "root_error_marked"}}
        result = CanonicalSessionWindow([legacy]).list(self.params)["data"][0]
        self.assertNotIn("root_status_counts", result)
        self.assertNotIn("root_ended_counts", result)
        self.assertNotIn("root_error_marked_count", result)
        self.assertEqual(result["trace_status_counts"], {"unset": 1, "ok": 0, "error": 0})
        for name, mutated in (
            ("missing field", {key: value for key, value in row.items() if key != "root_status"}),
            ("contradictory status", {**row, "root_status": "ok"}),
            ("non-string end", {**row, "root_end_time_unix_nano": int(row["root_end_time_unix_nano"])}),
            ("invalid end", {**row, "root_end_time_unix_nano": "not-a-time"}),
            ("non-ascii end", {**row, "root_end_time_unix_nano": "١٢٣"}),
            ("overlong end", {**row, "root_end_time_unix_nano": "0" * 21}),
            ("overflow end", {**row, "root_end_time_unix_nano": str(2**64)}),
            ("end before trace", {**row, "root_end_time_unix_nano": str(int(row["start_time_unix_nano"]) - 1)}),
            ("end after trace", {**row, "root_end_time_unix_nano": str(int(row["end_time_unix_nano"]) + 1)}),
            ("missing trace end", {**row, "end_time_unix_nano": None}),
        ):
            with self.subTest(name=name):
                partial = CanonicalSessionWindow([mutated]).list(self.params)["data"][0]
                self.assertNotIn("root_status_counts", partial)
                self.assertEqual(partial["trace_status_counts"], {"unset": 1, "ok": 0, "error": 0})
        for name, mutated in (
            ("non-string trace start", {**row, "start_time_unix_nano": int(row["start_time_unix_nano"])}),
            ("invalid trace start", {**row, "start_time_unix_nano": "not-a-time"}),
            ("non-string trace end", {**row, "end_time_unix_nano": int(row["end_time_unix_nano"])}),
            ("invalid trace end", {**row, "end_time_unix_nano": "not-a-time"}),
            ("overflow trace end", {**row, "end_time_unix_nano": str(2**64)}),
        ):
            with self.subTest(name=name):
                self.assertIsNone(_root_evidence_counts([mutated]))

    def test_conjunction_is_one_trace_but_aggregate_filters_use_full_session(self):
        first = detail("conversation", 0, attrs={**usage(40, 10, 50), "gen_ai.user.id": "alice", "langfuse.trace.tags": ["review"],
                                                 "langfuse.trace.input": "needle"})
        second = detail("conversation", 1, attrs={**usage(60, 20, 80), "gen_ai.user.id": "bob", "langfuse.trace.tags": ["deploy"]})
        second["spans"][0]["status_code"] = 2
        selected = self.read([first, second], username="alice", tags=["review"], min_trace_count=2,
                             min_total_tokens=130, min_duration_ms=2000, session_status="error")
        self.assertEqual(len(selected["data"]), 1)
        self.assertEqual(selected["data"][0]["matched_trace_ids"], ["trace-0"])
        self.assertEqual(self.read([first, second], username="alice", tags=["deploy"])["data"], [])
        self.assertEqual(self.read([first, second], min_total_tokens=131)["data"], [])
        self.assertEqual(self.read([first, second], session_status="ok")["data"], [])

    def test_unknown_usage_and_unfinished_time_do_not_match_positive_threshold(self):
        known = detail("mixed", 0, attrs=usage(0, 0, 0))
        missing = detail("mixed", 1, end=False)
        row = self.read([known, missing])["data"][0]
        self.assertIsNone(row["total_tokens"])
        self.assertIsNone(row["duration_ms"])
        self.assertEqual(row["coverage"]["knownTokens"], 0)
        self.assertEqual(row["last_activity"], "2026-10-03T00:00:01.000000000Z")
        self.assertEqual(self.read([known, missing], min_total_tokens=100)["data"], [])
        self.assertEqual(self.read([known, missing], min_duration_ms=1)["data"], [])
        self.assertEqual(self.read([known])["data"][0]["total_tokens"], 0)

    def test_tool_only_trace_does_not_invalidate_measured_billable_usage(self):
        known = detail("mixed", 0, attrs=usage(80, 20, 100))
        tool = detail("mixed", 1, kind="TOOL")
        row = self.read([known, tool], min_total_tokens=100)["data"][0]
        self.assertEqual(row["total_tokens"], 100)
        self.assertEqual(row["trace_count"], 2)
        self.assertEqual(self.read([tool], min_total_tokens=100)["data"], [])

    def test_literal_search_preserves_percent_underscore_unicode_and_beyond_preview(self):
        row = detail("Session_%", attrs={"langfuse.trace.input": "中" * 3000 + " İ_%\\ needle"})
        self.assertEqual(len(self.read([row], keyword="İ_%\\ NEEDLE", searchType="input")["data"]), 1)
        self.assertEqual(self.read([row], keyword="any", searchType="input")["data"], [])
        self.assertEqual(len(self.read([row], session_keyword="Session_%")["data"]), 1)
        self.assertEqual(self.read([row], session_keyword="session_%")["data"], [])
        self.assertLessEqual(len(self.read([row])["data"][0]["ioPreview"]["input"]), 1024)

    def test_recorded_dimensions_preserve_whitespace_when_selecting_facets(self):
        row = detail(" session ", attrs={"gen_ai.user.id": " sdk-user ", "langfuse.environment": " staging "})
        result = self.read([row])
        self.assertEqual(result["facets"]["username"], [{"value": " sdk-user ", "count": 1}])
        for field, value in (("username", " sdk-user "), ("env", " staging "),
                             ("session_id", " session "), ("sessionId", " session ")):
            with self.subTest(field=field):
                selected = self.read([row], **{field: value})
                self.assertEqual([item["session_id"] for item in selected["data"]], [" session "])

    def test_facets_count_sessions_and_exclude_only_own_dimension(self):
        traces = [detail("one", 0, attrs={"gen_ai.user.id": "alice", "langfuse.trace.tags": ["a"]}),
                  detail("one", 1, attrs={"gen_ai.user.id": "bob", "langfuse.trace.tags": ["b"]}),
                  detail("two", 2, attrs={"gen_ai.user.id": "alice", "langfuse.trace.tags": ["a"]})]
        result = self.read(traces, username="alice", min_trace_count=2)
        self.assertEqual(result["facets"]["username"], [{"value": "alice", "count": 1}, {"value": "bob", "count": 1}])
        self.assertEqual(result["facets"]["tags"], [{"value": "a", "count": 1}])

    def test_missing_session_is_not_invented_and_ties_are_binary_stable(self):
        first, second, missing = detail("a", 0), detail("z", 1), detail(None, 2)
        second["spans"][0]["start_time_unix_nano"] = first["spans"][0]["start_time_unix_nano"]
        second["spans"][0]["end_time_unix_nano"] = first["spans"][0]["end_time_unix_nano"]
        rows = self.read([second, first, missing])["data"]
        self.assertEqual([row["session_id"] for row in rows], ["a", "z"])

    def test_new_route_rejects_unsupported_raw_filters_and_invalid_numbers(self):
        for extra in ({"filters": []}, {"scene": "old"}, {"min_total_tokens": True}, {"min_duration_ms": "nan"},
                      {"limit": 51}, {"min_trace_count": 0}, {"session_status": "bad"}, {"searchType": "traceId"},
                      {"min_total_tokens": "1.5"}, {"tags": "bad"}, {"orderBy": "trace_count.desc"}):
            with self.subTest(extra=extra), self.assertRaises(TraceQueryServiceError):
                prepare_params({**self.params, **extra})

    def test_http_merge_keeps_marker_and_does_not_append_old_identity_filter(self):
        from apps.core.views.trace_handlers import merge_session_list_params, merge_batch_params
        payload = {"session_semantics": "canonical-trace-v1", "username": "sdk-user", "min_trace_count": 2,
                   "keyword": "needle", "searchType": "output"}
        merged = merge_session_list_params(payload, {})
        self.assertEqual(merged, payload)
        self.assertEqual(merge_batch_params(payload, {})["session_semantics"], "canonical-trace-v1")
        self.assertNotIn("io", merge_session_list_params(payload, {"io": "true", "usage": "true"}))
        self.assertIn("typo", merge_session_list_params({**payload, "typo": True}, {}))

    def test_canonical_detail_groups_by_same_trace_session_and_keeps_original_window(self):
        first, second = detail("session", 0, attrs=usage(4, 1, 5)), detail("other", 1, attrs=usage(6, 2, 8))
        # Child-only membership stays supported by old callers but must not
        # pull an unrelated canonical Trace into the new session list/detail.
        from apps.core.tests.test_native_sessions import span
        second["spans"].append(span("trace-1", "session", "child", second=1, parent="span-1", kind="TOOL"))
        window = NativeTraceWindow([first, second], project_id="space-a")
        with override_settings(AIVISION_QUERY_MODE="raw"), patch.object(
            self.provider, "_window", return_value=(window, {"from": self.params["from"], "to": self.params["to"]})
        ):
            old = self.provider.get_session_detail(SessionDetailQuery(self.space, None, {}, "session"))
            canonical = self.provider.get_session_detail(SessionDetailQuery(self.space, None, self.params, "session"))
            self.assertEqual(old["traceCount"], 2)
            self.assertEqual(canonical["traceCount"], 1)
            self.assertEqual(canonical["timeRange"], {"from": str(self.params["from"]), "to": str(self.params["to"])})
            usage_result = self.provider.get_session_usage_batch(SessionUsageBatchQuery(self.space, None, self.params, ["session"]))
            self.assertEqual(usage_result["data"][0]["totalTokens"], 5)


class CanonicalSessionReadModelTests(SimpleTestCase):
    def setUp(self):
        self.provider = SignozTraceProvider()
        snapshot = patch('apps.core.trace_query.signoz.snapshot_window.query_snapshot_window', return_value=None)
        snapshot.start()
        self.addCleanup(snapshot.stop)
        self.space = SimpleNamespace(uuid="space-a", type=2)
        self.params = {"session_semantics": "canonical-trace-v1", "agent_uuid": "agent-a",
                       "agent_product": "public-product", "from": 1790980000000, "to": 1790990000000,
                       "page": 1, "limit": 20}
        self.query = SessionListQuery(self.space, None, self.params)
        self.details = [detail("session", 0, attrs=usage(4, 1, 5)), detail("session", 1, attrs=usage(6, 2, 8))]
        native = NativeTraceWindow(self.details, project_id="space-a", prices=[], include_previews=True)
        rows = [{**row, "_traceTags": trace["tags"], "_sceneValues": [], "sourceRevision": 1}
                for row, trace in zip(native.rows, native.traces)]
        canonical = CanonicalSessionWindow(rows).list(self.params)
        self.payload = {"supported": True, "data": [{"session_id": "session", "traceCount": 2, "traces": rows,
                        "matchedTraceIds": ["trace-0", "trace-1"]}], "facets": canonical["facets"],
                        "meta": {**canonical["meta"], "contract": CONTRACT, "queryMode": "read_model",
                        "from": self.params["from"], "to": self.params["to"], "space_id": "space-a", "user": "",
                        "agent_uuid": "agent-a", "agent_product": "stored-product", "projection_context": projection_context([])}}
        self.client = Mock()
        self.client._native_performance_capabilities = {'content_projection': 'native-trace-content-v1'}
        self.client.get.return_value = self.payload
        context = patch.object(self.provider, "_context", return_value=(self.client, {"agent_product_filter": "stored-product"}))
        context.start()
        self.addCleanup(context.stop)

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_verified_group_avoids_raw_scan_and_preserves_full_canonical_totals(self):
        with patch.object(self.provider, "collect_traces") as scan:
            result = self.provider.list_sessions(self.query)
        scan.assert_not_called()
        self.assertEqual(result["data"][0]["total_tokens"], 13)
        self.assertEqual(result["meta"]["readModel"]["state"], "ready")
        self.assertEqual(self.client.get.call_args.args[0], "/api/v1/ai-vision/traces/read-model/sessions/page")
        self.assertEqual(self.client.get.call_args.kwargs["params"]["agent_product"], "stored-product")

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_large_session_detail_and_usage_read_only_the_exact_group(self):
        for known, unknown in ((True, False), (True, True), (False, True)):
            with self.subTest(known=known, unknown=unknown):
                first = {**usage(4000000, 1000000, 5000000), "langfuse.observation.cost_details": {"total": "0.012"}}
                second = {**usage(2000000, 1000000, 3000000), "langfuse.observation.cost_details": {"total": "0.008"}}
                raw = [detail("session", 0, attrs=first if known else {}),
                       detail("session", 1, attrs={} if unknown else second)]
                raw[0]["spans"][0]["attributes"]["langfuse.trace.input"] = "x" * (2 << 20)
                window = NativeTraceWindow(raw, project_id="space-a", prices=[], include_previews=True)
                rows = [{**row, "attributes.gen_ai.input.messages": None, "_traceTags": trace["tags"],
                         "_sceneValues": [], "sourceRevision": 1}
                        for row, trace in zip(window.rows, window.traces)]
                self.payload["data"][0]["traces"] = rows
                self.payload["meta"].update(limit=1, windowTotalItems=37)
                query = SessionDetailQuery(self.space, None, {**self.params, "page": 2, "limit": 2}, "session")
                batch = SessionUsageBatchQuery(self.space, None, self.params, ["session", "session"])
                with patch.object(self.provider, "_window", side_effect=AssertionError("whole-window read")), patch(
                    "apps.core.trace_query.signoz.selected_sources.read_selected_sources",
                    side_effect=AssertionError("raw source read"),
                ):
                    result = self.provider.get_session_detail(query)
                    item, = self.provider.get_session_usage_batch(batch)["data"]
                oracle = self.provider._usage_item("session", aggregate_usage(
                    observation for trace in window.traces for observation in trace["observations"]
                ))
                self.assertEqual(result["traceIds"], ["trace-0", "trace-1"])
                self.assertEqual(result["timeRange"], {"from": str(self.params["from"]), "to": str(self.params["to"])})
                self.assertEqual(result["usage"], item)
                self.assertEqual(item, oracle)
                self.assertEqual(item["totalTokens"], None if unknown else 8000000)
                self.assertEqual(item["usage"]["cost"]["total"], None if unknown else "0.02")
                self.assertEqual(item["costCoverage"]["knownCostCalls"], 2 - unknown - (not known))
                self.assertEqual(item["costCoverage"]["knownSubtotal"], "0.02" if not unknown else "0.012" if known else None)
                path, wire = self.client.get.call_args.args[0], self.client.get.call_args.kwargs["params"]
                self.assertTrue(path.endswith("/sessions/page"))
                self.assertEqual((wire["session_id"], wire["page"], wire["limit"]), ("session", 1, 1))
                self.assertNotIn("session_keyword", wire)
                self.assertNotIn("projection_context", result["meta"])

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_detail_and_batch_reject_overlapping_known_and_unknown_cost_calls(self):
        self.payload["meta"]["limit"] = 1
        coverage = self.payload["data"][0]["traces"][0]["usage"]["costCoverage"]
        self.assertEqual(coverage["unknownCalls"], 1)
        coverage.update(knownCostCalls=1, knownSubtotal="12.34")
        operations = (
            lambda: self.provider.get_session_detail(SessionDetailQuery(self.space, None, self.params, "session")),
            lambda: self.provider.get_session_usage_batch(SessionUsageBatchQuery(self.space, None, self.params, ["session"])),
        )
        for operation in operations:
            with self.subTest(operation=operation), self.assertRaises(TraceQueryServiceError) as error:
                operation()
            self.assertEqual(error.exception.code, 3035)

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_unknown_cost_calls_can_retain_a_legitimate_partial_subtotal(self):
        self.payload["meta"]["limit"] = 1
        coverage = self.payload["data"][0]["traces"][0]["usage"]["costCoverage"]
        coverage.update(knownSubtotal="12.34", partialCostSources={"manual": 1})
        result = self.provider.get_session_detail(SessionDetailQuery(self.space, None, self.params, "session"))
        item, = self.provider.get_session_usage_batch(SessionUsageBatchQuery(self.space, None, self.params, ["session"]))["data"]
        self.assertEqual(result["usage"], item)
        self.assertEqual(item["costCoverage"]["knownCostCalls"], 0)
        self.assertEqual(item["costCoverage"]["unknownCalls"], 2)
        self.assertEqual(item["costCoverage"]["knownSubtotal"], "12.34")
        self.assertIsNone(item["usage"]["cost"]["total"])

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_exact_lookup_rejects_substrings_extra_pages_and_incomplete_scope(self):
        mutations = {
            "substring": lambda p: [row.update(session_id="session-suffix") for row in [p["data"][0], *p["data"][0]["traces"]]],
            "extra page": lambda p: p["meta"].update(totalItems=2, totalPages=2, windowTotalItems=2),
            "wrong page": lambda p: p["meta"].update(page=2),
            "wrong user": lambda p: p["meta"].update(user="some-other-user"),
            "wrong product": lambda p: p["meta"].update(agent_product="some-other-product"),
            "wrong agent": lambda p: p["meta"].update(agent_uuid="some-other-agent"),
            "wrong space": lambda p: p["meta"].update(space_id="some-other-space"),
            "out of range": lambda p: p["data"][0]["traces"][0].update(start_time_unix_nano=str(self.params["to"] * 1000000)),
            "incomplete usage": lambda p: p["data"][0]["traces"][0]["usage"].update(costCoverage=[]),
        }
        query = SessionDetailQuery(self.space, None, self.params, "session")
        with patch.object(self.provider, "_window") as scan:
            for name, mutate in mutations.items():
                with self.subTest(name=name):
                    payload = deepcopy(self.payload)
                    payload["meta"]["limit"] = 1
                    mutate(payload)
                    self.client.get.return_value = payload
                    with self.assertRaises(TraceQueryServiceError) as error:
                        self.provider.get_session_detail(query)
                    self.assertEqual(error.exception.code, 3035)
            self.client.get.side_effect = TraceQueryServiceError("forbidden", 3013)
            with self.assertRaises(TraceQueryServiceError) as error:
                self.provider.get_session_detail(query)
            self.assertEqual(error.exception.code, 3013)
        scan.assert_not_called()

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_complete_empty_exact_lookup_preserves_detail_and_batch_behavior(self):
        self.payload.update(data=[], facets={"env": [], "username": [], "tags": []})
        self.payload["meta"].update(limit=1, totalItems=0, totalPages=0)
        with patch.object(self.provider, "_window") as scan:
            with self.assertRaisesRegex(TraceQueryServiceError, "Session not found") as error:
                self.provider.get_session_detail(SessionDetailQuery(self.space, None, self.params, "missing"))
            self.assertEqual(error.exception.code, 3019)
            item, = self.provider.get_session_usage_batch(
                SessionUsageBatchQuery(self.space, None, self.params, ["missing"])
            )["data"]
        scan.assert_not_called()
        self.assertEqual(item["id"], "missing")
        self.assertIsNone(item["totalTokens"])
        self.assertEqual(item["usage"]["unknownReason"], "usage_missing")

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_exact_lookup_uses_authorized_physical_subject_and_keeps_it_private(self):
        self.space.type = 1
        self.payload["meta"].update(limit=1, user="bound-subject")
        query = SessionDetailQuery(self.space, None, {**self.params, "username": "other"}, "session")
        with patch("apps.core.trace_query.signoz.provider.require_default_subject", return_value="bound-subject"):
            result = self.provider.get_session_detail(query)
        wire = self.client.get.call_args.kwargs["params"]
        self.assertEqual(wire["user"], "bound-subject")
        self.assertNotIn("username", wire)
        self.assertNotIn("user", result["meta"])

    @override_settings(AIVISION_QUERY_MODE="raw")
    def test_mode_legacy_never_calls_new_endpoint(self):
        with patch.object(self.provider, "collect_traces", return_value={"data": self.details, "meta": {"complete": True}}):
            result = self.provider.list_sessions(self.query)
        self.client.get.assert_not_called()
        self.assertEqual(result["meta"]["queryMode"], "canonical_session_scan")

    def test_trace_status_counts_match_raw_and_read_model_for_complete_filtered_session(self):
        self.details[0]["spans"][0]["attributes"]["langfuse.trace.input"] = "needle"
        self.details[1]["spans"][0]["status_code"] = 0
        native = NativeTraceWindow(self.details, project_id="space-a", prices=[], include_previews=True)
        rows = [{**row, "_traceTags": trace["tags"], "_sceneValues": [], "sourceRevision": 1}
                for row, trace in zip(native.rows, native.traces)]
        self.payload["data"][0].update(traces=rows, matchedTraceIds=["trace-0"])
        self.client.get.return_value = self.payload
        query = SessionListQuery(self.space, None, {**self.params, "keyword": "needle", "searchType": "input"})
        with override_settings(AIVISION_QUERY_MODE="auto"):
            accelerated = self.provider.list_sessions(query)
        with override_settings(AIVISION_QUERY_MODE="raw"), patch.object(
            self.provider, "collect_traces", return_value={"data": self.details, "meta": {"complete": True}}
        ):
            raw = self.provider.list_sessions(query)
        row = accelerated["data"][0]
        self.assertEqual(row.get("trace_status_counts"), {"unset": 1, "ok": 1, "error": 0})
        self.assertEqual(row.get("root_status_counts"), {"unset": 1, "ok": 1, "error": 0, "unknown": 0})
        self.assertEqual(row.get("root_ended_counts"), {"ended": 2, "unfinished": 0})
        self.assertEqual(row.get("root_error_marked_count"), 0)
        self.assertEqual((row["session_status"], row["trace_count"], row["matched_trace_count"]), ("unset", 2, 1))
        self.assertEqual(accelerated["data"], raw["data"])
        self.assertEqual(accelerated["meta"]["queryMode"], "read_model")
        self.assertEqual(raw["meta"]["queryMode"], "canonical_session_scan")

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_legacy_read_model_rows_without_root_evidence_remain_valid(self):
        payload = deepcopy(self.payload)
        for trace in payload["data"][0]["traces"]:
            for field in ("root_status", "root_end_time_unix_nano", "root_error_marked"):
                trace.pop(field, None)
        self.client.get.return_value = payload
        row = self.provider.list_sessions(self.query)["data"][0]
        self.assertEqual(row["trace_status_counts"], {"unset": 0, "ok": 2, "error": 0})
        self.assertNotIn("root_status_counts", row)
        self.assertNotIn("root_ended_counts", row)
        self.assertNotIn("root_error_marked_count", row)

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_old_disabled_and_stale_api_fall_back_with_identical_semantics(self):
        with patch.object(self.provider, "collect_traces", return_value={"data": self.details, "meta": {"complete": True}}):
            for reason in ("read_model_disabled", "historical_coverage_incomplete", "projection_coverage_stale", "session_page_trace_limit"):
                self.client.get.return_value = {"supported": False, "reason": reason}
                result = self.provider.list_sessions(self.query)
                self.assertEqual(result["data"][0]["total_tokens"], 13)
                self.assertEqual(result["meta"]["readModel"]["reason"], reason)
            self.client.get.side_effect = TraceQueryServiceError("not found", 3019)
            self.assertEqual(self.provider.list_sessions(self.query)["meta"]["readModel"]["reason"], "capability_unavailable")

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_malformed_scopes_groups_metrics_and_facets_fail_explicitly(self):
        mutations = [lambda p: p["meta"].update(space_id="other"), lambda p: p["data"][0].update(traceCount=3),
                     lambda p: p["data"][0].update(matchedTraceIds=["absent"]),
                     lambda p: p["data"][0]["traces"].reverse(),
                     lambda p: p["data"][0]["traces"][0].update(session_id="other"),
                     lambda p: p["data"][0]["traces"][0].update(sourceRevision=True),
                     lambda p: p["data"][0]["traces"][0].pop("root_status"),
                     lambda p: p["data"][0]["traces"][0].update(root_status="unset"),
                     lambda p: p["data"][0]["traces"][0].update(root_status="future"),
                     lambda p: p["data"][0]["traces"][0].update(root_end_time_unix_nano="not-a-time"),
                     lambda p: p["data"][0]["traces"][0]["usage"].update(total="wrong"),
                     lambda p: p["data"][0]["traces"][0]["usage"]["cost"].update(total="NaN"),
                     lambda p: p["data"][0]["traces"][0]["coverage"].update(billableCalls=True),
                     lambda p: p["facets"]["env"][0].update(count=2),
                     lambda p: p["meta"].update(totalItems=2),
                     lambda p: p["data"][0]["traces"][0]["ioPreview"].update(complete=False)]
        for mutation in mutations:
            candidate = deepcopy(self.payload)
            mutation(candidate)
            self.client.get.return_value = candidate
            with self.subTest(mutation=mutation), patch.object(self.provider, "collect_traces") as scan, self.assertRaises(TraceQueryServiceError) as raised:
                self.provider.list_sessions(self.query)
            self.assertEqual(raised.exception.code, 3035)
            scan.assert_not_called()
        self.client.get.side_effect = TraceQueryServiceError("forbidden", 3013)
        with patch.object(self.provider, "collect_traces") as scan, self.assertRaises(TraceQueryServiceError):
            self.provider.list_sessions(self.query)
        scan.assert_not_called()

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_sdk_username_is_not_physical_scope_and_search_uses_python_lower(self):
        self.client.get.return_value = {"supported": False, "reason": "test"}
        from apps.core.trace_query.signoz.session_read_model import query_read_model
        query_read_model(self.provider, SessionListQuery(self.space, None, {**self.params, "username": "sdk-user", "keyword": "İ_%\\"}))
        sent = self.client.get.call_args.kwargs["params"]
        self.assertNotIn("user", sent)
        self.assertEqual(sent["username"], "sdk-user")
        self.assertEqual(sent["keyword"], "İ_%\\".lower())

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_valid_unicode_and_deep_pages_outside_wire_bounds_keep_canonical_scan(self):
        extras = [{field: "界" * 100} for field in ("session_id", "sessionId", "session_keyword", "env", "username")]
        extras += [{"keyword": "界" * 1400}, {"keyword": "İ" * 2000}, {"page": 1000001}]
        for extra in extras:
            field, value = next(iter(extra.items()))
            with self.subTest(field=field, length=len(value) if isinstance(value, str) else value):
                self.client.get.reset_mock()
                with patch.object(self.provider, "collect_traces", return_value={"data": self.details, "meta": {"complete": True}}) as scan:
                    result = self.provider.list_sessions(SessionListQuery(self.space, None, {**self.params, **extra}))
                self.assertEqual(result["meta"]["queryMode"], "canonical_session_scan")
                self.assertEqual(result["meta"]["readModel"]["reason"], "unsupported_wire_bounds")
                self.client.get.assert_not_called()
                scan.assert_called_once()
