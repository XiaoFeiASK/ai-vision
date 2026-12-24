"""Native-only IO derivation from one finished primary agent child Span."""

from __future__ import annotations

import json
import re

_FIELDS = ("input", "output")
_ROOT_IO_KEYS = {
    "input": (
        "langfuse.observation.input",
        "input.value",
        "gen_ai.input.messages",
        "gen_ai.tool.call.arguments",
        "aivision.request.input",
    ),
    "output": (
        "langfuse.observation.output",
        "output.value",
        "gen_ai.output.messages",
        "gen_ai.tool.call.result",
        "aivision.request.output",
    ),
}
_RULES = {
    "input": "primary_agent_input_user_message",
    "output": "primary_agent_output_final_assistant",
}
_TEXT_PART_TYPES = (None, "text", "input_text", "output_text")
_NON_FINAL_FINISH_REASONS = {
    "tool_calls",
    "function_call",
    "tool_use",
    "tool_call",
    "custom_tool_call",
}
_TOOL_CALL_PART_TYPES = (
    "tool_call",
    "tool_use",
    "function_call",
    "custom_tool_call",
)
_NON_TEXT_OUTPUT_FIELDS = ("refusal", "reasoning", "reasoning_content", "attachments", "artifacts", "files")
_LANGCHAIN_ROLES = {
    "human": "user",
    "chat": "user",
    "ai": "assistant",
    "tool": "tool",
    "function": "tool",
    "system": "system",
    "developer": "developer",
    "user": "user",
    "assistant": "assistant",
}
_PRIVATE_TEXT = re.compile(r"\[(?:REDACTED|FILTERED|MASKED)[^\]]*\]", re.IGNORECASE)


def is_redaction_marker(value):
    """Identify an entire field replaced by a telemetry privacy marker."""
    return isinstance(value, str) and _PRIVATE_TEXT.fullmatch(value.strip()) is not None


def _decode_json(value):
    if isinstance(value, str):
        text = value.strip()
        if text.startswith(("{", "[", '"')):
            try:
                return json.loads(text)
            except (TypeError, ValueError, RecursionError):
                pass
    return value


def _complete_tree(trace, detail):
    if detail.get("view") not in (None, "preview"):
        return False
    observations = trace.get("observations") or []
    meta = detail.get("meta")
    if isinstance(meta, dict):
        if "complete" in meta and meta.get("complete") is not True:
            return False
        if "expectedSpanCount" in meta and (
            type(meta.get("expectedSpanCount")) is not int
            or meta.get("expectedSpanCount") != len(observations)
        ):
            return False
    if trace.get("missingParentIds") or trace.get("rootSelectionReason") not in {"root", "explicit"}:
        return False
    raw_spans = detail.get("spans")
    if not observations or (isinstance(raw_spans, list) and len(raw_spans) != len(observations)):
        return False
    ids = [item.get("id") for item in observations]
    if any(not isinstance(identifier, str) or not identifier for identifier in ids) or len(set(ids)) != len(ids):
        return False
    by_id = {item["id"]: item for item in observations}
    roots, children = [], {identifier: [] for identifier in ids}
    for item in observations:
        parent = item.get("parentObservationId")
        if not parent:
            roots.append(item["id"])
        elif parent not in by_id:
            return False
        else:
            children[parent].append(item["id"])
    if len(roots) != 1:
        return False
    visited, pending = set(), list(roots)
    while pending:
        identifier = pending.pop()
        if identifier in visited:
            return False
        visited.add(identifier)
        pending.extend(children[identifier])
    selected = trace.get("rootObservationId")
    if len(visited) != len(ids) or selected not in by_id:
        return False
    if trace.get("rootSelectionReason") == "root" and selected != roots[0]:
        return False
    subtree, pending = set(), [selected]
    while pending:
        identifier = pending.pop()
        if identifier in subtree:
            return False
        subtree.add(identifier)
        pending.extend(children[identifier])
    return subtree


def _is_subagent(attrs):
    tool_type = attrs.get("agentic.tool.type")
    if isinstance(tool_type, str) and tool_type.strip().lower() == "subagent":
        return True
    return any(str(key).startswith("agentic.subagent.") for key in attrs)


def _primary_agents(trace, subtree):
    root_id = trace.get("rootObservationId")
    candidates = []
    for item in trace.get("observations") or []:
        if _is_primary_agent_candidate(item, root_id, subtree):
            candidates.append(item)
    return candidates


def _is_primary_agent_candidate(item, root_id, subtree):
    if item["id"] == root_id or item["id"] not in subtree or item.get("type") != "AGENT":
        return False
    attrs = item.get("attributes") or {}
    if attrs.get("agentic.decision.type") is not None:
        return False
    if _is_subagent(attrs):
        return False
    role = attrs.get("openinference.metadata.call_role") or attrs.get("hermes.call_role")
    return role in (None, "") or str(role).strip().lower() in {"", "primary"}


def has_competing_primary_agents(spans):
    """Report source-level ambiguity even when a time window omits a candidate.

    Prepared Trace rows may inspect only a filtered Span window while the
    complete source snapshot is already available. Derivation must not promote
    the remaining primary agent when another candidate existed in that source.
    """
    if not isinstance(spans, list) or not spans:
        return False
    from .observations import (
        observation_source,
        reported_observation_kinds,
        timestamp_ns,
    )

    observations = []
    for span in spans:
        if not isinstance(span, dict):
            return True
        merged, attrs = observation_source(span)
        identifier = next(
            (merged[key] for key in ("span_id", "spanId", "id") if merged.get(key) is not None),
            None,
        )
        parent = next(
            (
                merged[key]
                for key in ("parent_span_id", "parentSpanId", "parentObservationId")
                if merged.get(key) is not None
            ),
            None,
        )
        parent = None if not parent or set(str(parent)) == {"0"} else str(parent)
        start = next(
            (
                merged[key]
                for key in ("start_time_unix_nano", "startTime", "startTimeUnixNano")
                if merged.get(key) is not None
            ),
            None,
        )
        start_ns = timestamp_ns(start)
        if not identifier or start_ns is None:
            return True
        kind, _ = reported_observation_kinds(attrs)
        if kind == "LLM":
            kind = "GENERATION"
        elif kind == "CHAT":
            kind = "AGENT"
        observations.append({
            "id": str(identifier),
            "parentObservationId": parent,
            "type": kind,
            "attributes": attrs,
            "startTime": start_ns,
        })

    ids = [item["id"] for item in observations]
    if len(set(ids)) != len(ids):
        return True
    by_id = {item["id"]: item for item in observations}
    observations.sort(key=lambda item: (item["startTime"], item["id"]))
    roots = [item for item in observations if not item["parentObservationId"]]
    if len(roots) != 1 or any(
        item["parentObservationId"] and item["parentObservationId"] not in by_id
        for item in observations
    ):
        return True
    children = {identifier: [] for identifier in ids}
    for item in observations:
        if item["parentObservationId"]:
            children[item["parentObservationId"]].append(item["id"])
    visited, pending = set(), [roots[0]["id"]]
    while pending:
        identifier = pending.pop()
        if identifier in visited:
            return True
        visited.add(identifier)
        pending.extend(children[identifier])
    if len(visited) != len(observations):
        return True

    explicit = [
        item for item in observations
        if (
            item["attributes"].get("langfuse.internal.is_app_root") in (True, "true", "1")
            or item["attributes"].get("langfuse.internal.as_root") in (True, "true", "1")
        )
    ]
    if len(explicit) > 1:
        return True
    selected_root = explicit[0]["id"] if explicit else roots[0]["id"]
    subtree, pending = set(), [selected_root]
    while pending:
        identifier = pending.pop()
        subtree.add(identifier)
        pending.extend(children[identifier])
    return sum(
        _is_primary_agent_candidate(item, selected_root, subtree)
        for item in observations
    ) > 1


def _field_attribute(attrs, field):
    sources = _decode_json(attrs.get("aivision.normalization.sources"))
    sources = sources if isinstance(sources, dict) else {}
    standard = f"gen_ai.{field}.messages"
    keys = []
    if standard in attrs and standard not in sources:
        keys.append(standard)
    keys.extend((f"langfuse.observation.{field}", f"{field}.value"))
    if standard in attrs and standard in sources:
        keys.append(standard)
    keys.append(f"aivision.request.{field}")
    for key in keys:
        if key in attrs:
            return attrs[key]
    return None


def _parts_text(value):
    if isinstance(value, dict):
        return _parts_text([value])
    if isinstance(value, str):
        return None if _PRIVATE_TEXT.search(value) else value
    if not isinstance(value, list) or not value:
        return None
    parts, found = [], False
    for part in value:
        if isinstance(part, str):
            parts.append(part)
            found = True
            continue
        if not isinstance(part, dict):
            continue
        kind = part.get("type")
        if kind not in _TEXT_PART_TYPES:
            continue
        text = part.get("text") if isinstance(part.get("text"), str) else (
            part.get("content") if isinstance(part.get("content"), str) else None
        )
        if text is not None:
            parts.append(text)
            found = True
    joined = "\n".join(parts) if found else None
    return None if joined is not None and _PRIVATE_TEXT.search(joined) else joined


def _message_text(message):
    content_text = None
    if "content" in message:
        content = message.get("content")
        content_text = _parts_text(content)
        if content_text not in (None, ""):
            return content_text
        if content not in (None, "", []):
            return None
    if message.get("parts") not in (None, "", []):
        return _parts_text(message.get("parts"))
    return content_text


def _langchain_message(item):
    if not isinstance(item, dict):
        return None
    data = item.get("data") if isinstance(item.get("data"), dict) else item
    kind = data.get("type") or item.get("type")
    containers = [data]
    if isinstance(data.get("additional_kwargs"), dict):
        containers.append(data["additional_kwargs"])
    if isinstance(data.get("kwargs"), dict):
        containers.append(data["kwargs"])
    if kind == "constructor":
        kwargs = data.get("kwargs") if isinstance(data.get("kwargs"), dict) else item.get("kwargs")
        if not isinstance(kwargs, dict):
            return None
        containers.append(kwargs)
        kind = kwargs.get("type")
        data = kwargs
        if isinstance(data.get("kwargs"), dict):
            containers.append(data["kwargs"])
    if not isinstance(kind, str):
        return None
    role = _LANGCHAIN_ROLES.get(kind.strip().lower())
    if role is None:
        return None
    converted = {"role": role}
    if role == "user" and isinstance(data.get("id"), str):
        converted["id"] = data["id"]
    for container in containers:
        if not isinstance(container, dict):
            continue
        for key in (
            "content",
            "parts",
            "tool_calls",
            "function_call",
            "custom_tool_call",
            "tool_call",
            "finish_reason",
            "finishReason",
            "stop_reason",
            "stopReason",
            "refusal",
            "reasoning",
            "reasoning_content",
            "attachments",
            "artifacts",
            "files",
        ):
            if key in container and key not in converted:
                converted[key] = container[key]
    if "content" not in converted and isinstance(item.get("content"), str):
        converted["content"] = item["content"]
    return converted


def _message_list(value, depth):
    if depth > 4 or not isinstance(value, list) or not value:
        return []
    messages = []
    for item in value:
        if isinstance(item, list):
            nested = _message_list(item, depth + 1)
            if not nested:
                return []
            messages.extend(nested)
            continue
        if not isinstance(item, dict):
            return []
        if item.get("type") in _TOOL_CALL_PART_TYPES:
            messages.append({"role": "assistant", "tool_calls": [item]})
            continue
        converted = _langchain_message(item)
        messages.append(converted if converted is not None else item)
    return messages


def _response_messages(value):
    output = value.get("output")
    if not isinstance(output, list):
        return []
    messages = []
    for item in output:
        if not isinstance(item, dict):
            continue
        if item.get("type") in _TOOL_CALL_PART_TYPES:
            messages.append({"role": "assistant", "tool_calls": [item]})
            continue
        if item.get("type") not in (None, "message"):
            continue
        role = item.get("role")
        if not isinstance(role, str) or role.strip().lower() not in _LANGCHAIN_ROLES:
            continue
        message = {"role": role}
        for key in ("content", "parts", "refusal"):
            if key in item:
                message[key] = item[key]
        messages.append(message)
    return messages


def _messages(value, depth=0):
    value = _decode_json(value) if depth < 2 else value
    if depth > 4:
        return []
    if isinstance(value, list):
        return _message_list(value, depth)
    if not isinstance(value, dict):
        return []
    if value.get("object") == "response":
        return _response_messages(value)
    if "messages" in value:
        return _messages(value.get("messages"), depth + 1)
    converted = _langchain_message(value)
    if converted is not None:
        return [converted]
    if any(key in value for key in ("role", "content", "parts")):
        return [value]
    return []


def _role(message):
    return str(message.get("role") or "").strip().lower()


def _valid_message(message):
    if not isinstance(message, dict):
        return False
    kind = message.get("type")
    return kind is None or kind == "message"


def _has_tool_call(message):
    if any(
        message.get(key) not in (None, "", [], {})
        for key in ("tool_calls", "function_call", "custom_tool_call", "tool_call")
    ):
        return True
    for container in (message.get("parts"), message.get("content")):
        if isinstance(container, list) and any(
            isinstance(part, dict)
            and isinstance(part.get("type"), str)
            and part.get("type") in _TOOL_CALL_PART_TYPES
            for part in container
        ):
            return True
    return False


def _assistant_text(message):
    for key in ("finish_reason", "finishReason", "stop_reason", "stopReason"):
        finish = message.get(key)
        if isinstance(finish, str) and finish.strip().lower() in _NON_FINAL_FINISH_REASONS:
            return None
    if _has_tool_call(message):
        return None
    text = _message_text(message)
    if text is None:
        return None
    if text == "" and any(message.get(key) not in (None, "", [], {}) for key in _NON_TEXT_OUTPUT_FIELDS):
        return None
    return text


def visible_message_text(message, *, default_role=None):
    """Project one selected message using native text-part and final-answer rules."""
    if (_role(message) or default_role) == "assistant":
        return _assistant_text(message)
    return _message_text(message)


def user_messages(value):
    """Return user messages in recorded order, including turns without visible text."""
    return [
        message for message in _messages(value)
        if _valid_message(message) and _role(message) == "user"
    ]


def _only_tool_results(message):
    """Some agents report tool results as user messages between calls."""
    if any(message.get(key) for key in ("attachments", "artifacts", "files")):
        return False
    found = False
    for key in ("content", "parts"):
        parts = message.get(key)
        if parts in (None, "", []):
            continue
        if isinstance(parts, dict):
            parts = [parts]
        if not isinstance(parts, list) or not all(
            isinstance(part, dict)
            and part.get("type") in ("tool_result", "tool_call_response")
            for part in parts
        ):
            return False
        found = True
    return found


def user_turns(value):
    """Only pure tool results continue a turn. Images and redactions start one."""
    return [message for message in user_messages(value) if not _only_tool_results(message)]


def _extract_input(value, *, allow_history=False):
    if allow_history:
        turns = user_turns(value)
        return _message_text(turns[-1]) if turns else None
    users = user_messages(value)
    return _message_text(users[0]) if len(users) == 1 else None


def final_assistant_text(value):
    """Select only the last assistant reply after the most recent user message."""
    messages = [message for message in _messages(value) if _valid_message(message)]
    if not messages:
        return None
    last_user = max(
        (index for index, message in enumerate(messages) if _role(message) == "user"),
        default=-1,
    )
    assistants = [
        message for message in messages[last_user + 1:]
        if _role(message) == "assistant"
    ]
    if assistants:
        return _assistant_text(assistants[-1])
    # A single response object without an explicit role is already the
    # selected agent's output rather than an item in a conversation history.
    if len(messages) == 1 and _role(messages[0]) == "":
        return _assistant_text(messages[0])
    return None


def apply_primary_agent_io(trace, detail, *, include_unanswered_input=False):
    """Fill absent native trace IO from one unambiguous primary agent Span.

    Explicit trace values, root values and earlier Hermes projections are
    authoritative. This helper only runs on a complete, non-outline tree and
    records per-field provenance for values it actually derives.
    """
    if detail.get("_sourcePrimaryAgentAmbiguous") is True:
        return
    subtree = _complete_tree(trace, detail)
    if not subtree:
        return
    existing_sources = trace.get("ioSources")
    existing_sources = existing_sources if isinstance(existing_sources, dict) else {}
    observations = trace["observations"]
    root = next((item for item in observations if item["id"] == trace["rootObservationId"]), None)
    if root is None:
        return
    explicit = {
        field: any("langfuse.trace." + field in item["attributes"] for item in observations)
        for field in _FIELDS
    }
    needed = {
        field: (
            field not in existing_sources
            and trace.get(field) is None
            and not explicit[field]
            and not any(key in root["attributes"] for key in _ROOT_IO_KEYS[field])
        )
        for field in _FIELDS
    }
    if not any(needed.values()):
        return
    candidates = _primary_agents(trace, subtree)
    if len(candidates) != 1:
        return
    agent = candidates[0]
    from .observations import timestamp_ns

    start_ns = timestamp_ns(agent.get("startTime"))
    end_ns = timestamp_ns(agent.get("endTime"))
    if start_ns is None or end_ns is None or end_ns <= 0 or end_ns < start_ns:
        return
    derived = {
        "input": existing_sources.get("input"),
        "output": existing_sources.get("output"),
    }
    attrs = agent["attributes"]
    if needed["output"]:
        value = final_assistant_text(_field_attribute(attrs, "output"))
        if value is not None:
            trace["output"] = value
            derived["output"] = {"spanId": agent["id"], "rule": _RULES["output"]}
    if needed["input"]:
        # Outcome export can retain the last unanswered turn of a completed
        # Agent. Native previews still require a single unambiguous question.
        value = _extract_input(
            _field_attribute(attrs, "input"),
            allow_history=include_unanswered_input and trace.get("output") is None,
        )
        if value is not None:
            trace["input"] = value
            derived["input"] = {"spanId": agent["id"], "rule": _RULES["input"]}
    if any(derived.values()):
        trace["ioSources"] = (
            {**existing_sources, **{key: value for key, value in derived.items() if value is not None}}
            if existing_sources
            else derived
        )
