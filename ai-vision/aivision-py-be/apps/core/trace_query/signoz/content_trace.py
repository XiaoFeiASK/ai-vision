"""Resolve native content queries that do not require a window scan."""
from __future__ import annotations

import re
from dataclasses import replace

from apps.core.services.model_pricing import get_space_model_prices

from ..content import parse_content_filter
from ..native_query import (
    FIELDS,
    NativeTraceWindow,
    _decode,
    selected_trace_ids,
    validate_params,
)
from ..semantics.observations import timestamp_ns
from ..types import TraceQueryServiceError

_TRACE_ID = re.compile(r"[a-fA-F0-9]{32}")
_MAX_EXACT_CONTENT_SPANS = 10000


def _trace_candidate(params, filters):
    search = params.get("searchType", params.get("search_type", "traceId"))
    keyword = str(params["keyword"]).lower() if search == "traceId" and params.get("keyword") else ""
    exact = [str(params[key]) for key in ("trace_id", "traceId") if params.get(key)]
    exact.extend(str(item.get("value")) for item in filters if item["field"] == "trace_id"
                 and item.get("op", item.get("operator", "=")) in ("=", "eq"))
    selected = selected_trace_ids(params)
    if selected is not None and len(selected) == 1:
        exact.append(selected[0])
    # Native ingestion writes exactly 32 lowercase hex digits. A whole ID
    # in the case-insensitive Trace ID search can only match that one ID.
    trace_id = next((value.lower() for value in (*exact, keyword) if _TRACE_ID.fullmatch(value)), None)
    if trace_id is None:
        return None
    # Explicit equality is case-sensitive and aliases are AND predicates.
    # A contradictory query needs no candidate, even if that trace is huge.
    return trace_id, all(value == trace_id for value in exact) and keyword in trace_id


def _known_fields(params, filters, *, facets_only):
    # A compatibility window discovers fields from every trace. A field absent
    # from this candidate cannot prove that it is absent from that wider schema.
    if not isinstance(filters, list) or any(
        not isinstance(item, dict) or not isinstance(item.get("field"), str) or item["field"] not in FIELDS
        for item in filters
    ):
        return False
    if facets_only:
        return True
    fields = _decode(params.get("fields"))
    if isinstance(fields, str):
        fields = [field.strip() for field in fields.split(",")]
    order = params.get("orderBy", params.get("order_by", "start_time_unix_nano.desc"))
    return (isinstance(order, str) and order.removeprefix("-").removesuffix(".desc").removesuffix(".asc") in FIELDS
            and (fields is None or isinstance(fields, list)
                 and all(isinstance(field, str) and field in FIELDS for field in fields)))


def _count_or_legacy_detail(client, path, scope, trace_id):
    # Set media_view even for count because older SigNoz ignores the selector
    # and returns the original detail response without view metadata.
    result = client.get(path, params={**scope, "media_view": "1", "view": "count"})
    if result.get("traceId") == trace_id:
        if result.get("view") == "count":
            count = result.get("spanCount")
            if type(count) is int and count >= 0:
                return count, None
        elif "view" not in result and isinstance(result.get("spans"), list):
            return None, result
    raise TraceQueryServiceError("Invalid Trace span count; retry", 3035)


def _legacy_count(client, scope, trace_id):
    result = client.get(
        "/api/v1/ai-vision/traces", params={**scope, "trace_id": trace_id, "page": 1, "limit": 1},
    )
    rows = result.get("data")
    if (isinstance(rows, list) and len(rows) == 1 and isinstance(rows[0], dict)
            and rows[0].get("trace_id") == trace_id):
        return rows[0].get("span_count")
    raise TraceQueryServiceError("Invalid Trace span count; retry", 3035)


def _read_candidate(provider, query, trace_id, scope, agent_scope, client, *, bounded_content):
    path = f"/api/v1/ai-vision/traces/{trace_id}"
    scoped_count, detail = None, None
    try:
        if agent_scope is not None:
            scoped_count, detail = _count_or_legacy_detail(client, path, agent_scope, trace_id)
            if scoped_count == 0:
                return []
        legacy = detail is not None
        if not legacy:
            # Read the stored content and attachment descriptors without pulling
            # the original attachment blobs or using an outline or preview.
            body_scope = scope if agent_scope is None else agent_scope
            params = {**body_scope, "media_view": "1"}
            if bounded_content:
                # Older stores ignore the opt-in. Avoid their default row
                # limit whenever the preceding scoped count already proves it.
                if scoped_count is not None and scoped_count > _MAX_EXACT_CONTENT_SPANS:
                    raise TraceQueryServiceError("Trace exceeds the content-filter Span limit", 3036)
                params["bounded_content"] = "1"
            detail = client.get(path, params=params)
    except TraceQueryServiceError as exc:
        if exc.code == 3019:
            if scoped_count is None:
                return []
            raise TraceQueryServiceError("Trace changed before the detail read; retry", 3035) from exc
        if exc.code == 3036:
            raise TraceQueryServiceError(
                "The selected Trace exceeds the content-filter data budget; narrow the time range", 3036,
            ) from exc
        raise
    spans = detail.get("spans")
    if (detail.get("traceId") != trace_id or "view" in detail or not isinstance(spans, list) or not spans
            or any(not isinstance(span, dict) or span.get("trace_id") != trace_id for span in spans)):
        raise TraceQueryServiceError("Invalid complete Trace detail; retry", 3035)
    ids = [span.get("span_id") for span in spans]
    if any(not isinstance(sid, str) or not sid for sid in ids) or len(set(ids)) != len(spans):
        raise TraceQueryServiceError("Invalid Trace span identities; retry", 3035)
    physical_columns = (("space_id", "space_id"), ("user", "user_id"), ("agent_product", "agent_product"))
    from_ns, to_ns = scope["from"] * 1000000, scope["to"] * 1000000
    for span in spans:
        start = timestamp_ns(span.get("start_time_unix_nano"))
        if (start is None or not from_ns <= start < to_ns
                or any(scope.get(key) and span.get(column) != scope[key] for key, column in physical_columns)):
            raise TraceQueryServiceError("Trace detail differs from the authorized scope or time range", 3035)
    provider._verify_scope(query, spans, verify_agent=False)
    if query.agent_uuid and any(
        provider._span_resource(span).get("aivision.agent.id") != query.agent_uuid for span in spans
    ):
        raise TraceQueryServiceError("Trace detail contains spans outside the requested Agent; retry", 3035)
    try:
        # Compare against the physically scoped count across all Agents. A
        # filtered subset must never stand in for a complete mixed-Agent Trace.
        count = None if legacy else _count_or_legacy_detail(client, path, scope, trace_id)[0]
        if count is None:
            count = _legacy_count(client, scope, trace_id)
    except TraceQueryServiceError as exc:
        if exc.code == 3019:
            raise TraceQueryServiceError("Trace changed before the completeness check; retry", 3035) from exc
        raise
    if (type(count) is not int or len(spans) != count
            or scoped_count is not None and len(spans) < scoped_count):
        raise TraceQueryServiceError("Incomplete Trace spans or storage row limit; narrow the time range or retry", 3035)
    return [detail]


def query_content_window(provider, query, *, facets_only=False, bounded_content=False):
    params = query.query_params
    content = parse_content_filter(params)
    if not content.active:
        return None
    can_match = content.can_match(allow_media=query.allow_sensitive_media)
    filters = _decode(params.get("filters") or [])
    if isinstance(filters, dict):
        filters = [filters] if "field" in filters else [{"field": key, "value": value} for key, value in filters.items()]
    candidate = None
    if params.get("purpose") != "diagnosis_input" and _known_fields(params, filters, facets_only=facets_only):
        candidate = _trace_candidate(params, filters)
    if candidate is None and can_match:
        return None
    validate_params(params)
    # Route through the standard scoped client. Canonical predicates (including
    # public username) apply locally. Even an impossible filter needs a valid
    # route and read scope, but it does not need storage rows.
    scope_keys = {"from", "to", "fromTimestamp", "toTimestamp", "agent_product", "agent_uuid"}
    scope_query = replace(query, query_params={key: value for key, value in query.query_params.items() if key in scope_keys})
    client, config = provider._context(scope_query)
    agent_scoped = bool(query.agent_uuid)
    scoped = provider._params(scope_query, config, agent_filter=agent_scoped)
    scope = {key: value for key, value in scoped.items() if key != "filters"}
    details = []
    trace_id, possible_match = candidate or (None, False)
    if possible_match and can_match:
        agent_scope = scoped if agent_scoped else None
        details = _read_candidate(provider, query, trace_id, scope, agent_scope, client, bounded_content=bounded_content)
    prices = get_space_model_prices(query.space) if details else None
    try:
        window = NativeTraceWindow(details, project_id=str(query.space.uuid), prices=prices, include_previews=True)
    except (KeyError, TypeError, ValueError) as exc:
        raise TraceQueryServiceError("Invalid native Trace detail", 3035) from exc
    return window, {"complete": True, "totalItems": len(details), "from": scope["from"], "to": scope["to"],
                    "timeBoundary": "fromInclusiveToExclusive",
                    "queryMode": "exact_trace" if candidate is not None else "content_not_visible"}
