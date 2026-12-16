"""Synthetic Langfuse v3 fixtures and local HTTP server for deterministic tests."""

from __future__ import annotations

from typing import Any

__all__ = [
    "DEFAULT_AGENT_UUID",
    "DEFAULT_ORIGIN",
    "DEFAULT_PROJECT_ALPHA_ID",
    "DEFAULT_PROJECT_BETA_ID",
    "FaultRule",
    "LocalLangfuseV3Server",
    "PRIMARY_WINDOW_FROM",
    "PRIMARY_WINDOW_TO",
    "ProjectDataset",
    "SECONDARY_WINDOW_FROM",
    "SECONDARY_WINDOW_TO",
    "build_expected_manifest",
    "build_langfuse_v3_sample_dataset",
]

_SERVER_EXPORTS = frozenset({"FaultRule", "LocalLangfuseV3Server", "ProjectDataset"})


def __getattr__(name: str) -> Any:
    if name in _SERVER_EXPORTS:
        from . import langfuse_v3_server

        return getattr(langfuse_v3_server, name)
    if name in __all__:
        from . import langfuse_v3_sample

        return getattr(langfuse_v3_sample, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
