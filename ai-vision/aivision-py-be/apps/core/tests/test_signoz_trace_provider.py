import io
import json
from threading import BoundedSemaphore, Event
from types import SimpleNamespace
from unittest.mock import Mock, patch

import requests
from django.http import QueryDict
from django.test import SimpleTestCase, override_settings
from rest_framework.test import APIRequestFactory, force_authenticate

from apps.core.trace_query.memory_budget import TraceQueryMemoryMiddleware
from apps.core.trace_query.signoz.provider import SignozTraceProvider
from apps.core.trace_query.types import (
    ObservationDetailQuery,
    SessionIOBatchQuery,
    SessionIOQuery,
    SessionUsageBatchQuery,
    SpanBatchQuery,
    TraceDetailQuery,
    TraceIOBatchQuery,
    TraceListQuery,
    TraceQueryServiceError,
    TraceUsageBatchQuery,
)
from apps.core.views.trace_unified import UnifiedTraceDetailView


class SigNozTraceProviderTests(SimpleTestCase):
    def setUp(self):
        self.provider = SignozTraceProvider()
        self.space = SimpleNamespace(type=1, uuid="space-1")
        self.user = SimpleNamespace(observation_subject_id="10001")
        self.config = {
            "endpoint": "http://signoz-query:8080",
            "api_key": "test-key",
            "agent_product_filter": "Codex",
        }

    @staticmethod
    def _response(payload, status_code=200):
        response = Mock(status_code=status_code)
        response.json.return_value = payload
        response.headers = {}
        response.iter_content.return_value = [json.dumps(response.json.return_value).encode()]
        response.raise_for_status.side_effect = None
        return response

    @patch("apps.core.trace_query.signoz.provider.get_space_model_prices", return_value=[])
    @patch.object(SignozTraceProvider, "_context")
    def test_outline_reconciles_growth_past_4096_without_reading_bodies(self, context, _prices):
        client = Mock()
        context.return_value = client, self.config
        spans = [{
            "trace_id": "trace-1", "span_id": f"{i + 1:016x}", "name": "step",
            "parent_span_id": "0000000000000001" if i else "",
            "start_time_unix_nano": str(1_000_000_000 + i),
            "resource": {"aivision.space.id": "space-1"},
        } for i in range(4097)]
        count = {"traceId": "trace-1", "view": "count", "spanCount": len(spans)}
        client.get.side_effect = [
            {"traceId": "trace-1", "view": "outline", "spans": spans[:-1]}, count,
            {"traceId": "trace-1", "view": "outline", "spans": spans}, count,
        ]
        detail = self.provider.get_trace_detail(TraceDetailQuery(
            self.space, self.user, {"allow_outline": "1", "from": 1000, "to": 2000}, "trace-1",
        ))
        self.assertEqual(detail["view"], "outline")
        self.assertTrue(detail["meta"]["complete"])
        self.assertEqual(detail["meta"]["expectedSpanCount"], 4097)
        self.assertEqual([s["span_id"] for s in detail["spans"]], [s["span_id"] for s in spans])
        self.assertFalse(detail["meta"]["fullPreviewAvailable"])
        self.assertEqual([call.kwargs["params"]["view"] for call in client.get.call_args_list],
                         ["outline", "count", "outline", "count"])

    @patch("apps.core.trace_query.signoz.provider.get_space_model_prices", return_value=[])
    @patch.object(SignozTraceProvider, "_context")
    def test_oversized_parent_keeps_complete_outline_and_direct_child_access(self, context, _prices):
        from copy import deepcopy

        client = Mock()
        context.return_value = client, self.config
        common = {
            "trace_id": "trace-1", "start_time_unix_nano": "1000000000",
            "resource": {"aivision.space.id": "space-1", "aivision.agent.id": "agent-1"},
        }
        parent = {
            **common, "span_id": "root", "name": "oversized", "parent_span_id": "",
            "attributes": {}, "source_row_revision": "1", "contentUnavailableReason": "span_payload_limit",
            "outline_pricing_evidence": "clipped", "outline_environment_evidence": "clipped",
        }
        child = {
            **common, "span_id": "child", "name": "model", "parent_span_id": "root",
            "attributes": {"langfuse.observation.type": "GENERATION", "gen_ai.usage.total_tokens": 42},
            "source_row_revision": "2", "outline_pricing_evidence": "complete",
        }
        outline = {
            "traceId": "trace-1", "view": "outline", "spans": [parent, child],
            # Even a contradictory whole-trace hint must not trigger a body read.
            "fullPreviewAvailable": True,
        }
        count = {"traceId": "trace-1", "view": "count", "spanCount": 2}
        params = {"from": 1000, "to": 2000, "agent_uuid": "agent-1"}
        client.get.side_effect = [deepcopy(outline), count, deepcopy(outline), count]
        query = TraceDetailQuery(self.space, self.user, {**params, "allow_outline": "1"}, "trace-1")
        tree = self.provider.get_trace_detail(query)
        self.assertTrue(tree["meta"]["complete"])
        self.assertFalse(tree["meta"]["fullPreviewAvailable"])
        self.assertEqual(tree["spans"][0]["contentUnavailableReason"], "span_payload_limit")
        self.assertEqual(tree["spans"][1]["parent_span_id"], "root")
        self.assertNotIn("contentUnavailableReason", tree["spans"][1])
        self.assertIsNone(tree["semantics"]["reportedUsage"])
        self.assertIsNone(tree["semantics"]["environment"])
        client.post.return_value = {"spans": [
            {**child, "attributes": {**child["attributes"], "langfuse.observation.output": "answer"}},
        ]}
        detail = self.provider.get_observation_detail(ObservationDetailQuery(
            self.space, self.user, {**params, "lookup": "direct"}, "child", "trace-1",
        ))
        self.assertEqual(detail["attributes"]["langfuse.observation.output"], "answer")
        self.assertEqual(detail["usage"]["total"], 42)
        self.assertEqual(client.post.call_args.kwargs["payload"]["span_ids"], ["child"])

        parent["resource"] = {"aivision.space.id": "space-1", "aivision.agent.id": "other"}
        client.get.side_effect = [outline]
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.get_trace_detail(query)
        self.assertEqual(error.exception.code, 3019)

    @patch("apps.core.trace_query.signoz.provider.get_space_model_prices", return_value=[])
    @patch.object(SignozTraceProvider, "_context")
    def test_legacy_drawer_reuses_full_detail_and_checks_its_scoped_count(self, context, _prices):
        client = Mock()
        context.return_value = client, self.config
        root = {
            "trace_id": "trace-1", "span_id": "root", "name": "root",
            "start_time_unix_nano": "1000000000", "payload": None,
            "attributes": {"langfuse.observation.input": "full input"},
            "resource": {"aivision.space.id": "space-1", "aivision.agent.id": "agent-1"},
        }
        spans = [root] + [{**root, "span_id": sid, "parent_span_id": "root"} for sid in ("a", "b")]
        count = {"data": [{"trace_id": "foreign", "span_count": 99}, {"trace_id": "trace-1", "span_count": 3}]}
        params = {"allow_outline": "1", "media_view": "1", "agent_uuid": "agent-1", "from": 1000, "to": 2000}
        query = TraceDetailQuery(self.space, self.user, params, "trace-1")
        # Simulate a flush between the first legacy full read and its count.
        client.get.side_effect = [
            {"traceId": "trace-1", "spans": spans[:2]}, count,
            {"traceId": "trace-1", "spans": spans}, count,
        ]
        detail = self.provider.get_trace_detail(query)
        self.assertNotIn("view", detail)
        self.assertEqual(detail["semantics"]["input"], "full input")
        self.assertEqual([span["span_id"] for span in detail["spans"]], ["root", "a", "b"])
        self.assertTrue(detail["meta"]["complete"])
        self.assertEqual(detail["meta"]["expectedSpanCount"], 3)
        read, poll = client.get.call_args_list[:2]
        self.assertEqual(client.get.call_args_list, [read, poll, read, poll])
        self.assertEqual(read.kwargs["params"]["view"], "outline")
        self.assertEqual(poll.args, ("/api/v1/ai-vision/traces",))
        self.assertEqual(poll.kwargs["params"], {
            **{k: v for k, v in read.kwargs["params"].items() if k not in ("media_view", "view")},
            "trace_id": "trace-1", "page": 1, "limit": 1,
        })

        for replacement, code in (
            ({"trace_id": "foreign"}, 3035), ({"resource": {"aivision.space.id": "foreign"}}, 3019),
            ({"span_id": "root"}, 3035),
        ):
            with self.subTest(replacement=replacement):
                client.reset_mock()
                client.get.side_effect = [{"traceId": "trace-1", "spans": [root, {**spans[1], **replacement}]}]
                with self.assertRaises(TraceQueryServiceError) as error:
                    self.provider.get_trace_detail(query)
                self.assertEqual(error.exception.code, code)
                client.get.assert_called_once()

        for listing in ({"view": "count", "spanCount": 3}, {"data": [None]},
                        {"data": [{"trace_id": "foreign", "span_count": 3}]},
                        {"data": [{"trace_id": "trace-1", "span_count": 3}] * 2}):
            with self.subTest(listing=listing):
                client.get.side_effect = [{"traceId": "trace-1", "spans": spans}, listing]
                with self.assertRaises(TraceQueryServiceError) as error:
                    self.provider.get_trace_detail(query)
                self.assertEqual((error.exception.code, error.exception.reason), (3035, "invalid_snapshot"))

    @patch("apps.core.trace_query.signoz.provider.get_space_model_prices", return_value=[])
    @patch.object(SignozTraceProvider, "_context")
    def test_detail_and_full_io_agree_on_cancellation(self, context, _prices):
        client = Mock()
        context.return_value = client, self.config
        params = {"from": 1000, "to": 2000}
        trace_id = "trace-1"
        listing = {"data": [{"trace_id": trace_id, "span_count": 1}]}
        cases = (
            (2, "asyncio.exceptions.CancelledError", "user stopped the request", None, True, "cancelled"),
            (2, None, "CancelledError", None, True, "cancelled"),
            (2, None, "CancelledError: client disconnected", None, True, "cancelled"),
            (2, None, "CancelledError: ", None, True, "cancelled"),
            (2, "aborted", "request ended early", None, True, "cancelled"),
            ("ERROR", "canceled", "", None, True, "cancelled"),
            (2, "AbortError", "aborted", None, True, "cancelled"),
            ("STATUS_CODE_ERROR", None, " Request Cancelled. ", None, True, "cancelled"),
            (None, None, "turn cancelled by user", None, True, "cancelled"),
            (2, "PermissionError", "could not cancel: permission denied", None, True, "unknown"),
            (2, "PermissionError", "request cancelled", None, True, "unknown"),
            (2, "PermissionError", "CancelledError: client disconnected", None, True, "unknown"),
            (2, None, "PermissionError: CancelledError: client disconnected", None, True, "unknown"),
            (2, None, "aborted: permission denied", None, True, "unknown"),
            (2, None, "request cancelled check failed", None, True, "unknown"),
            (2, None, "could not cancel: permission denied", None, True, "unknown"),
            (1, None, "cancel operation completed successfully", None, True, "unknown"),
            ("STATUS_CODE_OK", "CancelledError", "request cancelled", None, True, "unknown"),
            (2, "TimeoutError", "upstream timed out", None, False, "unfinished"),
            (None, None, "", "partial reply", False, "unfinished"),
            (2, "CancelledError", "request cancelled", False, True, "available"),
            (2, "CancelledError", "request cancelled", "", True, "empty"),
        )
        for code, error_type, message, output, ended, expected in cases:
            with self.subTest(code=code, error_type=error_type, message=message, output=output):
                attributes = {"langfuse.trace.output": output}
                if error_type is not None:
                    attributes["error.type"] = error_type
                span = {
                    "trace_id": trace_id, "span_id": "root", "name": "root",
                    "resource": {"aivision.space.id": self.space.uuid},
                    "start_time_unix_nano": "1000000000",
                    "attributes": attributes,
                    "status": {"code": code, "message": message},
                }
                if ended:
                    span["end_time_unix_nano"] = "1100000000"
                result = {"traceId": trace_id, "spans": [span]}
                client.get.side_effect = [result, listing, result, listing]
                detail = self.provider.get_trace_detail(TraceDetailQuery(
                    self.space, self.user, params, trace_id,
                ))
                item = self.provider.get_trace_io_batch(TraceIOBatchQuery(
                    self.space, self.user, params, [trace_id],
                ))["data"][0]
                self.assertEqual(detail["semantics"]["outputState"], expected)
                self.assertEqual(item["outputState"], expected)

    @patch("apps.core.trace_query.signoz.provider.get_space_model_prices", return_value=[])
    @patch.object(SignozTraceProvider, "_context")
    def test_outline_defers_cancellation_without_output_evidence(self, context, _prices):
        client = Mock()
        context.return_value = client, self.config
        trace_id = "trace-1"
        params = {"from": 1000, "to": 2000}
        spans = [{
            "trace_id": trace_id, "span_id": f"span-{i}", "name": f"step-{i}",
            "parent_span_id": "span-0" if i else "",
            "start_time_unix_nano": str(1_000_000_000 + i),
            "end_time_unix_nano": str(1_100_000_000 + i),
            "resource": {"aivision.space.id": self.space.uuid},
            "attributes": {},
        } for i in range(129)]
        count = {"view": "count", "traceId": trace_id, "spanCount": len(spans)}
        listing = {"data": [{"trace_id": trace_id, "span_count": len(spans)}]}
        for error_type, message, output, full_state in (
            ("CancelledError", "user stopped the request", None, "cancelled"),
            ("PermissionError", "request cancelled", None, "unknown"),
            ("aborted", "request cancelled", "recorded reply", "available"),
        ):
            with self.subTest(error_type=error_type, output=output):
                status = {"code": 2, "message": message}
                # SigNoz keeps the status description in the outline but strips
                # error.type and output. The count exceeds its preview limit.
                outline_root = {**spans[0], "status": status}
                full_root = {**outline_root, "attributes": {
                    "error.type": error_type, "langfuse.trace.output": output,
                }}
                outline = {"traceId": trace_id, "view": "outline", "fullPreviewAvailable": False,
                           "spans": [outline_root, *spans[1:]]}
                full = {"traceId": trace_id, "spans": [full_root, *spans[1:]]}
                client.reset_mock()
                client.get.side_effect = [outline, count, full, listing]
                detail = self.provider.get_trace_detail(TraceDetailQuery(
                    self.space, self.user, {**params, "allow_outline": "1"}, trace_id,
                ))
                self.assertEqual(detail["semantics"]["outputState"], "unknown")
                self.assertFalse(detail["meta"]["fullPreviewAvailable"])
                self.assertEqual(detail["meta"]["expectedSpanCount"], len(spans))
                self.assertEqual([call.kwargs["params"]["view"] for call in client.get.call_args_list],
                                 ["outline", "count"])
                item = self.provider.get_trace_io_batch(TraceIOBatchQuery(
                    self.space, self.user, params, [trace_id],
                ))["data"][0]
                self.assertEqual(item["outputState"], full_state)
                self.assertEqual(item["outputValue"], output)

    @patch("apps.core.trace_query.signoz.provider.get_space_model_prices", return_value=[])
    @patch.object(SignozTraceProvider, "_context")
    def test_trace_io_batch_does_not_use_drawer_detail_modes(self, context, _prices):
        trace_id = "trace-1"
        span = {
            "trace_id": trace_id, "span_id": "root", "name": "root",
            "start_time_unix_nano": "1000000000", "end_time_unix_nano": "1100000000",
            "resource": {"aivision.space.id": self.space.uuid, "aivision.agent.id": "agent-1"},
            "status": {"code": "ERROR", "message": "request cancelled"},
        }
        full_span = {**span, "attributes": {"error.type": "PermissionError", "output.value": "recorded reply"}}
        client = Mock()
        context.return_value = client, self.config

        def get(path, *, params):
            if path == "/api/v1/ai-vision/traces":
                return {"data": [{"trace_id": trace_id, "span_count": 1}]}
            view = params.get("view")
            if view == "count":
                return {"view": view, "traceId": trace_id, "spanCount": 1}
            result = {"traceId": trace_id, "spans": [span if view == "outline" else full_span]}
            return {**result, "view": view} if view else result

        params = {"from": 1000, "to": 2000, "agent_uuid": "agent-1"}
        for flags in ({"allow_outline": "1"}, {"small_preview": "1"},
                      {"allow_outline": "1", "small_preview": "1", "preview_only": "1"}):
            with self.subTest(flags=flags):
                client.reset_mock()
                client.get.side_effect = get
                item = self.provider.get_trace_io_batch(TraceIOBatchQuery(
                    self.space, self.user, {**params, **flags}, [trace_id],
                ))["data"][0]
                read = client.get.call_args_list[0].kwargs["params"]
                self.assertNotIn("view", read)
                self.assertEqual((read["from"], read["to"]), (1000, 2000))
                self.assertIn({"field": "resource.attributes.aivision.agent.id", "op": "=", "value": "agent-1"},
                              json.loads(read["filters"]))
                if "preview_only" in flags:
                    self.assertTrue(item["ioPreview"]["complete"])
                    self.assertEqual(read["media_view"], "1")
                    self.assertEqual(json.loads(item["output"]), {"content": "recorded reply"})
                    self.assertNotIn("outputValue", item)
                else:
                    self.assertEqual(item["output"], "recorded reply")
                    self.assertEqual(item["outputState"], "available")

        client.reset_mock()
        client.get.side_effect = TraceQueryServiceError("detail exceeds its budget", 3036)
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.get_trace_io_batch(TraceIOBatchQuery(
                self.space, self.user, {**params, "allow_outline": "1"}, [trace_id],
            ))
        self.assertEqual(error.exception.code, 3036)
        client.get.assert_called_once()
        self.assertNotIn("view", client.get.call_args.kwargs["params"])

    @override_settings(AIVISION_TRACE_RESPONSE_MAX_BYTES=32 * 1024 * 1024)
    @patch("apps.core.trace_query.signoz.provider.get_space_model_prices", return_value=[])
    @patch("apps.core.trace_query.signoz.provider.resolve_signoz_runtime_config")
    @patch("apps.core.trace_query.signoz.provider.requests.get")
    def test_large_detail_opens_with_only_outline_and_count_when_requested(
        self, get, resolve_config, _prices
    ):
        resolve_config.return_value = self.config
        spans = [{
            "trace_id": "trace-1", "span_id": f"span-{i}", "name": f"step-{i}",
            "parent_span_id": "span-0" if i else "",
            "start_time_unix_nano": str(1_000_000_000 + i * 1_000_000),
            "end_time_unix_nano": str(1_001_000_000 + i * 1_000_000),
            "resource": {"aivision.space.id": "space-1", "aivision.agent.id": "agent-1"},
        } for i in range(152)]
        attributes = {"langfuse.observation.input": "x" * (116 * 1024)}
        large = self._response({"traceId": "trace-1", "spans": [
            {**span, "attributes": attributes, "payload": {"attributes": attributes}}
            for span in spans
        ]})
        rejected = TraceDetailQuery(self.space, self.user, {"agent_uuid": "agent-1"}, "trace-1")
        get.return_value = large
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.get_trace_detail(rejected)
        self.assertEqual(error.exception.code, 3036)
        get.assert_called_once()

        get.reset_mock()
        get.side_effect = [
            self._response({"traceId": "trace-1", "view": "outline", "spans": spans}),
            self._response({"traceId": "trace-1", "view": "count", "spanCount": len(spans)}),
        ]
        query = TraceDetailQuery(
            self.space, self.user, QueryDict("agent_uuid=agent-1&allow_outline=1"), "trace-1"
        )
        result = self.provider.get_trace_detail(query)

        self.assertEqual(result["view"], "outline")
        self.assertIs(result["meta"]["fullPreviewAvailable"], False)
        self.assertEqual(result["meta"]["expectedSpanCount"], 152)
        self.assertEqual(result["semantics"]["rootObservationId"], "span-0")
        self.assertEqual(len(result["spans"]), 152)
        self.assertNotIn("payload", result["spans"][0])
        outline, count = (call.kwargs["params"] for call in get.call_args_list)
        self.assertEqual(outline["view"], "outline")
        self.assertEqual(outline["to"] - outline["from"], 86_400_000)
        self.assertEqual(count, {**outline, "view": "count"})
        self.assertEqual(get.call_args.args[0], "http://signoz-query:8080/api/v1/ai-vision/traces/trace-1")

    @patch("apps.core.trace_query.signoz.provider.get_space_model_prices", return_value=[])
    @patch.object(SignozTraceProvider, "_context")
    def test_small_trace_preview_requires_producer_evidence_and_preserves_full_semantics(self, context, _prices):
        client = Mock()
        context.return_value = client, self.config
        span = {
            "trace_id": "trace-1", "span_id": "root", "name": "root",
            "resource": {"aivision.space.id": "space-1", "aivision.agent.id": "agent-1"},
            "start_time_unix_nano": "1788930000000000000",
            "end_time_unix_nano": "1788930001000000000",
        }
        count = {"view": "count", "traceId": "trace-1", "spanCount": 1}
        params = {"allow_outline": "1", "media_view": "1", "agent_uuid": "agent-1", "from": 1000, "to": 2000}
        for evidence in (True, False, "true", 1):
            with self.subTest(evidence=evidence):
                client.get.side_effect = [
                    {"view": "outline", "traceId": "trace-1", "spans": [span], "fullPreviewAvailable": evidence},
                    count,
                ]
                detail = self.provider.get_trace_detail(TraceDetailQuery(self.space, self.user, params, "trace-1"))
                self.assertIs(detail["meta"]["fullPreviewAvailable"], evidence is True)

        client.reset_mock()
        query = TraceDetailQuery(self.space, self.user, {**params, "small_preview": "1"}, "trace-1")
        attrs = {"langfuse.observation.input": "full input", "langfuse.observation.output": "full output"}
        client.get.side_effect = [
            {"view": "preview", "traceId": "trace-1", "spans": [{**span, "attributes": attrs}]},
            count,
        ]
        preview = self.provider.get_trace_detail(query)
        self.assertTrue(preview["meta"]["complete"])
        self.assertEqual(preview["semantics"]["input"], "full input")
        self.assertEqual(preview["semantics"]["output"], "full output")
        self.assertEqual(preview["semantics"]["outputState"], "available")
        self.assertEqual(preview["spans"][0]["attributes"]["langfuse.observation.output"], "full output")
        read, poll = (call.kwargs["params"] for call in client.get.call_args_list)
        self.assertEqual((read["view"], read["media_view"], read["from"], read["to"]), ("preview", "1", 1000, 2000))
        self.assertEqual(poll, {**{k: v for k, v in read.items() if k != "media_view"}, "view": "count"})

        client.reset_mock()
        client.get.side_effect = TraceQueryServiceError("preview grew beyond its budget", 3036)
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.get_trace_detail(query)
        self.assertEqual(error.exception.code, 3036)
        client.get.assert_called_once()

        client.get.side_effect = [{"traceId": "trace-1", "spans": [span]}]
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.get_trace_detail(query)
        self.assertEqual((error.exception.code, error.exception.reason), (3035, "invalid_snapshot"))

    @patch("apps.core.trace_query.signoz.provider.get_space_model_prices", return_value=[])
    @patch.object(SignozTraceProvider, "_context")
    def test_outline_keeps_full_trace_user_and_tag_updates_without_preview(self, context, _prices):
        client = Mock()
        context.return_value = client, self.config
        root = {
            "trace_id": "trace-1", "span_id": "root", "name": "root",
            "resource": {"aivision.space.id": "space-1"}, "start_time_unix_nano": "1000000000",
        }
        child = {**root, "span_id": "child", "parent_span_id": "root", "start_time_unix_nano": "2000000000"}
        root_attrs = {"gen_ai.user.id": "prior-user", "langfuse.trace.tags": ["prior-tag"]}
        count = {"traceId": "trace-1", "view": "count", "spanCount": 2}
        params = {"from": 1000, "to": 3000}
        for update, user, tags in (
            ({"langfuse.user.id": "sdk-user", "langfuse.trace.tags": '["sdk","release"]'},
             "sdk-user", ["sdk", "release"]),
            ({"user.id": "otel-user", "langfuse.trace.tags": ["otel"]}, "otel-user", ["otel"]),
            ({"user.id": 9007199254740993}, "9007199254740993", ["prior-tag"]),
            ({"user.id": 0}, "0", ["prior-tag"]),
            ({"user.id": False}, "false", ["prior-tag"]),
            ({"user.id": {"unexpected": 1}}, None, ["prior-tag"]),
            ({"user.id": []}, None, ["prior-tag"]),
            ({"gen_ai.user.id": None, "langfuse.trace.tags": []}, None, []),
            ({}, "prior-user", ["prior-tag"]),
        ):
            with self.subTest(update=update):
                # Historical raw rows can carry SDK updates only in their payload.
                client.get.side_effect = [
                    {"traceId": "trace-1", "spans": [
                        {**root, "attributes": dict(root_attrs)},
                        {**child, "payload": {"attributes": update}},
                    ]},
                    {"data": [{"trace_id": "trace-1", "span_count": 2}]},
                ]
                full = self.provider.get_trace_detail(TraceDetailQuery(self.space, self.user, params, "trace-1"))
                client.reset_mock()
                client.get.side_effect = [
                    {"traceId": "trace-1", "view": "outline", "fullPreviewAvailable": False, "spans": [
                        {**root, "attributes": dict(root_attrs)}, {**child, "attributes": dict(update)},
                    ]},
                    count,
                ]
                outline = self.provider.get_trace_detail(TraceDetailQuery(
                    self.space, self.user, {**params, "allow_outline": "1"}, "trace-1",
                ))
                for detail in (full, outline):
                    self.assertEqual(detail["semantics"]["userId"], user)
                    self.assertEqual(detail["semantics"]["tags"], tags)
                self.assertFalse(outline["meta"]["fullPreviewAvailable"])
                self.assertEqual([call.kwargs["params"]["view"] for call in client.get.call_args_list],
                                 ["outline", "count"])

    @patch("apps.core.trace_query.signoz.provider.get_space_model_prices", return_value=[])
    @patch.object(SignozTraceProvider, "_context")
    def test_detail_tag_labels_respect_media_visibility(self, context, _prices):
        from apps.core.trace_query.defaults import get_default_trace_query_service

        client = Mock()
        context.return_value = client, self.config
        service = get_default_trace_query_service()
        attachment = {"type": "aivision_attachment", "id": "fixture-attachment"}
        root = {"trace_id": "trace-1", "span_id": "root", "name": "root",
                "resource": {"aivision.space.id": "space-1"}, "start_time_unix_nano": "1000000000"}
        child = {**root, "span_id": "child", "parent_span_id": "root", "start_time_unix_nano": "2000000000"}
        for update, labels in ((attachment, []), (json.dumps(attachment), []), (["latest", attachment], ["latest"])):
            for view, flag in (("outline", "allow_outline"), ("preview", "small_preview")):
                with self.subTest(labels=labels, view=view):
                    client.get.side_effect = [
                        {"traceId": "trace-1", "view": view, "spans": [
                            {**root, "attributes": {"langfuse.trace.tags": attachment}},
                            {**child, "attributes": {"langfuse.trace.tags": update, "user.id": 9007199254740993}},
                        ]},
                        {"traceId": "trace-1", "view": "count", "spanCount": 2},
                    ]
                    with patch("apps.core.trace_query.service.media_redaction_required", return_value=True):
                        detail = service.get_trace_detail(space=self.space, user=self.user, trace_id="trace-1",
                            query_params={flag: "1", "from": 1000, "to": 3000}, source_system_override="signoz")
                    self.assertEqual(detail["semantics"]["tags"], labels)
                    self.assertEqual(detail["semantics"]["userId"], "9007199254740993")
                    self.assertNotIn("fixture-attachment", json.dumps(detail))

    @patch("apps.core.trace_query.signoz.provider.resolve_signoz_runtime_config")
    @patch("apps.core.trace_query.signoz.provider.requests.get")
    def test_empty_outline_cannot_bypass_completeness_check(self, get, resolve_config):
        resolve_config.return_value = self.config
        get.side_effect = [
            self._response({"view": "outline", "traceId": "trace-1", "spans": []}),
            self._response({"view": "count", "traceId": "trace-1", "spanCount": 0}),
        ]
        query = TraceDetailQuery(
            self.space, self.user, QueryDict("allow_outline=1&from=1000&to=2000"), "trace-1"
        )
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.get_trace_detail(query)
        self.assertEqual(error.exception.code, 3035)
        self.assertEqual(get.call_count, 2)

    @override_settings(
        AIVISION_TRACE_RESPONSE_MAX_BYTES=32 * 1024**2,
        AIVISION_TRACE_REQUEST_MAX_BYTES=64 * 1024**2,
    )
    @patch("apps.core.views.trace_unified._check_access", return_value=None)
    @patch("apps.core.views.trace_unified._get_space_or_error")
    @patch("apps.core.trace_query.signoz.provider.get_space_model_prices", return_value=[])
    @patch("apps.core.trace_query.signoz.provider.resolve_signoz_runtime_config")
    @patch("apps.core.trace_query.signoz.provider.requests.get")
    def test_growing_trace_opens_within_the_request_budget(self, get, resolve_config, _prices, get_space, _access):
        root = {
            "trace_id": "trace-1", "span_id": "root", "name": "root",
            "start_time_unix_nano": "1788930000000000000",
            "resource": {"aivision.space.id": "space-1"},
        }
        child = {**root, "span_id": "child", "name": "child", "parent_span_id": "root"}
        stored = [root]
        reads = []

        def upstream(url, *, params, **kwargs):
            # The child is flushed after the first detail snapshot. Full detail
            # duplicates raw attributes; the legacy list also returns root I/O.
            if url.endswith("/traces"):
                view = "list"
                payload = {"data": [{"trace_id": "trace-1", "span_count": len(stored),
                                     "input": "r" * (15 * 1024**2)}]}
            else:
                self.assertTrue(url.endswith("/traces/trace-1"))
                view = params.get("view", "full")
                payload = {"traceId": "trace-1"}
                if view == "count":
                    payload.update(view=view, spanCount=len(stored))
                elif view == "outline":
                    payload.update(view=view, spans=list(stored))
                else:
                    payload["spans"] = []
                    for span in stored:
                        size_mib = 15 if span["span_id"] == "root" else 2
                        attrs = {"langfuse.observation.input": "x" * (size_mib * 1024**2)}
                        payload["spans"].append({**span, "attributes": attrs, "payload": {"attributes": attrs}})
            if not reads:
                stored.append(child)
            body = json.dumps(payload).encode()
            reads.append((view, len(body)))
            response = requests.Response()
            response.status_code = 200
            response.raw = io.BytesIO(body)
            return response

        get.side_effect = upstream
        resolve_config.return_value = self.config
        get_space.return_value = self.space, None
        request = APIRequestFactory().get("/", {"allow_outline": "1"})
        force_authenticate(request, user=self.user)
        view = UnifiedTraceDetailView.as_view(source_system="signoz", permission_classes=[])

        def render(req):
            return view(req, space_id="space-1", trace_id="trace-1").render()

        response = TraceQueryMemoryMiddleware(render)(request)
        self.addCleanup(response.close)
        self.assertEqual((response.status_code, response.data["code"]), (200, 0))
        detail = response.data["data"]
        self.assertTrue(detail["meta"]["complete"])
        self.assertEqual([span["span_id"] for span in detail["spans"]], ["root", "child"])
        self.assertEqual([view for view, _ in reads], ["outline", "count", "outline", "count"])
        self.assertLess(sum(size for _, size in reads), 4096)

    @patch("apps.core.trace_query.signoz.provider.get_space_model_prices", return_value=[])
    @patch.object(SignozTraceProvider, "_context")
    def test_outline_retry_requires_unchanged_existing_spans(self, context, _prices):
        span = {
            "trace_id": "trace-1", "span_id": "a", "name": "root", "parent_span_id": "",
            "start_time_unix_nano": "1788930000000000000",
            "resource": {"aivision.space.id": "space-1"},
            "status": {"code": 1},
            "attributes": {"langfuse.observation.level": "ERROR"},
        }
        query = TraceDetailQuery(self.space, self.user, {"allow_outline": "1"}, "trace-1")
        for replacement in ({"span_id": "b"}, {"parent_span_id": "c"},
                            {"attributes": {"langfuse.observation.level": "DEFAULT"}}):
            with self.subTest(replacement=replacement):
                client = Mock()
                context.return_value = client, {}
                client.get.side_effect = [
                    {"view": "outline", "traceId": "trace-1", "spans": [span]},
                    {"view": "count", "traceId": "trace-1", "spanCount": 2},
                    {"view": "outline", "traceId": "trace-1", "spans": [
                        {**span, **replacement}, {**span, "span_id": "c", "parent_span_id": "a"},
                    ]},
                ]
                with self.assertRaisesRegex(TraceQueryServiceError, "Trace changed") as error:
                    self.provider.get_trace_detail(query)
                self.assertEqual(error.exception.code, 3035)
                self.assertEqual(error.exception.reason, "snapshot_changed")
                self.assertEqual(client.get.call_count, 3)

    @patch("apps.core.trace_query.signoz.provider.get_space_model_prices", return_value=[])
    @patch.object(SignozTraceProvider, "_context")
    def test_direct_call_retains_reported_cost_and_complete_trace_ownership(self, context, _prices):
        root = {
            "trace_id": "trace-1", "span_id": "root", "name": "root", "parent_span_id": "",
            "start_time_unix_nano": "1788930000000000000",
            "resource": {"aivision.space.id": "space-1"},
        }
        attrs = {
            "langfuse.observation.type": "GENERATION",
            "langfuse.observation.usage_details": {"total": 120},
            "langfuse.observation.cost_details": {"total": "0.25"},
        }
        child = {**root, "span_id": "child", "name": "model", "parent_span_id": "root", "attributes": attrs}
        query = ObservationDetailQuery(
            self.space, self.user, QueryDict("lookup=direct&from=1000&to=2000"), "child", "trace-1"
        )
        for nested in (False, True):
            with self.subTest(nested=nested):
                client = Mock()
                context.return_value = client, {}
                client.post.return_value = {"spans": [
                    {**child, "attributes": {**attrs, "langfuse.observation.output": "original output"}},
                ]}
                client.get.side_effect = [
                    {"view": "outline", "traceId": "trace-1", "spans": [
                        {**root, "attributes": dict(attrs) if nested else {}, "outline_pricing_evidence": "complete"},
                        {**child, "attributes": dict(attrs), "outline_pricing_evidence": "complete"},
                    ]},
                    {"view": "count", "traceId": "trace-1", "spanCount": 2},
                ]
                result = self.provider.get_observation_detail(query)
                self.assertEqual(result["attributes"]["langfuse.observation.output"], "original output")
                self.assertEqual(result["usage"]["total"], 120)
                self.assertEqual(result["usage"]["cost"]["total"], "0.25")
                self.assertEqual(result["costCoverage"]["additive"], not nested)
                self.assertEqual(result["costCoverage"]["knownSubtotal"], None if nested else "0.25")
                for read, view in zip(client.get.call_args_list, ("outline", "count"), strict=True):
                    self.assertEqual(read.args[0], "/api/v1/ai-vision/traces/trace-1")
                    self.assertEqual(read.kwargs["params"], {
                        "view": view, "space_id": "space-1", "user": "10001", "from": 1000, "to": 2000,
                    })

    @patch("apps.core.trace_query.signoz.provider.get_space_model_prices", return_value=[])
    @patch.object(SignozTraceProvider, "_context")
    def test_clipped_routing_evidence_preserves_scoped_call_ownership(self, context, _prices):
        from copy import deepcopy

        def span(identifier, parent, attributes):
            return {
                "trace_id": "trace-1", "span_id": identifier, "name": identifier,
                "source_row_revision": f"revision-{identifier}", "outline_pricing_evidence": "complete",
                "parent_span_id": parent, "start_time_unix_nano": "1788930000000000000",
                "resource": {"aivision.space.id": "space-1", "aivision.agent.id": "agent-1"},
                "attributes": attributes,
            }

        route = {"agentic.decision.type": "model_routing", "agentic.decision.model": "router"}
        measured = {"langfuse.observation.type": "GENERATION",
                    "langfuse.observation.usage_details": {"total": 120},
                    "langfuse.observation.cost_details": {"total": "0.25"}}
        parent = span("router", "", {**route, "langfuse.observation.usage_details": {
            "total": 120, "padding": "x" * 4200,
        }})
        child = span("child", "router", measured)
        separate = span("separate", "", measured)
        params = {"agent_uuid": "agent-1", "from": "1000", "to": "2000"}
        client = Mock()
        context.return_value = client, {}
        client.get.side_effect = [
            {"traceId": "trace-1", "spans": deepcopy([parent, child, separate])},
            {"data": [{"trace_id": "trace-1", "span_count": 3}]},
        ]
        full = self.provider.get_trace_detail(TraceDetailQuery(self.space, self.user, params, "trace-1"))
        self.assertFalse(full["spans"][1]["costCoverage"]["additive"])
        self.assertTrue(full["spans"][2]["costCoverage"]["additive"])

        clipped_parent = {**parent, "attributes": route, "outline_pricing_evidence": "clipped"}
        outline = {"view": "outline", "traceId": "trace-1", "spans": [clipped_parent, child, separate]}
        count = {"view": "count", "traceId": "trace-1", "spanCount": 3}
        client.get.side_effect = [deepcopy(outline), count]
        preview = self.provider.get_trace_detail(TraceDetailQuery(
            self.space, self.user, {**params, "allow_outline": "1"}, "trace-1",
        ))
        self.assertIsNone(preview["semantics"]["reportedUsage"])
        self.assertIsNone(preview["semantics"]["coverage"])
        self.assertIsNone(preview["semantics"]["usage"]["total"])
        self.assertIsNone(preview["semantics"]["costCoverage"]["knownSubtotal"])
        self.assertEqual(preview["semantics"]["usage"]["unknownReason"], "outline_pricing_evidence_clipped")

        query = SpanBatchQuery(self.space, self.user, {**params, "lookup": "direct"}, "trace-1",
                               ["child", "separate"])
        client.post.return_value = {"spans": deepcopy([child, separate])}
        client.get.side_effect = [deepcopy(outline), count]
        direct = self.provider.get_span_batch(query)["spans"]
        for expected, selected in zip(full["spans"][1:], direct, strict=True):
            self.assertEqual(selected["usage"]["total"], 120)
            self.assertEqual(selected["usage"]["cost"]["total"], "0.25")
            self.assertEqual(selected["costCoverage"]["additive"], expected["costCoverage"]["additive"])
            self.assertEqual(selected["costCoverage"]["knownSubtotal"], expected["costCoverage"]["knownSubtotal"])
        self.assertEqual(direct[0]["costCoverage"]["ownershipReason"], "outline_pricing_evidence_clipped")
        self.assertNotIn("ownershipReason", direct[1]["costCoverage"])

        # A missing measurement and an oversized, unrecognized breakdown can
        # both make a routing span non-billable. Exact selected bodies resolve
        # that uncertainty, including when the clipped span is a descendant.
        opaque_route = span("router", "child", {**route, "langfuse.observation.usage_details": {
            "padding": "x" * 4200,
        }})
        root_call = {**child, "parent_span_id": ""}
        outline["spans"] = [{**clipped_parent, "parent_span_id": "child"}, root_call, separate]
        child_query = SpanBatchQuery(self.space, self.user, {**params, "lookup": "direct"}, "trace-1",
                                     ["child"])
        client.post.return_value = {"spans": deepcopy([root_call])}
        client.get.side_effect = [deepcopy(outline), count]
        unverified = self.provider.get_span_batch(child_query)["spans"][0]["costCoverage"]
        self.assertFalse(unverified["additive"])
        self.assertEqual(unverified["ownershipReason"], "outline_pricing_evidence_clipped")

        both_query = SpanBatchQuery(self.space, self.user, {**params, "lookup": "direct"}, "trace-1",
                                    ["child", "router"])
        client.post.return_value = {"spans": deepcopy([root_call, opaque_route])}
        client.get.side_effect = [deepcopy(outline), count]
        verified = self.provider.get_span_batch(both_query)["spans"][0]["costCoverage"]
        self.assertTrue(verified["additive"])
        self.assertEqual(verified["knownSubtotal"], "0.25")

        client.post.return_value = {"spans": deepcopy([child, separate])}
        outline["spans"] = [clipped_parent, child, separate]
        clipped_parent["resource"] = {"aivision.space.id": "space-1", "aivision.agent.id": "other"}
        client.get.side_effect = [deepcopy(outline)]
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.get_span_batch(query)
        self.assertEqual(error.exception.code, 3019)

    @patch("apps.core.trace_query.signoz.provider.get_space_model_prices", return_value=[])
    @patch.object(SignozTraceProvider, "_context")
    def test_legacy_payload_usage_on_a_router_does_not_certify_its_child(self, context, _prices):
        from copy import deepcopy

        common = {
            "trace_id": "trace-1", "start_time_unix_nano": "1788930000000000000",
            "resource": {"aivision.space.id": "space-1"},
        }
        router = {**common, "span_id": "router", "source_row_revision": "1",
                  "attributes": {"agentic.decision.type": "model_routing", "agentic.decision.model": "router"}}
        full_router = {**router, "payload": {"attributes": {"langfuse.observation.usage_details": {"total": 120}}}}
        child = {**common, "span_id": "child", "source_row_revision": "2", "parent_span_id": "router",
                 "attributes": {"langfuse.observation.type": "GENERATION",
                                "langfuse.observation.cost_details": {"total": "0.25"}}}
        sibling = {**child, "span_id": "separate", "source_row_revision": "3", "parent_span_id": ""}
        client = Mock()
        context.return_value = client, {}
        params = {"from": 1000, "to": 2000}
        query = TraceDetailQuery(self.space, self.user, params, "trace-1")
        client.get.side_effect = [
            {"traceId": "trace-1", "spans": deepcopy([full_router, child, sibling])},
            {"data": [{"trace_id": "trace-1", "span_count": 3}]},
        ]
        full = self.provider.get_trace_detail(query)
        self.assertFalse(full["spans"][1]["costCoverage"]["additive"])
        self.assertEqual(full["semantics"]["costCoverage"]["billableCalls"], 3)

        count = {"view": "count", "traceId": "trace-1", "spanCount": 3}
        for legacy in (True, False):
            with self.subTest(legacy=legacy):
                # The old projection provides row revisions but omits the
                # fallback and the evidence marker. The new one overlays the
                # bounded fallback and attests completeness on each row.
                projected = deepcopy([router, child, sibling])
                if not legacy:
                    projected[0]["attributes"].update(full_router["payload"]["attributes"])
                    for row in projected:
                        row["outline_pricing_evidence"] = "complete"
                outline = {"view": "outline", "traceId": "trace-1", "spans": projected}
                client.get.side_effect = [deepcopy(outline), count]
                preview = self.provider.get_trace_detail(TraceDetailQuery(
                    self.space, self.user, {**params, "allow_outline": "1"}, "trace-1",
                ))
                self.assertFalse(preview["semantics"]["costCoverage"]["additive"])
                self.assertIsNone(preview["semantics"]["costCoverage"]["knownSubtotal"])
                self.assertFalse(preview["spans"][1]["costCoverage"]["additive"])
                if legacy:
                    self.assertIsNone(preview["semantics"]["coverage"])
                else:
                    self.assertEqual(preview["semantics"]["coverage"], full["semantics"]["coverage"])
                    self.assertEqual(preview["spans"][2]["costCoverage"]["knownSubtotal"], "0.25")

                client.post.return_value = {"spans": deepcopy([child, sibling])}
                client.get.side_effect = [deepcopy(outline), count]
                direct = self.provider.get_span_batch(SpanBatchQuery(
                    self.space, self.user, {**params, "lookup": "direct"}, "trace-1", ["child", "separate"],
                ))["spans"]
                for expected, selected in zip(full["spans"][1:], direct, strict=True):
                    self.assertEqual(selected["usage"]["cost"]["total"], "0.25")
                    self.assertEqual(selected["costCoverage"]["additive"], expected["costCoverage"]["additive"])
                    self.assertEqual(selected["costCoverage"]["knownSubtotal"], expected["costCoverage"]["knownSubtotal"])

    @patch("apps.core.trace_query.signoz.provider.get_space_model_prices", return_value=[])
    @patch.object(SignozTraceProvider, "_context")
    def test_direct_batch_cannot_resolve_a_routing_parent_from_a_different_revision(self, context, _prices):
        from copy import deepcopy

        client = Mock()
        context.return_value = client, {}
        root = {
            "trace_id": "trace-1", "span_id": "router", "name": "router", "parent_span_id": "",
            "start_time_unix_nano": "1788930000000000000", "resource": {"aivision.space.id": "space-1"},
        }
        route = {"agentic.decision.type": "model_routing", "agentic.decision.model": "router"}
        usage = {"total": 120, "padding": "x" * 4200}
        child = {**root, "span_id": "call", "parent_span_id": "router", "source_row_revision": "7",
                 "attributes": {"langfuse.observation.type": "GENERATION",
                                "langfuse.observation.usage_details": {"total": 120},
                                "langfuse.observation.cost_details": {"total": "0.25"}}}
        query = SpanBatchQuery(self.space, self.user, {"lookup": "direct"}, "trace-1", ["router", "call"])
        for initially_billed in (False, True):
            for receipts in (True, False):
                with self.subTest(initially_billed=initially_billed, receipts=receipts):
                    raw = {**root, "attributes": dict(route)}
                    projected = {**root, "attributes": dict(route)}
                    if initially_billed:
                        raw["attributes"]["langfuse.observation.usage_details"] = usage
                    else:
                        projected["outline_pricing_evidence"] = "clipped"
                    if receipts:
                        raw["source_row_revision"], projected["source_row_revision"] = "8", "9"
                    client.post.return_value = {"spans": [raw, deepcopy(child)]}
                    client.get.side_effect = [
                        {"view": "outline", "traceId": "trace-1", "spans": [projected, deepcopy(child)]},
                        {"view": "count", "traceId": "trace-1", "spanCount": 2},
                    ]
                    if receipts:
                        with self.assertRaises(TraceQueryServiceError) as error:
                            self.provider.get_span_batch(query)
                        self.assertEqual((error.exception.code, error.exception.reason), (3035, "snapshot_changed"))
                    else:
                        selected = self.provider.get_span_batch(query)["spans"][1]
                        self.assertEqual(selected["usage"]["cost"]["total"], "0.25")
                        self.assertFalse(selected["costCoverage"]["additive"])
                        self.assertIsNone(selected["costCoverage"]["knownSubtotal"])

        # A legacy outline can omit both the large usage and the clipping
        # marker. Selecting only its child still cannot prove the router is free.
        client.post.return_value = {"spans": [deepcopy(child)]}
        client.get.side_effect = [
            {"view": "outline", "traceId": "trace-1", "spans": [{**root, "attributes": route}, deepcopy(child)]},
            {"view": "count", "traceId": "trace-1", "spanCount": 2},
        ]
        child_query = SpanBatchQuery(self.space, self.user, {"lookup": "direct"}, "trace-1", ["call"])
        selected = self.provider.get_span_batch(child_query)["spans"][0]
        self.assertIsNone(selected["costCoverage"]["knownSubtotal"])
        self.assertFalse(selected["costCoverage"]["additive"])

    @patch("apps.core.trace_query.signoz.provider.resolve_signoz_runtime_config")
    @patch("apps.core.trace_query.signoz.provider.requests.post")
    @patch("apps.core.trace_query.signoz.provider.requests.get")
    def test_direct_span_only_reads_the_requested_identity(self, get, post, resolve_config):
        resolve_config.return_value = self.config
        span = {"span_id": "span-1", "trace_id": "trace-1", "attributes": {"key": "detail"},
                "start_time_unix_nano": "1788930000000000000",
                "resource": {"aivision.space.id": "space-1", "aivision.agent.id": "agent-1"}}
        post.return_value = self._response({"spans": [span]})
        query = ObservationDetailQuery(self.space, self.user, {
            "lookup": "direct", "media_view": "1", "from": 1000, "to": 2000, "agent_uuid": "agent-1",
            "filters": [{"field": "env", "op": "=", "value": "prod"}],
        }, "span-1", "trace-1")
        self.assertEqual(self.provider.get_observation_detail(query), span)
        get.assert_not_called()
        self.assertTrue(post.call_args.args[0].endswith("/spans/batch?media_view=1"))
        self.assertEqual(post.call_args.kwargs["json"], {
            "from": 1000, "to": 2000, "user": "10001", "space_id": "space-1",
            "agent_product": "Codex", "trace_id": "trace-1", "span_ids": ["span-1"],
            "filters": [
                {"field": "env", "op": "=", "value": "prod"},
                {"field": "resource.attributes.aivision.agent.id", "op": "=", "value": "agent-1"},
            ],
        })
        span["resource"]["aivision.agent.id"] = "other-agent"
        post.return_value = self._response({"spans": [span]})
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.get_observation_detail(query)
        self.assertEqual(error.exception.code, 3019)
        post.reset_mock()
        query = ObservationDetailQuery(self.space, self.user, {**query.query_params, "env": "prod"},
                                       "span-1", "trace-1")
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.get_observation_detail(query)
        self.assertEqual(error.exception.code, 3027)
        post.assert_not_called()

    @patch.object(SignozTraceProvider, "_context")
    def test_skill_relation_batch_is_scoped_and_returns_only_file_evidence(self, context):
        client = Mock()
        context.return_value = client, self.config
        span = {
            "trace_id": "trace-1", "span_id": "related", "parent_span_id": "root",
            "source_row_revision": "file-revision",
            "resource": {"aivision.space.id": "space-1", "aivision.agent.id": "agent-1"},
            "attributes": {
                "agentic.skill.invocation.source": "hermes_relay_skill_view",
                "gen_ai.skill.name": "weather", "gen_ai.skill.resource.name": "references/weather.md",
                "agentic.skill.file.action": "read",
                "gen_ai.tool.call.result": json.dumps({"status": "success", "content": "file contents"}),
                "input.value": "file arguments",
            },
            "payload": {"unrelated": "raw body"},
        }
        client.post.return_value = {"spans": [span]}
        params = {"lookup": "direct", "view": "skill_relations", "from": 1000, "to": 2000, "agent_uuid": "agent-1"}
        query = SpanBatchQuery(self.space, self.user, params, "trace-1", ["related"])
        relations = self.provider.get_span_batch(query)["spans"]
        self.assertEqual(relations, [{
            "trace_id": "trace-1", "span_id": "related", "parent_span_id": "root",
            "source_row_revision": "file-revision", "name": "skill_view",
            "attributes": {
                "agentic.skill.invocation.source": "hermes_relay_skill_view",
                "gen_ai.skill.name": "weather", "gen_ai.skill.resource.name": "references/weather.md",
                "agentic.skill.file.action": "read", "gen_ai.tool.call.result": {"status": "success"},
            },
        }])
        client.post.assert_called_once_with("/api/v1/ai-vision/spans/batch?media_view=1", payload={
            "from": 1000, "to": 2000, "space_id": "space-1", "user": "10001", "agent_product": "Codex",
            "filters": [{"field": "resource.attributes.aivision.agent.id", "op": "=", "value": "agent-1"}],
            "trace_id": "trace-1", "span_ids": ["related"],
        })
        client.get.assert_not_called()

        for returned, code in (
            ([span, span], 3035),
            ([{**span, "span_id": "unsolicited"}], 3035),
            ([{**span, "resource": {"aivision.space.id": "other-space"}}], 3019),
        ):
            with self.subTest(error_code=code):
                client.post.return_value = {"spans": returned}
                with self.assertRaises(TraceQueryServiceError) as error:
                    self.provider.get_span_batch(query)
                self.assertEqual(error.exception.code, code)

        client.post.reset_mock()
        oversized = SpanBatchQuery(self.space, self.user, params, "trace-1", [str(i) for i in range(25)])
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.get_span_batch(oversized)
        self.assertEqual(error.exception.code, 3027)
        client.post.assert_not_called()

    @patch("apps.core.trace_query.signoz.provider.resolve_signoz_runtime_config")
    @patch("apps.core.trace_query.signoz.provider.requests.get")
    def test_mcp_span_scan_skips_unused_tool_summaries_and_preserves_scope(
        self, get, resolve_config
    ):
        resolve_config.return_value = self.config
        payload = {
            "spans": [{"trace_id": "trace-1", "span_id": "span-1"}],
            "spanMeta": {"page": 1, "limit": 500, "totalItems": 1, "totalPages": 1},
        }
        get.return_value = self._response(payload)

        result = self.provider.list_mcp_spans(
            TraceListQuery(
                self.space,
                self.user,
                {
                    "from": "2026-10-01T00:00:00+08:00",
                    "to": "2026-10-27T23:59:00+08:00",
                    "agent_uuid": "agent-1",
                    "page": 2,
                    "limit": 500,
                },
            )
        )

        self.assertEqual(result, payload)
        get.assert_called_once()
        args, kwargs = get.call_args
        self.assertTrue(args[0].endswith("/api/v1/ai-vision/mcp/tools"))
        params = kwargs["params"]
        self.assertEqual(params["spans_only"], "true")
        self.assertEqual(params["space_id"], "space-1")
        self.assertEqual(params["user"], "10001")
        self.assertEqual(params["agent_product"], "Codex")
        self.assertEqual(params["page"], 2)
        self.assertEqual(params["limit"], 500)
        self.assertEqual(
            json.loads(params["filters"]),
            [{"field": "resource.attributes.aivision.agent.id", "op": "=", "value": "agent-1"}],
        )

    @patch("apps.core.trace_query.signoz.provider.resolve_signoz_runtime_config")
    @patch("apps.core.trace_query.signoz.provider.requests.get")
    def test_memory_span_scan_preserves_scope_without_mcp_filter(
        self, get, resolve_config
    ):
        resolve_config.return_value = self.config
        payload = {
            "spans": [{"trace_id": "trace-1", "span_id": "span-1"}],
            "spanMeta": {"page": 1, "limit": 500, "totalItems": 1, "totalPages": 1},
        }
        get.return_value = self._response(payload)

        result = self.provider.list_memory_spans(
            TraceListQuery(
                self.space,
                self.user,
                {
                    "from": "2026-10-01T00:00:00+08:00",
                    "to": "2026-10-27T23:59:00+08:00",
                    "agent_uuid": "agent-1",
                    "page": 2,
                    "limit": 500,
                },
            )
        )

        self.assertEqual(result, payload)
        get.assert_called_once()
        args, kwargs = get.call_args
        self.assertTrue(args[0].endswith("/api/v1/ai-vision/memory/operations"))
        params = kwargs["params"]
        self.assertNotIn("spans_only", params)
        self.assertEqual(params["space_id"], "space-1")
        self.assertEqual(params["user"], "10001")
        self.assertEqual(params["agent_product"], "Codex")
        self.assertEqual(params["page"], 2)
        self.assertEqual(params["limit"], 500)
        self.assertEqual(
            json.loads(params["filters"]),
            [{"field": "resource.attributes.aivision.agent.id", "op": "=", "value": "agent-1"}],
        )

    @patch("apps.core.trace_query.signoz.provider.resolve_signoz_runtime_config")
    @patch("apps.core.trace_query.signoz.provider.requests.get")
    def test_list_traces_routes_and_scopes_query(self, get, resolve_config):
        resolve_config.return_value = self.config
        get.return_value = self._response(
            {
                "data": [{"trace_id": "abc"}],
                "meta": {"page": 1, "limit": 20, "totalItems": 1, "totalPages": 1},
            }
        )

        result = self.provider.list_traces(
            TraceListQuery(
                self.space,
                self.user,
                {
                    "from": "2026-09-09T05:00:00Z",
                    "to": "2026-09-09T05:01:00+00:00",
                    "page": 1,
                    "limit": 20,
                },
            )
        )

        self.assertEqual(result["data"][0]["trace_id"], "abc")
        _args, kwargs = get.call_args
        self.assertEqual(
            kwargs["params"],
            {
                "space_id": "space-1",
                "from": 1788930000000,
                "to": 1788930060000,
                "page": 1,
                "limit": 20,
                "agent_product": "Codex",
                "user": "10001",
            },
        )
        self.assertEqual(kwargs["headers"]["SIGNOZ-API-KEY"], "test-key")

    @patch("apps.core.trace_query.signoz.provider.resolve_signoz_runtime_config")
    @patch("apps.core.trace_query.signoz.provider.requests.get")
    def test_trace_search_contract_is_forwarded(self, get, resolve_config):
        resolve_config.return_value = self.config
        get.return_value = self._response({"data": [], "meta": {}})

        self.provider.list_traces(
            TraceListQuery(
                self.space,
                self.user,
                {"searchType": "traceId", "keyword": "0123456789abcdef"},
            )
        )

        _args, kwargs = get.call_args
        self.assertEqual(kwargs["params"]["searchType"], "traceId")
        self.assertEqual(kwargs["params"]["keyword"], "0123456789abcdef")

    @patch("apps.core.trace_query.signoz.provider.resolve_signoz_runtime_config")
    @patch("apps.core.trace_query.signoz.provider.requests.get")
    def test_list_traces_forwards_filters_fields_order_and_facets_dimensions(
        self, get, resolve_config
    ):
        resolve_config.return_value = self.config
        get.return_value = self._response({"data": [], "meta": {}})
        filters = [
            {
                "field": "trace_id",
                "op": "in",
                "value": ["trace-1", "trace-2"],
            }
        ]

        self.provider.list_traces(
            TraceListQuery(
                self.space,
                self.user,
                {
                    "fields": ["trace_id", "attributes.gen_ai.request.model"],
                    "filters": filters,
                    "orderBy": "start_time_unix_nano.desc",
                    "searchType": "input",
                    "keyword": "prompt",
                    "input_keyword": "fuzzy",
                    "tags": ["sdk", "agent"],
                    "env": "prod",
                    "scene": "coding",
                    "username": "alice",
                },
            )
        )

        params = get.call_args.kwargs["params"]
        self.assertEqual(json.loads(params["fields"])[0], "trace_id")
        self.assertEqual(json.loads(params["filters"]), filters)
        self.assertEqual(json.loads(params["tags"]), ["sdk", "agent"])
        self.assertEqual(params["orderBy"], "start_time_unix_nano.desc")
        self.assertEqual(params["searchType"], "input")
        self.assertEqual(params["keyword"], "prompt")
        self.assertEqual(params["input_keyword"], "fuzzy")
        self.assertEqual(params["env"], "prod")
        self.assertEqual(params["scene"], "coding")
        self.assertEqual(params["username"], "alice")

    @override_settings(AIVISION_QUERY_MODE="raw")
    @patch.object(SignozTraceProvider, "collect_traces")
    def test_raw_list_facets_uses_complete_authorized_window(self, collect):
        collect.return_value = {"data": [{"traceId": "t", "spans": [{
            "span_id": "s", "name": "root", "start_time_unix_nano": "1788930000000000000",
            "resource": {"ant.agent.env": "prod"}, "attributes": {},
        }]}], "meta": {"complete": True, "totalItems": 1}}

        # The legacy server has no optional snapshot endpoint. Keep the real
        # capability negotiation while isolating its external route and HTTP.
        with (
            patch("apps.core.trace_query.signoz.provider.resolve_signoz_runtime_config", return_value=self.config),
            patch("apps.core.trace_query.signoz.provider.requests.get", return_value=self._response({}, status_code=404)),
        ):
            result = self.provider.list_facets(
                TraceListQuery(self.space, self.user, {"env": "prod"})
            )

        self.assertEqual(result["data"]["env"], [{"value": "prod", "count": 1}])
        self.assertTrue(result["meta"]["complete"])
        self.assertEqual(collect.call_args.args[0].space, self.space)

    @patch("apps.core.trace_query.signoz.provider.resolve_signoz_runtime_config")
    @patch("apps.core.trace_query.signoz.provider.requests.get")
    def test_usage_reads_authorized_spans_and_preserves_reported_total(self, get, resolve_config):
        resolve_config.return_value = self.config
        get.return_value = self._response({"traceId": "abc", "spans": [{
            "trace_id": "abc", "span_id": "p1", "name": "call", "start_time_unix_nano": "1788930000000000000",
            "resource": {"aivision.space.id": "space-1"},
            "attributes": {"langfuse.observation.type": "GENERATION", "gen_ai.usage.input_tokens": 12,
                           "gen_ai.usage.output_tokens": 5, "gen_ai.usage.total_tokens": 20},
        }]})
        detail_response = get.return_value
        get.side_effect = [detail_response, self._response({"data": [{"trace_id": "abc", "span_count": 1}]})]
        result = self.provider.get_trace_usage_batch(TraceUsageBatchQuery(self.space, self.user,
            {"from": "1788930000000", "to": "1788930060000"}, ["abc", "abc"]))
        self.assertEqual(result["data"][0]["totalTokens"], 20)
        self.assertEqual(result["data"][0]["inputTokens"], 12)
        self.assertEqual(result["data"][0]["outputTokens"], 5)
        self.assertEqual(get.call_count, 2)
        self.assertEqual(get.call_args.kwargs["params"]["space_id"], "space-1")
        self.assertEqual(get.call_args.kwargs["params"]["from"], 1788930000000)

    @patch.object(SignozTraceProvider, "collect_traces")
    @patch.object(SignozTraceProvider, "get_trace_detail")
    def test_io_usage_session_and_observation_share_logical_root(self, detail, collect):
        value = {"traceId": "t1", "spans": [
            {"trace_id": "t1", "span_id": "root", "name": "request", "start_time_unix_nano": "1788930000000000000",
             "attributes": {"langfuse.observation.type": "AGENT", "langfuse.session.id": "s1",
                            "langfuse.observation.input": '{"question":"in"}', "langfuse.observation.output": '{"answer":"out"}'}},
            {"trace_id": "t1", "span_id": "p1", "parent_span_id": "root", "name": "child", "start_time_unix_nano": "1788930000001000000",
             "attributes": {"langfuse.observation.type": "GENERATION", "gen_ai.usage.input_tokens": 1,
                            "gen_ai.usage.output_tokens": 2, "gen_ai.usage.total_tokens": 3}},
        ]}
        detail.return_value = value
        collect.return_value = {"data": [value], "meta": {"complete": True}}
        io = self.provider.get_trace_io_batch(TraceIOBatchQuery(self.space, self.user, {}, ["t1"]))
        with (
            patch("apps.core.trace_query.signoz.provider.resolve_signoz_runtime_config", return_value=self.config),
            patch("apps.core.trace_query.signoz.provider.requests.get", return_value=self._response({}, status_code=404)),
        ):
            session_io = self.provider.get_session_io_batch(SessionIOBatchQuery(self.space, self.user, {}, ["s1"]))
            usage = self.provider.get_session_usage_batch(SessionUsageBatchQuery(self.space, self.user, {}, ["s1"]))
        self.assertEqual(json.loads(io["data"][0]["output"]), {"answer": "out"})
        self.assertEqual(session_io["data"][0]["output"], io["data"][0]["output"])
        self.assertEqual(usage["data"][0]["totalTokens"], 3)
        observation = self.provider.get_observation_detail(ObservationDetailQuery(self.space, self.user, {}, "p1", "t1"))
        self.assertEqual(observation["span_id"], "p1")

    @patch("apps.core.trace_query.signoz.provider.resolve_signoz_runtime_config")
    @patch("apps.core.trace_query.signoz.provider.requests.get")
    def test_trace_io_batch_fits_one_upstream_slot_and_preserves_order(self, get, resolve_config):
        resolve_config.return_value = self.config
        # A simultaneous Session read already occupies the other SigNoz slot.
        available = BoundedSemaphore(1)
        contended = Event()
        first = True

        def respond(url, *, params, **kwargs):
            nonlocal first
            if not available.acquire(blocking=False):
                contended.set()
                return self._response({}, status_code=429)
            if first:
                first = False
                # Hold the first read open long enough for a parallel batch to
                # compete for the remaining slot. Serial reads can finish.
                contended.wait(timeout=0.5)
            if url.endswith("/traces"):
                payload = {"data": [{"trace_id": params["trace_id"], "span_count": 1}]}
            else:
                trace_id = url.rsplit("/", 1)[-1]
                payload = {"traceId": trace_id, "spans": [{
                    "trace_id": trace_id, "span_id": "root", "name": "turn",
                    "start_time_unix_nano": "1788930000000000000",
                    "end_time_unix_nano": "1788930001000000000",
                    "resource": {"aivision.space.id": "space-1"},
                    "attributes": {
                        "langfuse.observation.type": "AGENT",
                        "langfuse.observation.input": json.dumps({"question": trace_id}),
                        "langfuse.observation.output": json.dumps({"answer": trace_id}),
                    },
                }]}
            response = self._response(payload)
            response.close.side_effect = available.release
            return response

        get.side_effect = respond
        requested = ["third", "first", "second", "first"]
        result = self.provider.get_trace_io_batch(TraceIOBatchQuery(self.space, self.user, {}, requested))

        self.assertEqual(get.call_count, 6)
        self.assertFalse(contended.is_set())
        self.assertEqual(
            [(row["id"], row["inputValue"], row["outputValue"]) for row in result["data"]],
            [(trace_id, {"question": trace_id}, {"answer": trace_id}) for trace_id in requested[:3]],
        )

    @patch("apps.core.trace_query.signoz.provider.resolve_signoz_runtime_config")
    def test_missing_space_id_is_rejected_before_network_call(self, resolve_config):
        resolve_config.return_value = self.config
        with self.assertRaisesRegex(TraceQueryServiceError, "space_id is required"):
            self.provider.list_traces(
                TraceListQuery(
                    SimpleNamespace(type=1, uuid=""),
                    self.user,
                    {},
                )
            )

    @patch("apps.core.trace_query.signoz.provider.resolve_signoz_runtime_config")
    @patch("apps.core.trace_query.signoz.provider.requests.get")
    def test_trace_detail_unwraps_signoz_success_envelope(self, get, resolve_config):
        resolve_config.return_value = self.config
        get.return_value = self._response(
            {
                "status": "success",
                "data": {"traceId": "abc", "spans": []},
            }
        )

        result = self.provider.get_trace_detail(
            TraceDetailQuery(self.space, self.user, {}, "abc")
        )

        self.assertEqual(result, {"traceId": "abc", "spans": []})

    @patch.object(SignozTraceProvider, "_context")
    def test_detail_converges_when_ingestion_advances_between_detail_and_count(self, context):
        root = {"trace_id": "abc", "span_id": "root", "name": "root",
                "start_time_unix_nano": "1788930000000000000",
                "end_time_unix_nano": "1788930001000000000",
                "resource": {"aivision.space.id": "space-1"}, "attributes": {}}
        child = {**root, "span_id": "child", "parent_span_id": "root"}
        client = Mock()
        context.return_value = client, {}
        client.get.side_effect = [
            {"traceId": "abc", "spans": [root]},
            {"data": [{"trace_id": "abc", "span_count": 2}]},
            {"traceId": "abc", "spans": [root, child]},
            {"data": [{"trace_id": "abc", "span_count": 2}]},
        ]
        result = self.provider.get_trace_detail(TraceDetailQuery(self.space, self.user, {}, "abc"))
        self.assertEqual(result["spans"], [root, child])
        self.assertTrue(result["meta"]["complete"])
        self.assertEqual(result["meta"]["expectedSpanCount"], 2)
        self.assertEqual(client.get.call_count, 4)

    @patch.object(SignozTraceProvider, "_context")
    def test_detail_growth_is_bounded_and_rejects_changes_or_bad_metadata(self, context):
        from copy import deepcopy
        root = {"trace_id": "abc", "span_id": "root", "name": "root",
                "start_time_unix_nano": "1788930000000000000",
                "resource": {"aivision.space.id": "space-1"}, "attributes": {}}
        detail = {"traceId": "abc", "spans": [root]}
        count = lambda n: {"data": [{"trace_id": "abc", "span_count": n}]}
        query = TraceDetailQuery(self.space, self.user, {}, "abc")
        for mutation in ('never_complete', 'changed_content', 'foreign_space', 'lost_span',
                         'duplicate_id', 'bad_id', 'bad_count', 'shrinking_count', 'shrinking_after_growth', 'transport'):
            with self.subTest(mutation=mutation):
                client = Mock()
                context.return_value = client, {}
                later = deepcopy(detail)
                later['spans'].append({**deepcopy(root), 'span_id': 'child'})
                responses = [deepcopy(detail), count(2), later, count(2)]
                expected_calls = 3
                if mutation == 'never_complete':
                    responses = [deepcopy(detail), count(2)] * 3
                    expected_calls = 6
                elif mutation == 'changed_content':
                    later['spans'][0]['attributes']['gen_ai.output.messages'] = 'changed'
                elif mutation == 'foreign_space':
                    later['spans'][1]['resource'] = {'aivision.space.id': 'other-space'}
                elif mutation == 'lost_span':
                    later['spans'].pop(0)
                elif mutation == 'duplicate_id':
                    responses = [{'spans': [root, root]}, count(3)]
                    expected_calls = 1
                elif mutation == 'bad_id':
                    responses = [{"spans": [{**root, "span_id": []}]}]
                    expected_calls = 1
                elif mutation == 'bad_count':
                    responses = [detail, count(True)]
                    expected_calls = 2
                elif mutation == 'shrinking_count':
                    responses = [detail, count(0)]
                    expected_calls = 2
                elif mutation == 'shrinking_after_growth':
                    responses = [detail, count(2), deepcopy(detail), count(1)]
                    expected_calls = 4
                elif mutation == 'transport':
                    responses[2] = RuntimeError('upstream unavailable')
                client.get.side_effect = responses
                with self.assertRaises((TraceQueryServiceError, RuntimeError)) as failure:
                    self.provider.get_trace_detail(query)
                self.assertEqual(client.get.call_count, expected_calls)
                if mutation == "never_complete":
                    from apps.core.views.trace_handlers import handle_query_error

                    response = handle_query_error(failure.exception, "get trace detail")
                    self.assertEqual(response.status_code, 400)
                    self.assertEqual(response.data["code"], 3035)
                    self.assertEqual(response.data["data"], {"reason": "span_count_mismatch"})


class MemoryCapabilityTests(SimpleTestCase):
    def test_old_data_plane_is_explicitly_unsupported(self):
        provider = SignozTraceProvider()
        client = Mock()
        client.get.side_effect = TraceQueryServiceError('not found', 3019)
        with patch.object(provider, '_context', return_value=(client, {})), patch.object(provider, '_params', return_value={}):
            with self.assertRaises(TraceQueryServiceError) as raised:
                provider.list_memory_spans(TraceListQuery(None, None, {}))
        self.assertEqual(raised.exception.code, 3011)
        self.assertIn('native memory support', str(raised.exception))
