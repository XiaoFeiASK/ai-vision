"""Shared contracts for historical telemetry import adapters and verification.

All types here are source-agnostic so the core job engine, outbound guard,
ID mapper, and readback verifier can operate without source-specific branches.
"""

from __future__ import annotations

import json
import random
import time
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Callable, Mapping, Protocol, Sequence, runtime_checkable

from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)

SOURCE_UNREACHABLE = "source_unreachable"
SOURCE_ADDRESS_BLOCKED = "source_address_blocked"
SOURCE_INVALID_CREDENTIALS = "source_invalid_credentials"
SOURCE_CREDENTIALS_INVALID = "source_credentials_invalid"
SOURCE_API_GENERATION_UNSUPPORTED = "source_api_generation_unsupported"
SOURCE_TRANSPORT_UNAVAILABLE = "source_transport_unavailable"

SOURCE_CONNECTION_ERROR_CODES = frozenset(
    {
        SOURCE_UNREACHABLE,
        SOURCE_ADDRESS_BLOCKED,
        SOURCE_INVALID_CREDENTIALS,
        SOURCE_CREDENTIALS_INVALID,
        SOURCE_API_GENERATION_UNSUPPORTED,
        SOURCE_TRANSPORT_UNAVAILABLE,
    }
)

SOURCE_COMPLETENESS_VALUES = frozenset(
    {
        "complete",
        "missing_parent",
        "trace_without_observations",
        "bounded_unverified",
        "missing_parent_outside_window",
        "possibly_truncated",
    }
)

DELIVERY_STATE_VALUES = frozenset(
    {
        "pending",
        "accepted_unverified",
        "verified",
        "already_present",
        "source_failed",
        "source_changed",
        "rejected",
        "partially_rejected",
        "delivery_uncertain",
        "span_too_large",
        "verification_limit_exceeded",
        "id_collision",
        "trace_without_observations",
        "absent_after_write",
        "verify_mismatch",
    }
)


class TelemetryImportError(Exception):
    """Base error carrying a stable machine-readable category code."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        details: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.details: dict[str, Any] = dict(details) if details else {}


class SourceConnectionError(TelemetryImportError):
    """Failure establishing or validating a read-only upstream source connection."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        details: Mapping[str, Any] | None = None,
    ) -> None:
        if code not in SOURCE_CONNECTION_ERROR_CODES:
            raise ValueError(f"Unknown SourceConnectionError code: {code!r}")
        super().__init__(code, message, details=details)


class SourceFetchError(TelemetryImportError):
    """Failure fetching discovery pages, trace metadata, or observations."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "source_failed",
        details: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__(code, message, details=details)


class IdCollisionError(TelemetryImportError):
    """Two distinct source identifiers hashed to the same mapped ID."""

    def __init__(
        self,
        message: str,
        *,
        details: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__("id_collision", message, details=details)


class VerificationLimitExceededError(TelemetryImportError):
    """Per-trace verification expectation exceeds configured span or byte budget."""

    def __init__(
        self,
        message: str,
        *,
        details: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__("verification_limit_exceeded", message, details=details)


class UnsupportedSourceTypeError(TelemetryImportError):
    """Requested telemetry import source_type is not registered."""

    def __init__(self, source_type: str) -> None:
        super().__init__(
            "unsupported_source_type",
            f"Unsupported telemetry import source_type: {source_type!r}",
            details={"source_type": source_type},
        )


@dataclass(frozen=True)
class SourceNamespace:
    """Stable namespace frozen at job creation for deterministic ID mapping."""

    source_type: str
    canonical_source_origin: str
    source_project_id: str
    target_agent_uuid: str

    def __post_init__(self) -> None:
        for attr in (
            "source_type",
            "canonical_source_origin",
            "source_project_id",
            "target_agent_uuid",
        ):
            value = getattr(self, attr)
            if not isinstance(value, str) or not value:
                raise ValueError(f"SourceNamespace.{attr} must be a non-empty string")

    def to_dict(self) -> dict[str, str]:
        return {
            "source_type": self.source_type,
            "canonical_source_origin": self.canonical_source_origin,
            "source_project_id": self.source_project_id,
            "target_agent_uuid": self.target_agent_uuid,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> SourceNamespace:
        return cls(
            source_type=str(data["source_type"]),
            canonical_source_origin=str(data["canonical_source_origin"]),
            source_project_id=str(data["source_project_id"]),
            target_agent_uuid=str(data["target_agent_uuid"]),
        )


@runtime_checkable
class SourceIdMapper(Protocol):
    """Deterministic namespaced mapper from source IDs to AI Vision native IDs."""

    @property
    def id_scheme(self) -> int: ...

    @property
    def namespace(self) -> SourceNamespace: ...

    def map_trace_id(self, source_trace_id: str) -> str: ...

    def map_span_id(self, source_trace_id: str, source_observation_id: str) -> str: ...

    def map_span_ids(
        self, source_trace_id: str, source_observation_ids: Sequence[str]
    ) -> dict[str, str]: ...

    def map_session_id(self, source_session_id: str | None) -> str | None: ...


@dataclass(frozen=True)
class SourceHttpResponse:
    """Bounded HTTP response returned by a guarded source HTTP client."""

    status_code: int
    headers: Mapping[str, str]
    body: bytes
    url: str
    rtt_ms: float

    def get_header(self, name: str, default: str | None = None) -> str | None:
        target = name.lower()
        for key, value in self.headers.items():
            if key.lower() == target:
                return value
        return default

    def json(self) -> Any:
        return json.loads(self.body.decode("utf-8"))


@runtime_checkable
class SourceHttpClient(Protocol):
    """Read-only, SSRF-guarded HTTP client exposed to source adapters."""

    @property
    def allowed_http_methods(self) -> frozenset[str]: ...

    def request(
        self,
        method: str,
        url: str,
        *,
        params: Mapping[str, Any] | None = None,
        headers: Mapping[str, str] | None = None,
        timeout: float | None = None,
        max_response_bytes: int | None = None,
    ) -> SourceHttpResponse: ...


@dataclass(frozen=True)
class SourceProjectInfo:
    """Upstream project returned by connection test."""

    id: str
    name: str

    def to_dict(self) -> dict[str, str]:
        return {"id": self.id, "name": self.name}


@dataclass(frozen=True)
class SourceConnectionInfo:
    """Stateless connection test output returned by an adapter."""

    canonical_origin: str
    projects: tuple[SourceProjectInfo, ...]
    api_generation: str
    scores_api_generation: str
    capabilities: Mapping[str, Any]
    rtt_ms: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "canonical_origin": self.canonical_origin,
            "projects": [project.to_dict() for project in self.projects],
            "api_generation": self.api_generation,
            "scores_api_generation": self.scores_api_generation,
            "capabilities": dict(self.capabilities),
            "rtt_ms": self.rtt_ms,
        }


@dataclass(frozen=True)
class WindowEstimate:
    """Advisory pre-flight window estimate from stratified multi-point sampling."""

    estimated_traces: int
    estimated_raw_bytes: int
    estimated_duration_seconds: float
    sample_slices: int
    sampled_traces: int
    media_references_detected: bool
    notices: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            "estimated_traces": self.estimated_traces,
            "estimated_raw_bytes": self.estimated_raw_bytes,
            "estimated_duration_seconds": self.estimated_duration_seconds,
            "sample_slices": self.sample_slices,
            "sampled_traces": self.sampled_traces,
            "media_references_detected": self.media_references_detected,
            "notices": list(self.notices),
        }


@dataclass(frozen=True)
class DiscoveryPage:
    """One paginated slice of discovered source trace IDs inside a stage."""

    source_trace_ids: tuple[str, ...]
    next_cursor: str | None
    skipped_records: tuple[Mapping[str, Any], ...] = ()
    trace_summaries: Mapping[str, Mapping[str, Any]] = field(default_factory=dict)


@dataclass(frozen=True)
class KnownUsage:
    """Aggregated known token usage preserving None (unknown) vs 0 (measured zero)."""

    input: int | None = None
    output: int | None = None
    total: int | None = None
    cacheReadInput: int | None = None
    cacheWriteInput: int | None = None
    reasoning: int | None = None

    def to_dict(self) -> dict[str, int | None]:
        return {
            "input": self.input,
            "output": self.output,
            "total": self.total,
            "cacheReadInput": self.cacheReadInput,
            "cacheWriteInput": self.cacheWriteInput,
            "reasoning": self.reasoning,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> KnownUsage:
        def _opt_int(key: str) -> int | None:
            value = data.get(key)
            if value is None:
                return None
            if isinstance(value, bool) or not isinstance(value, int):
                raise ValueError(f"KnownUsage.{key} must be int or None")
            return value

        return cls(
            input=_opt_int("input"),
            output=_opt_int("output"),
            total=_opt_int("total"),
            cacheReadInput=_opt_int("cacheReadInput"),
            cacheWriteInput=_opt_int("cacheWriteInput"),
            reasoning=_opt_int("reasoning"),
        )


@dataclass(frozen=True)
class UsageCoverage:
    """Coverage metadata distinguishing known calls from billable calls."""

    billable_calls: int = 0
    known_calls: int = 0
    unknown_reason: str | None = None

    def to_dict(self) -> dict[str, int | str | None]:
        return {
            "billable_calls": self.billable_calls,
            "known_calls": self.known_calls,
            "unknown_reason": self.unknown_reason,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> UsageCoverage:
        unknown_reason = data.get("unknown_reason")
        if unknown_reason is not None and not isinstance(unknown_reason, str):
            raise ValueError("UsageCoverage.unknown_reason must be str or None")
        return cls(
            billable_calls=int(data.get("billable_calls", 0)),
            known_calls=int(data.get("known_calls", 0)),
            unknown_reason=unknown_reason,
        )


@dataclass(frozen=True)
class VerificationExpectation:
    """Frozen, content-free expectation persisted before sending a Trace.

    Never stores raw prompts, outputs, or source credentials; stores only
    digests, identifiers, nanosecond bounds, root selection, and usage totals.
    """

    mapped_trace_id: str
    expected_span_ids: tuple[str, ...]
    span_digests: Mapping[str, str]
    expected_start_ns: int
    expected_end_ns: int
    root_span_id: str
    root_selection_reason: str
    mapped_session_id: str | None
    known_usage: KnownUsage
    usage_coverage: UsageCoverage
    payload_digest: str

    def __post_init__(self) -> None:
        if set(self.expected_span_ids) != set(self.span_digests.keys()):
            raise ValueError(
                "VerificationExpectation.expected_span_ids must exactly match span_digests keys"
            )
        if self.expected_start_ns > self.expected_end_ns:
            raise ValueError(
                "VerificationExpectation.expected_start_ns must be <= expected_end_ns"
            )

    def to_dict(self) -> dict[str, Any]:
        return {
            "mapped_trace_id": self.mapped_trace_id,
            "expected_span_ids": list(self.expected_span_ids),
            "span_digests": {
                span_id: self.span_digests[span_id]
                for span_id in self.expected_span_ids
            },
            "expected_start_ns": self.expected_start_ns,
            "expected_end_ns": self.expected_end_ns,
            "root_span_id": self.root_span_id,
            "root_selection_reason": self.root_selection_reason,
            "mapped_session_id": self.mapped_session_id,
            "known_usage": self.known_usage.to_dict(),
            "usage_coverage": self.usage_coverage.to_dict(),
            "payload_digest": self.payload_digest,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> VerificationExpectation:
        raw_digests = data.get("span_digests")
        if not isinstance(raw_digests, Mapping):
            raise ValueError("VerificationExpectation.span_digests must be a mapping")
        expected_ids = tuple(str(sid) for sid in data["expected_span_ids"])
        digests = {str(k): str(v) for k, v in raw_digests.items()}
        mapped_session_id = data.get("mapped_session_id")
        if mapped_session_id is not None:
            mapped_session_id = str(mapped_session_id)
        return cls(
            mapped_trace_id=str(data["mapped_trace_id"]),
            expected_span_ids=expected_ids,
            span_digests=digests,
            expected_start_ns=int(data["expected_start_ns"]),
            expected_end_ns=int(data["expected_end_ns"]),
            root_span_id=str(data["root_span_id"]),
            root_selection_reason=str(data["root_selection_reason"]),
            mapped_session_id=mapped_session_id,
            known_usage=KnownUsage.from_dict(data.get("known_usage") or {}),
            usage_coverage=UsageCoverage.from_dict(data.get("usage_coverage") or {}),
            payload_digest=str(data["payload_digest"]),
        )


@dataclass(frozen=True)
class BuiltTrace:
    """Adapter output for one fetched source Trace mapped into OTLP."""

    source_trace_id: str
    mapped_trace_id: str
    mapped_session_id: str | None
    source_observation_count: int
    completeness: str
    resource_spans: tuple[Any, ...]
    anomalies: Mapping[str, int] = field(default_factory=dict)
    expectation: VerificationExpectation | None = None
    normalized_otlp_bytes: bytes | None = None

    def to_export_request_bytes(self) -> bytes:
        request = ExportTraceServiceRequest()
        for resource_span in self.resource_spans:
            request.resource_spans.add().CopyFrom(resource_span)
        return request.SerializeToString()


@dataclass
class AdapterContext:
    """Per-job runtime context supplied to adapter extraction and audit methods."""

    source_type: str
    source_host: str
    credentials: Mapping[str, Any]
    source_config: Mapping[str, Any]
    http_client: SourceHttpClient
    rate_limit_rps: float = 5.0
    window_from: datetime | None = None
    window_to: datetime | None = None
    build_version: str | None = None
    project_id: str = ""
    max_verification_spans: int = 2000
    max_verification_bytes: int = 512 * 1024
    clock: Callable[[], float] = time.monotonic
    sleeper: Callable[[float], None] = time.sleep
    rng: Callable[[], float] = random.random
    state: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class VerificationResult:
    """Outcome of readback verification or pre-send already-present check."""

    delivery_state: str
    observed_start_ns: int | None = None
    observed_end_ns: int | None = None
    error_category: str | None = None
    missing_span_ids: tuple[str, ...] = ()
    stale_span_ids: tuple[str, ...] = ()
    unexpected_span_ids: tuple[str, ...] = ()
    retryable_part_indices: tuple[int, ...] = ()
    evidence_gap: str | None = None


@runtime_checkable
class TelemetryImportAdapter(Protocol):
    """Static in-repo source adapter boundary for historical telemetry imports."""

    source_type: str
    allowed_http_methods: frozenset[str]
    supported_api_generations: tuple[str, ...]

    def resolve_credentials(
        self, space: Any, payload: Mapping[str, Any]
    ) -> dict[str, Any]: ...

    def test_connection(
        self,
        credentials: Mapping[str, Any],
        source_config: Mapping[str, Any],
        http_client: SourceHttpClient,
    ) -> SourceConnectionInfo: ...

    def estimate_window(
        self, ctx: AdapterContext, from_ts: datetime, to_ts: datetime
    ) -> WindowEstimate: ...

    def discover_stage(
        self,
        ctx: AdapterContext,
        stage_from: datetime,
        stage_to: datetime,
        cursor: str | None = None,
    ) -> DiscoveryPage: ...

    def fetch_and_build_trace(
        self,
        ctx: AdapterContext,
        source_trace_id: str,
        stage_window: tuple[datetime, datetime],
        id_mapper: SourceIdMapper,
        *,
        agent: Any = None,
        trace_data: Mapping[str, Any] | None = None,
    ) -> BuiltTrace: ...

    def normalize_batch(self, raw_otlp_bytes: bytes, agent: Any) -> bytes: ...

    def audit_left_behind(
        self,
        ctx: AdapterContext,
        lookup_imported_traces: Callable[[Sequence[str]], set[str]],
    ) -> dict[str, Any]: ...


@runtime_checkable
class TelemetryImportVerifier(Protocol):
    """Readback verifier contract shared with the worker and reconciliation layer."""

    def check_already_present(
        self,
        space: Any,
        agent: Any,
        expectation: VerificationExpectation,
        *,
        previous_bounds_ns: tuple[int, int] | None = None,
    ) -> VerificationResult: ...

    def verify_trace(
        self,
        space: Any,
        agent: Any,
        job_key_id: str,
        expectation: VerificationExpectation,
        *,
        part_span_ids: Sequence[Sequence[str]] | None = None,
        previous_bounds_ns: tuple[int, int] | None = None,
    ) -> VerificationResult: ...
