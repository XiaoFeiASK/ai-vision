"""Reproducible synthetic self-hosted Langfuse v3 seed dataset and CLI.

Covers every #309 / RFC 0005 scenario:
1. Multi-turn high-token Session (>10,000 known tokens) spanning two turns
   (including a cross-window turn) with a root error and failing `tool_error` Span.
2. Missing-usage Trace (`usageDetails` absent -> stays None).
3. Boundary-crossing Trace (trace timestamp inside window, child observation
   starting after `window_to` fetched intact).
4. Missing-parent Trace (`parentObservationId` absent -> `missing_parent`).
5. Zero-observation Trace (`trace_without_observations`).
6. Degraded timing Trace: missing `endTime` (`end_time_missing`) +
   `endTime < startTime` (`end_time_before_start` + `end_time_clamped`).
7. Billing metadata (`aivisionBillingMode`, `aivisionBillingProvider`),
   >200-char metadata, and `@@@langfuseMedia:...@@@` reference (kept intact).
8. Two-project `session-1` isolation pair (Project A: root error, 4,000 tokens;
   Project B: success, 7,000 tokens).
9. Attached Langfuse Scores inside and outside the window for `audit_left_behind`.

CLI usage:
    python -m apps.core.telemetry_import.fixtures.langfuse_v3_sample manifest
    python -m apps.core.telemetry_import.fixtures.langfuse_v3_sample seed \
        --host http://127.0.0.1:3000 --public-key pk-lf-... --secret-key sk-lf-...
"""

from __future__ import annotations

import argparse
import base64
import json
import sys
from datetime import datetime, timezone
from typing import Any, Mapping
from urllib import request as urllib_request

from ..contracts import SourceNamespace
from ..id_mapping import TelemetryIdMapper, canonicalize_source_origin
from .langfuse_v3_server import ProjectDataset

DEFAULT_ORIGIN = "https://langfuse.example.internal"
DEFAULT_PROJECT_ALPHA_ID = "proj-alpha-v3"
DEFAULT_PROJECT_BETA_ID = "proj-beta-v3"
DEFAULT_AGENT_UUID = "00000000-0000-4000-8000-000000000309"

PRIMARY_WINDOW_FROM = datetime(2026, 11, 10, 0, 0, 0, tzinfo=timezone.utc)
PRIMARY_WINDOW_TO = datetime(2026, 11, 11, 0, 0, 0, tzinfo=timezone.utc)
SECONDARY_WINDOW_FROM = datetime(2026, 11, 11, 0, 0, 0, tzinfo=timezone.utc)
SECONDARY_WINDOW_TO = datetime(2026, 11, 12, 0, 0, 0, tzinfo=timezone.utc)

MEDIA_TOKEN_SAMPLE = (
    "@@@langfuseMedia:type=image/png|id=med_sample_001|source=base64_data_uri@@@"
)
LONG_METADATA_TEXT = "M" * 260
LONG_TRACE_METADATA_TEXT = "L" * 240


def build_langfuse_v3_sample_dataset(
    *,
    alpha_project_id: str = DEFAULT_PROJECT_ALPHA_ID,
    beta_project_id: str = DEFAULT_PROJECT_BETA_ID,
    alpha_public_key: str = "pk-lf-alpha",
    alpha_secret_key: str = "sk-lf-alpha",
    beta_public_key: str = "pk-lf-beta",
    beta_secret_key: str = "sk-lf-beta",
) -> tuple[ProjectDataset, ProjectDataset]:
    """Build deterministic Project A (full suite + session-1 error) and Project B (session-1 ok)."""
    alpha_traces: list[dict[str, Any]] = [
        # 1a. Multi-turn high-token Session, Turn 1 (primary window, root error + failing tool)
        {
            "id": "trace-high-turn-1",
            "timestamp": "2026-11-10T08:00:00.000Z",
            "name": "agent-turn-1",
            "sessionId": "sess-high-token-01",
            "userId": "end-user-alice",
            "environment": "production",
            "release": "v1.4.0",
            "version": "1.4.0",
            "tags": ["high-token", "incident"],
            "input": {"prompt": "Run diagnostics and patch deployment"},
            "output": {"error": "tool_error failed"},
            "metadata": {"turn": 1, "sourceCluster": "self-hosted-v3"},
        },
        # 1b. Multi-turn high-token Session, Turn 2 (secondary window, cross-window continuity)
        {
            "id": "trace-high-turn-2",
            "timestamp": "2026-11-11T02:00:00.000Z",
            "name": "agent-turn-2",
            "sessionId": "sess-high-token-01",
            "userId": "end-user-alice",
            "environment": "production",
            "release": "v1.4.0",
            "version": "1.4.0",
            "tags": ["high-token", "followup"],
            "input": {"prompt": "Retry with corrected permissions"},
            "output": {"status": "ok"},
            "metadata": {"turn": 2},
        },
        # 2. Missing-usage Trace (usageDetails absent -> stays None)
        {
            "id": "trace-missing-usage",
            "timestamp": "2026-11-10T09:00:00.000Z",
            "name": "missing-usage-run",
            "sessionId": "sess-missing-usage",
            "userId": "end-user-bob",
            "environment": "staging",
            "tags": ["no-usage"],
        },
        # 3. Boundary-crossing Trace (inside primary window, child after window_to)
        {
            "id": "trace-boundary-crossing",
            "timestamp": "2026-11-10T23:59:55.000Z",
            "name": "boundary-crossing-run",
            "sessionId": "sess-boundary",
            "userId": "end-user-carol",
            "environment": "production",
            "tags": ["boundary"],
        },
        # 4. Missing-parent Trace (dangling parentObservationId)
        {
            "id": "trace-missing-parent",
            "timestamp": "2026-11-10T10:00:00.000Z",
            "name": "missing-parent-run",
            "userId": "end-user-dave",
            "environment": "production",
        },
        # 5. Zero-observation Trace
        {
            "id": "trace-zero-observations",
            "timestamp": "2026-11-10T11:00:00.000Z",
            "name": "empty-trace-run",
            "userId": "end-user-eve",
            "environment": "production",
        },
        # 6. Degraded timing Trace (missing endTime + endTime < startTime)
        {
            "id": "trace-degraded-timing",
            "timestamp": "2026-11-10T12:00:00.000Z",
            "name": "degraded-timing-run",
            "environment": "production",
        },
        # 7. Billing metadata + >200-char metadata + media reference + legacy trace I/O
        {
            "id": "trace-billing-and-media",
            "timestamp": "2026-11-10T13:00:00.000Z",
            "name": "billing-media-run",
            "sessionId": "sess-billing-media",
            "userId": "end-user-frank",
            "environment": "production",
            "release": "v1.4.1",
            "tags": ["billing", "media"],
            "input": f"Inspect image {MEDIA_TOKEN_SAMPLE}",
            "output": {"summary": "Image inspected"},
            "metadata": {
                "traceNote": "legacy-v3-trace-meta",
                "longTraceField": LONG_TRACE_METADATA_TEXT,
            },
        },
        # 8a. Project A side of two-project `session-1` isolation pair (error, 4,000 tokens)
        {
            "id": "trace-iso-alpha",
            "timestamp": "2026-11-10T14:00:00.000Z",
            "name": "iso-alpha-run",
            "sessionId": "session-1",
            "userId": "iso-user-a",
            "environment": "production",
            "tags": ["isolation", "alpha"],
        },
    ]

    # Note: intentionally place some children before parents to exercise children-first mapping!
    alpha_observations: list[dict[str, Any]] = [
        # 1a children first
        {
            "id": "obs-high-1-tool",
            "traceId": "trace-high-turn-1",
            "parentObservationId": "obs-high-1-root",
            "type": "TOOL",
            "name": "tool_error",
            "startTime": "2026-11-10T08:00:02.000Z",
            "endTime": "2026-11-10T08:00:03.500Z",
            "level": "ERROR",
            "statusMessage": "exit code 1: permission denied",
            "input": {"cmd": "kubectl apply -f deploy.yaml"},
            "output": {"stderr": "permission denied"},
        },
        {
            "id": "obs-high-1-gen",
            "traceId": "trace-high-turn-1",
            "parentObservationId": "obs-high-1-root",
            "type": "GENERATION",
            "name": "planner-llm",
            "startTime": "2026-11-10T08:00:00.200Z",
            "endTime": "2026-11-10T08:00:01.800Z",
            "completionStartTime": "2026-11-10T08:00:00.600Z",
            "model": "gpt-4o",
            "modelParameters": {"temperature": 0.2, "max_tokens": 2048},
            "input": [{"role": "user", "content": "Run diagnostics and patch deployment"}],
            "output": [{"role": "assistant", "content": "Invoking tool_error"}],
            "usageDetails": {"input": 5000, "output": 1200, "total": 6200},
            "costDetails": {"input": 0.025, "output": 0.018, "total": 0.043},
            "promptName": "ops-planner",
            "promptVersion": 3,
            "level": "DEFAULT",
        },
        {
            "id": "obs-high-1-root",
            "traceId": "trace-high-turn-1",
            "parentObservationId": None,
            "type": "AGENT",
            "name": "ops-agent",
            "startTime": "2026-11-10T08:00:00.000Z",
            "endTime": "2026-11-10T08:00:04.000Z",
            "level": "ERROR",
            "statusMessage": "tool execution failed",
            "input": "Run diagnostics and patch deployment",
            "output": "Aborted after tool_error",
        },
        # 1b turn 2
        {
            "id": "obs-high-2-root",
            "traceId": "trace-high-turn-2",
            "parentObservationId": None,
            "type": "AGENT",
            "name": "ops-agent",
            "startTime": "2026-11-11T02:00:00.000Z",
            "endTime": "2026-11-11T02:00:03.000Z",
            "level": "DEFAULT",
            "input": "Retry with corrected permissions",
            "output": "Deployment succeeded",
        },
        {
            "id": "obs-high-2-gen",
            "traceId": "trace-high-turn-2",
            "parentObservationId": "obs-high-2-root",
            "type": "GENERATION",
            "name": "planner-llm",
            "startTime": "2026-11-11T02:00:00.300Z",
            "endTime": "2026-11-11T02:00:02.100Z",
            "model": "gpt-4o",
            "usageDetails": {"input": 4200, "output": 1100, "total": 5300},
            "level": "DEFAULT",
        },
        # 2. Missing-usage observation
        {
            "id": "obs-missing-usage-gen",
            "traceId": "trace-missing-usage",
            "parentObservationId": None,
            "type": "GENERATION",
            "name": "unmetered-llm",
            "startTime": "2026-11-10T09:00:00.000Z",
            "endTime": "2026-11-10T09:00:01.200Z",
            "model": "claude-3-7-sonnet",
            "input": [{"role": "user", "content": "Hello without usage"}],
            "output": [{"role": "assistant", "content": "Hi there"}],
            "level": "DEFAULT",
        },
        # 3. Boundary-crossing observations (child starts AFTER PRIMARY_WINDOW_TO!)
        {
            "id": "obs-boundary-root",
            "traceId": "trace-boundary-crossing",
            "parentObservationId": None,
            "type": "SPAN",
            "name": "boundary-workflow",
            "startTime": "2026-11-10T23:59:55.000Z",
            "endTime": "2026-11-11T00:00:20.000Z",
            "level": "DEFAULT",
        },
        {
            "id": "obs-boundary-child",
            "traceId": "trace-boundary-crossing",
            "parentObservationId": "obs-boundary-root",
            "type": "GENERATION",
            "name": "post-midnight-llm",
            "startTime": "2026-11-11T00:00:05.000Z",
            "endTime": "2026-11-11T00:00:18.000Z",
            "model": "gpt-4o-mini",
            "usageDetails": {"input": 300, "output": 100, "total": 400},
            "level": "DEFAULT",
        },
        # 4. Missing-parent observation
        {
            "id": "obs-orphan-1",
            "traceId": "trace-missing-parent",
            "parentObservationId": "obs-nonexistent-parent-999",
            "type": "SPAN",
            "name": "orphaned-step",
            "startTime": "2026-11-10T10:00:00.500Z",
            "endTime": "2026-11-10T10:00:01.500Z",
            "level": "WARNING",
            "statusMessage": "parent never flushed",
        },
        # 6. Degraded timing observations
        {
            "id": "obs-missing-end",
            "traceId": "trace-degraded-timing",
            "parentObservationId": None,
            "type": "SPAN",
            "name": "crashed-span",
            "startTime": "2026-11-10T12:00:00.000Z",
            "endTime": None,
            "level": "ERROR",
            "statusMessage": "process crashed before endTime",
        },
        {
            "id": "obs-inverted-end",
            "traceId": "trace-degraded-timing",
            "parentObservationId": "obs-missing-end",
            "type": "SPAN",
            "name": "clock-skew-span",
            "startTime": "2026-11-10T12:00:05.000Z",
            "endTime": "2026-11-10T12:00:02.000Z",
            "level": "DEFAULT",
        },
        # 7. Billing metadata, >200-char metadata, and media reference
        {
            "id": "obs-billing-root",
            "traceId": "trace-billing-and-media",
            "parentObservationId": None,
            "type": "SPAN",
            "name": "media-workflow",
            "startTime": "2026-11-10T13:00:00.000Z",
            "endTime": "2026-11-10T13:00:03.000Z",
            "level": "DEFAULT",
        },
        {
            "id": "obs-billing-gen",
            "traceId": "trace-billing-and-media",
            "parentObservationId": "obs-billing-root",
            "type": "GENERATION",
            "name": "vision-call",
            "startTime": "2026-11-10T13:00:00.500Z",
            "endTime": "2026-11-10T13:00:02.500Z",
            "model": "claude-3-7-sonnet",
            "input": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "Inspect screenshot"},
                        {
                            "type": "image_url",
                            "image_url": {"url": MEDIA_TOKEN_SAMPLE},
                        },
                    ],
                }
            ],
            "output": [{"role": "assistant", "content": "Screenshot shows healthy status"}],
            "metadata": {
                "aivisionBillingMode": "subscription",
                "aivisionBillingProvider": "anthropic",
                "longNotes": LONG_METADATA_TEXT,
                "nested": {"flags": [True, False, 42], "ratio": 0.75},
            },
            "usageDetails": {"input": 800, "output": 200, "total": 1000},
            "level": "DEFAULT",
        },
        # 8a. Project A `session-1` (root ERROR, 4,000 known tokens)
        {
            "id": "obs-iso-alpha-root",
            "traceId": "trace-iso-alpha",
            "parentObservationId": None,
            "type": "GENERATION",
            "name": "alpha-llm",
            "startTime": "2026-11-10T14:00:00.000Z",
            "endTime": "2026-11-10T14:00:02.000Z",
            "model": "gpt-4o",
            "usageDetails": {"input": 3000, "output": 1000, "total": 4000},
            "level": "ERROR",
            "statusMessage": "alpha generation failed",
        },
    ]

    alpha_scores: list[dict[str, Any]] = [
        {
            "id": "score-1",
            "traceId": "trace-high-turn-1",
            "name": "helpfulness",
            "value": 0.2,
            "timestamp": "2026-11-10T08:05:00.000Z",
        },
        {
            "id": "score-2",
            "traceId": "trace-billing-and-media",
            "name": "accuracy",
            "value": 1.0,
            "timestamp": "2026-11-10T13:10:00.000Z",
        },
        {
            "id": "score-3-outside-window",
            "traceId": "trace-high-turn-1",
            "name": "delayed-human-review",
            "value": 0.0,
            "timestamp": "2026-11-11T05:00:00.000Z",
        },
        {
            "id": "score-4-unimported",
            "traceId": "trace-unimported-other",
            "name": "helpfulness",
            "value": 0.9,
            "timestamp": "2026-11-10T15:00:00.000Z",
        },
    ]

    beta_traces: list[dict[str, Any]] = [
        # 8b. Project B side of two-project `session-1` isolation pair (ok, 7,000 tokens)
        {
            "id": "trace-iso-beta",
            "timestamp": "2026-11-10T14:05:00.000Z",
            "name": "iso-beta-run",
            "sessionId": "session-1",
            "userId": "iso-user-b",
            "environment": "production",
            "tags": ["isolation", "beta"],
        }
    ]
    beta_observations: list[dict[str, Any]] = [
        {
            "id": "obs-iso-beta-root",
            "traceId": "trace-iso-beta",
            "parentObservationId": None,
            "type": "GENERATION",
            "name": "beta-llm",
            "startTime": "2026-11-10T14:05:00.000Z",
            "endTime": "2026-11-10T14:05:02.000Z",
            "model": "gpt-4o",
            "usageDetails": {"input": 5000, "output": 2000, "total": 7000},
            "level": "DEFAULT",
        }
    ]

    project_alpha = ProjectDataset(
        project_id=alpha_project_id,
        project_name="AI Vision Sample Alpha (v3)",
        public_key=alpha_public_key,
        secret_key=alpha_secret_key,
        traces=alpha_traces,
        observations=alpha_observations,
        scores=alpha_scores,
    )
    project_beta = ProjectDataset(
        project_id=beta_project_id,
        project_name="AI Vision Sample Beta (v3)",
        public_key=beta_public_key,
        secret_key=beta_secret_key,
        traces=beta_traces,
        observations=beta_observations,
        scores=[],
    )
    return project_alpha, project_beta


def build_expected_manifest(
    *,
    origin: str = DEFAULT_ORIGIN,
    project_id: str = DEFAULT_PROJECT_ALPHA_ID,
    agent_uuid: str = DEFAULT_AGENT_UUID,
    dataset: ProjectDataset | None = None,
) -> dict[str, Any]:
    """Compute the deterministic expected mapped Trace/Span/Session IDs and token totals."""
    canonical_origin = canonicalize_source_origin(origin)
    if dataset is None:
        dataset, _ = build_langfuse_v3_sample_dataset(alpha_project_id=project_id)

    ns = SourceNamespace(
        source_type="langfuse",
        canonical_source_origin=canonical_origin,
        source_project_id=project_id,
        target_agent_uuid=agent_uuid,
    )
    mapper = TelemetryIdMapper(ns)

    obs_by_trace: dict[str, list[dict[str, Any]]] = {}
    for obs in dataset.observations:
        obs_by_trace.setdefault(obs["traceId"], []).append(obs)

    traces_manifest: list[dict[str, Any]] = []
    sessions_manifest: dict[str, dict[str, Any]] = {}

    for trace in dataset.traces:
        source_trace_id = trace["id"]
        mapped_trace_id = mapper.map_trace_id(source_trace_id)
        raw_session = trace.get("sessionId")
        mapped_session = mapper.map_session_id(raw_session)
        obs_list = obs_by_trace.get(source_trace_id, [])
        span_ids = {
            obs["id"]: mapper.map_span_id(source_trace_id, obs["id"])
            for obs in obs_list
        }

        known_total = 0
        has_missing_usage = False
        billable = 0
        for obs in obs_list:
            if str(obs.get("type", "")).upper() in {"GENERATION", "EMBEDDING"}:
                billable += 1
                usage = obs.get("usageDetails")
                if isinstance(usage, dict) and isinstance(usage.get("total"), int):
                    known_total += usage["total"]
                else:
                    has_missing_usage = True

        trace_known_tokens: int | None = (
            known_total if billable > 0 and not has_missing_usage else None
        )
        traces_manifest.append(
            {
                "source_trace_id": source_trace_id,
                "mapped_trace_id": mapped_trace_id,
                "source_session_id": raw_session,
                "mapped_session_id": mapped_session,
                "observation_count": len(obs_list),
                "span_ids": span_ids,
                "known_total_tokens": trace_known_tokens,
            }
        )

        if mapped_session is not None:
            entry = sessions_manifest.setdefault(
                mapped_session,
                {
                    "source_session_id": raw_session,
                    "mapped_session_id": mapped_session,
                    "source_trace_ids": [],
                    "known_total_tokens": 0,
                    "all_usage_known": True,
                },
            )
            entry["source_trace_ids"].append(source_trace_id)
            if trace_known_tokens is None and billable > 0:
                entry["all_usage_known"] = False
            elif trace_known_tokens is not None:
                entry["known_total_tokens"] += trace_known_tokens

    for entry in sessions_manifest.values():
        if not entry.pop("all_usage_known"):
            entry["known_total_tokens"] = None

    return {
        "namespace": ns.to_dict(),
        "id_scheme": mapper.id_scheme,
        "primary_window": {
            "from": PRIMARY_WINDOW_FROM.isoformat().replace("+00:00", "Z"),
            "to": PRIMARY_WINDOW_TO.isoformat().replace("+00:00", "Z"),
        },
        "secondary_window": {
            "from": SECONDARY_WINDOW_FROM.isoformat().replace("+00:00", "Z"),
            "to": SECONDARY_WINDOW_TO.isoformat().replace("+00:00", "Z"),
        },
        "traces": traces_manifest,
        "sessions": list(sessions_manifest.values()),
    }


def seed_langfuse_v3_instance(
    *,
    host: str,
    public_key: str,
    secret_key: str,
    agent_uuid: str = DEFAULT_AGENT_UUID,
) -> dict[str, Any]:
    """Seed a real self-hosted Langfuse v3 instance via POST /api/public/ingestion."""
    base_url = host.strip().rstrip("/")
    canonical_origin = canonicalize_source_origin(base_url)
    auth = base64.b64encode(f"{public_key}:{secret_key}".encode("utf-8")).decode(
        "ascii"
    )
    headers = {
        "Authorization": f"Basic {auth}",
        "Content-Type": "application/json",
    }

    # Resolve real project ID first
    proj_req = urllib_request.Request(
        f"{base_url}/api/public/projects", headers=headers, method="GET"
    )
    with urllib_request.urlopen(proj_req, timeout=30) as resp:
        proj_data = json.loads(resp.read().decode("utf-8"))
    projects = proj_data.get("data") or []
    if not projects:
        raise RuntimeError("No projects returned by Langfuse /api/public/projects")
    project_id = str(projects[0]["id"])

    dataset, _ = build_langfuse_v3_sample_dataset(alpha_project_id=project_id)

    batch: list[dict[str, Any]] = []
    for idx, trace in enumerate(dataset.traces, start=1):
        batch.append(
            {
                "id": f"evt-trace-{idx}",
                "type": "trace-create",
                "timestamp": trace["timestamp"],
                "body": trace,
            }
        )
    for idx, obs in enumerate(dataset.observations, start=1):
        obs_type = str(obs.get("type", "SPAN")).upper()
        event_type = (
            "generation-create"
            if obs_type == "GENERATION"
            else "event-create" if obs_type == "EVENT" else "span-create"
        )
        batch.append(
            {
                "id": f"evt-obs-{idx}",
                "type": event_type,
                "timestamp": obs["startTime"],
                "body": obs,
            }
        )
    for idx, score in enumerate(dataset.scores, start=1):
        batch.append(
            {
                "id": f"evt-score-{idx}",
                "type": "score-create",
                "timestamp": score["timestamp"],
                "body": score,
            }
        )

    ingest_req = urllib_request.Request(
        f"{base_url}/api/public/ingestion",
        data=json.dumps({"batch": batch}, ensure_ascii=False).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    with urllib_request.urlopen(ingest_req, timeout=30) as resp:
        status_code = resp.status
        raw_body = resp.read().decode("utf-8", errors="replace")
        if status_code not in (200, 201, 207):
            raise RuntimeError(f"Langfuse ingestion failed with HTTP {status_code}")

    expected_event_ids = [ev["id"] for ev in batch]
    accepted_ids: list[str] = []
    if raw_body.strip():
        try:
            ingest_body = json.loads(raw_body)
        except ValueError as exc:
            raise RuntimeError(
                f"Langfuse ingestion returned non-JSON body with HTTP {status_code}: {exc}"
            ) from exc
        if not isinstance(ingest_body, Mapping):
            raise RuntimeError(
                f"Langfuse ingestion returned unexpected payload type {type(ingest_body).__name__}"
            )
        errors = ingest_body.get("errors")
        if errors:
            if isinstance(errors, list):
                rejected_summary: list[str] = []
                for item in errors:
                    if isinstance(item, Mapping):
                        ev_id = item.get("id", "<unknown>")
                        ev_status = item.get("status", "?")
                        ev_msg = item.get("message") or item.get("error") or ""
                        rejected_summary.append(
                            f"{ev_id} (status={ev_status}: {ev_msg})"
                            if ev_msg
                            else f"{ev_id} (status={ev_status})"
                        )
                    else:
                        rejected_summary.append(str(item))
                raise RuntimeError(
                    f"Langfuse ingestion rejected {len(errors)} event(s) (HTTP {status_code}): "
                    + "; ".join(rejected_summary[:10])
                )
            raise RuntimeError(
                f"Langfuse ingestion reported errors (HTTP {status_code}): {errors!r}"
            )
        successes = ingest_body.get("successes")
        if isinstance(successes, list):
            succeeded_set = {
                str(item["id"])
                for item in successes
                if isinstance(item, Mapping) and item.get("id") is not None
            }
            missing_ids = [ev_id for ev_id in expected_event_ids if ev_id not in succeeded_set]
            if missing_ids:
                raise RuntimeError(
                    f"Langfuse ingestion omitted {len(missing_ids)} expected event(s) from successes: "
                    + ", ".join(missing_ids[:10])
                )
            accepted_ids = [ev_id for ev_id in expected_event_ids if ev_id in succeeded_set]
        elif status_code == 207:
            raise RuntimeError(
                "Langfuse HTTP 207 ingestion response missing 'successes' list"
            )
    elif status_code == 207:
        raise RuntimeError("Langfuse HTTP 207 ingestion response had an empty body")

    manifest = build_expected_manifest(
        origin=canonical_origin,
        project_id=project_id,
        agent_uuid=agent_uuid,
        dataset=dataset,
    )
    return {
        "ingestion": {
            "status": status_code,
            "submitted_events": len(batch),
            "accepted_events": len(accepted_ids) if accepted_ids else len(batch),
            "error_count": 0,
        },
        "expected_manifest": manifest,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Synthetic self-hosted Langfuse v3 seed & expected manifest CLI"
    )
    sub = parser.add_subparsers(dest="command", required=True)

    manifest_cmd = sub.add_parser(
        "manifest",
        help="Print deterministic expected mapped Trace/Span/Session IDs and token totals",
    )
    manifest_cmd.add_argument("--origin", default=DEFAULT_ORIGIN)
    manifest_cmd.add_argument("--project-id", default=DEFAULT_PROJECT_ALPHA_ID)
    manifest_cmd.add_argument("--agent-uuid", default=DEFAULT_AGENT_UUID)

    seed_cmd = sub.add_parser(
        "seed",
        help="Seed a real self-hosted Langfuse v3 instance and print expected manifest",
    )
    seed_cmd.add_argument("--host", required=True)
    seed_cmd.add_argument("--public-key", required=True)
    seed_cmd.add_argument("--secret-key", required=True)
    seed_cmd.add_argument("--agent-uuid", default=DEFAULT_AGENT_UUID)

    args = parser.parse_args(argv)
    if args.command == "manifest":
        result = build_expected_manifest(
            origin=args.origin,
            project_id=args.project_id,
            agent_uuid=args.agent_uuid,
        )
    else:
        result = seed_langfuse_v3_instance(
            host=args.host,
            public_key=args.public_key,
            secret_key=args.secret_key,
            agent_uuid=args.agent_uuid,
        )
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
