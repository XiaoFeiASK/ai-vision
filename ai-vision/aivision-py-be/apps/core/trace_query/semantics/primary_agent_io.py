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
_NON_FINAL_FINISH_REASONS = {"tool_calls", "function_call", "tool_use"}
_TOOL_CALL_PART_TYPES = (
    "tool_call",
    "tool_use",
    "function_call",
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
        if item["id"] == root_id or item["id"] not in subtree or item.get("type") != "AGENT":
            continue
        attrs = item.get("attributes") or {}
        if attrs.get("agentic.decision.type") is not None:
            continue
        if _is_subagent(attrs):
            continue
        role = attrs.get("openinference.metadata.call_role") or attrs.get("hermes.call_role")
        if role not in (None, "") and str(role).strip().lower() not in {"", "primary"}:
            continue
        candidates.append(item)
    return candidates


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
    for container in containers:
        if not isinstance(container, dict):
            continue
        for key in (
            "content",
            "parts",
            "tool_calls",
            "function_call",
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
        converted = _langchain_message(item)
        messages.append(converted if converted is not None else item)
    return messages


def _response_messages(value):
    output = value.get("output")
    if not isinstance(output, list):
        return []
    messages = []
    for item in output:
        if not isinstance(item, dict) or item.get("type") not in (None, "message"):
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
    if any(message.get(key) not in (None, "", [], {}) for key in ("tool_calls", "function_call", "tool_call")):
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


def _extract_input(value):
    messages = [message for message in _messages(value) if _valid_message(message)]
    users = [message for message in messages if _role(message) == "user"]
    if len(users) != 1:
        return None
    return _message_text(users[0])


def _extract_output(value):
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


def apply_primary_agent_io(trace, detail):
    """Fill absent native trace IO from one unambiguous primary agent Span.

    Explicit trace values, root values and earlier Hermes projections are
    authoritative. This helper only runs on a complete, non-outline tree and
    records per-field provenance for values it actually derives.
    """
    subtree = _complete_tree(trace, detail)
    if "ioSources" in trace or not subtree:
        return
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
            trace.get(field) is None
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
    if agent.get("endTime") is None:
        return
    derived = {"input": None, "output": None}
    attrs = agent["attributes"]
    if needed["input"]:
        value = _extract_input(_field_attribute(attrs, "input"))
        if value is not None:
            trace["input"] = value
            derived["input"] = {"spanId": agent["id"], "rule": _RULES["input"]}
    if needed["output"]:
        value = _extract_output(_field_attribute(attrs, "output"))
        if value is not None:
            trace["output"] = value
            derived["output"] = {"spanId": agent["id"], "rule": _RULES["output"]}
    if any(derived.values()):
        trace["ioSources"] = derived
