"""Trace assistant HTTP boundary with SQLite and a simulated AgentLens service."""

from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import patch

import requests
from django.core.cache import cache
from django.test import TestCase, override_settings
from rest_framework.test import APIClient

from apps.core.models import Space, SpaceMember, User
from apps.core.permissions.constants import (
    ROLE_PERMISSIONS,
    TELEMETRY_TRACE_READ_SENSITIVE,
)


@override_settings(
    AGENTLENS_BASE_URL="https://agentlens.invalid",
    AGENTLENS_TOKEN="fixture-service-token",
)
class TraceAssistantTests(TestCase):
    def setUp(self):
        cache.clear()
        self.user = User.objects.create(
            name="Developer",
            email="developer@example.com",
            normalized_email="developer@example.com",
            status=1,
        )
        self.space = Space.objects.create(
            name="Assistant", type=2, scope=1, creator=self.user, status=1
        )
        self.membership = SpaceMember.objects.create(
            space=self.space, user=self.user, role=2
        )
        self.client = APIClient()
        self.client.force_authenticate(user=self.user)
        self.url = f"/api/v1/spaces/{self.space.uuid}/trace-assistant/ask"
        self.post = self.enterContext(
            patch("apps.core.views.agentlens_proxy.http_requests.post")
        )
        self.payload = {
            "scope": "spans",
            "connection_uuid": "model-1",
            "question": "Which tool failed? {{source_meta}}",
            "total_rows": 9,
            "rows": [
                {
                    "ref": 7,
                    "name": "lookup {{trace_id}}",
                    "status": "error",
                    "parent_ref": 1,
                    "duration_ms": 0.25,
                    "tokens": None,
                    "start_ms": 1000,
                    "model": None,
                }
            ],
            "summary": {
                "error_count": 1,
                "status_count": 4,
                "duration_count": 8,
                "duration_p95_ms": 1.5,
                "tokens_count": 0,
            },
            "history": [{"question": "Previous question", "answer": "Previous answer"}],
        }
        self.result = {
            "execution": {
                "status": "succeeded",
                "evidence": {"rendered_prompt": "private"},
            },
            "metrics": [
                {
                    "name": "answer_supported",
                    "verdict": "good",
                    "reason": "Lookup failed [7].",
                }
            ],
        }
        self.post.return_value = SimpleNamespace(
            status_code=200, json=lambda: self.result
        )

    def ask(self, payload=None):
        return self.client.post(
            self.url, self.payload if payload is None else payload, format="json"
        )

    def test_session_csrf_and_membership(self):
        browser = APIClient(enforce_csrf_checks=True)
        self.assertEqual(
            browser.post(self.url, self.payload, format="json").status_code, 401
        )
        self.user.set_password("Fixture-password-123!")
        self.user.save(update_fields=["password"])
        browser.get("/api/v1/auth/csrf")
        login = browser.post(
            "/api/v1/auth/login",
            {"email": self.user.email, "password": "Fixture-password-123!"},
            format="json",
            HTTP_X_CSRFTOKEN=browser.cookies["csrftoken"].value,
        )
        self.assertEqual(login.status_code, 200)
        self.assertEqual(
            browser.post(self.url, self.payload, format="json").status_code, 403
        )
        self.membership.role = 3
        self.membership.save()
        self.assertEqual(self.ask().status_code, 403)
        self.membership.delete()
        self.assertEqual(self.ask().status_code, 404)
        self.post.assert_not_called()

    def test_scoped_fixed_template_and_answer_only(self):
        with self.assertLogs("diagnose.audit", level="WARNING") as logs:
            response = self.ask()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data["code"], 0)
        self.assertEqual(
            response.data["data"], {"answer": "Lookup failed [7].", "supported": True}
        )
        self.assertNotIn("private", str(response.data))
        self.assertNotIn("lookup", str(logs.output))
        self.assertNotIn("Which tool", str(logs.output))
        self.assertNotIn(self.payload["connection_uuid"], str(logs.output))
        self.post.assert_called_once()
        call = self.post.call_args
        self.assertEqual(
            call.args, ("https://agentlens.invalid/api/v1/diagnoser/llm-trial",)
        )
        self.assertIs(call.kwargs["allow_redirects"], False)
        self.assertEqual(
            call.kwargs["headers"]["x-antmonitor-token"], "fixture-service-token"
        )
        body = call.kwargs["json"]
        self.assertEqual(body["space_uuid"], self.space.uuid)
        self.assertEqual(body["spec"]["model_connection_uuid"], "model-1")
        self.assertNotIn("{{trace_id}}", body["spec"]["prompt"])
        self.assertNotIn("{{source_meta}}", body["spec"]["prompt"])
        snapshot = dict(self.payload)
        snapshot.pop("connection_uuid")
        snapshot["rows"] = [{**self.payload["rows"][0], "cite": "[7]"}]
        snapshot["sample_errors"] = [{"ref": 7, "parent_ref": None}]
        self.assertEqual(
            body["test_input"], {"runtime_type": "other", "spans": [snapshot]}
        )

    def test_call_types_identify_failed_tools_without_collecting_results(self):
        tool = {**self.payload["rows"][0], "call_type": "tool"}
        self.payload["rows"] = [
            {**tool, "ref": 3, "call_type": "model"},
            {**tool, "ref": 4, "call_type": "unknown"},
            tool,
        ]
        self.assertEqual(self.ask().status_code, 200)
        trial = self.post.call_args.kwargs["json"]
        snapshot = trial["test_input"]["spans"][0]
        self.assertEqual(
            [row["call_type"] for row in snapshot["rows"]], ["model", "unknown", "tool"]
        )
        self.assertEqual(snapshot["sample_errors"][-1]["call_type"], "tool")
        self.post.reset_mock()
        for extra in (
            {"call_type": "lookup"},
            {"call_type": {"type": "tool"}},
            {"result": {"status": "error"}},
        ):
            request = {**self.payload, "rows": [{**tool, **extra}]}
            self.assertEqual(self.ask(request).status_code, 422)
        for scope in ("traces", "session"):
            self.assertEqual(self.ask({**self.payload, "scope": scope}).status_code, 422)
        self.post.assert_not_called()

    def token_trial(self, calls, *, tokens_count=None, orphan_ref=None, **overrides):
        rows = [
            {
                **self.payload["rows"][0],
                "ref": ref,
                "parent_ref": parent,
                "status": "ok",
                "tokens": tokens,
                **({"call_type": kind} if kind else {}),
            }
            for ref, (kind, parent, tokens) in enumerate(calls, 1)
        ]
        if orphan_ref is not None:
            rows[orphan_ref - 1]["parent_missing"] = True
        payload = {
            "scope": "spans",
            "connection_uuid": "model-1",
            "question": "How many tokens were recorded?",
            "total_rows": len(rows),
            "rows": rows,
            **overrides,
        }
        if tokens_count is not None:
            payload["summary"] = {
                "status_count": len(rows),
                "error_count": 0,
                "duration_count": len(rows),
                "duration_p95_ms": 0.25,
                "tokens_count": tokens_count,
            }
        metric = self.result["metrics"][0]
        metric["reason"] = "Model answer [1]."
        response = self.ask(payload)
        self.assertEqual(response.status_code, 200)
        data = response.data["data"].copy()
        self.token_summary = data.pop("token_summary", None)
        self.assertEqual(
            data,
            {"answer": metric["reason"], "supported": metric["verdict"] == "good"},
        )
        trial = self.post.call_args.kwargs["json"]
        self.assertNotIn("token_summary", str(trial))
        return trial["test_input"]["spans"][0], trial["spec"]["prompt"]

    def test_chinese_recorded_usage_keeps_partial_and_zero_subtotals(self):
        self.result["metrics"][0]["verdict"] = "bad"
        for total, count in ((15, 5), (0, 2)):
            calls = [("model", None, total)] + [("model", None, None)] * (count - 1)
            for question in (
                "这条轨迹已记录了多少 Token？",
                "这条轨迹记录了多少 Token？",
                "这条 Trace 已记录了多少 Token？",
                "这条 Trace 记录了多少 Token？",
            ):
                with self.subTest(question=question, total=total):
                    self.token_trial(calls, question=question)
                    self.assertEqual(
                        self.token_summary,
                        {
                            "scope": "loaded",
                            "total_rows": count,
                            "measured_rows": 1,
                            "model_calls": count,
                            "reported_model_calls": 1,
                            "missing_model_calls": count - 1,
                            "unknown_call_types": 0,
                            "reported_model_tokens": total,
                            "subtotal_status": "available",
                        },
                    )

    def test_token_summary_uses_the_requested_call_not_the_wider_subtotal(self):
        calls = [("other", None, None), ("model", 1, 15), ("model", 1, 792)]
        for question in (
            "How many tokens did [2] use?",
            "How many tokens were recorded for call [2]?",
            "[2] 记录了多少 Token？",
            "调用 [2] 已记录了多少 Token？",
        ):
            snapshot, _ = self.token_trial(calls, question=question)
            self.assertEqual(
                self.token_summary, {"scope": "call", "ref": 2, "tokens": 15}
            )
            self.assertNotIn("token_evidence", snapshot)
        snapshot, _ = self.token_trial(calls)
        self.assertEqual(self.token_summary["reported_model_tokens"], 807)
        self.assertEqual(
            self.token_summary,
            {"scope": "loaded", "total_rows": 3, **snapshot["token_evidence"]},
        )

    def test_token_summary_never_extrapolates_from_a_sample(self):
        calls = [("model", None, 0), ("model", None, None)] + [
            ("tool", None, None)
        ] * 98
        self.token_trial(calls, total_rows=101)
        self.assertEqual(
            self.token_summary,
            {"scope": "sample", "sampled_rows": 100, "total_rows": 101},
        )
        for ref, tokens in ((1, 0), (2, None)):
            self.token_trial(
                calls, total_rows=101, question=f"How many tokens did [{ref}] use?"
            )
            self.assertEqual(
                self.token_summary, {"scope": "call", "ref": ref, "tokens": tokens}
            )
        self.token_trial(
            calls, total_rows=101, question="How many tokens did [101] use?"
        )
        self.assertEqual(self.token_summary, {"scope": "unavailable", "ref": 101})

    def test_token_summary_does_not_replace_analysis_or_assume_a_wider_scope(self):
        for question in (
            "Why did [2] use so many tokens?",
            "How many tokens did [1] and [2] use?",
            "How many tokens were recorded by chat-model?",
            "How many input tokens were recorded?",
            "Which call used the most tokens?",
            "只统计失败调用的 Token 用量",
            "这条轨迹中失败的调用已记录了多少 Token？",
            "这条轨迹已记录了多少输入 Token？",
        ):
            with self.subTest(question=question):
                self.token_trial(
                    [("model", None, 15), ("model", None, 792)], question=question
                )
                self.assertIsNone(self.token_summary)

    def test_token_coverage_distinguishes_loaded_rows_from_model_calls(self):
        calls = [
            ("unknown", None, None),
            (None, 1, None),
            ("model", 1, 15),
            ("tool", 1, None),
            ("tool", 1, None),
        ]
        snapshot, prompt = self.token_trial(calls, tokens_count=1)
        self.assertEqual(snapshot["total_rows"], 5)
        self.assertEqual(snapshot["summary"]["tokens_count"], 1)
        self.assertEqual(
            self.token_summary,
            {"scope": "loaded", "total_rows": 5, **snapshot["token_evidence"]},
        )
        self.assertEqual(
            snapshot["token_evidence"],
            {
                "measured_rows": 1,
                "model_calls": 1,
                "reported_model_calls": 1,
                "missing_model_calls": 0,
                "unknown_call_types": 2,
                "reported_model_tokens": 15,
                "subtotal_status": "available",
            },
        )
        self.assertIn("token_evidence", prompt)
        self.assertIn("identified model calls", prompt)
        self.assertIn("unknown_call_types", prompt)
        self.assertNotIn("{{trace_id}}", prompt)

    def test_canonical_native_siblings_use_model_and_loaded_row_denominators(self):
        # Direct and cache-backed spans produce the same canonical Ask rows.
        calls = [("other", None, None), ("model", 1, 15), ("model", 1, 792)]
        snapshot, _ = self.token_trial(calls, tokens_count=2)
        evidence = snapshot["token_evidence"]
        self.assertEqual(evidence["reported_model_tokens"], 807)
        self.assertEqual(evidence["reported_model_calls"], 2)
        self.assertEqual(evidence["model_calls"], 2)
        self.assertEqual(evidence["measured_rows"], 2)
        self.assertEqual(snapshot["total_rows"], 3)

    def test_reported_model_subtotal_is_independent_of_the_question(self):
        for totals in ((15, None, None, None, None), (0, None)):
            with self.subTest(totals=totals):
                calls = [("model", None, tokens) for tokens in totals]
                recorded, prompt = self.token_trial(calls)
                actual, _ = self.token_trial(
                    calls, question="实际一共消耗了多少 Token？"
                )
                evidence = recorded["token_evidence"]
                self.assertEqual(actual["token_evidence"], evidence)
                self.assertEqual(
                    self.token_summary["reported_model_tokens"],
                    evidence["reported_model_tokens"],
                )
                self.assertEqual(evidence["model_calls"], len(totals))
                self.assertEqual(evidence["reported_model_calls"], 1)
                self.assertEqual(evidence["missing_model_calls"], len(totals) - 1)
                self.assertEqual(evidence["reported_model_tokens"], totals[0])
                self.assertEqual(evidence["subtotal_status"], "available")
                self.assertIn("verdict: good", prompt)
                self.assertIn("verdict: bad", prompt)
                self.assertIn("0 tokens", prompt)

    def test_other_reporters_only_contribute_to_loaded_row_coverage(self):
        calls = [
            ("other", None, 40),
            ("model", 1, 7),
            ("model", 1, None),
            ("model", 1, 11),
            ("unknown", 1, 0),
            ("tool", 1, 0),
        ]
        snapshot, _ = self.token_trial(calls)
        evidence = snapshot["token_evidence"]
        self.assertEqual(evidence["measured_rows"], 5)
        self.assertEqual(evidence["unknown_call_types"], 1)
        self.assertEqual(evidence["model_calls"], 3)
        self.assertEqual(evidence["reported_model_calls"], 2)
        self.assertEqual(evidence["reported_model_tokens"], 18)

    def test_token_subtotal_preserves_zero_and_withholds_overlapping_reports(self):
        for calls, count, subtotal, status in (
            ([("model", None, 0), ("model", None, None)], 1, 0, "available"),
            ([("model", None, None)], 0, None, "unreported"),
            ([("model", None, None), ("model", 1, 7)], 1, 7, "available"),
            ([("model", None, 15), ("model", 1, 15)], 2, None, "overlap"),
            ([("model", None, 15), ("model", 1, 0)], 2, None, "overlap"),
            ([("model", None, 7), ("model", None, 7)], 2, 14, "available"),
            ([("model", 2, 15), ("other", 1, None)], 1, None, "overlap"),
            ([("model", None, 2**53 - 1), ("model", None, 1)], 2, None, "unknown"),
            (
                [("model", None, 15), ("other", 1, None), ("model", 2, 15)],
                2,
                None,
                "overlap",
            ),
        ):
            with self.subTest(calls=calls):
                snapshot, prompt = self.token_trial(calls)
                evidence = snapshot["token_evidence"]
                self.assertEqual(evidence["reported_model_calls"], count)
                self.assertEqual(evidence["reported_model_tokens"], subtotal)
                self.assertEqual(evidence["subtotal_status"], status)
                self.assertEqual(self.token_summary["subtotal_status"], status)
                self.assertIn(status, prompt)

    def test_missing_parent_can_hide_overlap_between_reporting_calls(self):
        root = ("other", None, None)
        first = ("model", 1, 15)
        siblings = [root, first, ("model", 1, 15)]
        orphan = [root, first, ("model", None, 15)]
        for calls, orphan_ref, subtotal, status in (
            (siblings, None, 30, "available"),
            (orphan, 3, None, "missing_parent"),
            ([root, first, root, ("model", 3, 15)], 3, None, "missing_parent"),
            ([*siblings, root], 4, 30, "available"),
            (siblings, 1, 30, "available"),
        ):
            with self.subTest(calls=calls, orphan_ref=orphan_ref):
                snapshot, prompt = self.token_trial(calls, orphan_ref=orphan_ref)
                evidence = snapshot["token_evidence"]
                self.assertEqual(evidence["model_calls"], 2)
                self.assertEqual(evidence["reported_model_calls"], 2)
                self.assertEqual(evidence["missing_model_calls"], 0)
                self.assertEqual(evidence["measured_rows"], 2)
                self.assertEqual(evidence["reported_model_tokens"], subtotal)
                self.assertEqual(evidence["subtotal_status"], status)
                self.assertEqual(self.token_summary["subtotal_status"], status)
                self.assertIn(status, prompt)
                self.assertNotIn("parent_missing", str(snapshot))

    def test_rejects_invalid_missing_parent_markers(self):
        orphan = {**self.payload["rows"][0], "parent_ref": None, "parent_missing": True}
        for scope, row in (
            ("spans", {**orphan, "parent_ref": 1}),
            ("spans", {**orphan, "parent_missing": 1}),
            ("spans", {**orphan, "parent_missing": "raw-parent-id"}),
            ("session", orphan),
            ("traces", orphan),
        ):
            with self.subTest(scope=scope, row=row):
                payload = {**self.payload, "scope": scope, "rows": [row]}
                self.assertEqual(self.ask(payload).status_code, 422)
        self.post.assert_not_called()

    def test_fractional_tokens_skip_evidence_without_changing_the_request(self):
        for calls in (
            [("model", None, 1.5), ("model", None, None)],
            [("model", None, 1.5), ("model", None, 2.5)],
            [("model", None, 15), ("tool", None, 0.5)],
        ):
            with self.subTest(calls=calls):
                tokens = [value for _, _, value in calls]
                snapshot, prompt = self.token_trial(calls)
                self.assertEqual([row["tokens"] for row in snapshot["rows"]], tokens)
                self.assertNotIn("token_evidence", snapshot)
                self.assertNotIn("token_evidence", prompt)

        snapshot, _ = self.token_trial([("model", None, 0.0), ("model", None, None)])
        self.assertEqual(snapshot["token_evidence"]["reported_model_tokens"], 0)
        self.assertEqual(self.token_summary["reported_model_tokens"], 0)
        self.assertEqual(snapshot["token_evidence"]["reported_model_calls"], 1)

    def test_token_evidence_does_not_override_the_model_verdict(self):
        self.result["metrics"][0]["verdict"] = "bad"
        snapshot, _ = self.token_trial([("model", None, 0)])
        self.assertEqual(snapshot["token_evidence"]["reported_model_tokens"], 0)
        self.result["metrics"][0]["verdict"] = "good"
        snapshot, _ = self.token_trial(
            [("model", None, 7), ("model", 1, 7), ("model", None, 15)], orphan_ref=3
        )
        self.assertEqual(snapshot["token_evidence"]["subtotal_status"], "overlap")
        self.assertIsNone(self.token_summary["reported_model_tokens"])
        self.assertEqual(self.token_summary["subtotal_status"], "overlap")

    def test_no_token_evidence_for_samples_or_unrelated_context(self):
        calls = [("model", None, 15)]
        recorded = "这条轨迹已记录了多少 Token？"
        for options in (
            {"total_rows": 101},
            {"tokens_count": 0},
            {"question": "Which tool took longest?"},
            {"history": self.payload["history"]},
            {"excerpts": {"input": "private excerpt"}},
            {"question": recorded, "history": self.payload["history"]},
            {"question": recorded, "excerpts": {"input": "private excerpt"}},
        ):
            with self.subTest(options=options):
                snapshot, prompt = self.token_trial(calls, **options)
                if "total_rows" not in options:
                    self.assertIsNone(self.token_summary)
                self.assertNotIn("token_evidence", snapshot)
                self.assertNotIn("token_evidence", prompt)
                self.assertNotIn("private excerpt", prompt)
        for scope in ("spans", "session", "traces"):
            snapshot, prompt = self.token_trial([(None, None, 15)], scope=scope)
            self.assertNotIn("token_evidence", snapshot)
            self.assertNotIn("token_evidence", prompt)

    def test_optional_excerpts_are_data_for_one_question_only(self):
        for excerpts in (
            {"input": "reviewed {{runtime_type}}"},
            {"output": "x" * 1500},
            {"input": "fixture-private-input", "output": "fixture-private-output"},
        ):
            with self.assertLogs("diagnose.audit", level="WARNING") as logs:
                response = self.ask({**self.payload, "excerpts": excerpts})
            self.assertEqual(response.status_code, 200)
            body = self.post.call_args.kwargs["json"]
            self.assertEqual(body["test_input"]["spans"][0]["excerpts"], excerpts)
            for text in excerpts.values():
                self.assertNotIn(text, body["spec"]["prompt"])
                self.assertNotIn(text, str(logs.output))
        self.assertEqual(self.ask().status_code, 200)
        snapshot = self.post.call_args.kwargs["json"]["test_input"]["spans"][0]
        self.assertNotIn("excerpts", snapshot)

    def test_excerpts_require_sensitive_trace_permission(self):
        permissions = ROLE_PERMISSIONS[2] - {TELEMETRY_TRACE_READ_SENSITIVE}
        with patch.dict(ROLE_PERMISSIONS, {2: permissions}):
            response = self.ask({**self.payload, "excerpts": {"input": "private"}})
            self.assertEqual(response.status_code, 403)
            self.post.assert_not_called()
            self.assertEqual(self.ask().status_code, 200)

    def test_rejects_malformed_or_list_excerpts(self):
        for excerpts in (
            None,
            {},
            [],
            {"input": " "},
            {"output": 0},
            {"input": "x" * 1501},
            {"input": "test", "url": "private"},
        ):
            response = self.ask({**self.payload, "excerpts": excerpts})
            self.assertEqual(response.status_code, 422)
        response = self.ask(
            {**self.payload, "scope": "traces", "excerpts": {"output": "x"}}
        )
        self.assertEqual(response.status_code, 422)
        self.post.assert_not_called()

    def test_insufficient_evidence_is_an_answer(self):
        self.payload["scope"] = "traces"
        self.payload["rows"][0]["parent_ref"] = None
        self.payload.pop("summary")
        self.payload.pop("history")
        self.result["metrics"][0].update(verdict="bad", reason="No token data.")
        self.assertEqual(
            self.ask().data["data"], {"answer": "No token data.", "supported": False}
        )

    def test_follow_up_resolves_only_a_single_current_record(self):
        for previous, resolved in (
            ("It took 700 ms [7]. See [7].", True),
            ("It took 700 ms [7] or [9].", False),
            ("See [9].", False),
        ):
            self.payload["history"][-1]["answer"] = previous
            self.assertEqual(self.ask().status_code, 200)
            trial = self.post.call_args.kwargs["json"]
            sample = trial["test_input"]["spans"][0]
            if resolved:
                self.assertEqual(sample["last_referenced_row"]["duration_ms"], 0.25)
                self.assertEqual(sample["last_referenced_row"]["cite"], "[7]")
            else:
                self.assertNotIn("last_referenced_row", sample)

    def test_session_follow_up_retains_sparse_trace_references(self):
        row = {**self.payload["rows"][0], "parent_ref": None}
        rows = [
            {**row, "ref": 2, "start_ms": 100, "status": "ok"},
            {**row, "ref": 7, "start_ms": 300},
            {**row, "ref": 9, "start_ms": None, "status": "unknown"},
        ]
        history = [{"question": "Which trace failed?", "answer": "Lookup [7]."}]
        self.payload.update(
            scope="session", rows=rows, history=history, question="What preceded it?"
        )
        self.result["metrics"][0]["reason"] = "Trace [2] started before [7]."
        self.assertEqual(
            self.ask().data["data"]["answer"], "Trace [2] started before [7]."
        )
        snapshot = self.post.call_args.kwargs["json"]["test_input"]["spans"][0]
        self.assertEqual(snapshot["scope"], "session")
        self.assertEqual(
            snapshot["last_turn_links"],
            [{"cite": "[7]", "previous": None, "next": None}],
        )
        self.assertEqual(
            snapshot["rows"], [{**row, "cite": f"[{row['ref']}]"} for row in rows]
        )
        self.assertEqual(snapshot["history"], history)
        self.post.reset_mock()
        self.payload["excerpts"] = {"input": "trace detail only"}
        self.assertEqual(self.ask().status_code, 422)
        self.post.assert_not_called()

    def test_nested_calls_with_skill_and_media_evidence_preserve_unknowns(self):
        failed = {
            **self.payload["rows"][0],
            "skill": "review {{source_meta}}",
            "media": ["image", "document"],
        }
        rows = [
            {
                **failed,
                "ref": 1,
                "name": "agent",
                "parent_ref": None,
                "status": "ok",
                "start_ms": 500,
            },
            failed,
            {
                **failed,
                "ref": 8,
                "start_ms": 1100,
                "status": "unknown",
                "media": ["audio", "video"],
            },
        ]
        self.payload.update(
            rows=rows,
            question="Did that retry process the file successfully?",
            history=[{"question": "Which call failed?", "answer": "Lookup [7]."}],
        )
        self.payload["summary"].update(skill_count=3, media_count=3)
        self.result["metrics"][0].update(
            verdict="bad", reason="Call [7] failed. Call [8] has no recorded outcome."
        )
        with self.assertLogs("diagnose.audit", level="WARNING") as logs:
            response = self.ask()
        self.assertEqual(response.status_code, 200)
        self.assertFalse(response.data["data"]["supported"])
        body = self.post.call_args.kwargs["json"]
        snapshot = body["test_input"]["spans"][0]
        self.assertEqual(
            snapshot["rows"], [{**row, "cite": f"[{row['ref']}]"} for row in rows]
        )
        self.assertEqual(snapshot["summary"], self.payload["summary"])
        self.assertEqual(snapshot["sample_errors"], [{"ref": 7, "parent_ref": 1}])
        self.assertEqual(
            snapshot["signal_links"],
            {"skill": ["[1]", "[7]", "[8]"], "media": ["[1]", "[7]", "[8]"]},
        )
        self.assertNotIn(failed["skill"], body["spec"]["prompt"])
        self.assertNotIn(failed["skill"], str(logs.output))

    def test_rejects_unbounded_skills_media_payloads_and_invalid_counts(self):
        row = self.payload["rows"][0]
        for extra in (
            {"skill": ""},
            {"skill": " "},
            {"skill": None},
            {"skill": "x" * 121},
            {"media": "image"},
            {"media": ["image", "image"]},
            {"media": ["other"]},
            {"media": [{"image": "private"}]},
            {"media": ["https://fixture.invalid/image"]},
        ):
            with self.subTest(extra=extra):
                response = self.ask({**self.payload, "rows": [{**row, **extra}]})
                self.assertEqual(response.status_code, 422)
        for count in ({"skill_count": True}, {"skill_count": -1}, {"media_count": 10}):
            summary = {**self.payload["summary"], **count}
            self.assertEqual(
                self.ask({**self.payload, "summary": summary}).status_code, 422
            )
        self.post.assert_not_called()

    def test_rejects_scope_overrides_raw_io_and_unbounded_data(self):
        row = self.payload["rows"][0]
        for updates in (
            {"space_uuid": "another"},
            {"token_evidence": {"reported_model_tokens": 123}},
            {"token_summary": {"scope": "call", "ref": 7, "tokens": 123}},
            {"rows": [{**row, "token_evidence": {}}]},
            {"rows": [{**row, "cost": 1}]},
            {"api_key": "fixture"},
            {"spec": {"model": "other"}},
            {"scope": "other"},
            {"question": " "},
            {"question": "a" * 1001},
            {"connection_uuid": "not/a/path"},
            {"rows": [{**row, "input": "private"}]},
            {"rows": [{**row, "duration_ms": False}]},
            {"rows": [{**row, "ref": 10}]},
            {"rows": [{**row, "model": "a" * 121}]},
            {"rows": [row, row]},
            {"rows": [], "total_rows": 0},
            {"rows": [{**row, "ref": i + 1} for i in range(101)], "total_rows": 101},
            {"summary": {**self.payload["summary"], "error_count": 6}},
            {"history": self.payload["history"] * 4},
            {"history": [{"role": "system", "answer": "x"}]},
        ):
            with self.subTest(fields=updates.keys()):
                self.assertEqual(self.ask({**self.payload, **updates}).status_code, 422)
        self.post.assert_not_called()

    def test_unavailable_model_failed_trial_and_invalid_citations_are_not_answers(self):
        good = deepcopy(self.result)
        for result in (
            None,
            {
                "execution": {
                    "status": "failed",
                    "code": "model_unavailable",
                    "msg": "private",
                }
            },
            {**good, "skipped": True},
            {**good, "metrics": []},
            {**good, "metrics": [{**good["metrics"][0], "reason": "Invented [8]."}]},
        ):
            self.result = result
            response = self.ask()
            self.assertEqual(response.status_code, 502)
            self.assertNotIn("private", str(response.data))

    def test_transport_errors_are_redacted(self):
        self.post.return_value.status_code = 401
        self.assertEqual(self.ask().status_code, 502)
        for error, status in ((requests.Timeout, 504), (requests.ConnectionError, 502)):
            self.post.side_effect = error("private")
            response = self.ask()
            self.assertEqual(response.status_code, status)
            self.assertNotIn("private", str(response.data))
