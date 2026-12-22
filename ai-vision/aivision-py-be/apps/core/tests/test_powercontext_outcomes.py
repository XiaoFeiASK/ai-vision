import json
import socket
from contextlib import contextmanager
from unittest.mock import patch

from django.test import TestCase
from rest_framework.test import APIClient

from apps.core.models import AgentTypeConfig, PowerContextConnection, Space, SpaceMember
from apps.core.services import powercontext_outcomes as pc
from apps.core.services.credential_service import encrypt_secret
from apps.core.telemetry_import.contracts import (
    SOURCE_UNREACHABLE,
    SourceConnectionError,
)
from apps.core.tests.helpers import create_local_user, create_test_agent
from apps.core.tests.test_primary_agent_io import agent_tree, message, span
from apps.core.trace_query.semantics.observations import project_native_trace
from apps.core.trace_query.signoz.provider import SignozTraceProvider


class OutcomeTests(TestCase):
    def setUp(self):
        self.owner = create_local_user("pc-owner")
        self.space = Space.objects.create(
            name="QA", type=2, creator=self.owner, owner=self.owner
        )
        self.member = SpaceMember.objects.create(
            user=self.owner, space=self.space, role=1
        )
        product = AgentTypeConfig.objects.create(agent_name="QA", agent_product="qa")
        self.agent = create_test_agent(
            space=self.space, name="QA bot", agent_type=product, agent_product="qa"
        )
        self.url = "https://pc.example.test"
        self.trace = "a" * 32
        self.detail = {
            "id": self.trace,
            "input": [
                {"role": "system", "content": "hidden"},
                {"role": "user", "content": "Question"},
            ],
            "output": [
                {
                    "role": "assistant",
                    "content": "Answer",
                    "reasoning_content": "hidden",
                }
            ],
            "rootObservationId": "root",
            "observations": [{"id": "root", "type": "AGENT"}],
        }
        self.path = f"/api/v1/spaces/{self.space.uuid}/integrations/powercontext/agents/{self.agent.uuid}"
        self.action = f"{self.path}/traces/{self.trace}"
        self.connection_test = self.path.split("/agents/")[0] + "/connection/test"
        self.client = APIClient()
        self.client.force_authenticate(self.owner)
        setting = self.settings(POWERCONTEXT_SERVERS={str(self.space.uuid): [self.url]})
        setting.enable()
        self.addCleanup(setting.disable)

    def bind(self, server=None):
        return self.client.put(
            self.path + "/binding",
            {
                "revision": 0,
                "server": server or self.url,
                "token": "test-token",
                "scope_id": "scope-qa",
            },
            format="json",
        )

    @patch("apps.core.services.powercontext_outcomes.server_request")
    @patch("apps.core.services.powercontext_outcomes.NativeLangfuseService.native_trace")
    def test_preview_confirm_and_stale_content(self, traces, remote):
        remote.return_value = {"scope_id": "scope-qa", "title": "QA"}
        self.assertEqual(self.bind().status_code, 200)
        self.assertNotIn(
            "test-token", str(self.client.get(self.path + "/binding").data)
        )
        self.assertNotEqual(
            PowerContextConnection.objects.get().token_ciphertext, "test-token"
        )
        traces.return_value = self.detail
        remote.reset_mock()
        preview = self.client.post(self.action + "/preview", {}, format="json").data[
            "data"
        ]
        self.assertEqual(preview["outcome"]["objective"], "Question")
        self.assertEqual(preview["outcome"]["status"], "unknown")
        self.assertEqual(preview["outcome"]["summary"], "Answer")
        self.assertNotIn("hidden", str(preview))
        remote.assert_not_called()

        confirm = {"source_id": preview["source_id"]}
        remote.return_value = {"kind": "task-outcome", "position": 1, "source": confirm}
        response = self.client.post(self.action + "/submit", confirm, format="json")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            remote.call_args.kwargs["payload"]["outcome"], preview["outcome"]
        )
        remote.reset_mock()
        self.detail["output"] = "Updated answer"
        self.assertEqual(
            self.client.post(
                self.action + "/submit", confirm, format="json"
            ).status_code,
            409,
        )
        remote.assert_not_called()

    @patch("apps.core.services.powercontext_outcomes.server_request")
    @patch("apps.core.services.powercontext_outcomes.NativeLangfuseService.native_trace")
    def test_recheck_before_dispatch(self, traces, remote):
        remote.return_value = {"scope_id": "scope-qa"}
        self.assertEqual(self.bind().status_code, 200)
        remote.reset_mock()
        traces.return_value = self.detail
        data = self.client.post(self.action + "/preview", {}, format="json").data[
            "data"
        ]
        target = PowerContextConnection.objects.get()
        remote.return_value = {
            "kind": "task-outcome",
            "position": 1,
            "source": {"source_id": data["source_id"]},
        }
        for change, expected in (
            ({"agent_scopes": {self.agent.uuid: {"id": "other"}}}, 409),
            ({"url": "https://other.example.test"}, 409),
            ({"token_ciphertext": "rotated"}, 409),
            ({"revision": target.revision + 1}, 409),
            (None, 403),
        ):
            with self.subTest(change=change):

                def during_read(*args, change=change, **kwargs):
                    if change:
                        PowerContextConnection.objects.filter(pk=target.pk).update(
                            **change
                        )
                    else:
                        SpaceMember.objects.filter(pk=self.member.pk).update(role=3)
                    return self.detail

                traces.side_effect = during_read
                response = self.client.post(
                    self.action + "/submit",
                    {"source_id": data["source_id"]},
                    format="json",
                )
                target.save()
                self.assertEqual(response.status_code, expected)
                remote.assert_not_called()

    @patch("apps.core.services.powercontext_outcomes.NativeLangfuseService.native_trace")
    def test_source_id_uses_scope_id_independent_of_binding_method(self, traces):
        traces.return_value = self.detail
        target = PowerContextConnection.objects.create(space=self.space, url=self.url)

        def source(scope):
            return pc.preview(self.space, self.agent, self.trace, target, scope)[
                "source_id"
            ]

        auto = source({"id": "one", "automatic": True})
        self.assertEqual(auto, source({"id": "one"}))
        self.assertNotEqual(auto, source({"id": "two", "automatic": True}))
        self.assertNotEqual(auto, source(None))

    @contextmanager
    def mock_trace_reads(self, *trees):
        PowerContextConnection.objects.get_or_create(
            space=self.space,
            defaults={
                "url": self.url,
                "agent_scopes": {str(self.agent.uuid): {"id": "scope-qa"}},
            },
        )
        windows = []
        for tree in trees:
            tree["traceId"] = self.trace
            spans = tree["spans"]
            for item in spans:
                item["trace_id"] = self.trace
            # The root and the finished agent can be read in separate windows.
            for part in (spans[:1], spans[1:]):
                windows.append(
                    {"data": [{**tree, "spans": part}], "meta": {"complete": True}}
                )
        with (
            patch.object(
                pc.NativeLangfuseService, "_windows", return_value=[(0, 1), (1, 2)]
            ),
            patch.object(SignozTraceProvider, "collect_traces", side_effect=windows),
            patch.object(pc, "server_request") as remote,
        ):
            yield remote

    def assert_exported_turn(self, tree, question, reply):
        with self.mock_trace_reads(tree, tree) as remote:
            response = self.client.post(self.action + "/preview", {}, format="json")
            self.assertEqual(response.status_code, 200, response.data)
            outcome = response.data["data"]["outcome"]
            self.assertEqual(outcome["objective"], question)
            self.assertEqual(outcome["summary"], reply)
            confirm = {"source_id": response.data["data"]["source_id"]}
            remote.return_value = {
                "kind": "task-outcome",
                "position": 1,
                "source": confirm,
            }
            result = self.client.post(self.action + "/submit", confirm, format="json")
            self.assertEqual(result.status_code, 200, result.data)
            self.assertEqual(remote.call_args.kwargs["payload"]["outcome"], outcome)
            return outcome

    @staticmethod
    def chat_tree(inputs, reply):
        attributes = {
            "gen_ai.operation.name": "chat",
            "gen_ai.input.messages": inputs,
            "gen_ai.output.messages": [message("assistant", reply)],
        }
        return {"spans": [span("chat", attributes=attributes)]}

    def assert_missing_question(self, tree):
        for action, body in (("preview", {}), ("submit", {"source_id": "old"})):
            with self.subTest(action=action), self.mock_trace_reads(tree) as remote:
                result = self.client.post(
                    self.action + "/" + action, body, format="json"
                )
                self.assertEqual(result.status_code, 422, result.data)
                remote.assert_not_called()

    def test_latest_user_turn_without_text_blocks_preview_and_submit(self):
        history = [message("user", "Closing time?"), message("assistant", "At 5.")]
        image = {
            "type": "image_url",
            "image_url": {"url": "https://example.test/cat.png"},
        }
        reply = "A cat."
        for latest in (
            message("user", [image]),
            message("user", "[REDACTED]"),
            message("user", text="[MASKED]"),
        ):
            with self.subTest(latest=latest):
                self.assert_missing_question(self.chat_tree([*history, latest], reply))

        caption = "What is in this picture?"
        parts = [image, {"type": "text", "text": caption}]
        tree = self.chat_tree([*history, message("user", parts)], reply)
        self.assert_exported_turn(tree, caption, reply)

    def test_whole_field_redactions_in_preview_and_submit(self):
        for marker in (
            "[REDACTED]",
            "[FILTERED]",
            "[MASKED]",
            "  [filtered: private]  ",
        ):
            with self.subTest(marker=marker):
                tree = self.chat_tree(marker, "At 5.")
                self.assert_missing_question(tree)
                attrs = tree["spans"][0]["attributes"]
                attrs["gen_ai.output.messages"] = marker
                self.assert_missing_question(tree)
                attrs["gen_ai.input.messages"] = "When?"
                self.assert_exported_turn(tree, "When?", "No final reply recorded.")

    def test_redacted_root_does_not_fall_back_to_a_model_turn(self):
        root = span("root", attributes={"input.value": "[MASKED]"})
        model = self.chat_tree([message("user", "When?")], "At 5.")["spans"][0]
        model["parent_span_id"] = "root"
        tree = {"spans": [root, model]}
        self.assert_missing_question(tree)
        root["attributes"].update({"input.value": "When?", "output.value": "[MASKED]"})
        self.assert_exported_turn(tree, "When?", "No final reply recorded.")

    def test_plain_text_can_discuss_a_redaction_marker(self):
        question = "What does [MASKED] mean?"
        self.assert_exported_turn(
            self.chat_tree(question, "Hidden."), question, "Hidden."
        )

    def test_hidden_turn_cannot_borrow_a_model_question_or_match_by_id(self):
        hidden = message("user", "[REDACTED]", id="request-1")
        question = message("user", "When?", id="request-1")
        model = {
            "id": "model",
            "type": "GENERATION",
            "input": [question],
            "output": [message("assistant", "At 5.")],
        }
        self.detail.update(
            input=[hidden], output=None, rootObservationId="model", observations=[model]
        )
        with self.assertRaises(pc.OutcomeError) as error:
            pc.render_outcome(self.detail, self.space, self.agent)
        self.assertEqual(error.exception.status, 422)

        self.detail["input"], model["input"] = [question], [hidden]
        outcome = pc.render_outcome(self.detail, self.space, self.agent)
        self.assertEqual(outcome["summary"], "No final reply recorded.")

    def test_literal_json_question_changes_invalidate_confirmation(self):
        def tree(question, projected):
            inputs = [message("user", question)]
            if projected:
                return agent_tree(
                    input_messages=inputs,
                    output_messages=[message("assistant", "Done")],
                )
            return self.chat_tree(inputs, "Done")

        for first, second in (
            (
                '{"role":"user","content":"Invoice","amount":100}',
                '{"role":"user","content":"Invoice","amount":200}',
            ),
            ('{"question":"Q","answer":"A"}', '{"question":"Q","answer":"B"}'),
        ):
            for projected in (False, True):
                with self.subTest(first=first, projected=projected):
                    old, new = tree(first, projected), tree(second, projected)
                    self.assert_stale_json_preview(
                        old, new, "objective", first, second
                    )
                    self.assert_exported_turn(new, second, "Done")

    def test_projected_json_answer_changes_invalidate_confirmation(self):
        def tree(answer):
            return agent_tree(
                input_messages=[message("user", "Who?")],
                output_messages=[message("assistant", answer)],
            )

        first = '{"content":"Alice","score":95}'
        second = '{"content":"Alice","score":52}'
        self.assert_stale_json_preview(
            tree(first), tree(second), "summary", first, second
        )

    def assert_stale_json_preview(self, old, new, field, first, second):
        def preview():
            response = self.client.post(self.action + "/preview", {}, format="json")
            self.assertEqual(response.status_code, 200, response.data)
            return response.data["data"]

        with self.mock_trace_reads(old, new, new) as remote:
            previous, current = preview(), preview()
            self.assertEqual(previous["outcome"][field], first)
            self.assertEqual(current["outcome"][field], second)
            self.assertNotEqual(previous["source_id"], current["source_id"])
            result = self.client.post(
                self.action + "/submit",
                {"source_id": previous["source_id"]},
                format="json",
            )
            self.assertEqual(result.status_code, 409, result.data)
            remote.assert_not_called()

    def test_json_looking_like_a_message_is_literal_answer_text(self):
        answer = '{"role":"assistant","content":"Alice","score":95}'
        for source in ("root", "agent", "model"):
            with self.subTest(source=source):
                tree = agent_tree()
                root, agent, model = tree["spans"]
                target = {"root": root, "agent": agent, "model": model}[source]
                target["attributes"]["gen_ai.input.messages"] = [
                    message("user", "Who?")
                ]
                target["attributes"]["gen_ai.output.messages"] = [
                    message("assistant", answer)
                ]
                tree["spans"] = [root]
                if target is not root:
                    target["parent_span_id"] = "root"
                    tree["spans"].append(target)
                self.assert_exported_turn(tree, "Who?", answer)

    def test_explicit_agent_root_controls_outcome_failure(self):
        for failed, status in (("wrapper", "unknown"), ("agent", "failed")):
            with self.subTest(failed=failed):
                tree = agent_tree(
                    input_messages=[message("user", "When?")],
                    output_messages=[message("assistant", "At 5.")],
                    agent_extra={"langfuse.internal.as_root": True},
                )
                wrapper, agent, _ = tree["spans"]
                tree["spans"] = [wrapper, agent]
                error = agent if failed == "agent" else wrapper
                error["attributes"]["langfuse.observation.level"] = "ERROR"
                error["attributes"]["langfuse.observation.status_message"] = (
                    f"{failed} failure"
                )
                outcome = self.assert_exported_turn(tree, "When?", "At 5.")
                self.assertEqual(outcome["status"], status)
                notes = [item["text"] for item in outcome["observations"]]
                self.assertNotIn("Root error: wrapper failure", notes)
                if failed == "agent":
                    self.assertIn("Root error: agent failure", notes)

    def test_selected_root_otel_errors_survive_preview_and_submission(self):
        for fields, expected in (
            ({"status": {"code": 2, "message": "timeout"}}, "timeout"),
            ({"status_code": 2, "status_message": "timeout"}, "timeout"),
            ({"status": {"code": "ERROR", "message": "deadline"}}, "deadline"),
            ({"status": {"code": "STATUS_CODE_ERROR"}}, "reported"),
        ):
            with self.subTest(fields=fields):
                tree = agent_tree(
                    input_messages=[message("user", "Order status?")],
                    agent_extra={"langfuse.internal.as_root": True},
                )
                tree["spans"][1].update(fields)
                outcome = self.assert_exported_turn(
                    tree, "Order status?", "No final reply recorded."
                )
                self.assertEqual(outcome["status"], "failed")
                notes = [item["text"] for item in outcome["observations"]]
                self.assertIn(f"Root error: {expected}", notes)

    def test_otel_errors_outside_the_selected_root_do_not_fail_the_task(self):
        tree = agent_tree(
            input_messages=[message("user", "When?")],
            output_messages=[message("assistant", "At 5.")],
            agent_extra={"langfuse.internal.as_root": True},
        )
        wrapper, agent, model = tree["spans"]
        wrapper["status"] = {"code": 2, "message": "wrapper failed"}
        agent["status"] = {"code": 1}
        model["status"] = {"code": 2, "message": "model failed"}
        outcome = self.assert_exported_turn(tree, "When?", "At 5.")
        self.assertEqual(outcome["status"], "unknown")
        notes = [item["text"] for item in outcome["observations"]]
        self.assertFalse(any(note.startswith("Root error:") for note in notes))

    def test_model_reply_and_tools_stay_in_explicit_root_branch(self):
        question = "订单发货了吗？"
        inputs = [message("user", question)]
        tool = {"gen_ai.operation.name": "execute_tool"}
        for parent, reply in (
            ("wrapper", "No final reply recorded."),
            ("step", "已发货"),
        ):
            with self.subTest(model_parent=parent):
                model = self.chat_tree(inputs, "已发货")["spans"][0]
                model["parent_span_id"] = parent
                tree = {
                    "spans": [
                        span("wrapper"),
                        span(
                            "selected",
                            parent="wrapper",
                            attributes={
                                "langfuse.internal.as_root": True,
                                "gen_ai.input.messages": inputs,
                            },
                        ),
                        span("step", parent="selected"),
                        model,
                        span("outside-tool", parent="wrapper", attributes=tool),
                        span("inside-tool", parent="step", attributes=tool),
                    ]
                }
                outcome = self.assert_exported_turn(tree, question, reply)
                notes = "\n".join(item["text"] for item in outcome["observations"])
                self.assertNotIn("outside-tool", notes)
                self.assertIn("inside-tool", notes)

    def test_selected_agent_can_use_its_own_model_despite_later_sibling(self):
        inputs = [message("user", "When?")]
        tree = agent_tree(
            input_messages=inputs,
            agent_extra={"langfuse.internal.as_root": True},
        )
        model = tree["spans"][2]
        model["attributes"]["gen_ai.input.messages"] = inputs
        model["attributes"]["gen_ai.output.messages"] = [message("assistant", "At 5.")]
        other = self.chat_tree(inputs, "At 9.")["spans"][0]
        tree["spans"].append(
            span("other", parent="root", start=8, end=9, attributes=other["attributes"])
        )
        self.assert_exported_turn(tree, "When?", "At 5.")

    def test_invalid_selected_root_cannot_supply_an_outcome(self):
        self.detail["observations"].append(
            {"id": "loop", "parentObservationId": "loop", "type": "SPAN"}
        )
        for root_id in ("missing", "loop"):
            with self.subTest(root=root_id):
                self.detail["rootObservationId"] = root_id
                with self.assertRaises(pc.OutcomeError) as error:
                    pc.render_outcome(self.detail, self.space, self.agent)
                self.assertEqual(error.exception.status, 422)

    def test_failed_primary_agent_exports_latest_unanswered_question(self):
        for fmt in ("otel", "langchain"):
            for with_model in (False, True):
                with self.subTest(fmt=fmt, with_model=with_model):
                    tree = agent_tree()
                    root, agent, model = tree["spans"]
                    for item in (root, agent):
                        item["attributes"]["langfuse.observation.level"] = "ERROR"
                    if fmt == "otel":
                        agent["attributes"]["gen_ai.input.messages"] = [
                            message("user", "Old Q"),
                            message("assistant", "Old A"),
                            message("user", "New Q"),
                        ]
                    else:
                        agent["attributes"]["input.value"] = json.dumps(
                            {
                                "messages": [
                                    {"type": "human", "data": {"content": "Old Q"}},
                                    {"type": "ai", "data": {"content": "Old A"}},
                                    {"type": "human", "data": {"content": "New Q"}},
                                ]
                            }
                        )
                    if not with_model:
                        tree["spans"] = [root, agent]
                    model["attributes"]["gen_ai.output.messages"] = [
                        message("assistant", "Internal answer")
                    ]
                    native = project_native_trace(tree, project_id=self.space.uuid)
                    self.assertIsNone(native["input"])
                    outcome = self.assert_exported_turn(
                        tree, "New Q", "No final reply recorded."
                    )
                    self.assertEqual(outcome["status"], "failed")

    def test_failed_agent_skips_only_trailing_tool_results(self):
        result = {"type": "tool_result", "content": "Internal result"}
        response = {"type": "tool_call_response", "result": "Internal response"}
        text = {"type": "text", "text": "New question"}
        image = {"type": "image", "url": "file.png"}
        for fmt in ("otel", "langchain"):
            for label, tail, expected in (
                ("tool result", [[result]], "Latest question"),
                (
                    "consecutive results",
                    [[result], [response, result]],
                    "Latest question",
                ),
                ("mixed text", [[result, text]], "New question"),
                ("image", [[image], [result]], None),
                ("mixed image", [[result, image]], None),
                ("redacted", [[{"type": "text", "text": "[REDACTED]"}]], None),
            ):
                with self.subTest(fmt=fmt, label=label):
                    call = [{"type": "tool_use", "id": "one"}]
                    tree = agent_tree()
                    root, agent, _ = tree["spans"]
                    if fmt == "otel":
                        agent["attributes"]["gen_ai.input.messages"] = [
                            message("user", "Latest question"),
                            message("assistant", parts=call),
                            *(message("user", parts=parts) for parts in tail),
                        ]
                    else:
                        history = [
                            {"type": "human", "data": {"content": "Latest question"}},
                            {"type": "ai", "data": {"content": call}},
                        ]
                        history.extend(
                            {"type": "human", "data": {"content": parts}}
                            for parts in tail
                        )
                        agent["attributes"]["input.value"] = json.dumps(
                            {"messages": history}
                        )
                    for item in (root, agent):
                        item["attributes"]["langfuse.observation.level"] = "ERROR"
                    native = project_native_trace(tree, project_id=self.space.uuid)
                    self.assertIsNone(native["input"])
                    if expected is None:
                        with self.mock_trace_reads(tree):
                            preview = self.client.post(
                                self.action + "/preview", {}, format="json"
                            )
                        self.assertEqual(preview.status_code, 422, preview.data)
                    else:
                        outcome = self.assert_exported_turn(
                            tree, expected, "No final reply recorded."
                        )
                        self.assertEqual(outcome["status"], "failed")

    def test_unanswered_question_requires_an_unambiguous_primary_agent(self):
        for case in ("ambiguous", "subagent", "explicit null", "unfinished"):
            with self.subTest(case=case):
                tree = agent_tree(
                    input_messages=[message("user", "Old Q"), message("user", "New Q")]
                )
                root, agent, _ = tree["spans"]
                if case == "ambiguous":
                    tree["_sourcePrimaryAgentAmbiguous"] = True
                elif case == "subagent":
                    agent["attributes"]["agentic.tool.type"] = "subagent"
                elif case == "explicit null":
                    root["attributes"]["langfuse.trace.input"] = None
                else:
                    agent.pop("end_time_unix_nano")
                with self.mock_trace_reads(tree):
                    response = self.client.post(
                        self.action + "/preview", {}, format="json"
                    )
                self.assertEqual(response.status_code, 422, response.data)

    def test_preview_uses_native_agent_io(self):
        question = [message("user", parts=[{"type": "text", "content": "When?"}])]
        answer = [message("assistant", parts=[{"type": "text", "content": "At 5 pm."}])]
        pending = [message("assistant", parts=[{"type": "tool_call", "name": "lookup"}])]
        intermediate = [message("assistant", "Intermediate model output")]
        for label, root_input, root_output, agent_output, model_output in (
            ("root", question, answer, None, None),
            ("agent answer", question, None, answer, None),
            ("agent only", None, None, answer, None),
            ("intermediate", question, None, answer, intermediate),
            ("pending agent", question, None, pending, intermediate),
        ):
            with self.subTest(label=label):
                tree = agent_tree(
                    input_messages=None if root_input else question,
                    output_messages=agent_output,
                )
                root, _, model = tree["spans"]
                if root_input:
                    root["attributes"]["gen_ai.input.messages"] = root_input
                if root_output:
                    root["attributes"]["gen_ai.output.messages"] = root_output
                model["attributes"].pop("gen_ai.input.messages")
                if model_output:
                    model["attributes"]["gen_ai.output.messages"] = model_output
                expected = (
                    "No final reply recorded." if agent_output == pending else "At 5 pm."
                )
                self.assert_exported_turn(tree, "When?", expected)

    def test_output_history_must_match_the_question_across_reply_sources(self):
        old = [message("user", "Old Q"), message("assistant", "Old A")]
        new = message("user", "New Q")
        answer = message("assistant", "New A")
        tool = message("assistant", "Checking", tool_calls=[{"id": "lookup"}])
        missing = "No final reply recorded."
        for source in ("root", "agent", "model"):
            for label, question, output, expected in (
                ("stale", new, old, missing),
                ("current", new, [*old, new, answer], "New A"),
                ("answer only", new, [answer], "New A"),
                ("pending", new, [*old, new], missing),
                ("tool call", new, [*old, new, tool], missing),
                ("repeat stale", old[0], old, missing),
                ("repeat current", old[0], [*old, old[0], answer], "New A"),
            ):
                with self.subTest(source=source, label=label):
                    tree = agent_tree()
                    root, agent, model = tree["spans"]
                    history = [*old, question]
                    root["attributes"]["gen_ai.input.messages"] = history
                    target = {"root": root, "agent": agent, "model": model}[source]
                    target["attributes"]["gen_ai.input.messages"] = history
                    target["attributes"]["gen_ai.output.messages"] = output
                    tree["spans"] = [root]
                    if target is not root:
                        target["parent_span_id"] = "root"
                        tree["spans"].append(target)
                    self.assert_exported_turn(tree, question["content"], expected)

    def test_langchain_history_takes_precedence_over_internal_model_prompts(self):
        old = [
            {"type": "human", "data": {"content": "Old Q"}},
            {"type": "ai", "data": {"content": "Old A"}},
        ]
        history = [*old, {"type": "human", "data": {"content": "New Q"}}]
        answer = {"type": "ai", "data": {"content": "New A"}}
        for source in ("root", "agent", "agent with model", "model"):
            for output, expected in (
                ([answer], "New A"),
                ([*history, answer], "New A"),
                (old, "No final reply recorded."),
            ):
                with self.subTest(source=source, output=output):
                    tree = agent_tree()
                    root, agent, model = tree["spans"]
                    model["attributes"]["gen_ai.input.messages"] = [
                        message("user", "Internal question")
                    ]
                    if source == "root":
                        target = root
                        tree["spans"] = [root]
                    elif source == "model":
                        target = model
                        model["parent_span_id"] = "root"
                        tree["spans"] = [root, model]
                    else:
                        target = agent
                        if source == "agent":
                            tree["spans"] = [root, agent]
                    attrs = target["attributes"]
                    attrs.pop("gen_ai.input.messages", None)
                    attrs["input.value"] = json.dumps({"messages": history})
                    attrs["output.value"] = json.dumps({"messages": output})
                    self.assert_exported_turn(tree, "New Q", expected)

    def test_langchain_message_ids_distinguish_identical_short_histories(self):
        current = {"type": "human", "data": {"content": "Again?", "id": "second"}}
        previous = {"type": "human", "data": {"content": "Again?", "id": "first"}}
        answer = {"type": "ai", "data": {"content": "Yes"}}
        for source in ("root", "agent"):
            for question, expected in (
                (previous, "No final reply recorded."),
                (current, "Yes"),
            ):
                with self.subTest(source=source, question=question):
                    tree = agent_tree(input_messages=[current])
                    root, agent, _ = tree["spans"]
                    tree["spans"] = [root, agent]
                    target = root if source == "root" else agent
                    target["attributes"]["output.value"] = {
                        "messages": [question, answer]
                    }
                    self.assert_exported_turn(tree, "Again?", expected)

    def test_primary_reply_never_borrows_an_internal_model_question(self):
        tree = agent_tree(output_messages=[message("assistant", "Final answer")])
        tree["spans"][2]["attributes"]["gen_ai.input.messages"] = [
            message("user", "Internal question")
        ]
        detail = project_native_trace(tree, project_id=self.space.uuid)
        with self.assertRaisesRegex(pc.OutcomeError, "No user question") as error:
            pc.render_outcome(detail, self.space, self.agent)
        self.assertEqual(error.exception.status, 422)

    def test_primary_agent_reply_must_match_the_root_turn(self):
        old = [message("user", "Old Q")]
        history = old + [message("assistant", "Old A"), message("user", "New Q")]
        missing = "No final reply recorded."
        for label, request, agent_input, reply, question, expected in (
            ("earlier agent", history, old, "Old A", "New Q", missing),
            ("conflicting inputs", old, history[-1:], "New A", "Old Q", missing),
            ("unknown turn", history, None, "Old A", "New Q", missing),
            ("current turn only", history, history[-1:], "New A", "New Q", "New A"),
            (
                "rewritten same message",
                [message("user", "When?", id="request-1")],
                [message("user", "When does it close?", id="request-1")],
                "At 5 pm.",
                "When?",
                "At 5 pm.",
            ),
        ):
            with self.subTest(label=label):
                tree = agent_tree(
                    input_messages=agent_input,
                    output_messages=[message("assistant", reply)],
                )
                root, agent, _ = tree["spans"]
                root["attributes"]["gen_ai.input.messages"] = request
                tree["spans"] = [root, agent]
                self.assert_exported_turn(tree, question, expected)

    def test_repeated_question_requires_current_turn_evidence(self):
        history = [
            message("user", "Did it work?"),
            message("assistant", "No"),
            message("user", parts=[{"type": "text", "content": "Did it work?"}]),
        ]
        for source in ("agent", "model"):
            for inputs, reply, expected in (
                (history[:1], "No", "No final reply recorded."),
                (history, "Yes", "Yes"),
            ):
                with self.subTest(source=source, reply=reply):
                    tree = agent_tree()
                    root, agent, model = tree["spans"]
                    root["attributes"]["gen_ai.input.messages"] = json.dumps(
                        {"messages": history}
                    )
                    child = agent if source == "agent" else model
                    child["parent_span_id"] = "root"
                    child["attributes"]["gen_ai.input.messages"] = inputs
                    child["attributes"]["gen_ai.output.messages"] = [
                        message("assistant", reply)
                    ]
                    tree["spans"] = [root, child]
                    self.assert_exported_turn(tree, "Did it work?", expected)

    def test_only_a_unique_message_id_can_disambiguate_a_repeat(self):
        old = message("user", "Again?", id="first")
        current = message("user", "Again?", id="second")
        missing = "No final reply recorded."
        for latest, candidate, expected in (
            (current, old, missing),
            (current, current, "Yes"),
            (old, old, missing),
        ):
            with self.subTest(latest=latest, candidate=candidate):
                tree = agent_tree(
                    input_messages=[candidate],
                    output_messages=[message("assistant", "Yes")],
                )
                tree["spans"][0]["attributes"]["gen_ai.input.messages"] = [
                    old, message("assistant", "Yes"), latest
                ]
                self.assert_exported_turn(tree, "Again?", expected)

    def test_missing_model_input_cannot_answer_a_new_turn(self):
        history = [
            message("user", "Old Q"),
            message("assistant", "Old A"),
            message("user", "New Q"),
        ]
        tree = agent_tree()
        root, _, model = tree["spans"]
        root["attributes"]["gen_ai.input.messages"] = json.dumps({"messages": history})
        model["parent_span_id"] = "root"
        model["attributes"] = {
            "gen_ai.operation.name": "chat",
            "gen_ai.output.messages": [message("assistant", "Old A")],
        }
        tree["spans"] = [root, model]
        self.assert_exported_turn(tree, "New Q", "No final reply recorded.")

    def test_single_generation_must_link_its_reply_to_the_root_question(self):
        current = message("user", "New Q")
        previous = message("user", "Old Q")
        answer = message("assistant", "Model answer")
        missing = "No final reply recorded."
        for label, inputs, outputs, expected in (
            ("no evidence", None, [answer], missing),
            ("matching input", [current], [answer], "Model answer"),
            ("matching history", None, [current, answer], "Model answer"),
            ("stale history", None, [previous, answer], missing),
            ("conflicting input", [previous], [current, answer], missing),
        ):
            with self.subTest(label=label):
                attrs = {
                    "gen_ai.operation.name": "chat",
                    "gen_ai.output.messages": outputs,
                }
                if inputs is not None:
                    attrs["gen_ai.input.messages"] = inputs
                tree = {
                    "spans": [
                        span("root", end=3, attributes={"input.value": "New Q"}),
                        span("chat", parent="root", start=1, end=2, attributes=attrs),
                    ]
                }
                self.assert_exported_turn(tree, "New Q", expected)

    def test_multi_turn_agent_uses_the_question_from_the_answering_agent(self):
        history = [
            message("user", "Old Q"),
            message("assistant", "Old A"),
            message("user", "New Q"),
        ]
        tree = agent_tree(
            input_messages=history,
            output_messages=[message("assistant", "New A")],
            extra_spans=[
                span(
                    "last",
                    parent="agent",
                    start=5,
                    end=7,
                    attributes={
                        "gen_ai.operation.name": "chat",
                        "gen_ai.input.messages": history,
                    },
                ),
            ],
        )
        tree["spans"][2]["attributes"]["gen_ai.input.messages"] = history[:1]
        self.assert_exported_turn(tree, "New Q", "New A")
        # The primary Agent's own history wins even if a later model call
        # contains a different internal question.
        tree["spans"][-1]["attributes"]["gen_ai.input.messages"] = [
            message("user", "Internal question")
        ]
        self.assert_exported_turn(tree, "New Q", "New A")

    def test_model_only_trace_pairs_last_question_and_answer(self):
        self.detail.update(input=None, output=None)
        self.detail["observations"].extend(
            {
                "id": str(index),
                "parentObservationId": "root",
                "type": "GENERATION",
                "input": [message("user", f"{turn} Q")],
                "output": [message("assistant", f"{turn} A")],
            }
            for index, turn in enumerate(("Old", "New"))
        )
        outcome = pc.render_outcome(self.detail, self.space, self.agent)
        self.assertEqual((outcome["objective"], outcome["summary"]), ("New Q", "New A"))

    def test_roleless_tool_call_is_not_a_final_reply(self):
        tree = agent_tree()
        tree["spans"][0]["attributes"].update(
            {
                "gen_ai.input.messages": [message("user", "When?")],
                "gen_ai.output.messages": {
                    "content": "Looking up",
                    "finish_reason": "tool_calls",
                    "tool_calls": [{"id": "one"}],
                },
            }
        )
        self.assert_exported_turn(tree, "When?", "No final reply recorded.")

    def test_roleless_reply_respects_native_completion_markers(self):
        for value in (
            {"text": "Looking up", "finish_reason": "tool_calls"},
            {"content": "Looking up", "function_call": {"name": "lookup"}},
            {"parts": [{"type": "text", "text": "Looking up"}], "stopReason": "tool_use"},
        ):
            with self.subTest(value=value):
                self.assertEqual(pc.visible_text(json.dumps(value), "assistant"), "")
        reply = {"content": "At 5 pm.", "finish_reason": "stop"}
        self.assertEqual(pc.visible_text(json.dumps(reply), "assistant"), "At 5 pm.")

    def test_unanswered_turn_never_reuses_an_earlier_reply(self):
        history = [
            message("user", "Old Q"),
            message("assistant", "Old A"),
            message("user", "New Q"),
        ]
        self.detail["observations"].append(
            {
                "id": "model",
                "parentObservationId": "root",
                "type": "GENERATION",
                "output": "Intermediate answer",
            }
        )
        for tail in (
            [],
            [message("assistant", parts=[{"type": "tool_call", "name": "lookup"}])],
        ):
            with self.subTest(tail=tail):
                self.detail.update(
                    input=history, output=json.dumps({"messages": history + tail})
                )
                outcome = pc.render_outcome(self.detail, self.space, self.agent)
                self.assertEqual(outcome["objective"], "New Q")
                self.assertEqual(outcome["summary"], "No final reply recorded.")

    def test_generation_fallback_must_belong_to_the_current_turn(self):
        self.detail.update(
            input=[
                message("user", "Old Q"),
                message("assistant", "Old A"),
                message("user", "New Q"),
            ],
            output=None,
        )
        model = {
            "id": "model",
            "parentObservationId": "root",
            "type": "GENERATION",
            "input": [message("user", "Old Q")],
            "output": [message("assistant", "Old A")],
        }
        self.detail["observations"].append(model)
        outcome = pc.render_outcome(self.detail, self.space, self.agent)
        self.assertEqual(outcome["objective"], "New Q")
        self.assertEqual(outcome["summary"], "No final reply recorded.")

        model.update(input=self.detail["input"], output=[message("assistant", "New A")])
        outcome = pc.render_outcome(self.detail, self.space, self.agent)
        self.assertEqual(outcome["summary"], "New A")

    def test_structured_message_parts(self):
        for role in ("user", "assistant"):
            messages = [
                {"role": "system", "parts": [{"type": "text", "content": "private"}]},
                {
                    "role": role,
                    "parts": [
                        {"type": "text", "content": "Visible"},
                        {"type": "reasoning", "text": "private"},
                        {"type": "tool_result", "content": "private"},
                        {"type": "text", "text": "part"},
                    ],
                },
            ]
            for value in (
                messages,
                json.dumps(messages),
                {"messages": messages},
                messages[-1],
            ):
                self.assertEqual(pc.visible_text(value, role), "Visible\npart")

    def test_native_input_and_generation_parts_in_outcome(self):
        self.detail.update(
            input=json.dumps(
                [
                    {
                        "role": "user",
                        "parts": [{"type": "text", "content": "Question from OTel"}],
                    }
                ]
            ),
            output=None,
        )
        self.detail["observations"].append(
            {
                "id": "model",
                "type": "GENERATION",
                "parentObservationId": "root",
                "input": self.detail["input"],
                "output": [
                    {
                        "role": "assistant",
                        "finish_reason": "stop",
                        "parts": [
                            {"type": "thinking", "text": "hidden"},
                            {"type": "text", "content": "Visible final answer"},
                        ],
                    }
                ],
            }
        )
        outcome = pc.render_outcome(self.detail, self.space, self.agent)
        self.assertEqual(outcome["objective"], "Question from OTel")
        self.assertEqual(outcome["summary"], "Visible final answer")
        self.assertNotIn("hidden", str(outcome))

    def test_visible_text_after_tool_and_thinking_messages(self):
        messages = [
            {"role": "user", "content": "Earlier question"},
            {"role": "user", "content": "Latest question"},
            {"role": "assistant", "content": "Visible answer"},
            {"role": "assistant", "content": [{"type": "tool_use", "name": "hidden"}]},
            {"role": "user", "content": [{"type": "tool_result", "content": "hidden"}]},
            {"role": "assistant", "content": "<thinking>hidden</thinking>"},
        ]
        self.detail.update(input=json.dumps({"messages": messages}), output=messages)
        data = pc.render_outcome(self.detail, self.space, self.agent)
        self.assertEqual(data["objective"], "Latest question")
        self.assertEqual(data["summary"], "No final reply recorded.")
        self.assertNotIn("hidden", str(data))
        messages.append(message("assistant", "Final answer"))
        data = pc.render_outcome(self.detail, self.space, self.agent)
        self.assertEqual(data["summary"], "Final answer")

    def test_json_content_and_serialized_envelopes(self):
        literal = '{"question":"Q","answer":"A"}'
        for field in ("text", "question"):
            msg = json.dumps({"role": "user", field: literal})
            self.assertEqual(pc.visible_text(msg, "user"), literal)
        for content in ('{"status": "ok", "count": 42}', '[{"type":"invoice"}]', "[]"):
            for role in ("user", "assistant"):
                with self.subTest(content=content, role=role):
                    msg = json.dumps({"role": role, "content": content})
                    self.assertEqual(pc.visible_text(msg, role), content)
        for content in (
            '{"role":"system","content":"hidden"}',
            '[{"type":"thinking","thinking":"hidden"}]',
        ):
            self.assertEqual(pc.visible_text(content, "assistant"), "")

    @patch("apps.core.services.powercontext_outcomes.server_request")
    @patch("apps.core.services.powercontext_outcomes.NativeLangfuseService.native_trace")
    def test_uppercase_ids_and_unreadable_token(self, traces, remote):
        self.path = self.path.replace(
            str(self.space.uuid), self.space.uuid.upper()
        ).replace(str(self.agent.uuid), self.agent.uuid.upper())
        remote.return_value = {"scope_id": "scope-qa"}
        self.assertEqual(self.bind().status_code, 200)
        self.assertEqual(
            self.client.get(self.path + "/binding").data["data"]["scope"]["id"],
            "scope-qa",
        )
        PowerContextConnection.objects.update(token_ciphertext="invalid")
        traces.return_value = self.detail
        remote.reset_mock()
        action = f"{self.path}/traces/{self.trace.upper()}"
        preview = self.client.post(action + "/preview", {}, format="json")
        self.assertEqual(preview.status_code, 200)
        traces.assert_called_with(self.trace, include_unanswered_input=True)
        submission = {"source_id": preview.data["data"]["source_id"]}
        response = self.client.post(action + "/submit", submission, format="json")
        self.assertEqual(response.status_code, 409)
        self.assertIn("re-enter", response.data["message"])
        binding = {"server": self.url, "scope_id": "scope-qa", "revision": 1}
        self.assertEqual(
            self.client.put(self.path + "/binding", binding, format="json").status_code,
            409,
        )
        remote.assert_not_called()
        binding["token"] = "replacement"
        self.assertEqual(
            self.client.put(self.path + "/binding", binding, format="json").status_code,
            200,
        )
        response = self.client.delete(self.path + "/binding?revision=2")
        self.assertEqual(response.status_code, 200)
        self.assertTrue(PowerContextConnection.objects.get().token_ciphertext)

    @patch("apps.core.services.powercontext_outcomes.server_request")
    def test_switch_server_and_unbind_with_multiple_agents(self, remote):
        remote.return_value = {"scope_id": "scope-qa"}
        self.assertEqual(self.bind().status_code, 200)
        other = create_test_agent(
            space=self.space,
            name="Other",
            agent_type=self.agent.agent_type,
            agent_product="qa",
        )
        other_path = (
            self.path.replace(str(self.agent.uuid), str(other.uuid)) + "/binding"
        )
        body = {"revision": 1, "server": self.url, "scope_id": "scope-qa"}
        self.assertEqual(
            self.client.put(other_path, body, format="json").status_code, 200
        )
        remote.reset_mock()
        second = "https://other.example.test"
        with self.settings(POWERCONTEXT_SERVERS={self.space.uuid: [self.url, second]}):
            changed = {**body, "revision": 2, "server": second}
            self.assertEqual(
                self.client.put(other_path, changed, format="json").status_code, 409
            )
        self.assertEqual(
            self.client.delete(other_path + "?revision=1").status_code, 409
        )
        self.assertEqual(
            self.client.delete(other_path + "?revision=2").status_code, 200
        )
        self.assertTrue(PowerContextConnection.objects.get().token_ciphertext)
        remote.assert_not_called()
        self.assertEqual(
            self.client.put(
                self.path + "/binding",
                {**body, "revision": 3, "token": ""},
                format="json",
            ).status_code,
            200,
        )
        self.assertFalse(PowerContextConnection.objects.get().token_ciphertext)

    @patch("apps.core.services.powercontext_outcomes.server_request")
    def test_space_server_switch_requires_confirmation_and_successful_verification(
        self, remote
    ):
        remote.return_value = {"scope_id": "scope-qa"}
        self.assertEqual(self.bind().status_code, 200)
        old = PowerContextConnection.objects.get()
        path = self.path.split("/agents/")[0] + "/connection"
        second = "https://second.example.test"
        with self.settings(POWERCONTEXT_SERVERS={self.space.uuid: [self.url, second]}):
            body = {"server": second, "revision": old.revision}
            remote.reset_mock()
            self.assertEqual(
                self.client.put(path, body, format="json").status_code, 409
            )
            remote.assert_not_called()
            body["confirm_server_switch"] = True
            remote.return_value = {}
            self.assertEqual(
                self.client.put(path, body, format="json").status_code, 502
            )
            unchanged = PowerContextConnection.objects.get()
            for field in ("url", "agent_scopes", "token_ciphertext", "revision"):
                self.assertEqual(getattr(unchanged, field), getattr(old, field))
            remote.return_value = {
                "server_id": "new-server",
                "access_mode": "enforced",
                "authentication": "authenticated",
                "principal": {"id": "new-service"},
            }
            self.assertEqual(
                self.client.put(path, body, format="json").status_code, 200
            )
            remote.assert_called_with(
                pc.Server(second, True), "", "GET", "/v1/connection/identity"
            )
            new = PowerContextConnection.objects.get()
            self.assertEqual(new.url, second)
            self.assertEqual(new.agent_scopes, {})
            self.assertFalse(new.token_ciphertext)
            self.assertEqual(new.revision, old.revision + 1)
            self.assertEqual(
                self.client.put(path, body, format="json").status_code, 409
            )

    @patch("apps.core.telemetry_import.outbound_guard._default_resolver")
    @patch(
        "apps.core.telemetry_import.outbound_guard.GuardedHttpClient._open_pinned_connection"
    )
    def test_public_https_checks_dns_on_save_and_every_later_request(
        self, open_conn, resolve
    ):
        path = self.connection_test.removesuffix("/test")
        raw = open_conn.return_value.getresponse.return_value
        raw.status = 200
        raw.getheader.return_value = None
        raw.read.side_effect = [b'{"principal":{"id":"service"}}', b""]
        public = (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 443))
        private = (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("10.1.2.3", 443))
        resolve.return_value = [public]
        with self.settings(POWERCONTEXT_SERVERS={"another-space": [self.url]}):
            info = self.client.get(path).data["data"]
            self.assertTrue(info["allow_public_https"])
            self.assertEqual(info["servers"], [])
            response = self.client.put(
                path,
                {"server": self.url + "/pc/", "token": "new-token", "revision": 0},
                format="json",
            )
            self.assertEqual(response.status_code, 200)
            self.assertEqual(PowerContextConnection.objects.get().url, self.url + "/pc")
            self.assertEqual(open_conn.call_args.kwargs["endpoints"][0][3], public[4])
            self.assertEqual(
                open_conn.return_value.putrequest.call_args.args,
                ("GET", "/pc/v1/access/me"),
            )
            resolve.return_value = [public, private]
            result = self.client.post(
                self.connection_test, {"revision": 1}, format="json"
            )
            self.assertEqual(result.status_code, 400)
            self.assertEqual(result.data["data"]["reason"], "blocked")
            open_conn.assert_called_once()

    @patch("apps.core.telemetry_import.outbound_guard._default_socket_factory")
    def test_unlisted_destinations_cannot_use_private_or_malformed_addresses(
        self, connect
    ):
        with self.settings(
            POWERCONTEXT_SERVERS={},
            AIVISION_TELEMETRY_IMPORT_ALLOWED_HOSTS=["http://127.0.0.1"],
        ):
            for value in (
                "http://pc.example.test",
                "https://127.0.0.1",
                "https://[::1]",
                "https://169.254.169.254",
                "https://user:pass@example.org",
                "https://bad:99999",
                "https://[bad",
                "https://bad?x",
                "https://bad#x",
                r"https://bad\@example.org",
                ["https://pc.example.test"],
            ):
                with self.subTest(value=value):
                    self.assertEqual(self.bind(value).status_code, 400)
        connect.assert_not_called()
        self.assertFalse(PowerContextConnection.objects.exists())

    @patch(
        "apps.core.telemetry_import.outbound_guard.GuardedHttpClient._open_pinned_connection"
    )
    def test_local_exception_is_exact_and_record_never_follows_redirects(
        self, open_conn
    ):
        local = "http://127.0.0.1:8000"
        rules = {"servers": [local], "allow_public_https": True}
        with self.settings(POWERCONTEXT_SERVERS={self.space.uuid: rules}):
            self.assertEqual(self.bind(local + "/other").status_code, 400)
            self.assertEqual(self.bind("https://127.0.0.1:8000").status_code, 400)
            self.assertFalse(
                pc.resolve_server(self.space.uuid, self.url).explicitly_allowed
            )
            server = pc.resolve_server(self.space.uuid, local)
            conn = open_conn.return_value
            raw = conn.getresponse.return_value
            raw.status = 307
            raw.getheader.return_value = "https://other.example.test/"
            with self.assertRaises(pc.OutcomeError) as failure:
                pc.server_request(
                    server, "secret", "POST", "/v1/scopes", payload={"title": "QA"}
                )
            self.assertEqual(failure.exception.status, 502)
            open_conn.assert_called_once()
            self.assertEqual(
                json.loads(conn.endheaders.call_args.args[0]), {"title": "QA"}
            )

    @patch("apps.core.services.powercontext_outcomes.GuardedHttpClient.request")
    def test_connection_checks_saved_identity_without_writes(self, remote):
        remote.return_value.status_code = 200
        remote.return_value.json.return_value = {"scope_id": "scope-qa"}
        self.assertEqual(self.bind().status_code, 200)
        before = PowerContextConnection.objects.values().get()
        remote.reset_mock()
        remote.return_value.json.return_value = {"principal": {"id": "private-id"}}
        result = self.client.post(
            self.connection_test, {"revision": before["revision"]}, format="json"
        )
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.data["data"], {"connected": True})
        remote.assert_called_once()
        self.assertEqual(remote.call_args.args, ("GET", self.url + "/v1/access/me"))
        self.assertEqual(
            remote.call_args.kwargs["headers"]["Authorization"], "Bearer test-token"
        )
        self.assertIsNone(remote.call_args.kwargs["body"])
        self.assertEqual(PowerContextConnection.objects.values().get(), before)

    @patch("apps.core.services.powercontext_outcomes.server_request")
    def test_connection_requires_current_approved_settings_and_admin(self, remote):
        def check(**body):
            return self.client.post(
                self.connection_test, body, format="json"
            ).status_code

        self.assertEqual(check(revision=0), 409)
        self.assertFalse(PowerContextConnection.objects.exists())
        target = PowerContextConnection.objects.create(space=self.space, url=self.url)
        revision = target.revision
        self.assertEqual(check(revision=revision + 1), 409)
        self.assertEqual(check(revision=revision, server="https://other.test"), 400)
        with self.settings(POWERCONTEXT_SERVERS={self.space.uuid: []}):
            self.assertEqual(check(revision=revision), 400)
        self.member.role = 3
        self.member.save()
        self.assertEqual(check(revision=revision), 403)
        remote.assert_not_called()

    @patch("apps.core.services.powercontext_outcomes.GuardedHttpClient.request")
    def test_connection_rejects_denied_incomplete_and_timed_out_responses(self, remote):
        target = PowerContextConnection.objects.create(space=self.space, url=self.url)
        for status, body, reason in (
            (401, {}, "authentication"),
            (403, {}, "authentication"),
            (200, {"principal": {}}, None),
            (200, {"principal": {"id": " "}}, None),
            (302, {}, None),
            (None, {}, "timeout"),
        ):
            with self.subTest(status=status, body=body):
                remote.return_value.status_code = status
                remote.return_value.json.return_value = body
                remote.side_effect = (
                    SourceConnectionError(
                        SOURCE_UNREACHABLE, "timeout", details={"timeout": True}
                    )
                    if status is None
                    else None
                )
                result = self.client.post(
                    self.connection_test, {"revision": target.revision}, format="json"
                )
                self.assertEqual(result.status_code, 502)
                self.assertEqual((result.data["data"] or {}).get("reason"), reason)
                self.assertNotIn("Authorization", remote.call_args.kwargs["headers"])

    @patch("apps.core.services.powercontext_outcomes.GuardedHttpClient.request")
    def test_auth_disabled_requires_explicit_connection_identity(self, request):
        identity = {
            "server_id": "test-server",
            "authentication": "disabled",
            "access_mode": "disabled",
            "principal": None,
        }
        request.return_value.status_code = 200
        request.return_value.json.return_value = identity
        path = self.connection_test.removesuffix("/test")
        result = self.client.put(
            path, {"server": self.url, "revision": 0}, format="json"
        )
        self.assertEqual(result.status_code, 200)
        self.assertEqual(
            request.call_args.args, ("GET", self.url + "/v1/connection/identity")
        )
        self.assertNotIn("Authorization", request.call_args.kwargs["headers"])
        for status, body in (
            (200, identity),
            (200, {**identity, "server_id": ""}),
            (200, {**identity, "authentication": "authenticated"}),
            (200, {**identity, "access_mode": "enforced"}),
            (200, {**identity, "principal": {"id": "unexpected"}}),
            (200, {k: v for k, v in identity.items() if k != "principal"}),
            (401, identity),
            (403, identity),
            (503, identity),
        ):
            with self.subTest(status=status, body=body):
                request.return_value.status_code = status
                request.return_value.json.return_value = body
                response = self.client.post(
                    self.connection_test, {"revision": 1}, format="json"
                )
                self.assertEqual(
                    response.status_code,
                    200 if status == 200 and body == identity else 502,
                )

    def test_tool_errors_and_truncation(self):
        self.detail["observations"].append(
            {
                "id": "tool",
                "parentObservationId": "root",
                "type": "TOOL",
                "name": "lookup",
                "level": "ERROR",
                "statusMessage": "timeout",
                "metadata": {"output.truncated": True},
            }
        )
        data = pc.render_outcome(self.detail, self.space, self.agent)
        self.assertEqual(data["status"], "unknown")
        self.assertIn("lookup · ERROR: timeout", data["observations"][0]["text"])
        self.assertIn("truncated", data["observations"][-1]["text"])

    @patch("apps.core.services.powercontext_outcomes.GuardedHttpClient.request")
    def test_upstream_failure_and_malformed_receipt(self, request):
        preview = {
            "source_id": "test",
            "scope": {"id": "qa"},
            "server": self.url,
            "outcome": {},
        }
        for status, body in (
            (403, {}),
            (200, []),
            (200, {"kind": "task-outcome", "source": []}),
        ):
            with self.subTest(status=status, body=body):
                request.return_value.status_code = status
                request.return_value.json.return_value = body
                with self.assertRaises(pc.OutcomeError) as failure:
                    pc.record(pc.Server(self.url, True), preview, "")
                self.assertEqual(failure.exception.status, 502)

    @patch("apps.core.services.powercontext_outcomes.server_request")
    def test_destination_access_and_permissions(self, remote):
        self.assertEqual(self.bind("https://other.example.test").status_code, 400)
        self.member.role = 3
        self.member.save()
        self.assertEqual(self.bind().status_code, 403)
        self.assertEqual(
            self.client.post(self.action + "/preview", {}, format="json").status_code,
            403,
        )
        remote.assert_not_called()

    @patch("apps.core.services.powercontext_outcomes.server_request")
    def test_agent_binding_cannot_be_reused_in_another_space(self, remote):
        remote.return_value = {"scope_id": "scope-qa", "title": "QA"}
        self.assertEqual(self.bind().status_code, 200)
        other = Space.objects.create(
            name="Second space", type=2, creator=self.owner, owner=self.owner
        )
        SpaceMember.objects.create(user=self.owner, space=other, role=1)
        remote.reset_mock()
        path = self.action.replace(str(self.space.uuid), str(other.uuid))
        self.assertEqual(
            self.client.post(path + "/preview", {}, format="json").status_code, 404
        )
        remote.assert_not_called()

    @patch("apps.core.services.powercontext_outcomes.server_request")
    @patch("apps.core.services.powercontext_outcomes.NativeLangfuseService.native_trace")
    def test_space_connection_and_first_submission_for_two_agents(self, traces, remote):
        connection_path = self.path.split("/agents/")[0] + "/connection"
        self.assertEqual(self.client.get(connection_path).data["data"]["revision"], 0)
        remote.return_value = {"principal": {"id": "service"}}
        res = self.client.put(
            connection_path,
            {"server": self.url, "revision": 0, "token": "test-token"},
            format="json",
        )
        self.assertEqual(res.status_code, 200)
        remote.assert_called_once_with(
            pc.Server(self.url, True), "test-token", "GET", "/v1/access/me"
        )
        self.assertEqual(PowerContextConnection.objects.get().agent_scopes, {})

        creations = {}
        writes = []

        def upstream(server, token, method, path, *, payload):
            self.assertEqual(
                (server.url, token, method), (self.url, "test-token", "POST")
            )
            if path == "/v1/scopes":
                key = payload["idempotency_key"]
                self.assertNotIn(key, creations)
                creations[key] = f"scope-{len(creations) + 1}"
                return {"scope_id": creations[key], "title": payload["title"]}
            self.assertEqual(path, "/v1/work/outcomes/record")
            writes.append((payload["scope_id"], payload["source_id"]))
            if len(writes) == 1:
                raise pc.OutcomeError("Timeout", 502)
            return {
                "kind": "task-outcome",
                "position": 1,
                "source": {"source_id": payload["source_id"]},
            }

        remote.side_effect = upstream
        remote.reset_mock()
        traces.return_value = self.detail
        other = create_test_agent(
            space=self.space,
            name="Other",
            agent_type=self.agent.agent_type,
            agent_product="qa",
        )
        for agent in (self.agent, other):
            action = self.action.replace(self.agent.uuid, agent.uuid)
            data = self.client.post(action + "/preview", {}, format="json").data["data"]
            self.assertIsNone(data["scope"])
            if agent == self.agent:
                remote.assert_not_called()
            self.assertEqual(
                self.client.post(
                    action + "/submit", {"source_id": "stale"}, format="json"
                ).status_code,
                409,
            )
            self.assertNotIn(
                agent.uuid, PowerContextConnection.objects.get().agent_scopes
            )
            unbound = {"source_id": data["source_id"]}
            self.assertEqual(
                self.client.post(
                    action + "/submit", unbound, format="json"
                ).status_code,
                409,
            )
            before = list(writes)
            binding = self.client.post(
                self.path.replace(self.agent.uuid, agent.uuid) + "/binding",
                {"revision": data["revision"]},
                format="json",
            )
            self.assertEqual(binding.status_code, 200)
            self.assertEqual(writes, before)
            bound = self.client.post(action + "/preview", {}, format="json").data[
                "data"
            ]
            self.assertEqual(bound["scope"], binding.data["data"]["scope"])
            self.assertEqual(bound["revision"], data["revision"] + 1)
            self.assertEqual(
                self.client.post(
                    action + "/submit", unbound, format="json"
                ).status_code,
                409,
            )
            self.assertEqual(writes, before)
            confirm = {"source_id": bound["source_id"]}
            result = self.client.post(action + "/submit", confirm, format="json")
            if agent == self.agent:
                self.assertEqual(result.status_code, 502)
                result = self.client.post(action + "/submit", confirm, format="json")
            self.assertEqual(result.status_code, 200)
            new_preview = self.client.post(action + "/preview", {}, format="json").data[
                "data"
            ]
            self.assertEqual(
                new_preview["scope"]["id"], result.data["data"]["scope_id"]
            )
            self.assertEqual(new_preview["source_id"], bound["source_id"])
            self.assertNotEqual(new_preview["source_id"], data["source_id"])
        self.assertEqual(writes[0], writes[1])
        self.assertNotEqual(writes[1][0], writes[2][0])
        self.assertEqual(len(creations), 2)
        bindings = self.client.get(connection_path).data["data"]["agent_scopes"]
        self.assertEqual(set(bindings), {self.agent.uuid, other.uuid})
        self.assertEqual(bindings[other.uuid]["id"], writes[2][0])
        self.assertTrue(bindings[other.uuid]["automatic"])

    def mark_service_identity(self):
        AgentTypeConfig.objects.filter(pk=self.agent.agent_type_id).update(
            capabilities={"service_identity": True}
        )

    @patch("apps.core.services.powercontext_outcomes.server_request")
    @patch("apps.core.services.powercontext_outcomes.NativeLangfuseService.native_trace")
    def test_service_identity_cannot_bind_or_use_a_legacy_binding(self, traces, remote):
        self.mark_service_identity()
        remote.return_value = {"scope_id": "scope-qa"}
        traces.return_value = self.detail
        target = PowerContextConnection.objects.create(space=self.space, url=self.url)
        path = self.path + "/binding"
        create = self.client.post(path, {"revision": 0}, format="json")
        self.assertEqual(create.status_code, 422)
        self.assertEqual(self.bind().status_code, 422)
        target.refresh_from_db()
        self.assertEqual(target.agent_scopes, {})

        target.agent_scopes = {self.agent.uuid: {"id": "scope-qa"}}
        target.save()
        for action, body in (("preview", {}), ("submit", {"source_id": "old"})):
            with self.subTest(action=action):
                response = self.client.post(
                    self.action + "/" + action, body, format="json"
                )
                self.assertEqual(response.status_code, 422)
        listing = self.client.get(self.path + "/saved-traces", {"revision": 0})
        self.assertEqual(listing.status_code, 422)
        self.assertEqual(self.client.delete(path + "?revision=0").status_code, 200)
        target.refresh_from_db()
        self.assertEqual(target.agent_scopes, {})
        traces.assert_not_called()
        remote.assert_not_called()

    @patch("apps.core.services.powercontext_outcomes.server_request")
    def test_agent_becomes_service_identity_during_scope_verification(self, remote):
        def verify(*args, **kwargs):
            self.mark_service_identity()
            return {"scope_id": "scope-qa"}

        remote.side_effect = verify
        self.assertEqual(self.bind().status_code, 422)
        remote.assert_called_once()
        self.assertFalse(PowerContextConnection.objects.exists())

    @patch("apps.core.services.powercontext_outcomes.server_request")
    @patch("apps.core.services.powercontext_outcomes.NativeLangfuseService.native_trace")
    def test_agent_becomes_service_identity_during_submit(self, traces, remote):
        remote.return_value = {"scope_id": "scope-qa"}
        self.assertEqual(self.bind().status_code, 200)
        remote.reset_mock()
        traces.return_value = self.detail
        preview = self.client.post(self.action + "/preview", {}, format="json")
        self.assertEqual(preview.status_code, 200)

        def during_read(*args, **kwargs):
            self.mark_service_identity()
            return self.detail

        traces.side_effect = during_read
        response = self.client.post(
            self.action + "/submit",
            {"source_id": preview.data["data"]["source_id"]},
            format="json",
        )
        self.assertEqual(response.status_code, 422)
        remote.assert_not_called()

    @patch("apps.core.services.powercontext_outcomes.server_request")
    def test_dedicated_binding_only_uses_the_saved_connection(self, remote):
        target = PowerContextConnection.objects.create(space=self.space, url=self.url)
        path = self.path + "/binding"
        body = {"revision": target.revision}
        self.member.role = 3
        self.member.save()
        self.assertEqual(self.client.post(path, body, format="json").status_code, 403)
        self.member.role = 2
        self.member.save()
        for extra in ({"server": self.url}, {"scope_id": "other"}, {"token": "x"}):
            self.assertEqual(
                self.client.post(path, {**body, **extra}, format="json").status_code,
                400,
            )
        self.assertEqual(self.bind().status_code, 403)
        remote.assert_not_called()
        remote.return_value = {"scope_id": "dedicated"}
        self.assertEqual(self.client.post(path, body, format="json").status_code, 200)
        target.refresh_from_db()
        self.assertEqual(target.agent_scopes[self.agent.uuid]["id"], "dedicated")
        for revision in (body["revision"], target.revision):
            self.assertEqual(
                self.client.post(
                    path, {"revision": revision}, format="json"
                ).status_code,
                409,
            )
        remote.assert_called_once()
        self.assertEqual(remote.call_args.args[2:], ("POST", "/v1/scopes"))

    @patch("apps.core.services.powercontext_outcomes.server_request")
    def test_concurrent_binding_wins_while_dedicated_scope_is_created(self, remote):
        target = PowerContextConnection.objects.create(space=self.space, url=self.url)
        winner = {self.agent.uuid: {"id": "other", "title": "Other"}}

        def concurrent_edit(*args, **kwargs):
            PowerContextConnection.objects.filter(pk=target.pk).update(
                agent_scopes=winner, revision=target.revision + 1
            )
            return {"scope_id": "dedicated"}

        remote.side_effect = concurrent_edit
        result = self.client.post(
            self.path + "/binding", {"revision": target.revision}, format="json"
        )
        self.assertEqual(result.status_code, 409)
        target.refresh_from_db()
        self.assertEqual(target.agent_scopes, winner)
        remote.assert_called_once()

    @patch("apps.core.services.powercontext_outcomes.server_request")
    def test_browse_bindings_exposes_only_active_trace_destinations(self, remote):
        base = self.path.split("/agents/")[0]
        other = Space.objects.create(
            name="Other", type=2, creator=self.owner, owner=self.owner
        )
        service_type = AgentTypeConfig.objects.create(
            agent_name="Service",
            agent_product="service",
            capabilities={"service_identity": True},
        )
        service = create_test_agent(
            space=self.space,
            name="Service",
            agent_type=service_type,
            agent_product="service",
        )
        disabled = create_test_agent(
            space=self.space, name="Disabled", agent_product="off", status=0
        )
        foreign = create_test_agent(space=other, name="Other", agent_product="other")
        self.member.role = 2
        self.member.save()
        path = base + "/bindings"
        self.assertEqual(
            self.client.get(path).data["data"], {"revision": 0, "agent_scopes": {}}
        )
        PowerContextConnection.objects.create(
            space=self.space,
            url=self.url,
            token_ciphertext=encrypt_secret("test-token"),
            revision=5,
            agent_scopes={
                self.agent.uuid: {
                    "id": "scope-a",
                    "title": "private",
                    "automatic": True,
                },
                service.uuid: {"id": "scope-service"},
                disabled.uuid: {"id": "scope-off"},
                foreign.uuid: {"id": "scope-other"},
            },
        )
        response = self.client.get(path)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response["Cache-Control"], "private, no-store")
        self.assertEqual(
            response.data["data"],
            {"revision": 5, "agent_scopes": {self.agent.uuid: {"id": "scope-a"}}},
        )
        self.assertEqual(self.client.get(base + "/connection").status_code, 403)
        self.assertEqual(self.client.get(self.path + "/binding").status_code, 403)
        self.assertEqual(self.bind().status_code, 403)
        remote.assert_not_called()

        remote.return_value = {"items": []}
        saved = self.path + "/saved-traces"
        self.assertEqual(self.client.get(saved, {"revision": 5}).status_code, 200)
        remote.reset_mock()
        self.assertEqual(self.client.get(saved, {"revision": 4}).status_code, 409)
        self.member.role = 3
        self.member.save()
        self.assertEqual(self.client.get(path).status_code, 403)
        self.assertEqual(self.client.get(saved, {"revision": 5}).status_code, 403)
        remote.assert_not_called()

    @patch("apps.core.services.powercontext_outcomes.server_request")
    def test_saved_trace_page_filters_sources_and_preserves_cursor(self, remote):
        remote.return_value = {"scope_id": "scope-qa"}
        self.assertEqual(self.bind().status_code, 200)
        self.detail["observations"][0]["otelStatus"] = {"code": 2, "message": "timeout"}
        outcome = pc.render_outcome(self.detail, self.space, self.agent)
        source = {
            "scope_id": "scope-qa",
            "source_type": "content",
            "source_id": f"aiv-{self.trace}-{'0' * 64}",
            "metadata": {"kind": "task-outcome"},
            "content": json.dumps(outcome),
        }
        path = self.path + "/saved-traces"
        remote.return_value = {
            "items": [
                dict(source, source_id="some-other-source"),
                dict(source, scope_id="another-scope"),
                dict(source, content="not JSON"),
                dict(
                    source,
                    content=source["content"].replace(
                        str(self.agent.uuid), "another-agent"
                    ),
                ),
                dict(
                    source,
                    content=source["content"].replace(
                        str(self.space.uuid), "another-space"
                    ),
                ),
                dict(
                    source, source_id=source["source_id"].replace(self.trace, "b" * 32)
                ),
            ],
            "next_cursor": "more",
        }
        first = self.client.get(path, {"revision": 1})
        self.assertEqual(first.data["data"], {"items": [], "next_cursor": "more"})
        remote.return_value = {"items": [source], "next_cursor": None}
        result = self.client.get(path, {"revision": 1, "cursor": "more"})
        remote.assert_called_with(
            pc.Server(self.url, True),
            "test-token",
            "GET",
            "/v1/scopes/scope-qa/sources",
            params={"limit": 20, "cursor": "more"},
        )
        [entry] = result.data["data"]["items"]
        self.assertEqual(entry["status"], "failed")
        self.assertIn("Root error: timeout", entry["observations"])
        self.assertEqual(
            (entry["trace_id"], entry["objective"], entry["summary"]),
            (self.trace, "Question", "Answer"),
        )
        self.assertIsNone(entry["window"])
        self.assertEqual(result["Cache-Control"], "private, no-store")
        self.assertNotIn("metadata", entry)
        remote.return_value = {"items": {}, "next_cursor": None}
        self.assertEqual(self.client.get(path, {"revision": 1}).status_code, 502)

    @patch("apps.core.services.powercontext_outcomes.server_request")
    def test_saved_trace_records_and_returns_full_trace_window(self, remote):
        remote.return_value = {"scope_id": "scope-qa"}
        self.assertEqual(self.bind().status_code, 200)
        self.detail["observations"] = [
            {
                "id": "root",
                "type": "AGENT",
                "startTime": "2027-01-15T08:00:05.123456789Z",
                "endTime": "2027-01-15T08:00:15.000000000Z",
            },
            {
                "id": "outside-tool",
                "type": "TOOL",
                "parentObservationId": "other",
                "startTime": "2027-01-15T07:59:55.123456789Z",
                "endTime": "2027-01-15T08:00:59.987654321Z",
            },
            {
                "id": "unfinished",
                "type": "SPAN",
                "parentObservationId": "root",
                "startTime": "2027-01-15T08:00:30.000000000Z",
            },
            {
                "id": "invalid-time",
                "type": "SPAN",
                "parentObservationId": "root",
                "startTime": "not-a-time",
                "endTime": "not-a-time",
            },
        ]
        outcome = pc.render_outcome(self.detail, self.space, self.agent)
        marker = (
            "Trace time range: 2027-01-15T07:59:55.123Z to 2027-01-15T08:00:59.987Z"
        )
        self.assertIn(
            {"text": marker, "basis": "declared", "evidence": []},
            outcome["observations"],
        )
        source = {
            "scope_id": "scope-qa",
            "source_type": "content",
            "source_id": f"aiv-{self.trace}-{'0' * 64}",
            "metadata": {"kind": "task-outcome"},
            "content": json.dumps(outcome),
        }
        [entry] = [
            saved
            for item in [source]
            if (saved := pc.saved_trace(item, "scope-qa", self.space, self.agent))
        ]
        self.assertEqual(
            entry["window"],
            {"start_ms": 1_799_999_995_123, "end_ms": 1_800_000_059_987},
        )
        remote.return_value = {"items": [source], "next_cursor": None}
        result = self.client.get(self.path + "/saved-traces", {"revision": 1})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.data["data"]["items"][0]["window"], entry["window"])
        self.assertNotIn("metadata", result.data["data"]["items"][0])

    def test_saved_trace_window_ignores_missing_or_invalid_markers(self):
        base_observations = [
            {
                "text": pc.trace_origin(self.space, self.agent, self.trace),
                "basis": "declared",
                "evidence": [],
            }
        ]

        def outcome(marker):
            observations = list(base_observations)
            if marker is not None:
                observations.append(
                    {"text": marker, "basis": "declared", "evidence": []}
                )
            return {
                "schema": "powercontext.task-outcome.v1",
                "trust": "untrusted_observation",
                "objective": "Question",
                "summary": "Answer",
                "status": "unknown",
                "observations": observations,
                "checks": [],
                "remaining_work": [],
                "produced_artifacts": [],
            }

        def saved_window(marker):
            item = {
                "scope_id": "scope-qa",
                "source_type": "content",
                "source_id": f"aiv-{self.trace}-{'0' * 64}",
                "metadata": {"kind": "task-outcome"},
                "content": json.dumps(outcome(marker)),
            }
            return pc.saved_trace(item, "scope-qa", self.space, self.agent)["window"]

        self.assertIsNone(saved_window(None))
        self.assertIsNone(
            saved_window(
                "Trace time range: 2027-01-15T08:00:10.000Z to 2027-01-15T08:00:00.000Z"
            )
        )
        self.assertIsNone(
            saved_window(
                "Trace time range: 2027-01-15T08:00:00.12Z to 2027-01-15T08:00:10.000Z"
            )
        )
        self.assertEqual(
            saved_window(
                "Trace time range: 2027-01-15T08:00:00.000Z to 2027-01-15T08:00:00.000Z"
            ),
            {"start_ms": 1_800_000_000_000, "end_ms": 1_800_000_000_000},
        )

    @patch("apps.core.services.powercontext_outcomes.server_request")
    def test_saved_traces_require_current_binding_and_sensitive_access(self, remote):
        path = self.path + "/saved-traces"
        self.assertEqual(self.client.get(path, {"revision": 0}).status_code, 409)
        remote.return_value = {"scope_id": "scope-qa"}
        self.assertEqual(self.bind().status_code, 200)
        remote.reset_mock()
        self.assertEqual(self.client.get(path, {"revision": 0}).status_code, 409)
        with self.settings(POWERCONTEXT_SERVERS={self.space.uuid: []}):
            self.assertEqual(self.client.get(path, {"revision": 1}).status_code, 409)
        self.member.role = 3
        self.member.save()
        self.assertEqual(self.client.get(path, {"revision": 1}).status_code, 403)
        remote.assert_not_called()
