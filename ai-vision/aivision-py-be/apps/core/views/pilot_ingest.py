import hashlib
import json
import logging
import math
import re
import time
import uuid
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import timedelta

import requests
from django.conf import settings
from django.db import DatabaseError
from django.http import JsonResponse
from django.utils import timezone
from google.protobuf.message import DecodeError
from opentelemetry.proto.collector.logs.v1.logs_service_pb2 import (
    ExportLogsServiceRequest,
    ExportLogsServiceResponse,
)
from rest_framework.permissions import AllowAny
from rest_framework.views import APIView

from apps.core.models.observation import PilotForwardReceipt
from apps.core.services.agent_installation import active_ingest_agents
from apps.core.services.ingest_token import IngestTokenError, build_ingest_token
from apps.core.services.key_cache import key_cache
from apps.core.services.signoz_integration import current_ingest_org_id
from apps.core.trace_query.semantics.pilot import PilotTool, pilot_tool_fields
from apps.core.trace_query.semantics.usage import STANDARD
from apps.core.views.langfuse_ingest import (
    _PILOT_APP_ALIASES,
    _PILOT_APP_ID,
    _PILOT_HEADER_PREFIX,
    _lookup_basic_space_key,
    _upstream_endpoint,
    native_agent_product_filter,
    pilot_project_route,
)

logger = logging.getLogger(__name__)

_REQUESTS = {"llm.request", "gen_ai.model.request"}
_RESPONSES = {"llm.response", "gen_ai.model.response"}
_TOOL_RESULTS = {"tool.result", "gen_ai.tool.result"}
_CALL_ID_FIELDS = ("gen_ai.request.id", "gen_ai.step.id", "opencode.message.id")
_FORWARD_MAX_RECORDS = 100
_FORWARD_MAX_BYTES = 8 * 1024 * 1024
_FORWARD_TIMEOUT_SECONDS = 3
_FORWARD_BUDGET_SECONDS = 8
_FORWARD_RETRYABLE_STATUSES = frozenset({429, 500, 502, 503, 504})
_REPLAY_GUARD_TTL = timedelta(hours=24)
_REPLAY_GUARD_LEASE = timedelta(seconds=30)
_REPLAY_GUARD_BATCH_SIZE = 500
_REPLAY_GUARD_CLEANUP_LIMIT = 256
_REPLAY_GUARD_WRITE_ATTEMPTS = 2
_OPENCODE_BUILTIN_TOOLS = {
    "apply_patch",
    "bash",
    "edit",
    "glob",
    "grep",
    "list",
    "read",
    "task",
    "todowrite",
    "webfetch",
    "write",
}
_EVENT_NAMES = {"agent.input": "user_prompt", "tool.approve": "tool_decision"}
_TEXT_FIELDS = {
    "gen_ai.session.id": "session.id",
    "gen_ai.turn.id": "gen_ai.turn.id",
    "gen_ai.step.id": "gen_ai.step.id",
    "gen_ai.request.id": "gen_ai.request.id",
    "gen_ai.request.model": "model",
    "gen_ai.provider.name": "provider",
    "gen_ai.tool.name": "tool_name",
    "gen_ai.tool.call.id": "gen_ai.tool.call.id",
    "mcp.server_id": "mcp.server_id",
    "mcp.tool_name": "mcp.tool_name",
    "error.type": "error.type",
    "error.message": "error.message",
}
_USAGE_FIELDS = {
    "input": ("input_tokens", "input_token_count"),
    "output": ("output_tokens", "output_token_count"),
    "cacheReadInput": ("cache_read_tokens", "cached_token_count"),
    "cacheWriteInput": ("cache_creation_tokens", None),
    "reasoning": ("agentic.usage.reasoning_tokens", "reasoning_token_count"),
}
_USAGE_ALIASES = {
    field: tuple(
        dict.fromkeys(
            (
                *STANDARD[field],
                *(name for name in names if name),
            )
        )
    )
    for field, names in _USAGE_FIELDS.items()
}


def _json(value):
    return json.dumps(value, ensure_ascii=True, separators=(",", ":"), allow_nan=False)


def _uint(value, bits=63):
    if (
        isinstance(value, str)
        and len(value) <= 20
        and value.isascii()
        and value.isdigit()
    ):
        value = int(value)
    if type(value) is int and 0 <= value < (1 << bits):
        return value
    return None


def _http_status(entry):
    status = _uint(entry.get("http.response.status_code"))
    return status if status is not None and 100 <= status <= 599 else None


def _hex_id(value, size):
    if isinstance(value, str) and re.fullmatch(rf"[0-9a-fA-F]{{{size * 2}}}", value):
        decoded = bytes.fromhex(value)
        if any(decoded):
            return decoded
    return b""


def _attributes(target, values):
    for key, value in values.items():
        if isinstance(value, str) and value:
            target.add(key=key).value.string_value = value
        elif type(value) is int:
            target.add(key=key).value.int_value = value
        elif type(value) is float and math.isfinite(value):
            target.add(key=key).value.double_value = value


def _model_call_attributes(entries, app):
    """Match from strongest to weakest identity within a session and turn."""
    calls_by_identity = defaultdict(dict)
    for entry in entries:
        event = entry["event.name"]
        if event not in _REQUESTS and event not in _RESPONSES:
            continue
        session = entry.get("gen_ai.session.id")
        turn = entry.get("gen_ai.turn.id") or entry.get("trace_id")
        if not session or not turn:
            continue
        identity = (
            entry["event.id"],
            entry["time_unix_nano"],
            entry.get("http.response.status_code"),
        )
        for field in _CALL_ID_FIELDS:
            if value := entry.get(field):
                calls_by_identity[field, session, turn, value][identity] = entry

    matches = {}
    paired = set()
    for index, field in enumerate(_CALL_ID_FIELDS):
        for key, candidates in calls_by_identity.items():
            if key[0] != field or len(candidates) != 2:
                continue
            pair = list(candidates.values())
            if pair[0]["event.name"] in _RESPONSES:
                pair.reverse()
            start, end = pair
            if (
                start["event.name"] not in _REQUESTS
                or end["event.name"] not in _RESPONSES
            ):
                continue
            if start["event.id"] in paired or end["event.id"] in paired:
                continue
            if any(
                start.get(field)
                and end.get(field)
                and start[field] != end[field]
                for field in ("trace_id", "gen_ai.agent.id")
            ):
                continue
            # A weaker shared ID must not override a conflict in stronger IDs.
            if any(
                start.get(stronger)
                and end.get(stronger)
                and start[stronger] != end[stronger]
                for stronger in _CALL_ID_FIELDS[:index]
            ):
                continue
            started_at = int(start["time_unix_nano"])
            ended_at = int(end["time_unix_nano"])
            if ended_at <= started_at:
                continue
            fields = {
                "duration_ms": (ended_at - started_at) / 1_000_000,
                "pilot.operation.started_at_unix_nano": str(started_at),
                "pilot.operation.ended_at_unix_nano": str(ended_at),
            }
            target = start if app == "codex" else end
            if _http_status(target) is None:
                status = _http_status(end)
                if status is not None:
                    fields["http.response.status_code"] = status
            matches[target["event.id"]] = fields
            paired.update((start["event.id"], end["event.id"]))
    return matches


def _turn_call_attributes(entries):
    """Attach an elapsed interval to the closing event, never to a model/tool duration."""
    boundaries = defaultdict(lambda: (set(), set()))
    for entry in entries:
        session, turn = entry.get("gen_ai.session.id"), entry.get("gen_ai.turn.id")
        if not session or not turn:
            continue
        is_start = entry.get("gen_ai.turn.start") == "true"
        is_end = entry.get("gen_ai.turn.end") == "true"
        if not is_start and not is_end:
            continue
        starts, ends = boundaries[session, turn]
        if is_start:
            starts.add(entry["time_unix_nano"])
        if is_end:
            ends.add((entry["event.id"], entry["time_unix_nano"]))
    intervals = {}
    for starts, ends in boundaries.values():
        if len(starts) != 1 or len(ends) != 1:
            continue
        start = int(next(iter(starts)))
        event_id, end_text = next(iter(ends))
        end = int(end_text)
        if end > start:
            intervals[event_id] = {
                "pilot.turn.started_at_unix_nano": str(start),
                "pilot.turn.ended_at_unix_nano": str(end),
                "pilot.turn.elapsed_ms": (end - start) / 1_000_000,
            }
    return intervals


def _tool_call_attributes(entries, *, project=None):
    results = [entry for entry in entries if entry["event.name"] in _TOOL_RESULTS]
    if not results:
        return {}
    counts = Counter(entry["event.id"] for entry in entries)
    tools = []
    for entry in results:
        end = int(entry["time_unix_nano"])
        duration = _uint(entry.get("gen_ai.tool.call.duration"))
        start = end - (duration or 0) * 1_000_000
        tools.append(PilotTool(entry, _hex_id(entry.get("trace_id"), 16), start, end))
    return {
        entry["event.id"]: fields
        for entry, fields in zip(results, pilot_tool_fields(tools, project=project), strict=True)
        if counts[entry["event.id"]] == 1
    }


def _log_record(
    records, entry, *, agent_id, product_filter, app, topic, call_attributes
):
    codex = app == "codex"
    event = "pilot.raw" if topic else entry["event.name"]
    name = event if topic else _EVENT_NAMES.get(event, f"pilot.{event}")
    raw = _json(entry) if topic else None
    fields = {
        "pilot.event.name": event,
        "log.record.uid": _record_uid(entry, agent_id=agent_id, topic=topic),
        "product": product_filter,
    }
    if topic:
        fields["pilot.raw_event"] = raw
        fields["pilot.topic"] = topic
    else:
        for source, target in _TEXT_FIELDS.items():
            fields[target] = entry.get(source)
        fields["event.id"] = entry["event.id"]
        for boundary in ("gen_ai.turn.start", "gen_ai.turn.end"):
            if entry.get(boundary) == "true":
                fields[boundary] = "true"
        fields.update(call_attributes.get(entry["event.id"], {}))
        if event in _REQUESTS or event in _RESPONSES:
            status = _http_status(entry)
            if status is not None:
                fields["http.response.status_code"] = status
            if event in (_REQUESTS if codex else _RESPONSES):
                fields["pilot.duration_state"] = (
                    "measured" if "duration_ms" in fields else "unknown"
                )
        if event in _REQUESTS and codex:
            name = "api_request"
        elif event in _RESPONSES:
            if codex:
                name = "sse_event"
                fields["event.kind"] = (
                    "response.failed"
                    if entry.get("error.type")
                    else "response.completed"
                )
            else:
                # Common dashboards filter their model and usage panels to
                # api_request rows. The response is the single counted call;
                # its matching request remains available as a separate event.
                name = "api_request"
            fields["model"] = entry.get("gen_ai.response.model") or fields["model"]
            for field, names in _USAGE_FIELDS.items():
                count = next(
                    (
                        value
                        for key in _USAGE_ALIASES[field]
                        if (value := _uint(entry.get(key))) is not None
                    ),
                    None,
                )
                if count is not None:
                    fields[STANDARD[field][0]] = count
                    fields[names[1] if codex and names[1] else names[0]] = count
            if app == "claude-code" and "input_tokens" in fields:
                # Claude's existing dashboard adds cache usage to its legacy
                # input_tokens field. Pilot's canonical input already includes it.
                cached = fields.get("cache_read_tokens", 0) + fields.get(
                    "cache_creation_tokens", 0
                )
                if cached <= fields["input_tokens"]:
                    fields["input_tokens"] -= cached
        elif event in _TOOL_RESULTS:
            name = "tool_result"
            duration = _uint(entry.get("gen_ai.tool.call.duration"))
            fields["duration_ms"] = duration
            fields["pilot.duration_state"] = (
                "measured" if duration is not None else "unknown"
            )
            ended_at = int(entry["time_unix_nano"])
            if duration is not None and duration * 1_000_000 <= ended_at:
                fields["pilot.operation.started_at_unix_nano"] = str(
                    ended_at - duration * 1_000_000
                )
                fields["pilot.operation.ended_at_unix_nano"] = str(ended_at)
            tool_type = (
                fields.get("agentic.tool.type")
                or entry.get("agentic.tool.type")
                or entry.get("gen_ai.tool.type")
                or ""
            ).strip().lower()
            tool_name = fields.get("tool_name") or ""
            if not tool_type or tool_type == "unknown":
                if tool_name.startswith("mcp__") or (
                    fields.get("mcp.server_id") and fields.get("mcp.tool_name")
                ):
                    tool_type = "mcp"
                elif app == "opencode" and tool_name in _OPENCODE_BUILTIN_TOOLS:
                    tool_type = "builtin"
            if tool_type == "built-in":
                tool_type = "builtin"
            fields["agentic.tool.type"] = tool_type or "unknown"
        if event == "tool.approve" and entry.get("gen_ai.guardrail.action") in (
            "allow",
            "block",
        ):
            fields["decision"] = entry["gen_ai.guardrail.action"]
        if codex and name in {
            "api_request",
            "sse_event",
            "tool_result",
            "tool_decision",
            "user_prompt",
        }:
            name = f"codex.{name}"
    fields["event.name"] = name

    record = records.add()
    record.time_unix_nano = _uint(entry.get("time_unix_nano"), 64) or 0
    observed = _uint(entry.get("observed_time_unix_nano"), 64)
    record.observed_time_unix_nano = observed or (time.time_ns() if topic else 0)
    record.trace_id = _hex_id(entry.get("trace_id"), 16)
    record.span_id = _hex_id(entry.get("span_id"), 8)
    record.body.string_value = name
    _attributes(record.attributes, fields)


def _record_identity(entry, *, topic):
    return ("topic", _json(entry)) if topic else ("event", entry["event.id"])


def _record_uid(entry, *, agent_id, topic):
    kind, value = _record_identity(entry, topic=topic)
    return hashlib.sha256(_json([str(agent_id), kind, value]).encode()).hexdigest()


def _unique_entries(entries, *, topic):
    seen = set()
    unique = []
    for entry in entries:
        identity = _record_identity(entry, topic=topic)
        if identity in seen:
            continue
        seen.add(identity)
        unique.append(entry)
    return unique


def _export_batch(entries, *, agent_id, product_filter, app, topic, call_attributes):
    request = ExportLogsServiceRequest()
    # One resource per distinct host/service combination; the gateway stamps
    # organization and user independently of Pilot's original identity fields.
    scopes = {}
    for entry in entries:
        dimensions = tuple(
            entry.get(key) if isinstance(entry.get(key), str) else ""
            for key in (
                "service.name",
                "host.name",
                "host.ip",
                "gen_ai.agent.name",
                "gen_ai.agent.id",
            )
        )
        if dimensions not in scopes:
            service, host, ip, agent_name, agent_instance = dimensions
            resource = request.resource_logs.add()
            _attributes(
                resource.resource.attributes,
                {
                    "service.name": service or f"loongsuite-pilot-{app}",
                    "ant.agent.product": product_filter,
                    "host.name": host,
                    "host.ip": ip,
                    "gen_ai.agent.name": agent_name,
                    "gen_ai.agent.id": agent_instance,
                },
            )
            scopes[dimensions] = resource.scope_logs.add()
            scopes[dimensions].scope.name = "loongsuite-pilot.http"
        _log_record(
            scopes[dimensions].log_records,
            entry,
            agent_id=agent_id,
            product_filter=product_filter,
            app=app,
            topic=topic,
            call_attributes=call_attributes,
        )
    return request


def _parse_batch(request):
    if request.content_type != "application/json":
        raise ValueError("expected Pilot HTTP JSON")
    if request.headers.get("Content-Encoding", "identity").lower() != "identity":
        raise ValueError("unsupported content encoding")
    length = request.META.get("CONTENT_LENGTH", "")
    limit = settings.AIVISION_OTLP_MEDIA_REQUEST_MAX_BYTES
    if not length.isdecimal() or len(length) > 12 or int(length) > limit:
        raise OverflowError
    body = request.stream.read(int(length))
    if len(body) != int(length):
        raise ValueError("incomplete Pilot request")
    payload = json.loads(body)
    if not isinstance(payload, dict):
        raise ValueError("expected a Pilot HTTP object")
    # Reject non-JSON numbers and unpaired surrogates before building protobufs.
    json.dumps(payload, ensure_ascii=False, allow_nan=False).encode()
    topic = payload.get("topic")
    if "entries" not in payload and isinstance(topic, str) and 0 < len(topic) <= 255:
        return [payload], topic
    entries = payload.get("entries")
    if set(payload) != {"entries"} or not isinstance(entries, list) or not entries:
        raise ValueError("expected a nonempty Pilot entries array")
    for entry in entries:
        if not isinstance(entry, dict) or any(
            not isinstance(value, str) for value in entry.values()
        ):
            raise ValueError("expected string-valued Pilot event fields")
        if not all(
            0 < len(entry.get(key, "")) <= 255 for key in ("event.id", "event.name")
        ):
            raise ValueError("Pilot event identity is missing or too long")
        if not _uint(entry.get("time_unix_nano"), 64):
            raise ValueError("invalid Pilot event timestamp")
    return entries, None


def _chunks(entries, **kwargs):
    payload = _export_batch(entries, **kwargs)
    if payload.ByteSize() <= _FORWARD_MAX_BYTES or len(entries) == 1:
        yield entries, payload
    else:
        middle = len(entries) // 2
        yield from _chunks(entries[:middle], **kwargs)
        yield from _chunks(entries[middle:], **kwargs)


@dataclass(frozen=True)
class _ForwardOutcome:
    accepted: int = 0
    rejected: int = 0
    retryable: int = 0


def _forward_logs(endpoint, token, payload, deadline, count):
    body = payload.SerializeToString()
    for _ in range(2):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        try:
            response = requests.post(
                endpoint,
                data=body,
                timeout=min(_FORWARD_TIMEOUT_SECONDS, remaining),
                headers={
                    "Authorization": f"Bearer {token}",
                    "Content-Type": "application/x-protobuf",
                },
                allow_redirects=False,
            )
            if 200 <= response.status_code < 300:
                receipt = ExportLogsServiceResponse.FromString(response.content)
                raw_rejected = receipt.partial_success.rejected_log_records
                if raw_rejected < 0 or raw_rejected > count:
                    logger.warning(
                        "Pilot HTTP collector returned out-of-range "
                        "rejected_log_records=%s for %s records",
                        raw_rejected,
                        count,
                    )
                rejected = max(0, min(raw_rejected, count))
                return _ForwardOutcome(
                    accepted=count - rejected,
                    rejected=rejected,
                )
            if response.status_code not in _FORWARD_RETRYABLE_STATUSES:
                return _ForwardOutcome(rejected=count)
        except (requests.RequestException, DecodeError):
            continue
    return _ForwardOutcome(retryable=count)


def _receipt_batches(record_uids):
    ordered = sorted(set(record_uids))
    for offset in range(0, len(ordered), _REPLAY_GUARD_BATCH_SIZE):
        yield ordered[offset : offset + _REPLAY_GUARD_BATCH_SIZE]


def _expired_receipt_uids(now):
    return list(
        PilotForwardReceipt.objects.filter(expires_at__lte=now)
        .order_by("expires_at")
        .values_list("record_uid", flat=True)[:_REPLAY_GUARD_CLEANUP_LIMIT]
    )


def _cleanup_expired_receipts(now):
    expired = _expired_receipt_uids(now)
    if expired:
        PilotForwardReceipt.objects.filter(
            record_uid__in=expired,
            expires_at__lte=now,
        ).delete()


def _load_forward_receipts(record_uids):
    if not record_uids:
        return set()
    now = timezone.now()
    found = set()
    try:
        for batch in _receipt_batches(record_uids):
            found.update(
                PilotForwardReceipt.objects.filter(
                    record_uid__in=batch,
                    state=PilotForwardReceipt.State.SETTLED,
                    expires_at__gt=now,
                ).values_list("record_uid", flat=True)
            )
    except DatabaseError:
        logger.exception("Could not read Pilot HTTP replay receipts")
        return None
    return found


def _claim_forward_receipts(record_uids, *, owner):
    if not record_uids:
        return set(), set(), set()
    now = timezone.now()
    lease_until = now + _REPLAY_GUARD_LEASE
    claimed = set()
    settled = set()
    try:
        for batch in _receipt_batches(record_uids):
            PilotForwardReceipt.objects.filter(
                record_uid__in=batch,
                expires_at__lte=now,
            ).update(
                state=PilotForwardReceipt.State.IN_FLIGHT,
                owner=owner,
                expires_at=lease_until,
            )
            PilotForwardReceipt.objects.bulk_create(
                [
                    PilotForwardReceipt(
                        record_uid=record_uid,
                        state=PilotForwardReceipt.State.IN_FLIGHT,
                        owner=owner,
                        expires_at=lease_until,
                    )
                    for record_uid in batch
                ],
                ignore_conflicts=True,
            )
            for record_uid, state, row_owner, expires_at in (
                PilotForwardReceipt.objects.filter(record_uid__in=batch).values_list(
                    "record_uid", "state", "owner", "expires_at"
                )
            ):
                if state == PilotForwardReceipt.State.SETTLED and expires_at > now:
                    settled.add(record_uid)
                elif (
                    state == PilotForwardReceipt.State.IN_FLIGHT
                    and row_owner == owner
                    and expires_at > now
                ):
                    claimed.add(record_uid)
    except DatabaseError:
        logger.exception("Could not claim Pilot HTTP replay receipts")
        return None
    busy = set(record_uids) - claimed - settled
    return claimed, settled, busy


def _settle_forward_receipts(record_uids, *, owner):
    record_uids = set(record_uids)
    if not record_uids:
        return True
    now = timezone.now()
    expires_at = now + _REPLAY_GUARD_TTL
    try:
        _cleanup_expired_receipts(now)
    except DatabaseError:
        logger.exception("Could not clean up expired Pilot HTTP replay receipts")
    for attempt in range(_REPLAY_GUARD_WRITE_ATTEMPTS):
        try:
            updated = 0
            for batch in _receipt_batches(record_uids):
                updated += PilotForwardReceipt.objects.filter(
                    record_uid__in=batch,
                    owner=owner,
                ).update(
                    state=PilotForwardReceipt.State.SETTLED,
                    owner=None,
                    expires_at=expires_at,
                )
            if updated < len(record_uids):
                settled = set()
                for batch in _receipt_batches(record_uids):
                    settled.update(
                        PilotForwardReceipt.objects.filter(
                            record_uid__in=batch,
                            state=PilotForwardReceipt.State.SETTLED,
                            expires_at__gt=now,
                        ).values_list("record_uid", flat=True)
                    )
                if len(settled) < len(record_uids):
                    logger.warning(
                        "Pilot HTTP settlement persisted %s of %s claimed receipts",
                        len(settled),
                        len(record_uids),
                    )
                    return False
            return True
        except DatabaseError:
            logger.exception(
                "Could not store Pilot HTTP replay receipts (attempt %s/%s)",
                attempt + 1,
                _REPLAY_GUARD_WRITE_ATTEMPTS,
            )
    return False


def _release_forward_receipts(record_uids, *, owner):
    if not record_uids:
        return
    try:
        for batch in _receipt_batches(record_uids):
            PilotForwardReceipt.objects.filter(
                record_uid__in=batch,
                owner=owner,
            ).delete()
    except DatabaseError:
        logger.exception("Could not release Pilot HTTP replay claims")


class PilotHttpIngestView(APIView):
    authentication_classes = []
    permission_classes = [AllowAny]

    def post(self, request):
        route_headers = [
            name.lower().removeprefix(_PILOT_HEADER_PREFIX)
            for name in request.headers
            if name.lower().startswith(_PILOT_HEADER_PREFIX)
        ]
        if not route_headers or request.headers.get("Authorization"):
            return JsonResponse(
                {"message": "Pilot project route credentials required"}, status=401
            )
        try:
            entries, topic = _parse_batch(request)
        except OverflowError:
            return JsonResponse({"message": "Pilot request exceeds ingestion limit"}, status=413)
        except (ValueError, RecursionError):
            return JsonResponse({"message": "invalid Pilot HTTP payload"}, status=400)

        groups = defaultdict(list)
        rejected = Counter()
        for entry in entries:
            app = entry.get("gen_ai.agent.type") or entry.get("agent.type")
            if not app and topic and len(route_headers) == 1:
                app = route_headers[0]
            if (
                not isinstance(app, str)
                or len(app) > 80
                or not _PILOT_APP_ID.fullmatch(app)
            ):
                rejected["", "invalid_application"] += 1
                continue
            groups[_PILOT_APP_ALIASES.get(app, app)].append(entry)

        groups = {
            app: _unique_entries(group, topic=topic)
            for app, group in groups.items()
        }

        endpoint = _upstream_endpoint("logs")
        if not endpoint:
            return JsonResponse(
                {"message": "OTLP ingest endpoint is not configured"}, status=503
            )

        authenticated = False
        accepted = 0
        retryable = 0
        deadline = time.monotonic() + _FORWARD_BUDGET_SECONDS
        owner = uuid.uuid4().hex
        settlement_failed = False
        for app, group in groups.items():
            if settlement_failed:
                retryable += len(group)
                continue
            route_app, authorization = pilot_project_route(request.headers, app)
            if not authorization:
                rejected[app, "missing_route"] += len(group)
                continue
            agent_uuid, space_key = _lookup_basic_space_key(authorization)
            if space_key is None:
                rejected[app, "invalid_credential"] += len(group)
                continue
            authenticated = True
            agent = (
                active_ingest_agents(space_key.space).filter(uuid=agent_uuid).first()
            )
            if agent is None or not space_key.permits_ingest_agent(agent):
                rejected[app, "inactive_or_unauthorized_project"] += len(group)
                continue
            guide = agent.agent_type.config_guide
            pilot = guide.get("pilot") if isinstance(guide, dict) else None
            if not isinstance(pilot, dict) or pilot.get("agent_id") != route_app:
                rejected[app, "application_mismatch"] += len(group)
                continue
            group_uids = [
                _record_uid(entry, agent_id=agent.uuid, topic=topic)
                for entry in group
            ]
            guarded = _load_forward_receipts(group_uids)
            if guarded is None:
                logger.error(
                    "Pilot HTTP deferred %s records for %s because replay "
                    "receipts could not be read",
                    len(group),
                    app,
                )
                retryable += len(group)
                continue
            pending = [
                (entry, record_uid)
                for entry, record_uid in zip(group, group_uids, strict=True)
                if record_uid not in guarded
            ]
            if not pending:
                continue
            product_filter = native_agent_product_filter(agent)
            if not product_filter:
                retryable += len(pending)
                continue
            try:
                token, _ = build_ingest_token(
                    space_uuid=space_key.space.uuid,
                    org_id=current_ingest_org_id(),
                    subject_id=agent.observation_subject_binding.subject_id,
                    key_id=space_key.key_alias or str(space_key.id),
                    agent_uuid=agent.uuid,
                    agent_product=agent.agent_product,
                    ttl_seconds=settings.AIVISION_INGEST_TOKEN_TTL_SECONDS,
                    forwarded_by_backend=True,
                )
            except IngestTokenError:
                logger.exception("Failed to mint Pilot HTTP ingest token")
                retryable += len(pending)
                continue
            claim = _claim_forward_receipts(
                [record_uid for _, record_uid in pending],
                owner=owner,
            )
            if claim is None:
                logger.error(
                    "Pilot HTTP deferred %s records for %s because replay "
                    "claims could not be stored",
                    len(pending),
                    app,
                )
                _release_forward_receipts(
                    [record_uid for _, record_uid in pending],
                    owner=owner,
                )
                retryable += len(pending)
                continue
            claimed_uids, _settled_uids, busy_uids = claim
            retryable += sum(
                1 for _, record_uid in pending if record_uid in busy_uids
            )
            if not claimed_uids:
                continue
            pending = [
                (entry, record_uid)
                for entry, record_uid in pending
                if record_uid in claimed_uids
            ]
            key_cache.mark_space_key_used(space_key.id)
            call_attributes = {}
            if not topic:
                call_attributes = _model_call_attributes(group, app)
                call_attributes.update(
                    _tool_call_attributes(
                        group, project=(str(space_key.space.uuid), str(agent.uuid))
                    )
                )
                for event_id, fields in _turn_call_attributes(group).items():
                    call_attributes.setdefault(event_id, {}).update(fields)
            processed_uids = set()
            for offset in range(0, len(pending), _FORWARD_MAX_RECORDS):
                if time.monotonic() >= deadline:
                    remaining_pairs = pending[offset:]
                    retryable += len(remaining_pairs)
                    _release_forward_receipts(
                        {record_uid for _, record_uid in remaining_pairs},
                        owner=owner,
                    )
                    break
                for chunk_entries, payload in _chunks(
                    [entry for entry, _ in pending[offset : offset + _FORWARD_MAX_RECORDS]],
                    agent_id=agent.uuid,
                    product_filter=product_filter,
                    app=app,
                    topic=topic,
                    call_attributes=call_attributes,
                ):
                    chunk_uids = [
                        _record_uid(entry, agent_id=agent.uuid, topic=topic)
                        for entry in chunk_entries
                    ]
                    count = len(chunk_entries)
                    if payload.ByteSize() > _FORWARD_MAX_BYTES:
                        processed_uids.update(chunk_uids)
                        if not _settle_forward_receipts(chunk_uids, owner=owner):
                            retryable += count
                            logger.error(
                                "Pilot HTTP stopped forwarding after replay receipt "
                                "persistence failed for %s oversized records in %s",
                                count,
                                app,
                            )
                            settlement_failed = True
                            break
                        rejected[app, "event_too_large"] += count
                    else:
                        outcome = _forward_logs(
                            endpoint, token, payload, deadline, count
                        )
                        processed_uids.update(chunk_uids)
                        if outcome.retryable:
                            retryable += outcome.retryable
                            _release_forward_receipts(chunk_uids, owner=owner)
                            continue
                        if not _settle_forward_receipts(chunk_uids, owner=owner):
                            retryable += count
                            logger.error(
                                "Pilot HTTP stopped forwarding after replay receipt "
                                "persistence failed for %s collector-confirmed records "
                                "in %s (accepted=%s rejected=%s)",
                                count,
                                app,
                                outcome.accepted,
                                outcome.rejected,
                            )
                            settlement_failed = True
                            break
                        accepted += outcome.accepted
                        if outcome.rejected:
                            rejected[app, "collector_rejected_records"] += outcome.rejected
                if settlement_failed:
                    break
            if settlement_failed:
                unprocessed_uids = set(claimed_uids) - processed_uids
                if unprocessed_uids:
                    retryable += len(unprocessed_uids)
                    _release_forward_receipts(unprocessed_uids, owner=owner)

        if not authenticated:
            return JsonResponse(
                {"message": "invalid Pilot project credential"}, status=401
            )
        receipt = {"accepted": accepted}
        if rejected:
            receipt["rejected"] = [
                {"app": app, "reason": reason, "count": count}
                for (app, reason), count in rejected.items()
            ]
            logger.warning(
                "Pilot HTTP rejected route or events: %s", receipt["rejected"]
            )
        if retryable:
            receipt["retryable"] = retryable
            logger.warning(
                "Pilot HTTP response remains retryable for %s records", retryable
            )
            return JsonResponse(receipt, status=503, headers={"Retry-After": "5"})
        return JsonResponse(receipt)
