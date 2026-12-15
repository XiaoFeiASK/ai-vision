"""Recover canonical Session reads from a bounded, consistent Trace stream."""

import json
import time
from contextlib import closing
from urllib.parse import urlencode

from apps.core import metrics
from apps.core.services.model_pricing import get_space_model_prices

from ..canonical_sessions import CanonicalSessionWindow, trace_content_matches
from ..memory_budget import admit_query, consume_bytes
from ..native_projection import canonical_trace
from ..native_query import NativeTraceWindow
from ..semantics.observations import timestamp_ns
from ..semantics.usage import indexed_model_prices
from ..types import TraceQueryServiceError
from .read_model import PATH
from .snapshot_window import MAX_TRACES

RECOVERY_PATH = PATH + "/sessions/recovery"
CONTRACT = "native-session-recovery-v1"
CONTENT_TYPE = "application/x-ndjson"
MAX_FRAME_BYTES = 16 * 1024 * 1024
MAX_STREAM_BYTES = 64 * 1024 * 1024
MAX_SPANS = 500_000
MAX_FILTER_QUERY_BYTES = 4096
SCOPE_FIELDS = ("space_id", "user", "agent_product", "agent_uuid")
LIST_FIELDS = (
    "trace_id", "session_id", "start_time_unix_nano", "end_time_unix_nano", "status_code",
    "root_status", "root_end_time_unix_nano", "root_error_marked",
    "span_count", "usage", "coverage", "userId", "environment", "ioPreview",
    "resource.attributes.aivision.space.id", "resource.attributes.ant.agent.product",
)


class SessionRecoveryUnavailable(Exception):
    """The configured data backend does not implement Session recovery."""


def invalid(reason):
    raise TraceQueryServiceError("Invalid Session recovery: " + reason, 3035)


def capacity():
    raise TraceQueryServiceError("Session recovery exceeds the byte budget; narrow the time range", 3036)


def decode_frames(response):
    """Count decoded bytes and never buffer an oversized unterminated record."""
    buffered = bytearray()
    total = 0
    for chunk in response.iter_content(chunk_size=64 * 1024):
        total += len(chunk)
        if total > MAX_STREAM_BYTES:
            capacity()
        consume_bytes(len(chunk))
        offset = 0
        while offset < len(chunk):
            newline = chunk.find(b"\n", offset)
            end = newline if newline != -1 else len(chunk)
            if len(buffered) + end - offset > MAX_FRAME_BYTES:
                capacity()
            buffered.extend(chunk[offset:end])
            if newline == -1:
                break
            try:
                frame = json.loads(buffered)
            except (ValueError, RecursionError):
                invalid("malformed record")
            if not isinstance(frame, dict):
                invalid("malformed record")
            yield frame
            buffered.clear()
            offset = newline + 1
    if buffered:
        invalid("unterminated record")


def _verified_traces(provider, query, session_ids=()):
    client, config = provider._context(query)
    # A public SDK username filters the canonical results, never their scope.
    params = provider._params(query, config, agent_filter=False)
    wire = {key: params[key] for key in ("from", "to", "space_id", "user", "agent_product") if key in params}
    if query.agent_uuid:
        wire["agent_uuid"] = query.agent_uuid
    # SigNoz requires unique Session IDs in the recovery filter.
    session_ids = list(dict.fromkeys(session_ids))
    # Keep older valid requests with exceptionally large IDs on the unfiltered
    # stream instead of sending them beyond the data plane's parameter budget.
    if (0 < len(session_ids) <= 100 and all(session_ids)
            and all(len(identifier.encode("utf-8")) <= 1020 for identifier in session_ids)):
        selected = {**wire, "session_id": session_ids}
        if len(urlencode(selected, doseq=True)) <= MAX_FILTER_QUERY_BYTES:
            wire = selected
    span_count = 0
    seen = set()
    complete = False
    duration = 0.0
    status = "cancelled"
    admit_query()
    try:
        with closing(client.session_recovery(params=wire)) as stream:
            while True:
                # Count upstream reads and decoding, excluding validation and projection between reads.
                started = time.monotonic()
                try:
                    frame = next(stream)
                except StopIteration:
                    break
                finally:
                    duration += time.monotonic() - started
                if complete:
                    invalid("unexpected record after completion")
                kind = frame.get("kind")
                if kind == "complete":
                    _verify_completion(frame, wire, len(seen), span_count)
                    complete = True
                    continue
                if kind == "error" and frame.get("code") == "capacity":
                    capacity()
                if kind != "trace":
                    invalid("unknown record")
                identifier, spans = frame.get("traceId"), frame.get("spans")
                if not isinstance(identifier, str) or not identifier or identifier in seen:
                    invalid("duplicate or missing Trace identity")
                _verify_spans(provider, query, wire, identifier, spans)
                seen.add(identifier)
                span_count += len(spans)
                if len(seen) > MAX_TRACES or span_count > MAX_SPANS:
                    invalid("Trace or Span count exceeds the contract")
                if query.agent_uuid:
                    agents = {str(provider._span_resource(span).get("aivision.agent.id") or "") for span in spans}
                    if len(agents) != 1 or "" in agents:
                        invalid("missing or mixed Agent identity")
                    if agents != {query.agent_uuid}:
                        continue
                yield {"traceId": identifier, "spans": spans}
            if not complete:
                invalid("missing completion record")
        status = "success"
    except SessionRecoveryUnavailable:
        status = "unsupported"
        raise
    except TraceQueryServiceError as exc:
        if exc.code in (3036, 3037):
            status = "capacity"
        elif exc.code in (3019, 3035):
            status = "invalid"
        else:
            status = "error"
        raise
    except Exception:
        status = "error"
        raise
    finally:
        attrs = {"service": "signoz", "operation": RECOVERY_PATH}
        metrics.external_call_duration.record(duration, {**attrs, "status": status})
        if status in {"capacity", "invalid", "error"}:
            metrics.external_call_errors.add(1, attrs)


def _verify_completion(frame, wire, trace_count, span_count):
    if frame.get("contract") != CONTRACT:
        invalid("unsupported contract")
    for key, expected in (("from", wire.get("from")), ("to", wire.get("to")),
                          ("traceCount", trace_count), ("spanCount", span_count)):
        if type(frame.get(key)) is not int or frame[key] != expected:
            invalid("window or count differs from request")
    for key in SCOPE_FIELDS:
        if frame.get(key) != wire.get(key, ""):
            invalid("scope differs from request")
    if frame.get("sessionIds", []) != wire.get("session_id", []):
        invalid("Session candidate filter differs from request")


def _verify_spans(provider, query, wire, identifier, spans):
    if not isinstance(spans, list) or not spans:
        invalid("empty Trace")
    ids = set()
    start_ns, end_ns = wire["from"] * 1_000_000, wire["to"] * 1_000_000
    for span in spans:
        if not isinstance(span, dict) or span.get("trace_id") != identifier:
            invalid("Span belongs to another Trace")
        span_id = span.get("span_id")
        if not isinstance(span_id, str) or not span_id or span_id in ids:
            invalid("duplicate or missing Span identity")
        ids.add(span_id)
        at = timestamp_ns(span.get("start_time_unix_nano"))
        if at is None or not start_ns <= at < end_ns:
            invalid("Span outside frozen window")
    provider._verify_scope(query, spans, verify_agent=False)


def _metadata(query, count):
    return {"complete": True, "totalItems": count,
            "from": query.get_param("from", query.get_param("fromTimestamp")),
            "to": query.get_param("to", query.get_param("toTimestamp")),
            "queryMode": "streamed_session_recovery", "queryContract": CONTRACT,
            "timeBoundary": "fromInclusiveToExclusive"}


def recover_list(provider, query, scope):
    prices = indexed_model_prices(get_space_model_prices(query.space))
    rows = []
    content_matches = set() if query.get_param("keyword") else None
    with closing(_verified_traces(provider, scope)) as stream:
        for detail in stream:
            try:
                window = NativeTraceWindow((detail,), project_id=str(query.space.uuid), prices=prices,
                                           include_previews=True)
            except (ValueError, TypeError, KeyError):
                invalid("malformed Trace")
            row, = window.rows
            if not row.get("session_id"):
                continue
            if content_matches is not None and trace_content_matches(row, query.query_params):
                content_matches.add(row["trace_id"])
            rows.append({**{field: row.get(field) for field in LIST_FIELDS}, "_traceTags": window.traces[0]["tags"]})
    result = CanonicalSessionWindow(rows).list(query.query_params, content_matches=content_matches)
    result["meta"].update({key: value for key, value in _metadata(scope, len(rows)).items() if key != "totalItems"},
                          agent_uuid=query.agent_uuid, agent_product=query.agent_product)
    return result


def _trace_key(trace):
    return timestamp_ns(trace["timestamp"]), trace["id"]


def recover_groups(provider, query, session_ids, *, include_io):
    prices = indexed_model_prices(get_space_model_prices(query.space))
    groups = {identifier: [] for identifier in session_ids}
    count = 0
    with closing(_verified_traces(provider, query, session_ids)) as stream:
        for detail in stream:
            count += 1
            try:
                trace = canonical_trace(detail, project_id=str(query.space.uuid), prices=prices)
            except (ValueError, TypeError, KeyError):
                invalid("malformed Trace")
            group = groups.get(trace["sessionId"])
            if group is None:
                continue
            if include_io:
                if not group:
                    group.extend((trace, trace))
                else:
                    key = _trace_key(trace)
                    if key < _trace_key(group[0]):
                        group[0] = trace
                    if key > _trace_key(group[-1]):
                        group[-1] = trace
            else:
                group.append({field: trace[field] for field in ("id", "timestamp", "usage")})
    if not include_io:
        for group in groups.values():
            group.sort(key=_trace_key)
    return groups, _metadata(query, count)
