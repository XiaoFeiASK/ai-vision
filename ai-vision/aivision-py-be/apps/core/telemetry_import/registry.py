"""Static in-repo registry for telemetry import source adapters."""

from __future__ import annotations

from typing import Any, Sequence

from .adapters.langfuse_v3 import LangfuseImportAdapter
from .contracts import TelemetryImportAdapter, UnsupportedSourceTypeError
from .outbound_guard import GuardedSourceHttpClient


class TelemetryImportAdapterRegistry:
    """In-memory static registry mapping `source_type` to its adapter."""

    def __init__(self) -> None:
        self._adapters: dict[str, TelemetryImportAdapter] = {}

    def register(self, adapter: TelemetryImportAdapter) -> None:
        source_type = getattr(adapter, "source_type", None)
        if not isinstance(source_type, str) or not source_type:
            raise ValueError("Adapter must define a non-empty string source_type")
        self._adapters[source_type] = adapter

    def get(self, source_type: str) -> TelemetryImportAdapter:
        adapter = self._adapters.get(source_type)
        if adapter is None:
            raise UnsupportedSourceTypeError(source_type)
        return adapter

    def has(self, source_type: str) -> bool:
        return source_type in self._adapters

    def list_source_types(self) -> tuple[str, ...]:
        return tuple(sorted(self._adapters.keys()))

    def create_http_client(
        self,
        source_type: str,
        *,
        allowed_hosts: Sequence[str] | None = None,
        **kwargs: Any,
    ) -> GuardedSourceHttpClient:
        """Create an SSRF-guarded HTTP client scoped to the adapter's allowed methods."""
        adapter = self.get(source_type)
        return GuardedSourceHttpClient(
            allowed_http_methods=adapter.allowed_http_methods,
            allowed_hosts=allowed_hosts,
            **kwargs,
        )


def build_default_registry() -> TelemetryImportAdapterRegistry:
    registry = TelemetryImportAdapterRegistry()
    registry.register(LangfuseImportAdapter())
    return registry


default_registry = build_default_registry()


def get_adapter(source_type: str) -> TelemetryImportAdapter:
    return default_registry.get(source_type)


def create_source_http_client(
    source_type: str,
    *,
    allowed_hosts: Sequence[str] | None = None,
    **kwargs: Any,
) -> GuardedSourceHttpClient:
    return default_registry.create_http_client(
        source_type, allowed_hosts=allowed_hosts, **kwargs
    )
