"""Hermes Relay turn IO uses conversation messages, not runtime scope status."""

import json
from copy import deepcopy

from django.test import SimpleTestCase

from apps.core.trace_query.native_projection import io_preview
from apps.core.trace_query.native_query import NativeTraceWindow
from apps.core.trace_query.semantics.observations import project_native_trace
from apps.core.trace_query.signoz.provider import SignozTraceProvider


SKILLS_NOTE = (
    "[System: The skills available in this conversation changed after its system prompt was built.\n"
    "Now available (load with skill_view(name) when relevant, like the skills listed in the system prompt):\n"
    "    - writing-plans: Write implementation plans]"
)


def span(identifier, name, start, end=None, parent=None, attributes=None):
    return {
        "trace_id": "hermes-trace",
        "span_id": identifier,
        "parent_span_id": parent,
        "name": name,
        "start_time_unix_nano": str(1_800_000_000_000_000_000 + start * 1_000_000_000),
        "end_time_unix_nano": (
            str(1_800_000_000_000_000_000 + end * 1_000_000_000) if end is not None else None
        ),
        "attributes": {
            "hermes.relay.schema_version": "hermes.relay.runtime.v1",
            **(attributes or {}),
        },
    }


def model(identifier, parent, start, messages, reply):
    attributes = {
        "openinference.span.kind": "LLM",
        "openinference.metadata.call_role": "primary",
        "gen_ai.request.model": "test-model",
        "gen_ai.usage.input_tokens": 10,
        "gen_ai.usage.output_tokens": 5,
    }
    for index, (role, content) in enumerate(messages):
        attributes[f"llm.input_messages.{index}.message.role"] = role
        attributes[f"llm.input_messages.{index}.message.content"] = content
    attributes["llm.output_messages.0.message.role"] = "assistant"
    attributes["llm.output_messages.0.message.content"] = reply
    return span(identifier, "provider request", start, start + 1, parent, attributes)


def detail(*, session=False, second_reply="Second final answer", second_end=22):
    spans = [
        span("turn-1", "hermes.turn", 0, 12, attributes={
            "openinference.span.kind": "AGENT",
            "input.value": json.dumps({"cwd": "/private/workspace"}),
            "output.value": json.dumps({"outcome": "success"}),
        }),
        span("logical-1", "hermes.logical_llm_call", 1, 11, "turn-1", {
            "openinference.span.kind": "CHAIN",
        }),
        model("model-1", "logical-1", 2, [("user", "First question\n\n" + SKILLS_NOTE)], "Calling read_file"),
        span("tool-1", "read_file", 4, 6, "logical-1", {
            "openinference.span.kind": "TOOL",
            "input.value": '{"path":"README.md"}',
            "output.value": "project contents",
        }),
        model("model-2", "logical-1", 7, [("user", "First question")], "First final answer"),
        span("turn-2", "hermes.turn", 13, second_end, attributes={
            "openinference.span.kind": "AGENT",
            "input.value": json.dumps({"cwd": "/private/workspace"}),
            "output.value": json.dumps({"outcome": "success"}),
        }),
        span("logical-2", "hermes.logical_llm_call", 14, 21, "turn-2", {
            "openinference.span.kind": "CHAIN",
        }),
        model("model-3", "logical-2", 15, [("user", "Second question")], second_reply),
    ]
    if second_reply is None:
        spans[-1]["attributes"].pop("llm.output_messages.0.message.content")
    if session:
        spans = [span("session", "hermes.session", 0, 23, attributes={
            "openinference.span.kind": "AGENT",
            "input.value": json.dumps({"cwd": "/private/workspace"}),
            "output.value": {},
        })] + [
            {**item, "parent_span_id": item["parent_span_id"] or "session"} for item in spans
        ]
    return {"traceId": "hermes-trace", "spans": spans}


class HermesTurnIOTests(SimpleTestCase):
    def test_latest_turn_uses_real_user_and_final_assistant_messages(self):
        trace = project_native_trace(detail(), project_id="space")
        self.assertEqual(trace["input"], "Second question")
        self.assertEqual(trace["output"], "Second final answer")
        self.assertNotEqual(trace["output"], "First final answer")
        self.assertEqual(trace["rootSelectionReason"], "hermes_turn")
        self.assertEqual(trace["ioSources"]["input"]["spanId"], "model-3")
        self.assertEqual(trace["ioSources"]["output"]["spanId"], "model-3")
        self.assertEqual(trace["ioSources"]["input"]["rule"], "hermes_turn_input_message")
        self.assertEqual(trace["ioSources"]["output"]["rule"], "hermes_turn_final_assistant")

    def test_skills_notice_is_removed_without_rewriting_raw_attributes(self):
        trace = project_native_trace(detail(session=True), project_id="space")
        self.assertEqual(trace["input"], "Second question")
        single = deepcopy(detail(session=True))
        single["spans"] = [item for item in single["spans"] if item["span_id"] not in {"turn-2", "logical-2", "model-3"}]
        trace = project_native_trace(single, project_id="space")
        self.assertEqual(trace["input"], "First question")
        self.assertEqual(trace["output"], "First final answer")
        turn = next(item for item in single["spans"] if item["span_id"] == "turn-1")
        self.assertEqual(json.loads(turn["attributes"]["input.value"]), {"cwd": "/private/workspace"})
        model_span = next(item for item in single["spans"] if item["span_id"] == "model-1")
        self.assertIn(SKILLS_NOTE, model_span["attributes"]["llm.input_messages.0.message.content"])

    def test_missing_or_unfinished_reply_never_uses_outcome_or_previous_turn(self):
        for reply in (None, "", "Unfinished"):
            current = detail(second_reply=reply, second_end=None if reply == "Unfinished" else 22)
            with self.subTest(reply=reply):
                trace = project_native_trace(current, project_id="space")
                self.assertEqual(trace["input"], "Second question")
                self.assertEqual(trace["output"], "" if reply == "" else None)
                self.assertNotIn("outcome", json.dumps(trace["output"]))

    def test_unsupported_nested_message_fields_cannot_replace_scalar_content(self):
        supported = {
            "llm.input_messages.0.message.content": "Second question",
            "llm.output_messages.0.message.content": "Second final answer",
        }
        nested = {
            "llm.input_messages.0.message.content.text": "ignored input text",
            "llm.output_messages.0.message.content.text": "ignored output text",
        }
        for nested_first in (True, False):
            with self.subTest(nested_first=nested_first):
                current = detail()
                model_span = next(
                    item for item in current["spans"] if item["span_id"] == "model-3"
                )
                attributes = {
                    key: value
                    for key, value in model_span["attributes"].items()
                    if key not in supported
                }
                order = (nested, supported) if nested_first else (supported, nested)
                for entries in order:
                    attributes |= entries
                model_span["attributes"] = attributes

                trace = project_native_trace(current, project_id="space")

                self.assertEqual(trace["input"], "Second question")
                self.assertEqual(trace["output"], "Second final answer")

    def test_malformed_content_part_type_does_not_hide_valid_text(self):
        for malformed_type in ([], {}):
            with self.subTest(malformed_type=malformed_type):
                current = detail()
                model_span = next(
                    item for item in current["spans"] if item["span_id"] == "model-3"
                )
                model_span["attributes"]["llm.input_messages.0.message.content"] = [
                    {"type": malformed_type, "text": "ignored input"},
                    {"type": "text", "text": "Second question"},
                ]
                model_span["attributes"]["llm.output_messages.0.message.content"] = [
                    {"type": malformed_type, "text": "ignored output"},
                    {"type": "output_text", "text": "Second final answer"},
                ]

                trace = project_native_trace(current, project_id="space")

                self.assertEqual(trace["input"], "Second question")
                self.assertEqual(trace["output"], "Second final answer")

    def test_auxiliary_calls_do_not_supply_conversation_io(self):
        current = detail()
        current["spans"][-1]["attributes"]["openinference.metadata.call_role"] = "auxiliary:compression"
        trace = project_native_trace(current, project_id="space")
        self.assertIsNone(trace["input"])
        self.assertIsNone(trace["output"])

    def test_nested_turn_does_not_supply_its_parent_io(self):
        single = deepcopy(detail())
        single["spans"] = [item for item in single["spans"] if item["span_id"] not in {"turn-2", "logical-2"}]
        single["spans"].append(model("model-3", "logical-1", 18, [("user", "Second question")], "Second final answer"))
        trace = project_native_trace(single, project_id="space")
        self.assertEqual(trace["input"], "Second question")
        self.assertEqual(trace["output"], "Second final answer")
        delegated = deepcopy(single)
        delegated["spans"].append(span("turn-delegate", "hermes.turn", 19, 22, "logical-1", {
            "openinference.span.kind": "AGENT",
        }))
        for item in delegated["spans"]:
            if item["span_id"] == "model-3":
                item["parent_span_id"] = "turn-delegate"
        delegated["spans"] = [item for item in delegated["spans"] if item["span_id"] != "turn-1"]
        trace = project_native_trace(delegated, project_id="space")
        self.assertEqual(trace["input"], "Second question")
        self.assertEqual(trace["output"], "Second final answer")

    def test_explicit_trace_io_still_wins_over_turn_projection(self):
        current = detail()
        current["spans"][0]["attributes"]["langfuse.trace.input"] = "Explicit request"
        current["spans"][0]["attributes"]["langfuse.trace.output"] = "Explicit reply"
        trace = project_native_trace(current, project_id="space")
        self.assertEqual((trace["input"], trace["output"]), ("Explicit request", "Explicit reply"))
        self.assertEqual(trace["ioSources"], {"input": None, "output": None})

    def test_list_preview_and_io_batch_share_corrected_values_and_provenance(self):
        window = NativeTraceWindow([detail()], project_id="space", include_previews=True)
        row = window.list({"fields": ["trace_id", "ioPreview"]})["data"][0]
        self.assertEqual(json.loads(row["ioPreview"]["input"])["content"], "Second question")
        self.assertEqual(json.loads(row["ioPreview"]["output"])["content"], "Second final answer")
        trace = project_native_trace(detail(), project_id="space")
        item = SignozTraceProvider._io_item(trace["id"], trace)
        self.assertEqual(item["inputValue"], "Second question")
        self.assertEqual(item["outputValue"], "Second final answer")
        self.assertEqual(item["outputSource"]["spanId"], "model-3")
        self.assertEqual(item["outputState"], "available")
        unfinished = project_native_trace(detail(second_end=None), project_id="space")
        self.assertEqual(SignozTraceProvider._io_item("hermes-trace", unfinished)["outputState"], "unfinished")

    def test_preview_does_not_restore_filtered_skills_notice(self):
        trace = project_native_trace(detail(session=True), project_id="space")
        trace["input"] = "First question"
        preview = io_preview(trace)
        self.assertNotIn("skills available", preview["input"] or "")
