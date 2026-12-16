"""Canonical verification expectation & per-span digest builder.

Shared by both the write-side adapter (#309) and the readback verifier (#311)
so both sides execute the exact same canonicalization over
`project_native_trace` (`apps.core.trace_query.semantics.observations`).
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
from decimal import Decimal
from typing import Any, Mapping

from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)

from apps.core.trace_query.semantics.observations import (
    io_attribute,
    project_native_trace,
    timestamp_ns,
)
from apps.core.trace_query.semantics.sdk_metadata import langfuse_metadata_is_json
from apps.core.trace_query.semantics.usage import FIELDS as USAGE_FIELDS

from .contracts import (
    KnownUsage,
    UsageCoverage,
    VerificationExpectation,
    VerificationLimitExceededError,
)

DEFAULT_MAX_EXPECTATION_SPANS = 2000
DEFAULT_MAX_EXPECTATION_BYTES = 512 * 1024

_IMPORT_BOOL_KEYS = frozenset(
    {
        "aivision.import.end_time_missing",
        "aivision.import.end_time_clamped",
        "aivision.import.span_name_truncated",
        "langfuse.internal.as_root",
    }
)
_IMPORT_INT_KEYS = frozenset({"aivision.import.mapping_version"})


def _decode_any_value(any_value: Any) -> Any:
    kind = any_value.WhichOneof("value")
    if kind is None:
        return None
    if kind in {"string_value", "bool_value", "int_value", "double_value"}:
        return getattr(any_value, kind)
    if kind == "bytes_value":
        return base64.b64encode(any_value.bytes_value).decode("ascii")
    if kind == "array_value":
        return [_decode_any_value(item) for item in any_value.array_value.values]
    if kind == "kvlist_value":
        return {
            kv.key: _decode_any_value(kv.value)
            for kv in any_value.kvlist_value.values
        }
    return None


def _decode_attributes(kv_list: Any) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for item in kv_list:
        result[item.key] = _decode_any_value(item.value)
    return result


def otlp_bytes_to_trace_detail(normalized_otlp_bytes: bytes) -> dict[str, Any]:
    """Decode a single-trace OTLP `ExportTraceServiceRequest` into a native detail dict."""
    if not normalized_otlp_bytes:
        raise ValueError("OTLP payload is empty")
    request = ExportTraceServiceRequest()
    request.ParseFromString(normalized_otlp_bytes)

    spans: list[dict[str, Any]] = []
    trace_ids: set[str] = set()

    for resource_spans in request.resource_spans:
        resource_attrs = _decode_attributes(resource_spans.resource.attributes)
        for scope_spans in resource_spans.scope_spans:
            for span in scope_spans.spans:
                trace_id_hex = span.trace_id.hex()
                span_id_hex = span.span_id.hex()
                if not trace_id_hex or not span_id_hex:
                    raise ValueError("OTLP span is missing trace_id or span_id")
                trace_ids.add(trace_id_hex)
                parent_hex = (
                    span.parent_span_id.hex()
                    if span.parent_span_id and any(span.parent_span_id)
                    else None
                )
                status_code = int(span.status.code)
                status_message = span.status.message or ""
                spans.append(
                    {
                        "trace_id": trace_id_hex,
                        "span_id": span_id_hex,
                        "parent_span_id": parent_hex,
                        "name": span.name,
                        "start_time_unix_nano": int(span.start_time_unix_nano),
                        "end_time_unix_nano": int(span.end_time_unix_nano),
                        "status": {
                            "code": status_code,
                            "message": status_message,
                        },
                        "status_code": status_code,
                        "status_message": status_message,
                        "attributes": _decode_attributes(span.attributes),
                        "resource_attributes": dict(resource_attrs),
                        "events": [
                            {
                                "name": event.name,
                                "time_unix_nano": int(event.time_unix_nano),
                                "attributes": _decode_attributes(event.attributes),
                            }
                            for event in span.events
                        ],
                        "links": [
                            {
                                "trace_id": link.trace_id.hex(),
                                "span_id": link.span_id.hex(),
                                "attributes": _decode_attributes(link.attributes),
                            }
                            for link in span.links
                        ],
                    }
                )

    if not spans:
        raise ValueError("OTLP payload contains no spans")
    if len(trace_ids) != 1:
        raise ValueError(
            f"Expected single-trace OTLP payload, found {len(trace_ids)} distinct trace IDs"
        )
    return {
        "traceId": next(iter(trace_ids)),
        "spans": spans,
    }


def _reject_json_constant(token: str) -> Any:
    raise ValueError(f"Non-standard JSON constant: {token!r}")


def _strict_object_pairs_hook(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """Reject JSON objects with duplicate keys so ambiguous JSON stays preserved as raw text."""
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"Duplicate JSON object key: {key!r}")
        result[key] = value
    return result


def _loads_strict_json(raw: str) -> Any:
    """Parse RFC-8259 JSON strictly, preserving decimal precision and rejecting NaN/Infinity/duplicate keys."""
    return json.loads(
        raw,
        parse_float=Decimal,
        parse_constant=_reject_json_constant,
        object_pairs_hook=_strict_object_pairs_hook,
    )


def _canonical_decimal_string(value: Decimal) -> str:
    """Return a lossless, context-independent canonical string for a finite Decimal."""
    if not value.is_finite():
        raise ValueError(f"Non-finite Decimal cannot be canonicalized: {value!r}")
    sign, digits, exponent = value.as_tuple()
    assert isinstance(exponent, int)
    digit_list = list(digits)
    while len(digit_list) > 1 and digit_list[0] == 0:
        digit_list.pop(0)
    if len(digit_list) == 1 and digit_list[0] == 0:
        return "0"
    while len(digit_list) > 1 and digit_list[-1] == 0:
        digit_list.pop()
        exponent += 1
    mantissa = "".join(str(d) for d in digit_list)
    prefix = "-" if sign else ""
    return f"{prefix}{mantissa}e{exponent}"


def _canonicalize_typed_value(value: Any) -> Any:
    """Convert any Python/JSON value into a lossless, collision-free type-tagged AST."""
    if value is None:
        return ["null"]
    if isinstance(value, bool):
        return ["bool", value]
    if isinstance(value, int):
        return ["int", str(value)]
    if isinstance(value, Decimal):
        return ["float", _canonical_decimal_string(value)]
    if isinstance(value, float):
        if math.isnan(value):
            return ["nonfinite_float", "NaN"]
        if math.isinf(value):
            return ["nonfinite_float", "Infinity" if value > 0 else "-Infinity"]
        return ["float", _canonical_decimal_string(Decimal(str(value)))]
    if isinstance(value, str):
        return ["str", value]
    if isinstance(value, (list, tuple)):
        return ["list", [_canonicalize_typed_value(item) for item in value]]
    if isinstance(value, Mapping):
        return [
            "dict",
            [
                [str(k), _canonicalize_typed_value(v)]
                for k, v in sorted(value.items(), key=lambda kv: str(kv[0]))
            ],
        ]
    return ["other", str(value)]


def _canonical_json_or_raw(value: Any, *, decode: bool = True) -> Any:
    """Canonicalize a JSON-encoded string or raw value without type or sentinel collisions."""
    if decode and isinstance(value, str):
        try:
            parsed = _loads_strict_json(value)
        except (TypeError, ValueError):
            return ["raw_str", value]
        return ["json", _canonicalize_typed_value(parsed)]
    return ["value", _canonicalize_typed_value(value)]


def _normalize_optional_session_id(value: Any) -> str | None:
    """Normalize empty-string ClickHouse/SigNoz session columns to None."""
    if value is None:
        return None
    text = str(value)
    return text if text != "" else None


def _canonical_io_field(
    attrs: Mapping[str, Any], attr_key: str | None
) -> dict[str, Any]:
    """Canonicalize an I/O or structured attribute preserving presence, precision, and typing."""
    if attr_key is None or attr_key not in attrs or attrs[attr_key] is None:
        return {"present": False}
    raw = attrs[attr_key]
    if isinstance(raw, str):
        try:
            parsed = _loads_strict_json(raw)
        except (TypeError, ValueError):
            return {"present": True, "kind": "string", "value": raw}
        return {
            "present": True,
            "kind": "json",
            "value": _canonicalize_typed_value(parsed),
        }
    return {"present": True, "kind": "value", "value": _canonicalize_typed_value(raw)}


def _canonical_metadata_field(
    attrs: Mapping[str, Any], prefix: str
) -> dict[str, Any]:
    """Canonicalize metadata with lossless, collision-free typed values preserving non-dict values."""
    decode = langfuse_metadata_is_json(attrs) is not False
    dotted = {
        key[len(prefix) + 1 :]: _canonical_json_or_raw(value, decode=decode)
        for key, value in attrs.items()
        if key.startswith(prefix + ".")
    }
    has_base = prefix in attrs and attrs[prefix] is not None
    if not has_base and not dotted:
        return {"present": False}
    if not has_base:
        return {"present": True, "kind": "mapping", "value": dotted}

    raw_base = attrs[prefix]
    if decode and isinstance(raw_base, str):
        try:
            parsed_base = _loads_strict_json(raw_base)
        except (TypeError, ValueError):
            canonical_base = ["raw_str", raw_base]
            if dotted:
                return {"present": True, "value": canonical_base, "entries": dotted}
            return {"present": True, "value": canonical_base}
        if isinstance(parsed_base, Mapping):
            merged = {
                str(k): ["json", _canonicalize_typed_value(v)]
                for k, v in parsed_base.items()
            }
            merged.update(dotted)
            return {"present": True, "kind": "mapping", "value": merged}
        canonical_base = ["json", _canonicalize_typed_value(parsed_base)]
        if dotted:
            return {"present": True, "value": canonical_base, "entries": dotted}
        return {"present": True, "value": canonical_base}

    if isinstance(raw_base, Mapping):
        merged = {
            str(k): ["value", _canonicalize_typed_value(v)]
            for k, v in raw_base.items()
        }
        merged.update(dotted)
        return {"present": True, "kind": "mapping", "value": merged}
    canonical_base = ["value", _canonicalize_typed_value(raw_base)]
    if dotted:
        return {"present": True, "value": canonical_base, "entries": dotted}
    return {"present": True, "value": canonical_base}


def _normalize_otel_status(status: Any) -> dict[str, Any]:
    if not isinstance(status, Mapping):
        status = {"code": status} if status is not None else {}
    raw_code = status.get("code", 0)
    code_str = str(raw_code).strip().upper() if raw_code is not None else "0"
    if code_str in {"2", "ERROR", "STATUS_CODE_ERROR"}:
        code = 2
    elif code_str in {"1", "OK", "STATUS_CODE_OK"}:
        code = 1
    else:
        code = 0
    raw_message = status.get("message")
    message = str(raw_message) if raw_message not in (None, "") else ""
    return {"code": code, "message": message}


def _normalize_provenance_value(key: str, value: Any) -> Any:
    if key in _IMPORT_BOOL_KEYS:
        if isinstance(value, bool):
            return value
        if isinstance(value, str):
            lowered = value.strip().lower()
            if lowered in {"true", "1"}:
                return True
            if lowered in {"false", "0"}:
                return False
    if key in _IMPORT_INT_KEYS:
        if isinstance(value, int) and not isinstance(value, bool):
            return value
        if isinstance(value, str):
            try:
                return int(value.strip())
            except ValueError:
                return value
    return value


def _extract_reported_cost(usage: Mapping[str, Any]) -> dict[str, Any] | None:
    """Extract only explicit reported cost, strictly excluding computed prices."""
    cost = usage.get("cost")
    if not isinstance(cost, Mapping):
        return None
    if cost.get("source") == "reported":
        payload: dict[str, Any] = {
            "input": cost.get("input"),
            "output": cost.get("output"),
            "total": cost.get("total"),
            "currency": cost.get("currency"),
        }
        if isinstance(cost.get("details"), Mapping):
            payload["details"] = dict(cost["details"])
        return payload
    reported = cost.get("reportedCost")
    if isinstance(reported, Mapping):
        payload = {
            "input": reported.get("input"),
            "output": reported.get("output"),
            "total": reported.get("total"),
            "currency": reported.get("currency"),
        }
        if isinstance(reported.get("details"), Mapping):
            payload["details"] = dict(reported["details"])
        return payload
    return None


def _extract_provenance(
    attrs: Mapping[str, Any], resource_attrs: Mapping[str, Any]
) -> dict[str, Any]:
    """Keep import provenance attributes; exclude collector & ingest metadata."""
    provenance: dict[str, Any] = {}
    for source_map in (resource_attrs, attrs):
        for key, value in source_map.items():
            if key in {
                "langfuse.trace.id",
                "langfuse.observation.id",
                "langfuse.internal.as_root",
            } or key.startswith("aivision.import."):
                provenance[key] = _normalize_provenance_value(key, value)
    return provenance


def _sanitize_json_value(value: Any) -> Any:
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        if math.isnan(value):
            return {"$aivision_nonfinite_float": "NaN"}
        if math.isinf(value):
            return {"$aivision_nonfinite_float": "Infinity" if value > 0 else "-Infinity"}
        return value
    if isinstance(value, Decimal):
        return {"$aivision_decimal": _canonical_decimal_string(value)}
    if isinstance(value, Mapping):
        return {str(k): _sanitize_json_value(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_sanitize_json_value(item) for item in value]
    return str(value)


def canonical_json_bytes(value: Any) -> bytes:
    """Encode a canonical object to deterministic UTF-8 JSON bytes."""
    return json.dumps(
        _sanitize_json_value(value),
        sort_keys=True,
        ensure_ascii=False,
        separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")


def canonicalize_projected_observation(obs: Mapping[str, Any]) -> dict[str, Any]:
    """Produce the canonical per-span dict hashed by both write-side and readback."""
    attrs = obs.get("attributes") if isinstance(obs.get("attributes"), Mapping) else {}
    resource_attrs = (
        obs.get("resourceAttributes")
        if isinstance(obs.get("resourceAttributes"), Mapping)
        else {}
    )
    usage = obs.get("usage") if isinstance(obs.get("usage"), Mapping) else {}

    canonical: dict[str, Any] = {
        "id": obs.get("id"),
        "traceId": obs.get("traceId"),
        "parentObservationId": obs.get("parentObservationId"),
        "type": obs.get("type"),
        "name": obs.get("name"),
        "startTime": timestamp_ns(obs.get("startTime")),
        "endTime": timestamp_ns(obs.get("endTime")),
        "completionStartTime": timestamp_ns(obs.get("completionStartTime")),
        "model": obs.get("model"),
        "provider": obs.get("provider"),
        "billingMode": attrs.get("aivision.billing.mode"),
        "modelParameters": _canonical_io_field(
            attrs, "langfuse.observation.model.parameters"
        ),
        "input": _canonical_io_field(attrs, io_attribute(attrs, "input")),
        "output": _canonical_io_field(attrs, io_attribute(attrs, "output")),
        "metadata": _canonical_metadata_field(attrs, "langfuse.observation.metadata"),
        "traceMetadata": _canonical_metadata_field(attrs, "langfuse.trace.metadata"),
        "version": obs.get("version"),
        "level": obs.get("level"),
        "statusMessage": obs.get("statusMessage"),
        "otelStatus": _normalize_otel_status(obs.get("otelStatus")),
        "environment": obs.get("environment"),
        "sessionId": _normalize_optional_session_id(obs.get("sessionId")),
        "userId": obs.get("userId"),
        "tags": list(obs.get("tags") or []),
        "release": obs.get("release"),
        "promptName": obs.get("promptName"),
        "promptVersion": obs.get("promptVersion"),
        "usageDetails": _canonical_io_field(
            attrs, "langfuse.observation.usage_details"
        ),
        "reportedUsage": {field: usage.get(field) for field in USAGE_FIELDS},
        "costDetails": _canonical_io_field(
            attrs, "langfuse.observation.cost_details"
        ),
        "reportedCost": _canonicalize_typed_value(_extract_reported_cost(usage)),
        "provenance": _extract_provenance(attrs, resource_attrs),
        "traceInput": _canonical_io_field(attrs, "langfuse.trace.input"),
        "traceOutput": _canonical_io_field(attrs, "langfuse.trace.output"),
    }

    if "langfuse.trace.name" in attrs:
        canonical["traceName"] = attrs["langfuse.trace.name"]

    return canonical


def canonical_span_digest(obs: Mapping[str, Any]) -> str:
    """Compute the SHA-256 hex digest of a canonicalized projected observation."""
    return hashlib.sha256(
        canonical_json_bytes(canonicalize_projected_observation(obs))
    ).hexdigest()


def build_verification_expectation_from_detail(
    detail: Mapping[str, Any],
    *,
    project_id: str,
    max_bytes: int = DEFAULT_MAX_EXPECTATION_BYTES,
    max_spans: int = DEFAULT_MAX_EXPECTATION_SPANS,
) -> VerificationExpectation:
    """Build a frozen `VerificationExpectation` from a native detail dict.

    Always projects with `prices=[]` so computed model prices from
    `AIVISION_MODEL_PRICES` never enter the expectation or span digests.
    """
    raw_spans = detail.get("spans") or []
    seen_raw_ids: set[str] = set()
    for raw_span in raw_spans:
        if not isinstance(raw_span, Mapping):
            continue
        raw_sid = (
            raw_span.get("span_id")
            or raw_span.get("spanId")
            or raw_span.get("id")
        )
        if raw_sid is not None:
            sid_str = str(raw_sid)
            if sid_str in seen_raw_ids:
                raise ValueError(f"Duplicate span_id {sid_str!r} in trace detail")
            seen_raw_ids.add(sid_str)

    projected = project_native_trace(detail, project_id=project_id, prices=[])
    observations = projected["observations"]

    if len(observations) > max_spans:
        raise VerificationLimitExceededError(
            f"Trace has {len(observations)} spans, exceeding verification limit of {max_spans}",
            details={"span_count": len(observations), "max_spans": max_spans},
        )

    span_digests: dict[str, str] = {}
    start_times: list[int] = []
    bound_times: list[int] = []

    for obs in observations:
        span_id = str(obs["id"])
        span_digests[span_id] = canonical_span_digest(obs)
        start_ns = timestamp_ns(obs["startTime"])
        if start_ns is None:
            raise ValueError(f"Span {span_id!r} has invalid startTime")
        start_times.append(start_ns)
        bound_times.append(start_ns)
        end_ns = timestamp_ns(obs.get("endTime"))
        if end_ns is not None:
            bound_times.append(end_ns)

    expected_span_ids = tuple(sorted(span_digests.keys()))
    sorted_digests = {sid: span_digests[sid] for sid in expected_span_ids}
    expected_start_ns = min(start_times)
    expected_end_ns = max(bound_times)
    mapped_trace_id = str(projected["id"])
    root_span_id = str(projected["rootObservationId"])
    root_selection_reason = str(projected["rootSelectionReason"])
    mapped_session_id = _normalize_optional_session_id(projected.get("sessionId"))

    usage = projected.get("usage") or {}
    coverage = projected.get("coverage") or {}
    known_usage = KnownUsage(
        input=usage.get("input"),
        output=usage.get("output"),
        total=usage.get("total"),
        cacheReadInput=usage.get("cacheReadInput"),
        cacheWriteInput=usage.get("cacheWriteInput"),
        reasoning=usage.get("reasoning"),
    )
    usage_cov = UsageCoverage(
        billable_calls=int(coverage.get("billableCalls", 0)),
        known_calls=int(coverage.get("knownUsageCalls", 0)),
        unknown_reason=usage.get("unknownReason"),
    )

    payload_digest = hashlib.sha256(
        canonical_json_bytes(
            {
                "expected_end_ns": expected_end_ns,
                "expected_start_ns": expected_start_ns,
                "mapped_session_id": mapped_session_id,
                "mapped_trace_id": mapped_trace_id,
                "root_selection_reason": root_selection_reason,
                "root_span_id": root_span_id,
                "span_digests": [[sid, sorted_digests[sid]] for sid in expected_span_ids],
            }
        )
    ).hexdigest()

    expectation = VerificationExpectation(
        mapped_trace_id=mapped_trace_id,
        expected_span_ids=expected_span_ids,
        span_digests=sorted_digests,
        expected_start_ns=expected_start_ns,
        expected_end_ns=expected_end_ns,
        root_span_id=root_span_id,
        root_selection_reason=root_selection_reason,
        mapped_session_id=mapped_session_id,
        known_usage=known_usage,
        usage_coverage=usage_cov,
        payload_digest=payload_digest,
    )

    serialized_size = len(canonical_json_bytes(expectation.to_dict()))
    if serialized_size > max_bytes:
        raise VerificationLimitExceededError(
            f"Serialized verification expectation ({serialized_size} bytes) exceeds "
            f"budget of {max_bytes} bytes",
            details={"serialized_bytes": serialized_size, "max_bytes": max_bytes},
        )
    return expectation


def build_verification_expectation_from_otlp(
    normalized_otlp_bytes: bytes,
    *,
    project_id: str,
    max_bytes: int = DEFAULT_MAX_EXPECTATION_BYTES,
    max_spans: int = DEFAULT_MAX_EXPECTATION_SPANS,
) -> VerificationExpectation:
    """Build a frozen `VerificationExpectation` from normalized OTLP bytes."""
    detail = otlp_bytes_to_trace_detail(normalized_otlp_bytes)
    return build_verification_expectation_from_detail(
        detail,
        project_id=project_id,
        max_bytes=max_bytes,
        max_spans=max_spans,
    )
