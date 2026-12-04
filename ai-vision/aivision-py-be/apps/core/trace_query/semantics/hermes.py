"""Hermes Relay conversation IO derived from explicitly reported messages."""

from __future__ import annotations

import re
from collections import defaultdict
from typing import Any

TURN_SCOPE = "hermes.turn"
RUNTIME_SCHEMA_KEY = "hermes.relay.schema_version"
RUNTIME_SCHEMA_VERSION = "hermes.relay.runtime.v1"
SKILLS_NOTICE = "[System: The skills available in this conversation changed after its system prompt was built."

_MESSAGE_ATTRIBUTE = re.compile(
    r"^llm\.(input|output)_messages\.(\d+)\.message\.([^.]+)(?:\.(.+))?$"
)
_NOTE_ADDED = "Now available (load with skill_view(name) when relevant, like the skills listed in the system prompt):"
_NOTE_REMOVED = "No longer available:"
_NOTE_ACCURATE = " The skills listed in the system prompt are accurate again; earlier skill-change notes are superseded."
_SKILLS_NOTICE_RE = re.compile(
    r"(?:\r?\n\r?\n)?" + re.escape(SKILLS_NOTICE) + r"(?:"
    + re.escape(_NOTE_ACCURATE)
    + r"|\n" + re.escape(_NOTE_ADDED) + r"(?:\n    - [^\r\n]+)+"
    + r"(?:\n" + re.escape(_NOTE_REMOVED) + r" [^\r\n]*)?"
    + r"|\n" + re.escape(_NOTE_REMOVED) + r" [^\r\n]*"
    + r")\]"
)


def strip_skills_notice(text: Any) -> Any:
    """Remove Hermes's exact one-shot skills notice, retaining user-authored text."""
    return _SKILLS_NOTICE_RE.sub("", text) if isinstance(text, str) else text


def _message_indices(attributes: dict, field: str) -> set[int]:
    indices = set()
    for key, value in attributes.items():
        match = _MESSAGE_ATTRIBUTE.match(key)
        if match is None or match.group(1) != field:
            continue
        try:
            indices.add(int(match.group(2)))
        except ValueError:
            continue
    return indices


def _messages(attributes: dict, field: str) -> list[dict]:
    messages = []
    for index in sorted(_message_indices(attributes, field)):
        prefix = f"llm.{field}_messages.{index}.message."
        message = {}
        # Only the OpenInference message fields used for turn IO are decoded.
        # Unsupported dotted children cannot collide with these scalar fields
        # or replace their structured values.
        for name in ("role", "content"):
            value = attributes.get(prefix + name)
            if value is not None:
                message[name] = value
        for name in ("tool_calls", "function_call"):
            value = attributes.get(prefix + name)
            if value is not None:
                message[name] = value
            elif any(key.startswith(f"{prefix}{name}.") for key in attributes):
                message[name] = {}
        messages.append(message)
    return messages


def _content_text(content: Any) -> str | None:
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return None
    parts = []
    for part in content:
        if isinstance(part, str):
            parts.append(part)
        elif isinstance(part, dict):
            part_type = part.get("type")
            if part_type is not None and not isinstance(part_type, str):
                continue
            if part_type not in {None, "text", "input_text", "output_text"}:
                continue
            if isinstance(part.get("text"), str):
                parts.append(part["text"])
            elif isinstance(part.get("content"), str):
                parts.append(part["content"])
    return "\n".join(parts) if parts else None


def _call_role(observation: dict) -> str:
    attrs = observation["attributes"]
    return str(attrs.get("openinference.metadata.call_role") or attrs.get("hermes.call_role") or "")


def _turn_calls(turn: dict, observations: list[dict]) -> list[dict]:
    children = defaultdict(list)
    for item in observations:
        children[item["parentObservationId"]].append(item)
    result = []
    for logical in children[turn["id"]]:
        pending = [logical]
        while pending:
            current = pending.pop()
            if current["name"] == TURN_SCOPE:
                continue
            pending.extend(children[current["id"]])
            result.append(current)
    return result


def turn_io(trace: dict) -> bool:
    """Project the latest complete Hermes turn without changing its raw spans."""
    observations = trace["observations"]
    turns = [
        item for item in observations
        if item["name"] == TURN_SCOPE
        and item["attributes"].get(RUNTIME_SCHEMA_KEY) == RUNTIME_SCHEMA_VERSION
    ]
    if not turns:
        return False
    # The last started turn is the newest conversation state. Never copy an
    # earlier turn's reply into a current turn that has no final text yet.
    turn = turns[-1]
    calls = [
        item for item in _turn_calls(turn, observations)
        if item["type"] == "GENERATION" and _call_role(item) in {"", "primary"}
    ]
    calls.sort(key=lambda item: (item["endTime"] or item["startTime"], item["startTime"], item["id"]))
    input_value = output_value = None
    input_source = output_source = None
    for call in reversed(calls):
        for message in reversed(_messages(call["attributes"], "input")):
            if message.get("role") == "user":
                text = _content_text(message.get("content"))
                if text is not None:
                    input_value = strip_skills_notice(text)
                    input_source = call
                    break
        if input_source is not None:
            break
    for call in reversed(calls):
        replies = [
            message for message in _messages(call["attributes"], "output")
            if message.get("role") == "assistant"
        ]
        if not replies:
            continue
        reply = replies[-1]
        text = _content_text(reply.get("content"))
        has_tool_call = any(key in reply for key in ("tool_calls", "function_call"))
        if text and not has_tool_call:
            output_value = text
            output_source = call
        elif text == "" and not has_tool_call:
            output_value = ""
            output_source = call
        # The latest reported assistant message owns this turn's outcome. An
        # earlier intermediate text is not a substitute for a missing reply.
        break
    if not turn["endTime"]:
        output_value = output_source = None
    explicit = {
        field: any("langfuse.trace." + field in item["attributes"] for item in observations)
        for field in ("input", "output")
    }
    if not explicit["input"]:
        trace["input"] = input_value
    if not explicit["output"]:
        trace["output"] = output_value
    if not trace["rootSelectionReason"].endswith("explicit"):
        trace["rootObservationId"] = turn["id"]
        trace["rootSelectionReason"] = "hermes_turn"
    trace["ioSources"] = {
        field: (
            {"spanId": source["id"], "rule": rule} if source is not None else None
        )
        if not explicit[field] else None
        for field, source, rule in (
            ("input", input_source, "hermes_turn_input_message"),
            ("output", output_source, "hermes_turn_final_assistant"),
        )
    }
    return True
