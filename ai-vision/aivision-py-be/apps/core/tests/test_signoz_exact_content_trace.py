import json
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import Mock, patch

from django.test import SimpleTestCase, override_settings
from requests import HTTPError

from apps.core.tests.test_trace_query_memory import response
from apps.core.trace_query.memory_budget import consume_bytes, query_memory_scope
from apps.core.trace_query.native_query import NativeTraceWindow
from apps.core.trace_query.service import TraceQueryService
from apps.core.trace_query.signoz.provider import SignozTraceProvider, _SigNozClient
from apps.core.trace_query.types import TraceListQuery, TraceQueryServiceError


class ExactContentTraceTests(SimpleTestCase):
    trace_id = "0123456789abcdef0123456789abcdef"
    detail_path = f"/api/v1/ai-vision/traces/{trace_id}"

    def setUp(self):
        self.provider = SignozTraceProvider()
        self.space = SimpleNamespace(type=1, uuid="space-1")
        self.user = SimpleNamespace(observation_subject_id="collector-user")
        self.config = {"agent_product_filter": "Codex"}
        self.client = Mock(spec=_SigNozClient)
        for target in (
            patch.object(self.provider, "_context", return_value=(self.client, self.config)),
            patch("apps.core.trace_query.signoz.content_trace.get_space_model_prices", return_value=[]),
        ):
            target.start()
            self.addCleanup(target.stop)

        root = {
            "trace_id": self.trace_id, "span_id": "root", "name": "root",
            "start_time_unix_nano": "1000000000", "end_time_unix_nano": "1500000000",
            "space_id": "space-1", "user_id": "collector-user", "agent_product": "Codex",
            "resource": {"aivision.space.id": "space-1", "aivision.agent.id": "agent-1",
                         "deployment.environment.name": "production"},
            "attributes": {"langfuse.user.id": "sdk-user"},
        }
        child = {
            **root, "span_id": "child", "parent_span_id": "root", "name": "Report tool",
            "start_time_unix_nano": "1100000000", "end_time_unix_nano": "1400000000",
            "attributes": {"gen_ai.output.messages": [
                {"type": "file", "filename": "report.pdf", "url": "https://example.test/report.pdf"},
            ]},
        }
        self.detail = {"traceId": self.trace_id, "spans": [root, child]}
        self.count = {"traceId": self.trace_id, "view": "count", "spanCount": 2}

    def query(self, **overrides):
        params = {
            "agent_uuid": "agent-1", "agent_product": "runtime-codex", "from": 1000, "to": 2000,
            "keyword": self.trace_id.upper(), "searchType": "traceId", "content_types": "pdf",
            "content_direction": "output", "fields": ["trace_id"], "page": 1, "limit": 1,
        }
        return TraceListQuery(self.space, self.user, {**params, **overrides})

    def read_only_target(self, path, *, params):
        if path != self.detail_path:
            raise AssertionError(f"Exact filter read beyond target: {path}")
        if "filters" in params:
            self.assertEqual(json.loads(params["filters"]), [
                {"field": "resource.attributes.aivision.agent.id", "op": "=", "value": "agent-1"},
            ])
        else:
            self.assertEqual(params.get("view"), "count")
        self.assertEqual(params, {
            "space_id": "space-1", "agent_product": "Codex", "user": "collector-user",
            "from": 1000, "to": 2000, "media_view": "1", **({"view": "count"} if "view" in params else {}),
            **({"bounded_content": "1"} if "bounded_content" in params else {}),
            **({"filters": params["filters"]} if "filters" in params else {}),
        })
        return self.count if "view" in params else self.detail

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_exact_keyword_matches_nonroot_content_and_combines_canonical_predicates(self):
        # A raw-window call in this fixture would fail before fetching any rows,
        # because another trace has an over-budget body.
        self.client.get.side_effect = self.read_only_target
        query = self.query(env="production", username="sdk-user", filters=[
            {"field": "span_count", "op": ">=", "value": 2},
        ])
        listing = self.provider.query_traces(query)
        self.assertEqual(listing["meta"]["totalItems"], 1)
        self.assertEqual(listing["meta"]["queryMode"], "exact_trace")
        self.assertEqual(listing["data"][0]["trace_id"], self.trace_id)
        self.assertEqual(listing["data"][0]["matchedContentTypes"], ["pdf"])
        self.assertEqual(listing["facets"]["env"], [{"value": "production", "count": 1}])
        self.assertEqual(listing["facets"]["username"], [{"value": "sdk-user", "count": 1}])
        self.assertEqual(self.provider.list_facets(query)["data"], listing["facets"])
        self.assertEqual(self.client.get.call_count, 6)
        self.assertEqual([(call.kwargs["params"].get("view"), "filters" in call.kwargs["params"])
                          for call in self.client.get.call_args_list], [("count", True), (None, True), ("count", False)] * 2)
        self.assertEqual([call.kwargs["params"].get("bounded_content")
                          for call in self.client.get.call_args_list], [None, "1", None] * 2)

    def test_outline_hints_use_authorized_sources_from_the_existing_large_trace_read(self):
        root, report = self.detail["spans"]
        self.detail["spans"] = [root, *[
            {**root, "span_id": f"other-{index}", "parent_span_id": "root", "attributes": {}}
            for index in range(150)
        ], report]
        self.count["spanCount"] = 152
        self.client.get.side_effect = self.read_only_target
        expected = {"topic": "pdf", "spanId": "child", "spanStartNs": "1100000000", "direction": "output"}

        # Current exact-detail and raw storage responses may omit row revisions.
        listing = self.provider.query_traces(self.query())
        self.assertEqual(listing["meta"]["matchedContentSources"], {self.trace_id: [expected]})
        self.assertEqual(listing["meta"]["totalItems"], 1)
        self.assertEqual(self.client.get.call_count, 3)

        report["source_row_revision"] = "47"
        listing = self.provider.query_traces(self.query())
        self.assertEqual(listing["meta"]["matchedContentSources"], {
            self.trace_id: [{**expected, "sourceRevision": "47"}],
        })
        self.assertEqual(self.client.get.call_count, 6)

        out_of_page = self.provider.query_traces(self.query(page=2))
        self.assertEqual(out_of_page["meta"]["totalItems"], 1)
        self.assertNotIn("matchedContentSources", out_of_page["meta"])
        viewer = self.provider.query_traces(replace(self.query(), allow_sensitive_media=False))
        self.assertEqual(viewer["meta"]["totalItems"], 0)
        self.assertNotIn("matchedContentSources", viewer["meta"])
        root["attributes"]["agentic.tool.type"] = "mcp"
        viewer = self.provider.query_traces(replace(
            self.query(content_types="pdf,mcp", content_mode="any"), allow_sensitive_media=False,
        ))
        self.assertEqual(viewer["data"][0]["matchedContentTypes"], ["mcp"])
        self.assertEqual(viewer["meta"]["matchedContentSources"], {self.trace_id: [
            {"topic": "mcp", "spanId": "root", "spanStartNs": "1000000000"},
        ]})

    def test_outline_discloses_only_the_current_readers_media_permission(self):
        service = TraceQueryService()
        service.register_provider("signoz", self.provider, source_systems=("signoz",))
        outline = {"traceId": self.trace_id, "view": "outline", "spans": [], "meta": {"complete": True}}
        with patch.object(self.provider, "get_trace_detail", return_value=outline), patch(
            "apps.core.trace_query.service.media_redaction_required", side_effect=[False, True],
        ):
            for expected in (True, False):
                result = service.get_trace_detail(
                    space=self.space, user=self.user, trace_id=self.trace_id, query_params={},
                    source_system_override="signoz",
                )
                self.assertIs(result["meta"]["canReadSensitiveContent"], expected)
        self.assertNotIn("canReadSensitiveContent", outline["meta"])

    def test_structured_exact_id_filter_uses_single_trace_for_each_accepted_shape(self):
        self.client.get.side_effect = self.read_only_target
        for filters in (
            [{"field": "trace_id", "op": "=", "value": self.trace_id}],
            json.dumps([{"field": "trace_id", "op": "eq", "value": self.trace_id}]),
            {"field": "trace_id", "operator": "eq", "value": self.trace_id},
            json.dumps({"trace_id": self.trace_id}),
        ):
            with self.subTest(filters=filters):
                query = self.query(keyword=self.trace_id[:8], filters=filters)
                result = self.provider.query_traces(query)
                self.assertEqual([row["trace_id"] for row in result["data"]], [self.trace_id])
                self.assertEqual(result["meta"]["queryMode"], "exact_trace")
                self.assertEqual(self.provider.list_facets(query)["data"], result["facets"])

    def test_contradictory_exact_id_predicates_need_no_trace_body(self):
        for params in (
            {"trace_id": self.trace_id, "filters": {"trace_id": "f" * 32}},
            {"keyword": "f" * 32, "filters": {"trace_id": self.trace_id}},
            {"keyword": "1234abcd", "filters": {"trace_id": self.trace_id}},
            {"keyword": "", "filters": {"trace_id": self.trace_id.upper()}},
        ):
            with self.subTest(params=params):
                result = self.provider.query_traces(self.query(**params))
                self.assertEqual(result["meta"]["totalItems"], 0)
                self.assertTrue(all(not values for values in result["facets"].values()))
        self.client.get.assert_not_called()

    def test_single_session_member_with_a_content_filter_keeps_the_exact_read(self):
        self.client.get.side_effect = self.read_only_target
        query = self.query(
            purpose="session_members", keyword="",
            filters=[{"field": "trace_id", "op": "in", "value": [self.trace_id]}],
        )
        result = self.provider.query_traces(query)
        self.assertTrue(result["meta"]["complete"])
        self.assertEqual(result["meta"]["queryMode"], "exact_trace")
        self.assertEqual(result["data"][0]["matchedContentTypes"], ["pdf"])
        self.assertEqual(self.client.get.call_count, 3)
        self.assertTrue(all("bounded_content" not in call.kwargs["params"] for call in self.client.get.call_args_list))

    def test_exact_alias_composes_with_content_misses_and_out_of_range_page(self):
        self.client.get.side_effect = self.read_only_target
        for overrides, total in (
            ({"content_direction": "input"}, 0), ({"username": "someone-else"}, 0), ({"page": 2}, 1),
        ):
            with self.subTest(overrides=overrides):
                result = self.provider.query_traces(self.query(traceId=self.trace_id, keyword="", **overrides))
                self.assertEqual(result["data"], [])
                self.assertEqual(result["meta"]["totalItems"], total)
        redacted = replace(self.query(), allow_sensitive_media=False)
        self.assertEqual(self.provider.query_traces(redacted)["meta"]["totalItems"], 0)
        self.assertEqual(self.provider.list_facets(redacted)["data"]["env"], [])

    def test_exact_hidden_file_filters_skip_the_body_after_scope_validation(self):
        self.client.get.side_effect = TraceQueryServiceError("Trace response exceeds the byte budget", 3036)
        for params in (
            {"content_types": "pdf"},
            {"content_types": "", "content_direction": "output"},
            {"content_types": "pdf,conversation", "content_mode": "all"},
        ):
            with self.subTest(params=params):
                query = replace(self.query(**params), allow_sensitive_media=False)
                listing = self.provider.query_traces(query)
                self.assertEqual(listing["data"], [])
                self.assertTrue(listing["meta"]["complete"])
                self.assertEqual(listing["meta"]["totalItems"], 0)
                self.assertEqual(self.provider.list_facets(query)["data"], listing["facets"])
        self.provider._context.assert_called()
        self.client.get.assert_not_called()

    def test_exact_any_keeps_visible_operations_for_viewers(self):
        self.detail["spans"][0]["attributes"]["gen_ai.operation.name"] = "chat"
        self.client.get.side_effect = self.read_only_target
        query = replace(
            self.query(content_types="pdf,conversation", content_mode="any"),
            allow_sensitive_media=False,
        )
        listing = self.provider.query_traces(query)
        self.assertEqual(listing["data"][0]["matchedContentTypes"], ["conversation"])
        self.assertEqual(self.client.get.call_count, 3)

    def test_broad_hidden_file_filters_skip_the_raw_snapshot(self):
        self.client.get.side_effect = TraceQueryServiceError("Trace response exceeds the byte budget", 3036)
        for mode in ("auto", "raw"):
            for keyword, types, operator in (("", "pdf", "all"), (self.trace_id[:8], "pdf", "any"),
                                              ("", "pdf,mcp", "all"), ("", "", "all")):
                with self.subTest(mode=mode, keyword=keyword, types=types, operator=operator), override_settings(
                    AIVISION_QUERY_MODE=mode,
                ):
                    query = replace(
                        self.query(keyword=keyword, content_types=types, content_mode=operator),
                        allow_sensitive_media=False,
                    )
                    listing = self.provider.query_traces(query)
                    self.assertEqual(listing["data"], [])
                    self.assertEqual(listing["meta"]["totalItems"], 0)
                    self.assertTrue(listing["meta"]["complete"])
                    facets = self.provider.list_facets(query)
                    self.assertEqual(facets["data"], listing["facets"])
                    self.assertTrue(all(not values for values in facets["data"].values()))
                    self.assertTrue(facets["meta"]["complete"])
        self.provider._context.assert_called()
        self.client.get.assert_not_called()

    def test_broad_hidden_file_filters_keep_authorization_and_validation(self):
        viewer = replace(self.query(keyword=""), allow_sensitive_media=False)
        with patch.object(self.provider, "_params", side_effect=TraceQueryServiceError("missing read scope", 3027)):
            for method in (self.provider.query_traces, self.provider.list_facets):
                with self.assertRaisesMessage(TraceQueryServiceError, "missing read scope"):
                    method(viewer)
        invalid = replace(self.query(keyword="", searchType="unknown"), allow_sensitive_media=False)
        for method in (self.provider.query_traces, self.provider.list_facets):
            with self.assertRaisesMessage(TraceQueryServiceError, "Unsupported trace search type"):
                method(invalid)
        self.client.get.assert_not_called()

    @override_settings(AIVISION_QUERY_MODE="raw")
    def test_broad_raw_any_keeps_visible_mcp_matches_for_viewers(self):
        self.detail["spans"][0]["attributes"]["agentic.tool.type"] = "mcp"
        window = NativeTraceWindow([self.detail], project_id=self.space.uuid)
        query = replace(
            self.query(keyword=self.trace_id[:8], content_types="pdf,mcp", content_mode="any"),
            allow_sensitive_media=False,
        )
        with patch(
            "apps.core.trace_query.signoz.snapshot_window.query_snapshot_window",
            return_value=(window, {"complete": True, "queryMode": "raw_snapshot"}),
        ) as snapshot:
            listing = self.provider.query_traces(query)
            self.assertEqual(listing["data"][0]["matchedContentTypes"], ["mcp"])
            self.assertEqual(self.provider.list_facets(query)["data"], listing["facets"])
        self.assertEqual(snapshot.call_count, 2)
        self.assertTrue(all(call.kwargs["raw"] for call in snapshot.call_args_list))

    def test_authoritative_absence_is_complete(self):
        self.client.get.return_value = {**self.count, "spanCount": 0}
        result = self.provider.query_traces(self.query())
        self.assertEqual(result["data"], [])
        self.assertEqual(result["meta"]["totalItems"], 0)
        self.assertTrue(result["meta"]["complete"])
        self.assertTrue(all(not values for values in result["facets"].values()))
        self.assertEqual(self.client.get.call_args.args, (self.detail_path,))
        self.client.post.assert_not_called()

    @override_settings(AIVISION_QUERY_MODE="raw")
    def test_raw_capacity_failure_propagates(self):
        self.client.get.side_effect = [self.count, TraceQueryServiceError("Trace response exceeds the byte budget", 3036)]
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.query_traces(self.query())
        self.assertEqual(error.exception.code, 3036)
        self.assertIn("The selected Trace", error.exception.message)
        self.assertEqual(self.client.get.call_count, 2)
        self.client.post.assert_not_called()
        self.assertNotIn("bounded_content", self.client.get.call_args.kwargs["params"])

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_exact_row_limit_skips_body_and_prepares_only_with_original_predicate(self):
        self.client.get.return_value = {**self.count, "spanCount": 10001}
        self.client._native_performance_capabilities = {"prepared_content_sources": True}
        self.client.post.return_value = {"supported": False, "reason": "preparation_not_found"}
        for method in (self.provider.query_traces, self.provider.list_facets):
            self.client.reset_mock()
            with self.assertRaises(TraceQueryServiceError) as error:
                method(self.query())
            self.assertEqual(error.exception.code, 3039)
            self.client.get.assert_called_once()
            self.assertEqual(self.client.get.call_args.kwargs["params"]["view"], "count")
            body = self.client.post.call_args.kwargs["payload"]
            self.assertEqual(body["agent_uuid"], "agent-1")
            self.assertEqual(body["query_spec"]["keyword"], self.trace_id)
            self.assertEqual(body["query_spec"]["content_types"], "pdf")

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_legacy_row_limit_is_only_capacity_for_a_bounded_content_body(self):
        client = _SigNozClient({"endpoint": "http://example.invalid"})
        client._native_performance_capabilities = {"prepared_content_sources": True}
        self.provider._context.return_value = client, self.config
        message = "query exceeds the 500 row result limit; narrow the time range or filters"

        def rejected(text):
            return response(json.dumps({"error": {"code": "invalid_input", "message": text}}).encode(), status=400)

        with patch("requests.get", return_value=rejected(message)) as get, patch.object(
            client, "post", return_value={"supported": False, "reason": "preparation_not_found"},
        ) as post:
            with self.assertRaises(TraceQueryServiceError) as error:
                self.provider.query_traces(self.query(agent_uuid=None))
            self.assertEqual(error.exception.code, 3039)
            self.assertEqual(get.call_args.kwargs["params"]["bounded_content"], "1")
            post.assert_called_once()
        for raw, text in ((True, message), (False, "invalid filter"), (False, message + " (other)")):
            with override_settings(AIVISION_QUERY_MODE="raw" if raw else "auto"), patch(
                "requests.get", return_value=rejected(text),
            ), patch.object(client, "post") as post:
                with self.assertRaises(HTTPError):
                    self.provider.query_traces(self.query(agent_uuid=None))
                post.assert_not_called()

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_exact_body_and_inspection_limits_recover_both_lists_and_facets_with_original_scope(self):
        def prepared_unknown(path, *, payload, headers):
            scope = {key: value for key, value in payload.items() if key != "query_spec"}
            contract = "native-trace-list-prepared-v1"
            proof = {"query_id": "a" * 64, "query_spec": payload["query_spec"]}
            return {
                **proof, "supported": True, "contract": contract, "state": "ready", "scope": scope,
                "data": [], "facets": {"env": [], "scene": [], "username": [], "tags": []},
                "meta": {**proof, **scope, "complete": True, "singleSnapshot": True, "queryContract": contract,
                         "page": 1, "limit": 1, "totalItems": 0, "totalPages": 0, "windowTotalItems": 1,
                         "partialItems": 1, "incompleteItems": 1},
            }

        self.client._native_performance_capabilities = {"prepared_content_sources": True}
        self.client.post.side_effect = prepared_unknown
        viewer = replace(self.query(content_types="pdf,mcp", content_mode="any"), allow_sensitive_media=False)
        for method in (self.provider.query_traces, self.provider.list_facets):
            for query in (viewer, self.query()):
                with self.subTest(method=method.__name__, media=query.allow_sensitive_media), patch(
                    "apps.core.trace_query.content._MAX_MEDIA_SCAN_NODES", 1,
                ):
                    self.client.reset_mock()
                    self.client.get.side_effect = (
                        self.read_only_target if query.allow_sensitive_media
                        else [self.count, TraceQueryServiceError("Trace response exceeds capacity", 3036)]
                    )
                    result = method(query)
                    self.assertFalse(result["meta"]["complete"])
                    self.assertEqual(result["meta"]["incompleteItems"], 1)
                    self.assertNotIn("matchedContentSources", result["meta"])
                    self.client.post.assert_called_once()
                    call = self.client.post.call_args
                    self.assertTrue(call.args[0].endswith("/list-prepare"))
                    body = call.kwargs["payload"]
                    self.assertEqual((body["space_id"], body["user"], body["agent_product"], body["agent_uuid"]),
                                     ("space-1", "collector-user", "Codex", "agent-1"))
                    self.assertEqual((body["from"], body["to"]), (1000, 2000))
                    self.assertEqual(body["query_spec"]["keyword"], self.trace_id)
                    self.assertEqual(body["query_spec"]["content_types"], query.get_param("content_types"))
                    self.assertIs(body["query_spec"]["_allow_sensitive_media"], query.allow_sensitive_media)

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_facet_witness_capacity_uses_preparation_without_retrying_a_raw_window(self):
        query = self.query(keyword=self.trace_id[:8], content_types="", content_direction="any")
        self.client.get.side_effect = TraceQueryServiceError("Summary row too large", 3036)
        self.client.post.return_value = {"supported": False, "reason": "preparation_not_found"}
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.list_facets(query)
        self.assertEqual(error.exception.code, 3039)
        self.client.get.assert_called_once()
        self.client.post.assert_called_once()
        self.assertTrue(self.client.post.call_args.args[0].endswith("/list-prepare"))
        self.client.reset_mock()
        with query_memory_scope(max_bytes=1), self.assertRaises(TraceQueryServiceError) as error:
            consume_bytes(1)
            self.provider.list_facets(query)
        self.assertEqual(error.exception.code, 3036)
        self.client.post.assert_not_called()

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_exact_capacity_does_not_mask_request_budget_or_non_list_and_scope_errors(self):
        member = self.query(purpose="session_members", trace_id=self.trace_id)
        for method in (self.provider.query_traces, self.provider.list_facets):
            for query, code, exhausted in (
                (self.query(), 3036, True), (member, 3036, False), (self.query(), 3035, False),
                (self.query(), 3037, False), (self.query(), 3011, False),
            ):
                with self.subTest(method=method.__name__, code=code, exhausted=exhausted), query_memory_scope(max_bytes=1):
                    if exhausted:
                        consume_bytes(1)
                    self.client.get.side_effect = [self.count, TraceQueryServiceError("Unable to read Trace", code)]
                    with self.assertRaises(TraceQueryServiceError) as error:
                        method(query)
                    self.assertEqual(error.exception.code, code)
                    self.client.post.assert_not_called()

    def test_inconsistent_scope_or_incomplete_bodies_fail_closed(self):
        root, child = self.detail["spans"]
        for replacement in (
            {"start_time_unix_nano": "999999999"}, {"start_time_unix_nano": "2000000000"},
            {"space_id": "another-space"}, {"user_id": "another-user"}, {"agent_product": "another-product"},
            {"resource": {**child["resource"], "aivision.agent.id": "another-agent"}},
            {"span_id": "root"}, {"trace_id": "f" * 32},
        ):
            with self.subTest(replacement=replacement):
                self.client.get.side_effect = [self.count, {**self.detail, "spans": [root, {**child, **replacement}]}, self.count]
                with self.assertRaises(TraceQueryServiceError) as error:
                    self.provider.query_traces(self.query())
                self.assertEqual(error.exception.code, 3035)
        for detail, count in (
            ({**self.detail, "spans": [root]}, self.count),
            ({**self.detail, "view": "outline"}, self.count),
            (TraceQueryServiceError("Telemetry record not found", 3019), self.count),
            (self.detail, TraceQueryServiceError("Telemetry record not found", 3019)),
        ):
            self.client.get.side_effect = [self.count, detail, count]
            with self.assertRaises(TraceQueryServiceError) as error:
                self.provider.query_traces(self.query())
            self.assertEqual(error.exception.code, 3035)

    def test_oversized_trace_for_different_agent_is_excluded_before_reading_body(self):
        self.client.get.side_effect = [{**self.count, "spanCount": 0},
                                      TraceQueryServiceError("Trace response exceeds the byte budget", 3036)]
        result = self.provider.query_traces(self.query())
        self.assertEqual(result["data"], [])
        self.assertEqual(result["meta"]["totalItems"], 0)
        self.client.get.assert_called_once()
        call = self.client.get.call_args
        self.assertEqual(call.args, (self.detail_path,))
        self.assertEqual(call.kwargs["params"]["view"], "count")
        self.assertEqual(json.loads(call.kwargs["params"]["filters"])[0]["value"], "agent-1")

    def test_agent_filtered_body_cannot_claim_completeness_for_a_mixed_agent_trace(self):
        self.client.get.side_effect = [
            {**self.count, "spanCount": 1}, {**self.detail, "spans": self.detail["spans"][:1]}, self.count,
        ]
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.query_traces(self.query())
        self.assertEqual(error.exception.code, 3035)
        self.assertNotIn("filters", self.client.get.call_args.kwargs["params"])

    def test_pre_count_storage_uses_exact_legacy_summary(self):
        self.client.get.side_effect = [self.detail, {"data": [{"trace_id": self.trace_id, "span_count": 2}]}]
        self.assertEqual(self.provider.query_traces(self.query())["meta"]["totalItems"], 1)
        self.assertEqual(self.client.get.call_args.args, ("/api/v1/ai-vision/traces",))
        self.assertEqual(self.client.get.call_args.kwargs["params"]["trace_id"], self.trace_id)

    def test_query_without_agent_keeps_two_call_path(self):
        self.client.get.side_effect = [self.detail, self.count]
        result = self.provider.query_traces(self.query(agent_uuid=None))
        self.assertEqual(result["meta"]["totalItems"], 1)
        self.assertEqual(self.client.get.call_count, 2)
        self.assertTrue(all("filters" not in call.kwargs["params"] for call in self.client.get.call_args_list))

    @override_settings(AIVISION_QUERY_MODE="auto")
    def test_partial_id_uses_preparation_on_legacy_storage_and_unfiltered_lookup_keeps_default_pipeline(self):
        self.client._native_performance_capabilities = {"prepared_content_sources": True}
        with patch.object(self.provider, "_query_traces_legacy", side_effect=AssertionError("raw scan")), patch(
            "apps.core.trace_query.signoz.list_preparation.query_prepared_list", return_value={"meta": {}},
        ) as prepared:
            self.provider.query_traces(self.query(keyword=self.trace_id[:12]))
            prepared.assert_called_once()
            self.assertEqual(prepared.call_args.args[1].query_params["content_types"], "pdf")
            with patch("apps.core.trace_query.signoz.read_model.query_read_model",
                       return_value=({"meta": {}}, {})) as projection:
                self.provider.query_traces(self.query(content_types="", content_direction="any"))
                projection.assert_called_once()
            prepared.assert_called_once()
        self.client.get.assert_not_called()
