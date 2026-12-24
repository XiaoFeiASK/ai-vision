"""Primary agent child-span IO selection for native trace and session previews."""

import json
from copy import deepcopy

from django.test import SimpleTestCase

from apps.core.trace_query.canonical_sessions import CanonicalSessionWindow
from apps.core.trace_query.native_projection import PREVIEW_VERSION, io_preview
from apps.core.trace_query.native_query import NativeTraceWindow
from apps.core.trace_query.semantics.observations import project_native_trace, project_trace
from apps.core.trace_query.signoz.provider import SignozTraceProvider
from apps.core.trace_query.signoz.read_model import projection_context, valid_preview

BASE = 1_800_000_000_000_000_000
INPUT_RULE = "primary_agent_input_user_message"
OUTPUT_RULE = "primary_agent_output_final_assistant"


def span(identifier, *, parent=None, name=None, start=0, end=1, ended=True, attributes=None):
    item = {
        "trace_id": "trace-primary",
        "span_id": identifier,
        "name": name or identifier,
        "start_time_unix_nano": str(BASE + start * 1_000_000_000),
        "attributes": dict(attributes or {}),
    }
    if parent is not None:
        item["parent_span_id"] = parent
    if ended and end is not None:
        item["end_time_unix_nano"] = str(BASE + end * 1_000_000_000)
    return item


def message(role, content=None, *, parts=None, **extra):
    value = {"role": role, **extra}
    if content is not None:
        value["content"] = content
    if parts is not None:
        value["parts"] = parts
    return value


def agent_tree(*, input_messages=None, output_messages=None, agent_extra=None, extra_spans=()):
    agent_attrs = {"gen_ai.operation.name": "invoke_agent", **(agent_extra or {})}
    if input_messages is not None:
        agent_attrs["gen_ai.input.messages"] = input_messages
    if output_messages is not None:
        agent_attrs["gen_ai.output.messages"] = output_messages
    child_history = [
        message("user", "Is the library open on weekends?"),
        message("assistant", "It's open on Saturday and closed on Sunday."),
        message("user", "When does it close on Saturday?"),
    ]
    return {
        "traceId": "trace-primary",
        "spans": [
            span("root", name="invoke_agent Router", end=9,
                 attributes={"gen_ai.operation.name": "invoke_agent"}),
            span("agent", parent="root", name="invoke_agent Assistant", start=1, end=8,
                 attributes=agent_attrs),
            span("model", parent="agent", name="chat", start=2, end=7,
                 attributes={"gen_ai.operation.name": "chat",
                             "gen_ai.input.messages": child_history}),
            *extra_spans,
        ],
    }


class PrimaryAgentIOTests(SimpleTestCase):
    def test_example_tree_derives_final_answer_and_leaves_earlier_history_out(self):
        answer = "The library closes at 5 pm on Saturday."
        detail = agent_tree(output_messages=json.dumps([
            message("assistant", parts=[{"type": "text", "content": answer}], finish_reason="stop"),
        ]))
        trace = project_native_trace(detail, project_id="space")
        self.assertEqual(trace["output"], answer)
        self.assertIsNone(trace["input"])
        self.assertEqual(trace["ioSources"], {
            "input": None,
            "output": {"spanId": "agent", "rule": OUTPUT_RULE},
        })
        preview = io_preview(trace)
        self.assertEqual(preview["version"], PREVIEW_VERSION)
        self.assertEqual(json.loads(preview["output"])["content"], answer)
        self.assertEqual(preview["outputSource"], {"spanId": "agent", "rule": OUTPUT_RULE})
        self.assertIsNone(preview["inputSource"])
        item = SignozTraceProvider._io_item("trace-primary", trace)
        self.assertIsNone(item["input"])
        self.assertEqual(item["outputValue"], answer)
        self.assertEqual(item["outputSource"], {
            "traceId": "trace-primary", "spanId": "agent", "rule": OUTPUT_RULE,
        })
        self.assertTrue(valid_preview(preview, "root"))

    def test_selected_agent_own_single_user_turn_is_derived_independently(self):
        detail = agent_tree(
            input_messages=[
                message("system", "Internal instructions"),
                message("user", parts=[{"type": "text", "content": "When does it close on Saturday?"}]),
            ],
            output_messages=[message("assistant", "At 5 pm.")],
        )
        trace = project_native_trace(detail, project_id="space")
        self.assertEqual(trace["input"], "When does it close on Saturday?")
        self.assertEqual(trace["output"], "At 5 pm.")
        self.assertEqual(trace["ioSources"]["input"], {"spanId": "agent", "rule": INPUT_RULE})
        self.assertEqual(trace["ioSources"]["output"], {"spanId": "agent", "rule": OUTPUT_RULE})

        ambiguous = deepcopy(detail)
        agent = next(item for item in ambiguous["spans"] if item["span_id"] == "agent")
        agent["attributes"]["gen_ai.input.messages"] = [
            message("user", "Earlier question"),
            message("assistant", "Earlier answer"),
            message("user", "Current question"),
        ]
        trace = project_native_trace(ambiguous, project_id="space")
        self.assertIsNone(trace["input"])
        self.assertEqual(trace["output"], "At 5 pm.")
        self.assertEqual(trace["ioSources"], {
            "input": None, "output": {"spanId": "agent", "rule": OUTPUT_RULE},
        })

    def test_structured_and_json_encoded_messages_support_parts_and_content(self):
        cases = (
            ("parts-content", [message("assistant", parts=[{"type": "text", "content": "Parts content"}])], "Parts content"),
            ("content-parts-content", [message("assistant", content=[{"type": "text", "content": "Content parts"}])], "Content parts"),
            ("parts-text", [message("assistant", parts=[{"type": "text", "text": "Parts text"}])], "Parts text"),
            ("parts-field", json.dumps({"messages": [
                message("assistant", parts=[{"type": "output_text", "content": "Wrapped parts"}]),
            ]}), "Wrapped parts"),
        )
        for label, output_messages, expected in cases:
            with self.subTest(label=label):
                trace = project_native_trace(
                    agent_tree(output_messages=output_messages), project_id="space"
                )
                self.assertEqual(trace["output"], expected)
                self.assertEqual(trace["ioSources"]["output"]["spanId"], "agent")

        structured = [message("user", content=[
            {"type": "image_url", "image_url": {"url": "https://private.invalid/image"}},
            {"type": "text", "text": "First line"},
            {"type": "text", "content": "Second line"},
        ])]
        trace = project_native_trace(
            agent_tree(input_messages=json.dumps(structured)), project_id="space"
        )
        self.assertEqual(trace["input"], "First line\nSecond line")

    def test_output_requires_an_assistant_reply_after_the_latest_user_turn(self):
        unanswered = agent_tree(output_messages=[
            message("assistant", "Old answer"),
            message("user", "New question"),
        ])
        trace = project_native_trace(unanswered, project_id="space")
        self.assertIsNone(trace["output"])
        self.assertNotIn("ioSources", trace)
        self.assertIsNone(io_preview(trace)["output"])
        self.assertIsNone(io_preview(trace)["outputSource"])

        answered = agent_tree(output_messages=[
            message("assistant", "Old answer"),
            message("user", "New question"),
            message("assistant", "New answer"),
        ])
        trace = project_native_trace(answered, project_id="space")
        self.assertEqual(trace["output"], "New answer")
        self.assertEqual(trace["ioSources"], {
            "input": None,
            "output": {"spanId": "agent", "rule": OUTPUT_RULE},
        })

    def test_output_requires_valid_bounds_and_a_final_assistant_response(self):
        for end_time in ("0", str(BASE + 200_000_000)):
            with self.subTest(end_time=end_time):
                detail = agent_tree(
                    input_messages=[message("user", "Current question")],
                    output_messages=[message("assistant", "Timed answer")],
                )
                agent = next(item for item in detail["spans"] if item["span_id"] == "agent")
                agent["end_time_unix_nano"] = end_time
                self.assert_views_leave_io_unresolved(detail)

        pending = {
            "object": "response",
            "output": [
                {"type": "message", "role": "assistant", "content": "I will check"},
                {
                    "type": "function_call",
                    "name": "get_weather",
                    "arguments": "{}",
                },
            ],
        }
        self.assert_views_leave_io_unresolved(
            agent_tree(agent_extra={"output.value": json.dumps(pending)})
        )

        final = {
            "object": "response",
            "output": [
                {"type": "message", "role": "assistant", "content": "Done"},
            ],
        }
        detail = agent_tree(agent_extra={"output.value": json.dumps(final)})
        detail["spans"][0]["attributes"]["langfuse.session.id"] = "session-primary"
        trace = project_native_trace(detail, project_id="space")
        self.assertEqual(trace["output"], "Done")
        self.assertEqual(
            trace["ioSources"]["output"],
            {"spanId": "agent", "rule": OUTPUT_RULE},
        )
        trace_preview = NativeTraceWindow(
            [detail], project_id="space", include_previews=True
        ).list({"fields": ["ioPreview"]})["data"][0]["ioPreview"]
        session_preview = CanonicalSessionWindow.from_details(
            [detail], project_id="space"
        ).list({"session_semantics": "canonical-trace-v1"})["data"][0]["ioPreview"]
        for preview in (trace_preview, session_preview):
            self.assertEqual(json.loads(preview["output"])["content"], "Done")
            self.assertEqual(preview["outputSource"]["spanId"], "agent")
            self.assertEqual(preview["outputSource"]["rule"], OUTPUT_RULE)

    def test_responses_tool_call_preambles_are_not_final_output(self):
        preamble = {
            "type": "message",
            "role": "assistant",
            "content": [
                {"type": "output_text", "text": "I'll check the release status first."}
            ],
        }
        final = {
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "The release is ready."}],
        }
        tool_cases = (
            (
                "function_call",
                {
                    "type": "function_call",
                    "name": "lookup_release",
                    "arguments": '{"version":"0.8.0","marker":"arguments-are-not-answers"}',
                    "call_id": "call_release",
                    "status": "completed",
                },
                (
                    {
                        "type": "function_call_output",
                        "call_id": "call_release",
                        "output": "tool-result-is-not-an-answer",
                    },
                ),
            ),
            (
                "custom_tool_call",
                {
                    "type": "custom_tool_call",
                    "name": "apply_release_note",
                    "input": '{"marker":"arguments-are-not-answers"}',
                    "call_id": "call_custom_release",
                    "status": "completed",
                },
                (
                    {
                        "type": "custom_tool_call_output",
                        "call_id": "call_custom_release",
                        "output": "tool-result-is-not-an-answer",
                    },
                ),
            ),
            (
                "tool_call",
                {
                    "type": "tool_call",
                    "name": "lookup_release",
                    "arguments": '{"marker":"arguments-are-not-answers"}',
                },
                (),
            ),
            (
                "tool_use",
                {
                    "type": "tool_use",
                    "id": "call_tool_use_release",
                    "name": "lookup_release",
                    "input": {"marker": "arguments-are-not-answers"},
                },
                (),
            ),
            (
                "web_search_call",
                {
                    "type": "web_search_call",
                    "id": "ws_release",
                    "status": "completed",
                    "action": {
                        "type": "search",
                        "query": "arguments-are-not-answers",
                    },
                },
                (),
            ),
        )
        for tool_name, tool_call, tool_results in tool_cases:
            pending_items = [preamble, tool_call, *tool_results]
            final_items = [*pending_items, final]
            for label, items, expected in (
                ("pending", pending_items, None),
                ("final", final_items, "The release is ready."),
            ):
                for shape, output_value in (
                    ("array", items),
                    ("array-json", json.dumps(items)),
                    ("response-object", {"object": "response", "output": items}),
                    (
                        "response-object-json",
                        json.dumps({"object": "response", "output": items}),
                    ),
                ):
                    with self.subTest(tool=tool_name, label=label, shape=shape):
                        detail = agent_tree(
                            agent_extra={"langfuse.observation.output": output_value}
                        )
                        if expected is None:
                            self.assert_views_leave_io_unresolved(detail)
                            trace = project_native_trace(detail, project_id="space")
                            self.assertNotIn("ioSources", trace)
                        else:
                            detail["spans"][0]["attributes"][
                                "langfuse.session.id"
                            ] = "session-primary"
                            trace = project_native_trace(detail, project_id="space")
                            self.assertEqual(trace["output"], expected)
                            self.assertEqual(
                                trace["ioSources"]["output"],
                                {"spanId": "agent", "rule": OUTPUT_RULE},
                            )
                            trace_preview = NativeTraceWindow(
                                [detail], project_id="space", include_previews=True
                            ).list({"fields": ["ioPreview"]})["data"][0]["ioPreview"]
                            session_preview = CanonicalSessionWindow.from_details(
                                [detail], project_id="space"
                            ).list({"session_semantics": "canonical-trace-v1"})[
                                "data"
                            ][0]["ioPreview"]
                            for preview in (trace_preview, session_preview):
                                rendered = json.loads(preview["output"])["content"]
                                self.assertEqual(rendered, expected)
                                self.assertNotIn("I'll check", rendered)
                                self.assertNotIn("arguments-are-not-answers", rendered)
                                self.assertNotIn("tool-result-is-not-an-answer", rendered)
                                self.assertEqual(
                                    preview["outputSource"]["rule"], OUTPUT_RULE
                                )

    def test_custom_tool_call_message_shapes_and_finish_reasons_are_non_final(self):
        preamble = "I'll inspect the workspace first."
        tool_call = {
            "name": "apply_release_note",
            "input": '{"marker":"arguments-are-not-answers"}',
            "call_id": "call_custom_release",
            "status": "completed",
        }
        for shape, output_messages in (
            ("top-level", [
                message("assistant", preamble, custom_tool_call=tool_call),
            ]),
            ("content-part", [
                message("assistant", content=[
                    {"type": "text", "text": preamble},
                    {"type": "custom_tool_call", **tool_call},
                ]),
            ]),
            ("parts", [
                message("assistant", parts=[
                    {"type": "text", "content": preamble},
                    {"type": "custom_tool_call", **tool_call},
                ]),
            ]),
            ("messages-wrapper", json.dumps({
                "messages": [
                    message("assistant", preamble, custom_tool_call=tool_call),
                ],
            })),
            ("langchain", [
                {"type": "ai", "data": {
                    "content": preamble,
                    "custom_tool_call": tool_call,
                }},
            ]),
        ):
            with self.subTest(shape=shape):
                self.assert_views_leave_io_unresolved(
                    agent_tree(output_messages=output_messages)
                )
        for finish_reason in (
            "tool_calls",
            "function_call",
            "tool_use",
            "tool_call",
            "custom_tool_call",
            "web_search_call",
        ):
            with self.subTest(finish_reason=finish_reason):
                self.assert_views_leave_io_unresolved(
                    agent_tree(output_messages=[
                        message("assistant", preamble, finish_reason=finish_reason),
                    ])
                )

        final_trace = project_native_trace(
            agent_tree(output_messages=[
                message("assistant", preamble, custom_tool_call=tool_call),
                message("assistant", "The workspace is ready.", finish_reason="stop"),
            ]),
            project_id="space",
        )
        self.assertEqual(final_trace["output"], "The workspace is ready.")
        self.assertEqual(final_trace["ioSources"]["output"]["spanId"], "agent")

    def test_response_wrapper_preserves_non_final_message_markers(self):
        preamble = "Checking the workspace."
        tool_call = {
            "name": "apply_release_note",
            "input": '{"marker":"arguments-are-not-answers"}',
            "call_id": "call_custom_release",
        }
        markers = (
            ("custom_tool_call", {"custom_tool_call": tool_call}),
            (
                "function_call",
                {"function_call": {"name": "lookup_release", "arguments": "{}"}},
            ),
            ("tool_call", {"tool_call": tool_call}),
            ("tool_calls", {"tool_calls": [tool_call]}),
            ("tool_use", {"tool_use": tool_call}),
            (
                "web_search_call",
                {"web_search_call": {"status": "completed", "id": "ws_release"}},
            ),
            ("finish_reason", {"finish_reason": "custom_tool_call"}),
            ("finishReason", {"finishReason": "tool_call"}),
            ("stop_reason", {"stop_reason": "function_call"}),
            ("stopReason", {"stopReason": "tool_use"}),
        )
        for marker_name, marker in markers:
            pending_message = message("assistant", preamble, **marker)
            pending_shapes = (
                ("direct", [pending_message]),
                (
                    "response-object",
                    {"object": "response", "output": [pending_message]},
                ),
                (
                    "response-object-json",
                    json.dumps({"object": "response", "output": [pending_message]}),
                ),
            )
            for shape, output_messages in pending_shapes:
                with self.subTest(
                    marker=marker_name, shape=shape, state="pending"
                ):
                    self.assert_views_leave_io_unresolved(
                        agent_tree(output_messages=output_messages)
                    )

            final_message = message("assistant", "The workspace is ready.")
            for shape, output_value in (
                ("direct", [pending_message, final_message]),
                (
                    "response-object",
                    {"object": "response", "output": [pending_message, final_message]},
                ),
                (
                    "response-object-json",
                    json.dumps({
                        "object": "response",
                        "output": [pending_message, final_message],
                    }),
                ),
            ):
                with self.subTest(
                    marker=marker_name, shape=shape, state="final"
                ):
                    trace = project_native_trace(
                        agent_tree(agent_extra={"output.value": output_value}),
                        project_id="space",
                    )
                    self.assertEqual(trace["output"], "The workspace is ready.")
                    self.assertEqual(
                        trace["ioSources"]["output"],
                        {"spanId": "agent", "rule": OUTPUT_RULE},
                    )

    def assert_views_leave_io_unresolved(self, detail):
        detail["spans"][0]["attributes"]["langfuse.session.id"] = "session-primary"
        trace = project_native_trace(detail, project_id="space")
        self.assertIsNone(trace["input"])
        self.assertIsNone(trace["output"])
        self.assertNotIn("ioSources", trace)
        trace_preview = NativeTraceWindow(
            [detail], project_id="space", include_previews=True
        ).list({"fields": ["ioPreview"]})["data"][0]["ioPreview"]
        session_preview = CanonicalSessionWindow.from_details(
            [detail], project_id="space"
        ).list({"session_semantics": "canonical-trace-v1"})["data"][0]["ioPreview"]
        for preview in (trace_preview, session_preview):
            for field in ("input", "output", "inputSource", "outputSource"):
                self.assertIsNone(preview[field])
        for item in (
            SignozTraceProvider._io_item("trace-primary", trace),
            SignozTraceProvider._io_item(
                "session-primary", trace, trace, session=True
            ),
        ):
            for field in ("input", "output", "inputSource", "outputSource"):
                self.assertIsNone(item[field])
            self.assertEqual(item["outputState"], "unknown")

    def test_json_shaped_agent_answer_is_preserved_in_trace_and_session_previews(self):
        answer = '{"content":"Alice","score":95}'
        detail = agent_tree(output_messages=[message("assistant", answer)])
        detail["spans"][0]["attributes"]["langfuse.session.id"] = "session-primary"
        trace = project_native_trace(detail, project_id="space")

        self.assertEqual(trace["output"], answer)
        trace_preview = NativeTraceWindow(
            [detail], project_id="space", include_previews=True
        ).list({"fields": ["ioPreview"]})["data"][0]["ioPreview"]
        session_preview = CanonicalSessionWindow.from_details(
            [detail], project_id="space"
        ).list({"session_semantics": "canonical-trace-v1"})["data"][0]["ioPreview"]

        self.assertEqual(json.loads(trace_preview["output"])["content"], answer)
        self.assertEqual(
            trace_preview["outputSource"],
            {"spanId": "agent", "rule": OUTPUT_RULE},
        )
        self.assertEqual(json.loads(session_preview["output"])["content"], answer)
        self.assertEqual(session_preview["outputTraceId"], "trace-primary")
        self.assertEqual(
            session_preview["outputSource"],
            {
                "traceId": "trace-primary",
                "spanId": "agent",
                "rule": OUTPUT_RULE,
            },
        )

    def test_recognized_langchain_and_response_envelopes_are_parsed_safely(self):
        detail = agent_tree()
        attrs = next(item for item in detail["spans"] if item["span_id"] == "agent")["attributes"]
        attrs.update({
            "input.value": json.dumps({
                "messages": [
                    {"type": "human", "data": {"content": "When does it close on Saturday?"}},
                ],
            }),
            "output.value": json.dumps({
                "object": "response",
                "output": [
                    {"type": "reasoning", "summary": [{"type": "summary_text", "text": "Private thought"}]},
                    {
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": "At 5 pm."}],
                    },
                ],
            }),
            "gen_ai.input.messages": [message("user", "When does it close on Saturday?")],
            "gen_ai.output.messages": [message("assistant", "At 5 pm.")],
            "aivision.normalization.sources": {
                "gen_ai.input.messages": "input.value",
                "gen_ai.output.messages": "output.value",
            },
        })
        trace = project_native_trace(detail, project_id="space")
        self.assertEqual(trace["input"], "When does it close on Saturday?")
        self.assertEqual(trace["output"], "At 5 pm.")
        self.assertEqual(trace["ioSources"], {
            "input": {"spanId": "agent", "rule": INPUT_RULE},
            "output": {"spanId": "agent", "rule": OUTPUT_RULE},
        })

        attrs["input.value"] = json.dumps({
            "messages": [
                {"type": "human", "data": {"content": "Earlier question"}},
                {"type": "ai", "data": {"content": "Earlier answer"}},
                {"type": "human", "data": {"content": "Current question"}},
            ],
        })
        trace = project_native_trace(detail, project_id="space")
        self.assertIsNone(trace["input"])
        self.assertEqual(trace["output"], "At 5 pm.")

    def test_arbitrary_json_part_types_never_crash_or_become_text(self):
        for bad_type in ([], {}, 7, ["text"]):
            with self.subTest(bad_type=bad_type):
                only_unknown = agent_tree(output_messages=[message("assistant", content=[
                    {"type": bad_type, "text": "Hidden answer"},
                ])])
                trace = project_native_trace(only_unknown, project_id="space")
                self.assertIsNone(trace["output"])
                self.assertNotIn("ioSources", trace)

                mixed = agent_tree(output_messages=[message("assistant", parts=[
                    {"type": bad_type, "content": "Hidden part"},
                    {"type": "text", "content": "Visible answer"},
                ])])
                trace = project_native_trace(mixed, project_id="space")
                self.assertEqual(trace["output"], "Visible answer")

    def test_unauthorized_content_and_tool_io_are_excluded(self):
        detail = agent_tree(
            input_messages=[message("user", content=[
                {"type": "reasoning", "text": "private reasoning"},
                {"type": "text", "content": "Visible question"},
                {"type": "aivision_attachment", "id": "att"},
                {"type": "image_url", "image_url": {"url": "https://private.invalid/x"}},
            ])],
            output_messages=[message("assistant", content=[
                {"type": "tool_result", "result": "hidden tool result"},
                {"type": "text", "content": "Visible answer"},
                {"type": "reasoning", "text": "private thought"},
            ])],
        )
        trace = project_native_trace(detail, project_id="space")
        self.assertEqual(trace["input"], "Visible question")
        self.assertEqual(trace["output"], "Visible answer")
        self.assertNotIn("private", json.dumps(trace["input"]) + json.dumps(trace["output"]))

        tool_only = agent_tree(
            agent_extra={
                "gen_ai.tool.call.arguments": json.dumps([message("user", "Tool argument question")]),
                "gen_ai.tool.call.result": json.dumps([message("assistant", "Tool result answer")]),
            }
        )
        trace = project_native_trace(tool_only, project_id="space")
        self.assertIsNone(trace["input"])
        self.assertIsNone(trace["output"])
        self.assertNotIn("ioSources", trace)

        reasoning_only = agent_tree(
            output_messages=[message("assistant", content=[
                {"type": "reasoning", "text": "Only reasoning"},
            ])]
        )
        trace = project_native_trace(reasoning_only, project_id="space")
        self.assertIsNone(trace["output"])
        self.assertIsNone(io_preview(trace)["output"])
        self.assertNotIn("ioSources", trace)

    def test_redacted_or_restricted_agent_fields_are_not_reconstructed(self):
        for field in ("input", "output"):
            with self.subTest(redacted=field):
                detail = agent_tree(
                    input_messages=[message("user", "Secret question")],
                    output_messages=[message("assistant", "Secret answer")],
                )
                agent = next(item for item in detail["spans"] if item["span_id"] == "agent")
                agent["attributes"][f"gen_ai.{field}.messages"] = "[REDACTED]"
                trace = project_native_trace(detail, project_id="space")
                self.assertIsNone(trace[field])
                self.assertIsNone(trace["ioSources"][field])
                other = "output" if field == "input" else "input"
                self.assertIn(other, trace["ioSources"])
                self.assertIsNotNone(trace["ioSources"][other])
                self.assertNotIn("REDACTED", io_preview(trace)[field] or "")

        for field in ("input", "output"):
            for value in (
                [message("user" if field == "input" else "assistant", "[REDACTED]")],
                [message("user" if field == "input" else "assistant", parts=[
                    {"type": "text", "content": "[FILTERED: restricted]"},
                ])],
            ):
                with self.subTest(message_redacted=field, value=value):
                    detail = agent_tree(
                        input_messages=[message("user", "Secret question")],
                        output_messages=[message("assistant", "Secret answer")],
                    )
                    agent = next(item for item in detail["spans"] if item["span_id"] == "agent")
                    agent["attributes"][f"gen_ai.{field}.messages"] = value
                    trace = project_native_trace(detail, project_id="space")
                    self.assertIsNone(trace[field])
                    self.assertIsNone(trace["ioSources"][field])

        restricted = agent_tree(
            input_messages=[message("user", content=[
                {"type": "aivision_media_error", "reason": "filtered"},
            ])],
            output_messages=[message("assistant", content=[
                {"type": "aivision_attachment", "id": "restricted"},
            ])],
        )
        trace = project_native_trace(restricted, project_id="space")
        self.assertIsNone(trace["input"])
        self.assertIsNone(trace["output"])
        self.assertNotIn("ioSources", trace)

    def test_explicit_trace_and_root_values_are_preserved_and_block_fallback(self):
        for value in ("", None, [], "[REDACTED]", {"type": "aivision_media_error", "reason": "filtered"}):
            with self.subTest(explicit=value):
                detail = agent_tree(
                    input_messages=[message("user", "Agent question")],
                    output_messages=[message("assistant", "Agent answer")],
                )
                detail["spans"][0]["attributes"]["langfuse.trace.input"] = value
                trace = project_native_trace(detail, project_id="space")
                self.assertEqual(trace["input"], value)
                self.assertEqual(trace["output"], "Agent answer")
                self.assertEqual(trace["ioSources"], {
                    "input": None, "output": {"spanId": "agent", "rule": OUTPUT_RULE},
                })

        for value in (None, "", [], "[REDACTED]", {"type": "aivision_media_error", "reason": "filtered"}):
            with self.subTest(root=value):
                detail = agent_tree(
                    input_messages=[message("user", "Agent question")],
                    output_messages=[message("assistant", "Agent answer")],
                )
                root = detail["spans"][0]
                root["attributes"]["langfuse.observation.input"] = value
                trace = project_native_trace(detail, project_id="space")
                self.assertEqual(trace["input"], value)
                self.assertIsNone(trace["ioSources"]["input"])
                self.assertEqual(trace["output"], "Agent answer")

        detail = agent_tree(
            input_messages=[message("user", "Agent question")],
            output_messages=[message("assistant", "Agent answer")],
        )
        detail["spans"][0]["attributes"]["langfuse.observation.output"] = "Root-shaped output"
        trace = project_native_trace(detail, project_id="space")
        self.assertEqual(trace["input"], "Agent question")
        self.assertEqual(trace["output"], "Root-shaped output")
        self.assertEqual(trace["ioSources"], {
            "input": {"spanId": "agent", "rule": INPUT_RULE}, "output": None,
        })

    def test_explicit_null_attributes_block_lower_priority_fallbacks(self):
        for field in ("input", "output"):
            with self.subTest(field=field):
                detail = agent_tree(
                    input_messages=[message("user", "Agent question")],
                    output_messages=[message("assistant", "Agent answer")],
                )
                attrs = next(item for item in detail["spans"] if item["span_id"] == "agent")["attributes"]
                legacy = (
                    "langfuse.observation.input" if field == "input" else "langfuse.observation.output"
                )
                legacy_value = "Stale question" if field == "input" else "Stale answer"
                attrs[f"gen_ai.{field}.messages"] = None
                attrs[legacy] = legacy_value
                attrs[f"aivision.request.{field}"] = "Request fallback"
                trace = project_native_trace(detail, project_id="space")
                self.assertIsNone(trace[field])
                self.assertIsNone(trace["ioSources"][field])

        detail = agent_tree()
        attrs = next(item for item in detail["spans"] if item["span_id"] == "agent")["attributes"]
        attrs.update({
            "input.value": None,
            "gen_ai.input.messages": [message("user", "Normalized only")],
            "aivision.normalization.sources": {
                "gen_ai.input.messages": "input.value",
                "gen_ai.output.messages": "langfuse.observation.output",
            },
            "langfuse.observation.output": None,
            "gen_ai.output.messages": [message("assistant", "Normalized only")],
        })
        trace = project_native_trace(detail, project_id="space")
        self.assertIsNone(trace["input"])
        self.assertIsNone(trace["output"])

    def test_explicitly_marked_subagents_never_supply_primary_io(self):
        for marker in (
            {"agentic.tool.type": "subagent"},
            {"agentic.subagent.id": "child-agent"},
            {"agentic.subagent.session_key": "child-session"},
        ):
            with self.subTest(marker=marker):
                lone = agent_tree(
                    input_messages=[message("user", "Child question")],
                    output_messages=[message("assistant", "Child answer")],
                    agent_extra=marker,
                )
                trace = project_native_trace(lone, project_id="space")
                self.assertIsNone(trace["input"])
                self.assertIsNone(trace["output"])
                self.assertNotIn("ioSources", trace)

                both = agent_tree(
                    input_messages=[message("user", "Primary question")],
                    output_messages=[message("assistant", "Primary answer")],
                    extra_spans=[span(
                        "subagent", parent="root", name="agent SyncAgent", start=1, end=8,
                        attributes={
                            "gen_ai.operation.name": "invoke_agent",
                            "gen_ai.input.messages": [message("user", "Delegated question")],
                            "gen_ai.output.messages": [message("assistant", "Delegated answer")],
                            **marker,
                        },
                    )],
                )
                trace = project_native_trace(both, project_id="space")
                self.assertEqual(trace["input"], "Primary question")
                self.assertEqual(trace["output"], "Primary answer")
                self.assertEqual(trace["ioSources"]["input"]["spanId"], "agent")
                self.assertEqual(trace["ioSources"]["output"]["spanId"], "agent")

    def test_nested_explicit_root_derives_only_within_its_complete_subtree(self):
        detail = agent_tree(
            input_messages=[message("user", "Selected question")],
            output_messages=[message("assistant", "Selected answer")],
            extra_spans=[span(
                "outside-agent", parent="wrapper", name="invoke_agent Outside", start=1, end=8,
                attributes={
                    "gen_ai.operation.name": "invoke_agent",
                    "gen_ai.output.messages": [message("assistant", "Outside answer")],
                },
            )],
        )
        root = detail["spans"][0]
        root["span_id"] = "wrapper"
        root["name"] = "wrapper"
        selected = span(
            "selected", parent="wrapper", name="invoke_agent Selected", start=1, end=9,
            attributes={
                "gen_ai.operation.name": "invoke_agent",
                "langfuse.internal.as_root": True,
            },
        )
        detail["spans"].insert(1, selected)
        next(item for item in detail["spans"] if item["span_id"] == "agent")[
            "parent_span_id"
        ] = "selected"
        trace = project_native_trace(detail, project_id="space")
        self.assertEqual(trace["rootObservationId"], "selected")
        self.assertEqual(trace["rootSelectionReason"], "explicit")
        self.assertEqual(trace["input"], "Selected question")
        self.assertEqual(trace["output"], "Selected answer")
        self.assertEqual(trace["ioSources"], {
            "input": {"spanId": "agent", "rule": INPUT_RULE},
            "output": {"spanId": "agent", "rule": OUTPUT_RULE},
        })

    def test_ambiguous_or_unfinished_agents_and_incomplete_trees_do_not_derive(self):
        for first_end, second_end in ((8, 7), (7, 8)):
            with self.subTest(first_end=first_end, second_end=second_end):
                detail = agent_tree(
                    output_messages=[message("assistant", "First agent")],
                    extra_spans=[span(
                        "agent-2", parent="root", name="invoke_agent Peer", start=1, end=second_end,
                        attributes={
                            "gen_ai.operation.name": "invoke_agent",
                            "gen_ai.output.messages": [message("assistant", "Second agent")],
                        },
                    )],
                )
                next(item for item in detail["spans"] if item["span_id"] == "agent")[
                    "end_time_unix_nano"
                ] = str(BASE + first_end * 1_000_000_000)
                trace = project_native_trace(detail, project_id="space")
                self.assertIsNone(trace["input"])
                self.assertIsNone(trace["output"])
                self.assertNotIn("ioSources", trace)

        unfinished = agent_tree(
            input_messages=[message("user", "Question")],
            output_messages=[message("assistant", "Answer")],
        )
        next(item for item in unfinished["spans"] if item["span_id"] == "agent").pop(
            "end_time_unix_nano"
        )
        trace = project_native_trace(unfinished, project_id="space")
        self.assertIsNone(trace["input"])
        self.assertIsNone(trace["output"])

        model_only = agent_tree(output_messages=[message("assistant", "Nested model answer")])
        model_only["spans"] = [item for item in model_only["spans"] if item["span_id"] != "agent"]
        next(item for item in model_only["spans"] if item["span_id"] == "model")[
            "parent_span_id"
        ] = "root"
        trace = project_native_trace(model_only, project_id="space")
        self.assertIsNone(trace["output"])

        orphan = agent_tree(output_messages=[message("assistant", "Orphan answer")])
        next(item for item in orphan["spans"] if item["span_id"] == "agent")[
            "parent_span_id"
        ] = "missing"
        self.assertIsNone(project_native_trace(orphan, project_id="space")["output"])

        two_roots = agent_tree(output_messages=[message("assistant", "Competing root answer")])
        two_roots["spans"].append(span(
            "second-root", name="Second root", start=3, end=6,
            attributes={"gen_ai.operation.name": "invoke_agent"},
        ))
        self.assertIsNone(project_native_trace(two_roots, project_id="space")["output"])

        auxiliary = agent_tree(
            output_messages=[message("assistant", "Primary answer")],
            extra_spans=[span(
                "compression", parent="root", name="invoke_agent compression", start=1, end=8,
                attributes={
                    "openinference.span.kind": "AGENT",
                    "openinference.metadata.call_role": "auxiliary:compression",
                    "gen_ai.output.messages": [message("assistant", "Compression answer")],
                },
            )],
        )
        trace = project_native_trace(auxiliary, project_id="space")
        self.assertEqual(trace["output"], "Primary answer")
        self.assertEqual(trace["ioSources"]["output"]["spanId"], "agent")

    def test_outline_and_incomplete_meta_disable_derivation_but_complete_preview_allows_it(self):
        detail = agent_tree(
            input_messages=[message("user", "Question")],
            output_messages=[message("assistant", "Answer")],
        )
        for override in (
            {"view": "outline", "meta": {"complete": True}},
            {"view": "preview", "meta": {"complete": False}},
        ):
            with self.subTest(override=override):
                current = {**deepcopy(detail), **override}
                trace = project_native_trace(current, project_id="space")
                self.assertIsNone(trace["input"])
                self.assertIsNone(trace["output"])

        preview = deepcopy(detail)
        preview["view"] = "preview"
        preview["meta"] = {"complete": True}
        trace = project_native_trace(preview, project_id="space")
        self.assertEqual(trace["input"], "Question")
        self.assertEqual(trace["output"], "Answer")

    def test_expected_span_count_must_match_before_deriving_either_field(self):
        detail = agent_tree(
            input_messages=[message("user", "Question")],
            output_messages=[message("assistant", "Answer")],
        )
        for meta in (
            {"complete": True, "expectedSpanCount": 4},
            {"complete": True, "expectedSpanCount": "3"},
            {"complete": True, "expectedSpanCount": True},
        ):
            with self.subTest(contradictory=meta):
                current = deepcopy(detail)
                current["meta"] = meta
                trace = project_native_trace(current, project_id="space")
                self.assertIsNone(trace["input"])
                self.assertIsNone(trace["output"])
                self.assertNotIn("ioSources", trace)

        for meta in (
            {"complete": True, "expectedSpanCount": len(detail["spans"])},
            {"complete": True},
        ):
            with self.subTest(matching_or_omitted=meta):
                current = deepcopy(detail)
                current["meta"] = meta
                trace = project_native_trace(current, project_id="space")
                self.assertEqual(trace["input"], "Question")
                self.assertEqual(trace["output"], "Answer")
                self.assertEqual(trace["ioSources"], {
                    "input": {"spanId": "agent", "rule": INPUT_RULE},
                    "output": {"spanId": "agent", "rule": OUTPUT_RULE},
                })

    def test_public_langfuse_v1_projection_is_unchanged(self):
        detail = agent_tree(output_messages=[message("assistant", "Child answer")])
        public = project_trace(detail, project_id="space")
        self.assertIsNone(public["input"])
        self.assertIsNone(public["output"])
        self.assertNotIn("ioSources", public)

    def test_detail_list_session_preview_and_io_batch_share_provenance(self):
        first = agent_tree(
            input_messages=[message("user", "First question")],
            output_messages=[message("assistant", "First answer")],
        )
        first["traceId"] = "trace-1"
        for item in first["spans"]:
            item["trace_id"] = "trace-1"
        first["spans"][0]["attributes"]["langfuse.session.id"] = "session-1"
        next(item for item in first["spans"] if item["span_id"] == "agent")["span_id"] = "agent-1"
        next(item for item in first["spans"] if item["span_id"] == "model")["parent_span_id"] = "agent-1"

        second = agent_tree(
            input_messages=[message("user", "Earlier"), message("user", "Ambiguous")],
            output_messages=[message("assistant", "Second answer")],
        )
        second["traceId"] = "trace-2"
        for item in second["spans"]:
            item["trace_id"] = "trace-2"
        second["spans"][0]["attributes"]["langfuse.session.id"] = "session-1"
        next(item for item in second["spans"] if item["span_id"] == "agent")["span_id"] = "agent-2"
        next(item for item in second["spans"] if item["span_id"] == "model")["parent_span_id"] = "agent-2"

        first_trace = project_native_trace(first, project_id="space")
        second_trace = project_native_trace(second, project_id="space")
        rows = NativeTraceWindow(
            [first, second], project_id="space", include_previews=True
        ).list({"fields": ["trace_id", "ioPreview"]})["data"]
        previews = {row["trace_id"]: row["ioPreview"] for row in rows}
        first_preview, second_preview = previews["trace-1"], previews["trace-2"]
        self.assertEqual(json.loads(first_preview["input"])["content"], "First question")
        self.assertEqual(first_preview["inputSource"], {"spanId": "agent-1", "rule": INPUT_RULE})
        self.assertEqual(json.loads(second_preview["output"])["content"], "Second answer")
        self.assertIsNone(second_preview["input"])
        self.assertIsNone(second_preview["inputSource"])
        self.assertEqual(second_preview["outputSource"], {"spanId": "agent-2", "rule": OUTPUT_RULE})

        session = CanonicalSessionWindow.from_details(
            [first, second], project_id="space"
        ).list({"session_semantics": "canonical-trace-v1"})["data"][0]["ioPreview"]
        self.assertEqual(session["version"], "native-session-preview-v2")
        self.assertEqual(session["inputTraceId"], "trace-1")
        self.assertEqual(session["outputTraceId"], "trace-2")
        self.assertEqual(session["inputSource"], {
            "traceId": "trace-1", "spanId": "agent-1", "rule": INPUT_RULE,
        })
        self.assertEqual(session["outputSource"], {
            "traceId": "trace-2", "spanId": "agent-2", "rule": OUTPUT_RULE,
        })
        item = SignozTraceProvider._io_item("session-1", first_trace, second_trace, session=True)
        self.assertEqual(item["inputSource"], {
            "traceId": "trace-1", "spanId": "agent-1",
            "rule": "session_first_trace/" + INPUT_RULE,
        })
        self.assertEqual(item["outputSource"], {
            "traceId": "trace-2", "spanId": "agent-2",
            "rule": "session_last_trace/" + OUTPUT_RULE,
        })

    def test_projection_contract_requires_current_preview_provenance(self):
        for semantics in (
            "native-trace-summary-v25-content-visibility",
            "native-trace-summary-v26-primary-agent-io",
            "native-trace-summary-v27-primary-agent-io",
        ):
            with self.subTest(semantics=semantics):
                previous = json.dumps(
                    {"prices": [], "semantics": semantics},
                    separators=(",", ":"),
                ).encode()
                self.assertNotEqual(
                    projection_context([]),
                    __import__("hashlib").sha256(previous).hexdigest(),
                )
        trace = project_native_trace(
            agent_tree(output_messages=[message("assistant", "Answer")]), project_id="space"
        )
        preview = io_preview(trace)
        for mutation in (
            {"version": "native-trace-preview-v1"},
            {"inputSource": "bad"},
            {"outputSource": {"spanId": "", "rule": OUTPUT_RULE}},
            {"outputSource": {"spanId": "agent", "rule": OUTPUT_RULE, "extra": True}},
        ):
            with self.subTest(mutation=mutation):
                self.assertFalse(valid_preview({**preview, **mutation}, "root"))
        missing_source = {key: value for key, value in preview.items() if key != "outputSource"}
        self.assertFalse(valid_preview(missing_source, "root"))
        explicit_detail = agent_tree(output_messages=[message("assistant", "Answer")])
        explicit_detail["spans"][0]["attributes"]["langfuse.trace.output"] = "Explicit answer"
        explicit = project_native_trace(explicit_detail, project_id="space")
        explicit_preview = io_preview(explicit)
        self.assertEqual(json.loads(explicit_preview["output"])["content"], "Explicit answer")
        self.assertIsNone(explicit_preview["outputSource"])
        self.assertTrue(valid_preview(explicit_preview, "root"))
        self.assertTrue(valid_preview(preview, "root"))
