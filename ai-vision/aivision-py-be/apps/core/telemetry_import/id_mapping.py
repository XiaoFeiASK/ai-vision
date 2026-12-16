"""Canonical source origin normalization and deterministic namespaced ID mapping.

Implements RFC 0005 ID mapping scheme v1 (`id_scheme=1`):
- Length-prefixed UTF-8 framing (4-byte unsigned big-endian uint32 per element).
- Trace ID: first 16 bytes of SHA-256 -> 32 lowercase hex chars, deterministic
  `:nonzero` fallback if all zero.
- Span ID: first 8 bytes of SHA-256 -> 16 lowercase hex chars, same `:nonzero`
  fallback, applied identically to `observation.id` and `parentObservationId`.
- Session ID: `imp1-` + full 64-char lowercase SHA-256 hex digest for non-empty
  source session IDs (exact string preserved including case and whitespace).
"""

from __future__ import annotations

import hashlib
import ipaddress
import struct
from typing import Callable, Sequence
from urllib.parse import urlsplit

from .contracts import (
    SOURCE_ADDRESS_BLOCKED,
    IdCollisionError,
    SourceConnectionError,
    SourceNamespace,
)

ID_SCHEME_V1 = 1
_TRACE_DOMAIN = "aivision-telemetry-import:v1:trace"
_SPAN_DOMAIN = "aivision-telemetry-import:v1:span"
_SESSION_DOMAIN = "aivision-telemetry-import:v1:session"
_SESSION_PREFIX = "imp1-"
_NONZERO_SUFFIX = ":nonzero"


def _has_forbidden_url_chars(value: str) -> bool:
    return any(
        ord(ch) < 0x20 or ord(ch) == 0x7F or ch.isspace() or ch == "\\"
        for ch in value
    )


def canonicalize_source_origin(raw_url: str) -> str:
    """Normalize a source URL into canonical `scheme://host[:port]` origin form.

    Rejects non-http(s) schemes, embedded credentials, control characters,
    whitespace, backslashes, and invalid ports. Strips default ports (`:80` for
    http, `:443` for https), paths, query strings, fragments, and trailing
    slashes.
    """
    if not isinstance(raw_url, str) or not raw_url:
        raise SourceConnectionError(
            SOURCE_ADDRESS_BLOCKED,
            "Source host URL must be a non-empty string",
        )
    if _has_forbidden_url_chars(raw_url):
        raise SourceConnectionError(
            SOURCE_ADDRESS_BLOCKED,
            "Source host URL contains forbidden whitespace, backslash, or control characters",
        )
    try:
        parsed = urlsplit(raw_url)
    except ValueError as exc:
        raise SourceConnectionError(
            SOURCE_ADDRESS_BLOCKED,
            f"Malformed source host URL: {exc}",
        ) from exc

    scheme = (parsed.scheme or "").lower()
    if scheme not in {"http", "https"}:
        raise SourceConnectionError(
            SOURCE_ADDRESS_BLOCKED,
            f"Unsupported URL scheme {scheme!r}; only http and https are allowed",
        )
    if (
        parsed.username is not None
        or parsed.password is not None
        or "@" in parsed.netloc
    ):
        raise SourceConnectionError(
            SOURCE_ADDRESS_BLOCKED,
            "Embedded credentials in source URL are not allowed",
        )
    hostname = parsed.hostname
    if not hostname:
        raise SourceConnectionError(
            SOURCE_ADDRESS_BLOCKED,
            "Source host URL is missing a hostname",
        )
    try:
        port = parsed.port
    except ValueError as exc:
        raise SourceConnectionError(
            SOURCE_ADDRESS_BLOCKED,
            f"Invalid port in source host URL: {exc}",
        ) from exc
    if port is not None and not (1 <= port <= 65535):
        raise SourceConnectionError(
            SOURCE_ADDRESS_BLOCKED,
            f"Port {port} is outside valid TCP range 1..65535",
        )

    host_normalized = hostname.lower().rstrip(".")
    if not host_normalized:
        raise SourceConnectionError(
            SOURCE_ADDRESS_BLOCKED,
            "Source host URL contains an invalid empty hostname",
        )
    try:
        ip_obj = ipaddress.ip_address(host_normalized)
        host_formatted = (
            f"[{ip_obj.compressed}]" if ip_obj.version == 6 else ip_obj.compressed
        )
    except ValueError:
        host_formatted = host_normalized

    default_port = 443 if scheme == "https" else 80
    if port is None or port == default_port:
        return f"{scheme}://{host_formatted}"
    return f"{scheme}://{host_formatted}:{port}"


def encode_length_prefixed(fields: Sequence[str]) -> bytes:
    """Encode an ordered tuple of UTF-8 strings with 4-byte big-endian lengths."""
    chunks: list[bytes] = []
    for item in fields:
        if not isinstance(item, str):
            raise TypeError(f"Expected str for ID mapping field, got {type(item).__name__}")
        encoded = item.encode("utf-8")
        chunks.append(struct.pack(">I", len(encoded)))
        chunks.append(encoded)
    return b"".join(chunks)


def _sha256_digest(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def _hash_nonzero(
    fields: tuple[str, ...],
    *,
    byte_length: int,
    digest_fn: Callable[[bytes], bytes] = _sha256_digest,
) -> str:
    current = fields
    while True:
        digest = digest_fn(encode_length_prefixed(current))
        truncated = digest[:byte_length]
        if any(truncated):
            return truncated.hex()
        current = (*current, _NONZERO_SUFFIX)


class TelemetryIdMapper:
    """Deterministic `id_scheme=1` mapper scoped to a frozen `SourceNamespace`."""

    id_scheme: int = ID_SCHEME_V1

    def __init__(
        self,
        namespace: SourceNamespace,
        *,
        _digest_fn: Callable[[bytes], bytes] | None = None,
    ) -> None:
        self._namespace = namespace
        self._digest_fn = _digest_fn or _sha256_digest

    @property
    def namespace(self) -> SourceNamespace:
        return self._namespace

    def map_trace_id(self, source_trace_id: str) -> str:
        if not isinstance(source_trace_id, str) or not source_trace_id:
            raise ValueError("source_trace_id must be a non-empty string")
        ns = self._namespace
        return _hash_nonzero(
            (
                _TRACE_DOMAIN,
                ns.source_type,
                ns.canonical_source_origin,
                ns.source_project_id,
                ns.target_agent_uuid,
                source_trace_id,
            ),
            byte_length=16,
            digest_fn=self._digest_fn,
        )

    def map_span_id(self, source_trace_id: str, source_observation_id: str) -> str:
        if not isinstance(source_trace_id, str) or not source_trace_id:
            raise ValueError("source_trace_id must be a non-empty string")
        if not isinstance(source_observation_id, str) or not source_observation_id:
            raise ValueError("source_observation_id must be a non-empty string")
        ns = self._namespace
        return _hash_nonzero(
            (
                _SPAN_DOMAIN,
                ns.source_type,
                ns.canonical_source_origin,
                ns.source_project_id,
                ns.target_agent_uuid,
                source_trace_id,
                source_observation_id,
            ),
            byte_length=8,
            digest_fn=self._digest_fn,
        )

    def map_span_ids(
        self, source_trace_id: str, source_observation_ids: Sequence[str]
    ) -> dict[str, str]:
        """Map all observation IDs of a trace and fail explicitly on collision."""
        mapped: dict[str, str] = {}
        reverse: dict[str, str] = {}
        for source_obs_id in source_observation_ids:
            if source_obs_id in mapped:
                continue
            dest_span_id = self.map_span_id(source_trace_id, source_obs_id)
            previous = reverse.get(dest_span_id)
            if previous is not None and previous != source_obs_id:
                raise IdCollisionError(
                    f"In-trace span ID collision for trace {source_trace_id!r}: "
                    f"{previous!r} and {source_obs_id!r} both mapped to {dest_span_id}",
                    details={
                        "source_trace_id": source_trace_id,
                        "mapped_span_id": dest_span_id,
                        "conflicting_observation_ids": [previous, source_obs_id],
                    },
                )
            mapped[source_obs_id] = dest_span_id
            reverse[dest_span_id] = source_obs_id
        return mapped

    def map_session_id(self, source_session_id: str | None) -> str | None:
        """Map a non-empty source session ID preserving exact case and whitespace."""
        if source_session_id is None or source_session_id == "":
            return None
        if not isinstance(source_session_id, str):
            raise TypeError(
                f"source_session_id must be str or None, got {type(source_session_id).__name__}"
            )
        ns = self._namespace
        digest = self._digest_fn(
            encode_length_prefixed(
                (
                    _SESSION_DOMAIN,
                    ns.source_type,
                    ns.canonical_source_origin,
                    ns.source_project_id,
                    ns.target_agent_uuid,
                    source_session_id,
                )
            )
        )
        return _SESSION_PREFIX + digest.hex()
