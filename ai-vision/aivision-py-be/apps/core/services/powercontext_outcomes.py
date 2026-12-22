"""Render reviewable task outcomes and deliver them to a space-approved Server."""

import hashlib
import json
import re
from dataclasses import dataclass
from datetime import UTC, datetime
from urllib.parse import quote, urlsplit

import requests
from django.conf import settings

from apps.core.telemetry_import.contracts import (
    SOURCE_ADDRESS_BLOCKED,
    SourceConnectionError,
)
from apps.core.telemetry_import.outbound_guard import GuardedHttpClient
from apps.core.trace_query.langfuse.native import NativeLangfuseService
from apps.core.trace_query.native_query import root_status_and_error_marker
from apps.core.trace_query.semantics.observations import timestamp_ns
from apps.core.trace_query.semantics.primary_agent_io import (
    final_assistant_text,
    is_redaction_marker,
    user_turns,
    visible_message_text,
)


class OutcomeError(Exception):
    def __init__(self, message, status=400, *, reason=None):
        super().__init__(message)
        self.status = status
        self.reason = reason


def valid_base_url(value):
    if not isinstance(value, str) or not value.isascii() or len(value) > 1024:
        return False
    if re.search(r"[\x00-\x20\x7f\\?#]", value):
        return False
    try:
        url = urlsplit(value)
        return bool(
            url.scheme in {"http", "https"}
            and url.hostname
            and url.username is None
            and url.port != 0
            and not url.netloc.endswith(":")
            and "%" not in url.netloc
        )
    except ValueError:
        return False


def server_policy(space_uuid):
    """Missing Space entries allow public HTTPS. Explicit lists stay restrictive."""
    config = settings.POWERCONTEXT_SERVERS
    if not isinstance(config, dict):
        return [], False
    key = str(space_uuid)
    if key not in config:
        return [], True
    urls = config[key]
    allow_public = False
    if isinstance(urls, dict):
        allow_public = urls.get("allow_public_https") is True
        urls = urls.get("servers")
    if not isinstance(urls, list):
        return [], False
    return [url.rstrip("/") for url in urls if valid_base_url(url)], allow_public


@dataclass(frozen=True)
class Server:
    url: str
    explicitly_allowed: bool


def resolve_server(space_uuid, value, *, status=400):
    if not valid_base_url(value):
        raise OutcomeError(
            "Invalid PowerContext Server URL", status, reason="invalid_address"
        )
    url = value.rstrip("/")
    servers, allow_public = server_policy(space_uuid)
    if url in servers:
        return Server(url, True)
    if not allow_public:
        raise OutcomeError(
            "Server not approved for this Space", status, reason="unapproved"
        )
    if urlsplit(url).scheme != "https":
        raise OutcomeError(
            "A public HTTPS Server is required", status, reason="blocked"
        )
    return Server(url, False)


def server_request(
    server, token, method, path, *, timeout=(5, 20), params=None, payload=None
):
    checking_identity = path in ("/v1/access/me", "/v1/connection/identity")
    # Only the exact, deployment-approved base URL may reach a private address.
    client = GuardedHttpClient(
        allowed_hosts=[server.url] if server.explicitly_allowed else [],
        allowed_http_methods=frozenset({"GET", "POST"}),
        max_redirects=0,
    )
    headers = {"User-Agent": "ai-vision-powercontext/1"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if payload is not None:
        headers["Content-Type"] = "application/json"
    try:
        response = client.request(
            method,
            server.url + path,
            headers=headers,
            params=params,
            body=json.dumps(payload, allow_nan=False).encode()
            if payload is not None
            else None,
            connect_timeout=timeout[0],
            timeout=timeout[1],
        )
        if checking_identity and response.status_code in (401, 403):
            raise OutcomeError(
                "PowerContext denied access. Check the Server token and permissions.",
                502,
                reason="authentication",
            )
        if response.status_code == 403 and method == "POST" and path == "/v1/scopes":
            raise OutcomeError(
                "PowerContext denied Scope creation. Ask a Space administrator to bind an existing Scope or grant creation access.",
                403,
            )
        if not 200 <= response.status_code < 300:
            raise OutcomeError(
                f"PowerContext returned HTTP {response.status_code}", 502
            )
        data = response.json()
    except SourceConnectionError as exc:
        if exc.code == SOURCE_ADDRESS_BLOCKED:
            raise OutcomeError("Server address blocked", reason="blocked") from None
        if exc.details.get("timeout"):
            raise OutcomeError(
                "PowerContext timed out", 502, reason="timeout"
            ) from None
        raise OutcomeError("Could not reach PowerContext", 502) from None
    except (ValueError, RecursionError):
        raise OutcomeError(
            "Could not reach PowerContext or decode its response", 502
        ) from None
    if not isinstance(data, dict):
        raise OutcomeError("Unexpected PowerContext response", 502)
    return data


def check_connection(server, token, **request_options):
    # Preserve the authenticated check for Servers predating connection identity.
    path = "/v1/access/me" if token else "/v1/connection/identity"
    identity = server_request(server, token, "GET", path, **request_options)
    if not token:
        server_id = identity.get("server_id")
        if not isinstance(server_id, str) or not server_id.strip():
            raise OutcomeError("PowerContext did not confirm the Server identity", 502)
        if (
            identity.get("authentication") == "disabled"
            and identity.get("access_mode") == "disabled"
            and "principal" in identity
            and identity["principal"] is None
        ):
            return
        if identity.get("authentication") != "authenticated" or identity.get(
            "access_mode"
        ) not in ("disabled", "enforced"):
            raise OutcomeError("PowerContext did not confirm the connection", 502)
    principal = identity.get("principal")
    principal_id = principal.get("id") if isinstance(principal, dict) else None
    if not isinstance(principal_id, str) or not principal_id.strip():
        raise OutcomeError("PowerContext did not confirm the connection", 502)


def check_scope(server, token, scope):
    if (
        not isinstance(scope, str)
        or not scope.strip()
        or len(scope) > 256
        or scope in {".", ".."}
    ):
        raise OutcomeError("Enter a valid PowerContext Scope ID")
    data = server_request(server, token, "GET", "/v1/scopes/" + quote(scope, safe=""))
    if data.get("scope_id") != scope:
        raise OutcomeError("PowerContext returned a different Scope", 502)
    return {"id": scope, "title": data.get("title") or scope}


def create_agent_scope(server, token, space, agent):
    # Keep the entire request stable even after either display name changes.
    data = server_request(
        server,
        token,
        "POST",
        "/v1/scopes",
        payload={
            "title": f"AI Vision Agent {agent.uuid}",
            "summary": f"Trace outcomes for Agent {agent.uuid} in AI Vision Space {space.uuid}.",
            "idempotency_key": f"ai-vision-outcomes:{space.uuid}:{agent.uuid}",
        },
    )
    scope_id = data.get("scope_id")
    if not isinstance(scope_id, str) or not scope_id.strip():
        raise OutcomeError("PowerContext did not return the created Scope ID", 502)
    return {"id": scope_id, "title": data.get("title") or scope_id, "automatic": True}


def is_message_envelope(value):
    if isinstance(value, list):
        return any(is_message_envelope(item) for item in value)
    if not isinstance(value, dict):
        return False
    return (
        value.get("role")
        in ("system", "developer", "user", "assistant", "tool", "function")
        or isinstance(value.get("messages"), list)
        or isinstance(value.get("parts"), list)
        or value.get("type")
        in (
            "text",
            "input_text",
            "output_text",
            "tool_use",
            "tool_result",
            "thinking",
            "redacted_thinking",
            "reasoning",
            "image",
            "image_url",
        )
        or any(
            key in value
            for key in (
                "reasoning_content",
                "tool_calls",
                "tool_call",
                "function_call",
                "finish_reason",
                "finishReason",
                "stop_reason",
                "stopReason",
            )
        )
        or (bool(value) and value.keys() <= {"content", "text", "question", "answer"})
    )


def _clean_text(text):
    """Filter thinking tags and placeholders without reinterpreting literal JSON."""
    text = re.sub(
        r"<think(?:ing)?\b[^>]*>.*?(?:</think(?:ing)?>|$)",
        "",
        text,
        flags=re.IGNORECASE | re.DOTALL,
    ).strip()
    return "" if is_redaction_marker(text) else text


def visible_text(value, role=None):
    """Extract visible message parts; exclude system, tool-call and reasoning fields."""
    if isinstance(value, str):
        text = value.strip()
        if text.startswith(("[", "{")):
            try:
                parsed = json.loads(text)
                if is_message_envelope(parsed):
                    return visible_text(parsed, role)
            except (ValueError, RecursionError):
                pass
        return _clean_text(text)
    if isinstance(value, list):
        if any(isinstance(item, dict) and "role" in item for item in value):
            if role == "user":
                turns = user_turns(value)
                return visible_text(turns[-1], role) if turns else ""
            if role == "assistant":
                return visible_text(final_assistant_text(value), role)
            for item in reversed(value):
                if isinstance(item, dict) and item.get("role") == role:
                    content = visible_text(item, role)
                    if content:
                        return content
            return ""
        return "\n".join(filter(None, (visible_text(item, role) for item in value)))
    if isinstance(value, dict):
        if ("role" in value and value["role"] != role) or value.get("type") not in (
            None,
            "text",
            "input_text",
            "output_text",
            "message",
        ):
            return ""
        if "messages" in value:
            return visible_text(value["messages"], role)
        if "content" not in value and "parts" not in value:
            # Treat shorthand text fields as literal message content too.
            key = "question" if role == "user" else "answer"
            text = value.get("text", value.get(key))
            if role is None or (role == "user" and not isinstance(text, str)):
                return visible_text(text, role)
            value = {**value, "content": text}
        text = visible_message_text(value, default_role=role)
        return _clean_text(text or "") if role == "user" else visible_text(text, role)
    return ""


def excerpt(text, limit):
    marker = " […]"
    return text if len(text) <= limit else text[: limit - len(marker)].rstrip() + marker


TRACE_TIME_RANGE_PREFIX = "Trace time range: "
_TRACE_TIME_RANGE_RE = re.compile(
    r"^Trace time range: "
    r"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)"
    r" to "
    r"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$"
)


def _format_trace_time_bound(milliseconds):
    if not isinstance(milliseconds, int) or isinstance(milliseconds, bool):
        return None
    seconds, remainder = divmod(milliseconds, 1000)
    try:
        value = datetime.fromtimestamp(seconds, tz=UTC)
    except (OverflowError, OSError, ValueError):
        return None
    return value.isoformat(timespec="seconds")[:19] + f".{remainder:03d}Z"


def _trace_time_window(detail):
    observations = detail.get("observations")
    if not isinstance(observations, list):
        return None
    starts = []
    ends = []
    for observation in observations:
        if not isinstance(observation, dict):
            continue
        start = timestamp_ns(observation.get("startTime"))
        if start is None or start < 0:
            continue
        end = timestamp_ns(observation.get("endTime"))
        if end is None or end < start:
            end = start
        starts.append(start)
        ends.append(end)
    if not starts:
        return None
    start_ms = min(starts) // 1_000_000
    end_ms = max(ends) // 1_000_000
    if end_ms < start_ms:
        return None
    return {"start_ms": start_ms, "end_ms": end_ms}


def _trace_time_range_text(window):
    if not isinstance(window, dict):
        return None
    start = _format_trace_time_bound(window.get("start_ms"))
    end = _format_trace_time_bound(window.get("end_ms"))
    if start is None or end is None:
        return None
    return f"{TRACE_TIME_RANGE_PREFIX}{start} to {end}"


def _saved_trace_time_window(texts):
    marker = None
    for text in reversed(texts):
        if isinstance(text, str) and text.startswith(TRACE_TIME_RANGE_PREFIX):
            marker = text
            break
    if marker is None:
        return None
    match = _TRACE_TIME_RANGE_RE.fullmatch(marker)
    if match is None:
        return None
    start_ns = timestamp_ns(match[1])
    end_ns = timestamp_ns(match[2])
    if start_ns is None or end_ns is None or start_ns > end_ns:
        return None
    start_ms = start_ns // 1_000_000
    end_ms = end_ns // 1_000_000
    if _trace_time_range_text({"start_ms": start_ms, "end_ms": end_ms}) != marker:
        return None
    return {"start_ms": start_ms, "end_ms": end_ms}


def trace_origin(space, agent, trace_id):
    return f"AI Vision · Space {space.uuid} · Agent {agent.uuid} · Trace {trace_id}"


@dataclass(frozen=True)
class _QuestionHistory:
    questions: tuple[str, ...]
    message_id: str | None

    def matches(self, other):
        """A shared message ID allows rewrites. Repeats need the earlier turns."""
        if not self.questions[-1] or not other.questions[-1]:
            return False
        if self.message_id and other.message_id:
            return self.message_id == other.message_id
        history, source = self.questions, other.questions
        overlap = min(len(history), len(source))
        return history[-overlap:] == source[-overlap:] and (
            len(source) >= len(history) or history[-1] not in history[:-1]
        )


def _question_history(value, *, from_output=False):
    """Only explicit user messages in an output are evidence of its turn."""
    if not from_output and is_redaction_marker(value):
        # An explicitly hidden input owns the turn even when a model has text.
        return _QuestionHistory(("",), None)
    questions = []
    ids = []
    for item in user_turns(value):
        # An empty question blocks fallback to an older turn or an internal model.
        questions.append(visible_text(item, "user"))
        ids.append(item.get("id"))
    if not questions:
        if from_output or not (text := visible_text(value, "user")):
            return None
        return _QuestionHistory((text,), None)

    message_id = ids[-1]
    if (
        not isinstance(message_id, str)
        or not message_id.strip()
        or ids.count(message_id) > 1
    ):
        message_id = None
    return _QuestionHistory(tuple(questions), message_id)


def _outcome_branch(detail):
    """Follow the native task root, which can be nested inside a wrapper."""
    root_id = detail.get("rootObservationId")
    root = None
    children = {}
    for span in detail["observations"]:
        if span["id"] == root_id:
            root = span
        children.setdefault(span.get("parentObservationId"), []).append(span)
    if root is None:
        raise OutcomeError("The selected trace root is missing", 422)

    branch = {}
    pending = [root]
    while pending:
        span = pending.pop()
        if span["id"] in branch:
            raise OutcomeError("The selected trace branch contains a cycle", 422)
        branch[span["id"]] = span
        pending.extend(children.get(span["id"], ()))
    return root, sorted(
        branch.values(), key=lambda s: (s.get("startTime") or "", s["id"])
    )


def _model_fallback(detail, spans):
    """Use the last generation only when no Agent or trace reply takes precedence."""
    if detail.get("output") is not None or "ioSources" in detail:
        return None
    if any(
        s.get("type") == "AGENT" and s["id"] != detail["rootObservationId"]
        for s in spans
    ):
        return None
    return next((s for s in reversed(spans) if s.get("type") == "GENERATION"), None)


def outcome_turn(detail, spans):
    """Select one reply, then check both sides of its span against the request."""
    output = raw_output = detail.get("output")
    sources = detail.get("ioSources") or {}
    by_id = {s["id"]: s for s in spans} if sources else {}
    input_source = sources.get("input")
    raw_input = detail.get("input")
    if input_source and isinstance(raw_input, str):
        # The projected question is already text, even if it looks like JSON.
        raw_input = {"role": "user", "content": raw_input}
    request = _question_history(raw_input)
    if input_source:
        # Native projection can reduce a message to text. Restore its ID only
        # when the source contains the same question as the projected input.
        original = by_id.get(input_source["spanId"], {})
        history = _question_history(original.get("input"))
        if history and request and history.questions == request.questions:
            request = history

    source_input = None
    require_evidence = False
    multi_turn = request is not None and len(request.questions) > 1

    if source := sources.get("output"):
        # The projected reply is text. Recover its original conversation
        # without replacing the final answer selected by native projection.
        span = by_id.get(source["spanId"])
        if span is None:
            return (request.questions[-1] if request else ""), ""
        raw_output = span.get("output")
        if not input_source:
            source_input = _question_history(span.get("input"))
            require_evidence = multi_turn
    elif model := _model_fallback(detail, spans):
        source_input = _question_history(model.get("input"))
        output = raw_output = model.get("output")
        # Even a single model call can be an internal step.
        require_evidence = True

    turn = request or source_input
    if not turn:
        return "", ""
    question = turn.questions[-1]
    output_history = _question_history(raw_output, from_output=True)
    if require_evidence and not (source_input or output_history):
        return question, ""
    if request and source_input and not request.matches(source_input):
        return question, ""
    # An output can itself be a stale transcript, even when the model or
    # Agent input is current. Check it against both available histories.
    if output_history and any(
        history and not history.matches(output_history)
        for history in (request, source_input)
    ):
        return question, ""

    # Projected text and extracted message content are already final. JSON in
    # either is part of the answer, even when it contains message-like keys.
    answer = output if source else final_assistant_text(output)
    if isinstance(answer, str):
        return question, _clean_text(answer)
    return question, visible_text(output, "assistant")


def render_outcome(detail, space, agent):
    root, spans = _outcome_branch(detail)
    question, reply = outcome_turn(detail, spans)
    if not question:
        raise OutcomeError("No user question was recorded for this trace", 422)

    tools = [s for s in spans if s.get("type") == "TOOL"]
    # An error in a child tool can be recovered. A normal root does not grade the answer.
    root_status, root_error_marked = root_status_and_error_marker(root)
    observations = []
    for i, step in enumerate(tools[:55], 1):
        elapsed = step.get("latency")
        duration = (
            f" ({elapsed:.3f} s)"
            if isinstance(elapsed, (float, int)) and elapsed >= 0
            else ""
        )
        output = visible_text(step.get("output"))
        error = step.get("statusMessage") if step.get("level") == "ERROR" else ""
        observations.append(
            excerpt(
                f"{i}. {step.get('name') or 'Tool'}{duration}"
                + (
                    f" · ERROR: {error or 'reported'}"
                    if step.get("level") == "ERROR"
                    else ""
                )
                + (f" — {output}" if output else ""),
                420,
            )
        )
    if len(tools) > 55:
        observations.append(f"{len(tools) - 55} additional tool calls omitted.")
    if root_error_marked:
        message = root.get("statusMessage")
        if not message and root_status == "error":
            message = root["otelStatus"].get("message")
        observations.append(excerpt(f"Root error: {message or 'reported'}", 800))
    observations.append(trace_origin(space, agent, detail["id"]))
    if window_text := _trace_time_range_text(_trace_time_window(detail)):
        observations.append(window_text)
    if any(
        value in (True, "true")
        for span in spans
        if isinstance(span.get("metadata"), dict)
        for key, value in span["metadata"].items()
        if key.lower().endswith("truncated")
    ):
        observations.append("Telemetry indicates truncated content.")
    return {
        "schema": "powercontext.task-outcome.v1",
        "trust": "untrusted_observation",
        "objective": excerpt(question, 4000),
        "summary": excerpt(reply, 6000) or "No final reply recorded.",
        "status": "failed" if root_error_marked else "unknown",
        "observations": [
            {"text": s, "basis": "declared", "evidence": []} for s in observations
        ],
        "checks": [],
        "remaining_work": [],
        "produced_artifacts": [],
    }


def preview(space, agent, trace_id, target, scope):
    service = NativeLangfuseService(
        space=space, agent=agent, user=agent.observation_subject_binding.user
    )
    try:
        detail = service.native_trace(trace_id, include_unanswered_input=True)
    except requests.RequestException:
        raise OutcomeError("Trace storage is unavailable", 503) from None
    if detail.get("id") != trace_id:
        raise OutcomeError("Trace not found for the selected Agent", 404)
    outcome = render_outcome(detail, space, agent)
    # Binding provenance is not part of the exported evidence or destination.
    destination = scope["id"] if scope else None
    identity = [space.uuid, agent.uuid, trace_id, target.url, destination, outcome]
    digest = hashlib.sha256(
        json.dumps(
            identity, sort_keys=True, ensure_ascii=False, separators=(",", ":")
        ).encode()
    ).hexdigest()
    return {
        "scope": scope,
        "server": target.url,
        "agent": agent.name,
        "agent_uuid": str(agent.uuid),
        "source_id": f"aiv-{trace_id}-{digest}",
        "trace_id": trace_id,
        "outcome": outcome,
    }


def record(server, preview_data, token):
    payload = {
        "scope_id": preview_data["scope"]["id"],
        "source_id": preview_data["source_id"],
        "outcome": preview_data["outcome"],
    }
    receipt = server_request(
        server, token, "POST", "/v1/work/outcomes/record", payload=payload
    )
    source = receipt.get("source")
    if (
        receipt.get("kind") != "task-outcome"
        or not isinstance(source, dict)
        or source.get("source_id") != payload["source_id"]
        or not isinstance(receipt.get("position"), int)
    ):
        raise OutcomeError("PowerContext did not confirm this task outcome", 502)
    return {
        "source_id": source["source_id"],
        "scope_id": payload["scope_id"],
        "position": receipt["position"],
    }


def saved_trace(item, scope_id, space, agent):
    if not isinstance(item, dict) or item.get("scope_id") != scope_id:
        return None
    metadata = item.get("metadata")
    if (
        item.get("source_type") != "content"
        or not isinstance(metadata, dict)
        or metadata.get("kind") != "task-outcome"
    ):
        return None
    source_id = item.get("source_id")
    match = (
        re.fullmatch(r"aiv-([0-9a-f]{32})-[0-9a-f]{64}", source_id)
        if isinstance(source_id, str)
        else None
    )
    if not match or not isinstance(item.get("content"), str):
        return None
    try:
        outcome = json.loads(item["content"])
    except (ValueError, RecursionError):
        return None
    if (
        not isinstance(outcome, dict)
        or outcome.get("schema") != "powercontext.task-outcome.v1"
    ):
        return None
    observations = outcome.get("observations")
    if not isinstance(observations, list):
        return None
    texts = [
        entry["text"]
        for entry in observations
        if isinstance(entry, dict) and isinstance(entry.get("text"), str)
    ]
    trace_id = match[1]
    if trace_origin(space, agent, trace_id) not in texts:
        return None
    if not all(
        isinstance(outcome.get(key), str) for key in ("objective", "summary")
    ) or outcome.get("status") not in ("failed", "unknown"):
        return None
    return {
        "trace_id": trace_id,
        "source_id": source_id,
        "objective": outcome["objective"],
        "summary": outcome["summary"],
        "status": outcome["status"],
        "observations": texts,
        "window": _saved_trace_time_window(texts),
    }


def list_saved_traces(server, token, scope_id, space, agent, cursor):
    params = {"limit": 20}
    if cursor is not None:
        if not cursor or len(cursor) > 4096:
            raise OutcomeError("Invalid PowerContext page cursor")
        params["cursor"] = cursor
    page = server_request(
        server,
        token,
        "GET",
        "/v1/scopes/" + quote(scope_id, safe="") + "/sources",
        params=params,
    )
    items = page.get("items")
    next_cursor = page.get("next_cursor")
    if not isinstance(items, list) or (
        next_cursor is not None
        and (
            not isinstance(next_cursor, str)
            or not next_cursor
            or len(next_cursor) > 4096
            or next_cursor == cursor
        )
    ):
        raise OutcomeError("Unexpected PowerContext Source page", 502)
    return {
        "items": [
            trace
            for item in items
            if (trace := saved_trace(item, scope_id, space, agent))
        ],
        "next_cursor": next_cursor,
    }
