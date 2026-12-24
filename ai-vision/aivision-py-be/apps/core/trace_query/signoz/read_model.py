"""Versioned, scope-verified Trace summaries with explicit functional fallback."""
from __future__ import annotations

from copy import deepcopy
import hashlib
import json
import math
import time

from django.conf import settings
from apps.core.services.model_pricing import get_space_model_prices

from ..content import CONTENT_PARAMS, parse_content_filter
from ..native_projection import PREVIEW_CHARS, PREVIEW_VERSION
from ..native_query import (
    ENVIRONMENT_SEMANTICS, USER_IDENTITY_SEMANTICS, FIELDS, TOTAL_TOKEN_FIELDS, TRACE_FIELDS,
    NativeTraceWindow, _decode, requests_input_evidence, validate_params, normalized_agent_params,
)
from ..types import TraceListQuery, TraceQueryServiceError

PATH = "/api/v1/ai-vision/traces/read-model"
CONTRACT = "native-trace-read-model-v1"
SEMANTICS_VERSION = 1
MODEL_FIELD = "attributes.gen_ai.request.model"


def projection_context(prices=None):
    if prices is None:
        prices = getattr(settings, "AIVISION_MODEL_PRICES", [])
    # Previously truncated previews can lose the attachment descriptor needed
    # for redaction. Regenerate them from source before they can be reused.
    data = {
        "semantics": "native-trace-summary-v31-responses-tool-call-output",
        "prices": prices,
    }
    return hashlib.sha256(json.dumps(data, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def invalid(message):
    raise TraceQueryServiceError("Invalid Trace read model: " + message, 3035)


def valid_preview(value, root_id):
    def valid_source(source):
        return source is None or (
            isinstance(source, dict) and set(source) == {"spanId", "rule"}
            and isinstance(source["spanId"], str) and bool(source["spanId"].strip())
            and isinstance(source["rule"], str) and bool(source["rule"].strip())
        )

    return (isinstance(value, dict) and value.get("version") == PREVIEW_VERSION
            and value.get("complete") is True and {"input", "output"} <= set(value) and value.get("rootObservationId") == root_id
            and isinstance(root_id, str) and bool(root_id)
            and {"inputSource", "outputSource"} <= set(value)
            and valid_source(value.get("inputSource")) and valid_source(value.get("outputSource"))
            and not (value.get("inputSource") is not None and value.get("input") is None)
            and not (value.get("outputSource") is not None and value.get("output") is None)
            and ("rootSelectionReason" not in value or value.get("rootSelectionReason") == "hermes_turn")
            and all(value.get(k) is None or isinstance(value.get(k), str) and len(value[k]) <= PREVIEW_CHARS for k in ("input", "output"))
            and all(type(value.get(k)) is bool for k in ("inputTruncated", "outputTruncated")))


def _validate_summary(row, *, include_content=True):
    required = {"trace_id", "name", "userId", "session_id", "environment", "environmentSource",
                "start_time_unix_nano", "end_time_unix_nano", "duration_ms", "status_code", "span_count",
                "usage", "coverage", "reportedUsage", "rootObservationId", "rootSelectionReason", "missingParentIds",
                "attributes.gen_ai.input.messages", "attributes.gen_ai.output.messages"}
    if not include_content:
        required -= {'attributes.gen_ai.input.messages', 'attributes.gen_ai.output.messages'}
    if not required <= set(row):
        invalid("incomplete canonical summary")
    for field in ("start_time_unix_nano", "end_time_unix_nano"):
        value = row[field]
        if value is None and field == "end_time_unix_nano":
            continue
        if not isinstance(value, str) or not value.isascii() or not value.isdigit() or not 0 <= int(value) < 2**64:
            invalid("invalid canonical timestamp")
    for field in ("usage", "coverage", "reportedUsage"):
        if not isinstance(row[field], dict):
            invalid("invalid canonical usage/coverage")
    for field in ("name", "userId", "session_id", "environmentSource"):
        if row[field] is not None and not isinstance(row[field], str):
            invalid("invalid canonical dimension")
    if not isinstance(row["environment"], str) or not row["environment"]:
        invalid("invalid canonical environment")
    duration = row["duration_ms"]
    if duration is not None and (type(duration) not in (int, float) or not math.isfinite(duration) or duration < 0):
        invalid("invalid canonical duration")
    if (not isinstance(row["rootObservationId"], str) or not row["rootObservationId"]
            or not isinstance(row["rootSelectionReason"], str) or not row["rootSelectionReason"]
            or not isinstance(row["missingParentIds"], list)
            or not all(isinstance(value, str) for value in row["missingParentIds"])):
        invalid("invalid canonical root evidence")
    root_fields = ("root_status", "root_end_time_unix_nano", "root_error_marked")
    present = {field for field in root_fields if field in row}
    if present and present != set(root_fields):
        invalid("incomplete canonical root evidence")
    if present:
        root_status = row["root_status"]
        if not isinstance(root_status, str) or root_status not in {"unset", "ok", "error", "unknown"}:
            invalid("invalid canonical root status evidence")
        expected_status = {"unset": 0, "unknown": 0, "ok": 1, "error": 2}[root_status]
        if row["status_code"] != expected_status:
            invalid("canonical root status differs from raw status")
        root_end = row["root_end_time_unix_nano"]
        if (root_end is not None and (not isinstance(root_end, str) or not root_end.isascii()
                                      or not root_end.isdigit() or len(root_end) > 20
                                      or not 0 <= int(root_end) < 2**64)):
            invalid("invalid canonical root end evidence")
        if root_end is not None:
            start_ns, end_ns, root_end_ns = (
                int(row["start_time_unix_nano"]), row["end_time_unix_nano"], int(root_end))
            if (end_ns is None or root_end_ns < start_ns or root_end_ns > int(end_ns)):
                invalid("canonical root end evidence is outside the Trace")
        if type(row["root_error_marked"]) is not bool:
            invalid("invalid canonical root error evidence")
        if root_status == "error" and not row["root_error_marked"]:
            invalid("canonical root error marker is missing")


def fold_scene_equality(params, filters):
    """Use the indexed set of all nonempty observation scenes for one exact value."""
    field = "resource.attributes.ant.agent.scene"
    scene = None
    if params.get("scene"):
        filters = [*filters, {"field": field, "op": "=", "value": params.pop("scene")}]
    remaining = []
    for item in filters:
        value = item.get("value")
        # Older projections stringify structured scene values using str(),
        # while the canonical predicate uses JSON. Neither spelling is proof.
        if (item.get("field") == field
                and item.get("op", item.get("operator", "=")) in ("=", "eq")
                and isinstance(value, str) and value and not value.startswith(("[", "{"))
                and (not scene or scene == value)):
            scene = value
        else:
            # Distinct equalities can be satisfied by different child spans.
            remaining.append(item)
    if scene:
        params["scene"] = scene
    return remaining


def _prepared_params(query):
    params = normalized_agent_params(query.query_params)
    validate_params(params)
    if (params.get("purpose") == "diagnosis_input" or params.get("entry_only")
            or requests_input_evidence(params)):
        return None
    if params.get("trace_id") and params.get("traceId") and params["trace_id"] != params["traceId"]:
        # Canonical aliases are independent AND predicates; the wire can carry
        # only one trace_id, so retain the complete-window conjunction.
        return None
    fields = _decode(params.get("fields"))
    if isinstance(fields, str):
        fields = [item.strip() for item in fields.split(",")]
    if fields is not None and (not isinstance(fields, list) or any(not isinstance(field, str) or field not in FIELDS for field in fields)):
        return None
    order = params.get("orderBy", params.get("order_by", "start_time_unix_nano.desc"))
    if not isinstance(order, str):
        raise TraceQueryServiceError("orderBy must be a string", 3027)
    if order.removeprefix("-").removesuffix(".desc").removesuffix(".asc") not in FIELDS:
        return None
    filters = _decode(params.get("filters") or [])
    if isinstance(filters, dict):
        filters = [filters] if "field" in filters else [{"field": key, "op": "=", "value": value} for key, value in filters.items()]
    if not isinstance(filters, list) or any(not isinstance(item, dict) for item in filters):
        raise TraceQueryServiceError("filters must be an array of objects", 3027)
    filters = fold_scene_equality(params, filters)
    # Other any-observation predicates require the complete source.
    if any(not isinstance(item.get("field"), str)
           or item["field"] not in TRACE_FIELDS and item["field"] != MODEL_FIELD for item in filters):
        return None
    validator = NativeTraceWindow([], project_id=str(query.space.uuid))
    validator.list(params)
    normalized = []
    aliases = {"eq": "=", "neq": "!=", "IN": "in", "NOT_IN": "not_in", "like": "LIKE",
               "is_null": "IS_NULL", "is_not_null": "IS_NOT_NULL"}
    for item in filters:
        field = item["field"]
        op = item.get("op", item.get("operator", "="))
        op = aliases.get(op, op)
        value = item.get("value")
        # Storage coalesces a missing name to "". Only nonempty string
        # equality and inequality are supported without losing that distinction.
        # Page validation cannot recover rows excluded before pagination.
        if field == "name" and (op not in {"=", "!="} or not isinstance(value, str) or not value):
            return None
        if op in {"in", "not_in"}:
            value = [validator._value(field, item) for item in value]
        elif op not in {"IS_NULL", "IS_NOT_NULL"}:
            value = validator._value(field, value)
        if FIELDS.get(field) in {"integer", "nanoseconds"} and op not in {"IS_NULL", "IS_NOT_NULL"}:
            values = value if isinstance(value, list) else [value]
            if any(v is not None and not -(2**63) <= v < 2**63 for v in values):
                return None
        normalized.append({"field": field, "op": op, "value": value})
    for key in ("keyword", "input_keyword", "trace_id", "traceId", "session_id", "sessionId", "env", "scene", "username"):
        if not params.get(key):
            params.pop(key, None)
    for key in ("keyword", "input_keyword"):
        if params.get(key):
            params[key] = str(params[key]).lower()
    params.update(page=int(params.get("page", 1)), limit=int(params.get("limit", 50)), filters=normalized)
    return params


def query_read_model(provider, query, *, bounded_summary=False):
    started = time.perf_counter()
    params = _prepared_params(query)
    if params is None or not query.agent_uuid:
        return None, {"state": "fallback", "reason": "unsupported_query"}
    from .snapshot_window import metrics_need_content
    if bounded_summary and metrics_need_content(params):
        return None, {'state': 'fallback', 'reason': 'content_predicate_preparation'}
    params = provider._freeze_window_params(TraceListQuery(query.space, query.user, params))
    frozen = TraceListQuery(query.space, query.user, params)
    client, config = provider._context(frozen)
    # A public SDK username is a business predicate, never a physical auth subject.
    scope_params = {key: value for key, value in params.items() if key != "username"}
    models = [item for item in params.get('filters', ()) if item['field'] == MODEL_FIELD]
    if models:
        if (not bounded_summary or len(models) != 1 or models[0]['op'] != '='
                or not isinstance(models[0]['value'], str) or not models[0]['value']
                or len(models[0]['value'].encode('utf-8')) > 255):
            return None, {"state": "fallback", "reason": "unsupported_model_predicate"}
        scope_params["filters"] = [item for item in params["filters"] if item["field"] != MODEL_FIELD]
    wire = provider._params(TraceListQuery(query.space, query.user, scope_params), config, agent_filter=False)
    if params.get("username"):
        wire["username"] = params["username"]
    wire.pop("fields", None)
    order = wire.get("orderBy", "")
    order_field = order.removeprefix("-").removesuffix(".desc").removesuffix(".asc")
    # NativeTraceWindow gives a leading minus precedence over a suffix.
    # Normalize before SQL pagination, including pages with only one result.
    if order.startswith("-") or order_field in TOTAL_TOKEN_FIELDS:
        direction = "desc" if order.startswith("-") or order.endswith(".desc") else "asc"
        wire["orderBy"] = f"{order_field}.{direction}"
    if order_field in TOTAL_TOKEN_FIELDS:
        wire["token_nulls_last"] = "true"
    fields = _decode(params.get('fields'))
    if isinstance(fields, str):
        fields = [field.strip() for field in fields.split(',')]
    content_fields = {'attributes.gen_ai.input.messages', 'attributes.gen_ai.output.messages',
                      'attributes.gen_ai.tool.call.arguments', 'attributes.gen_ai.tool.call.result'}
    if bounded_summary or (isinstance(fields, list) and fields and not content_fields.intersection(fields)
            and not metrics_need_content(params)):
        wire['metadata_only'] = 'true'
    content = parse_content_filter(params)
    if content.active or models:
        from .list_preparation import MAX_PREPARATION_RANGE_MS
        from .performance_capabilities import performance_capabilities
        from .topic_index import visible_topic_filter
        if not bounded_summary or wire['to'] - wire['from'] > MAX_PREPARATION_RANGE_MS:
            return None, {"state": "fallback", "reason": "unsupported_query"}
        capabilities = performance_capabilities(client)
        if content.active:
            predicate = visible_topic_filter(content, query.allow_sensitive_media)
            if not predicate or capabilities.get('trace_topics_v1') is not True:
                return None, {"state": "fallback", "reason": "content_index_unavailable"}
            wire['topic_filter_v1'] = predicate
        if models:
            if capabilities.get('trace_models_v1') is not True:
                return None, {"state": "fallback", "reason": "model_index_unavailable"}
            wire['model_filter_v1'] = models[0]['value']
    wire["agent_uuid"] = query.agent_uuid
    wire["projection_context"] = projection_context(get_space_model_prices(query.space))
    try:
        payload = client.get(PATH + "/page", params=wire)
    except TraceQueryServiceError as exc:
        if exc.code == 3019:
            return None, {"state": "fallback", "reason": "capability_unavailable"}
        raise
    if payload.get("supported") is False:
        if not isinstance(payload.get("reason"), str) or not payload["reason"]:
            invalid("unsupported response needs reason")
        return None, {"state": "fallback", "reason": payload["reason"]}
    result = validate_page(payload, query, params, wire)
    if bounded_summary:
        from .list_preparation import ROW_BYTES, storage_json_size
        if any(storage_json_size(row) > ROW_BYTES for row in result['data']):
            raise TraceQueryServiceError('Trace summary exceeds row capacity', 3036)
    return result, {"state": "ready", "elapsedMs": round((time.perf_counter() - started) * 1000, 3)}


def validate_page(payload, query, params, wire):
    meta, rows, facets = payload.get("meta"), payload.get("data"), payload.get("facets")
    if (payload.get("supported") is not True or not isinstance(meta, dict)
            or meta.get("contract") != CONTRACT or meta.get("complete") is not True
            or meta.get("environmentSemantics") != ENVIRONMENT_SEMANTICS
            or meta.get("userIdentitySemantics") != USER_IDENTITY_SEMANTICS):
        invalid("missing complete canonical contract")
    if wire.get("token_nulls_last") == "true" and meta.get("tokenNullsLast") is not True:
        invalid("missing canonical Token order")
    for key in ("from", "to", "space_id", "agent_product", "user", "agent_uuid", "projection_context"):
        expected = wire.get(key)
        if key in {"from", "to"}:
            if type(meta.get(key)) is not int or meta[key] != expected:
                invalid(key + " differs from frozen window")
        elif (meta.get(key) or "") != (expected or ""):
            invalid(key + " differs from authorized scope")
    for key in ("page", "limit", "totalItems", "totalPages"):
        if type(meta.get(key)) is not int:
            invalid(key + " is not an integer")
    page, limit, total = meta["page"], meta["limit"], meta["totalItems"]
    if (page != params["page"] or limit != params["limit"] or total < 0
            or meta["totalPages"] != math.ceil(total / limit)):
        invalid("inconsistent pagination")
    if "windowTotalItems" in meta and (type(meta["windowTotalItems"]) is not int or meta["windowTotalItems"] < total):
        invalid("invalid unfiltered window count")
    expected_rows = max(0, min(limit, total - (page - 1) * limit))
    if not isinstance(rows, list) or len(rows) != expected_rows:
        invalid("incomplete page")
    if "topic_filter_v1" in wire:
        if meta.get("topicFilterV1") != wire["topic_filter_v1"] or "windowTotalItems" not in meta:
            invalid("missing or different content predicate")
        meta = {k: v for k, v in meta.items() if k != "topicFilterV1"}
    if "model_filter_v1" in wire:
        if meta.get("modelFilterV1") != wire["model_filter_v1"] or "windowTotalItems" not in meta:
            invalid("missing or different model predicate")
        meta = {k: v for k, v in meta.items() if k != "modelFilterV1"}
    if "matchedContentSources" in meta:
        invalid("unexpected unverified source metadata")
    seen = set()
    for row in rows:
        if not isinstance(row, dict):
            invalid("row is not an object")
        _validate_summary(row, include_content=wire.get('metadata_only') != 'true')
        identifier = row.get("trace_id")
        if not isinstance(identifier, str) or not identifier or identifier in seen:
            invalid("duplicate/missing Trace ID")
        seen.add(identifier)
        if (row.get("resource.attributes.aivision.agent.id") != query.agent_uuid
                or row.get("resource.attributes.aivision.space.id") != str(query.space.uuid)):
            invalid("row scope mismatch")
        if type(row.get("sourceRevision")) is not int or row["sourceRevision"] < 1:
            invalid("source revision missing")
        if type(row.get("span_count")) is not int or row["span_count"] < 1 or type(row.get("status_code")) is not int or row.get("status_code") not in (0, 1, 2):
            invalid("invalid summary count or status")
        for name in ("_traceTags", "_sceneValues"):
            if not isinstance(row.get(name), list) or not all(isinstance(v, str) for v in row[name]):
                invalid("canonical dimension evidence missing")
        if not valid_preview(row.get("ioPreview"), row.get("rootObservationId")):
            invalid("invalid IO preview")
    if not isinstance(facets, dict) or set(facets) != {"env", "scene", "username", "tags"}:
        invalid("missing canonical facets")
    for values in facets.values():
        if not isinstance(values, list):
            invalid("facets must be arrays")
        found = set()
        for item in values:
            if (not isinstance(item, dict) or not isinstance(item.get("value"), str) or item["value"] in found
                    or type(item.get("count")) is not int or not 0 < item["count"] <= total):
                invalid("invalid facet count")
            found.add(item["value"])
    include_previews = True
    window = NativeTraceWindow.from_summary_rows(rows, include_previews=include_previews)
    if "model_filter_v1" in wire:
        from .topic_index import valid_models
        for values, row in zip(window.observation_values, rows, strict=True):
            models = row.get("_observationModelsV1")
            if not models or not valid_models(models):
                invalid("missing or invalid observation models")
            values[MODEL_FIELD] = models
    # Only the selected page carries source locators. Apply the ordinary
    # predicates locally and validate the locator proof separately below.
    local = {key: value for key, value in params.items() if key not in CONTENT_PARAMS}
    local.update(page=1, limit=200)
    try:
        checked = window.list({**local, "fields": ["trace_id"]})
        if [item["trace_id"] for item in checked["data"]] != [item["trace_id"] for item in rows]:
            invalid("row predicate/order differs from canonical semantics")
        result = window.list(local)
    except (TypeError, ValueError, KeyError, TraceQueryServiceError) as exc:
        invalid(str(exc))
    if "topic_filter_v1" in wire and rows:
        from .list_preparation import _content_sources
        sources = {}
        content = parse_content_filter(params)
        for row, public in zip(rows, result["data"], strict=True):
            topics, matches = _content_sources(row, content, query.allow_sensitive_media)
            public["matchedContentTypes"] = topics
            sources[row["trace_id"]] = matches
        result["meta"]["matchedContentSources"] = sources
    result["meta"].update(meta)
    result["meta"].update(queryMode="read_model", queryContract=CONTRACT,
                          environmentFacetsComplete=True, userIdentityFacetsComplete=True,
                          agent_product=query.agent_product, agent_uuid=query.agent_uuid,
                          filters=query.get_param("filters", []), timeBoundary="fromInclusiveToExclusive")
    if not include_previews:
        result["meta"].pop("ioPreviewComplete", None)
    result["facets"] = {key: sorted(value, key=lambda item: item["value"]) for key, value in facets.items()}
    return result


def facet_result(page):
    """Keep the independent facet endpoint's existing window-count semantics."""
    if "windowTotalItems" not in page["meta"]:
        return None
    meta = {**page["meta"], "totalItems": page["meta"]["windowTotalItems"], "supported": True}
    for key in ("page", "limit", "totalPages", "ioPreviewComplete", "matchedContentSources"):
        meta.pop(key, None)
    return {"data": page["facets"], "meta": meta}


def comparable_result(value):
    """Only strip documented transport additions; keep all canonical row values."""
    result = deepcopy(value)
    for row in result.get("data", []):
        for key in ("sourceRevision",):
            row.pop(key, None)
    result["meta"] = {key: result.get("meta", {}).get(key) for key in ("page", "limit", "totalItems", "totalPages", "complete", "from", "to", "agent_uuid", "agent_product")}
    return result
