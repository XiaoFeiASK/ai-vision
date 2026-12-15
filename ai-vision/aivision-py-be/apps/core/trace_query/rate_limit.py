from __future__ import annotations

from typing import Any

from .types import TraceQueryServiceError


def retry_after_header(headers: Any) -> str | None:
    """Return a single-line upstream Retry-After value when one is present."""
    items = getattr(headers, "items", None)
    if not callable(items):
        return None
    try:
        pairs = items()
        iterator = iter(pairs)
    except (TypeError, ValueError):
        return None
    for key, value in iterator:
        if (
            isinstance(key, str)
            and key.lower() == "retry-after"
            and isinstance(value, str)
        ):
            cleaned = value.strip()
            if cleaned and "\r" not in cleaned and "\n" not in cleaned:
                return cleaned
    return None


def upstream_rate_limit_error(response: Any) -> TraceQueryServiceError | None:
    """Translate an upstream HTTP 429 without inventing a cause or wait."""
    if getattr(response, "status_code", None) != 429:
        return None
    return TraceQueryServiceError(
        "Trace query could not be completed right now",
        3037,
        retry_after=retry_after_header(getattr(response, "headers", None)),
        retry_after_from_upstream=True,
    )


def raise_for_upstream_status(response: Any) -> None:
    """Map upstream capacity and rate limits before generic raise_for_status."""
    if getattr(response, "status_code", None) == 413:
        raise TraceQueryServiceError(
            "Trace query exceeds capacity; narrow the time range or page size",
            3036,
        )
    busy = upstream_rate_limit_error(response)
    if busy is not None:
        raise busy
    response.raise_for_status()
