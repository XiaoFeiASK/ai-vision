import hashlib
import json
import logging
from datetime import timedelta

from django.db import DatabaseError, transaction
from django.db.models import Q
from django.utils import timezone

from apps.core.models.observation import DeletedPilotTrace, PilotToolEvidence

logger = logging.getLogger(__name__)

_CORRELATION_TTL = timedelta(minutes=30)
_LONG_LIVED_OUTCOMES = frozenset({"cancelled", "blocked"})
_OPPORTUNISTIC_CLEANUP_BATCH = 128
_EVIDENCE_READ_BATCH = 500


def _key(project, scope, kind, name, call_id=""):
    trace, session, turn, instance = scope
    fields = [*project, trace.hex(), session, turn, instance, kind, name, call_id]
    return hashlib.sha256(
        json.dumps(fields, separators=(",", ":")).encode()
    ).hexdigest()


_OUTCOME_PRIORITY = {"ok": 1, "error": 2, "cancelled": 3, "blocked": 4}


def _trace_key(project, trace):
    return _key(project, (trace, "", "", ""), "trace", "")


@transaction.atomic
def retire_pilot_traces(project, trace_ids):
    """Fence delayed writes and remove evidence for confirmed native deletions."""
    keys = sorted({_trace_key(project, bytes.fromhex(item)) for item in trace_ids})
    for offset in range(0, len(keys), _EVIDENCE_READ_BATCH):
        batch = keys[offset : offset + _EVIDENCE_READ_BATCH]
        DeletedPilotTrace.objects.bulk_create(
            [DeletedPilotTrace(pk=key) for key in batch], ignore_conflicts=True
        )
        PilotToolEvidence.objects.filter(trace_key__in=batch).delete()


def _current(now):
    return Q(expires_at__isnull=True) | Q(expires_at__gt=now)


def _expiry_for(now, value, *, is_declaration):
    if not is_declaration and value in _LONG_LIVED_OUTCOMES:
        return None
    return now + _CORRELATION_TTL


def _prune_expired_evidence(now, *, batch_size):
    manager = PilotToolEvidence.objects
    expired = list(
        manager.filter(expires_at__lte=now)
        .order_by("expires_at")
        .values_list("pk", flat=True)[:batch_size]
    )
    if not expired:
        return 0
    deleted, _ = manager.filter(pk__in=expired, expires_at__lte=now).delete()
    return deleted


def prune_expired_tool_evidence(*, batch_size=1000, max_batches=10):
    """Delete expired correlation rows in bounded batches."""
    total = 0
    for _ in range(max_batches):
        deleted = _prune_expired_evidence(timezone.now(), batch_size=batch_size)
        total += deleted
        if deleted < batch_size:
            break
    return total


def merge_tool_outcome(current, value):
    if current is None:
        return value
    if value is None:
        return current
    current_value, current_ns = current
    value_value, value_ns = value
    if current_value == value_value:
        return current_value, max(current_ns, value_ns)
    current_key = (
        current_value in _LONG_LIVED_OUTCOMES,
        int(current_ns or 0),
        _OUTCOME_PRIORITY.get(current_value, 0),
        str(current_value),
    )
    value_key = (
        value_value in _LONG_LIVED_OUTCOMES,
        int(value_ns or 0),
        _OUTCOME_PRIORITY.get(value_value, 0),
        str(value_value),
    )
    return value if value_key > current_key else current


def _merge_declaration(current, value):
    if current is None:
        return value
    current_value, current_ns = current
    value_value, value_ns = value
    return (
        current_value if current_value == value_value else None,
        min(current_ns, value_ns),
    )


def _evidence_key(project, scope, name, call_id):
    if (
        not project
        or len(project) != 2
        or not all(project)
        or not isinstance(scope, list | tuple)
        or len(scope) != 4
        or not scope[0]
        or not scope[1]
        or not scope[2]
        or not isinstance(name, str)
        or not name
        or not isinstance(call_id, str)
        or not call_id
    ):
        return None
    return _key(project, scope, "outcome", name, call_id)


def _stored_evidence_by_key(key):
    if not key:
        return None
    try:
        row = (
            PilotToolEvidence.objects.filter(_current(timezone.now()), pk=key)
            .values_list("value", "observed_ns")
            .first()
        )
    except DatabaseError:
        return None
    return row


def stored_tool_evidence(project, scope, name, call_id):
    """Read the canonical cross-delivery outcome for one verified Pilot call."""
    return _stored_evidence_by_key(_evidence_key(project, scope, name, call_id))


def _span_resource(span):
    resource = span.get("resource")
    nested = resource.get("attributes", resource) if isinstance(resource, dict) else {}
    resource = dict(nested) if isinstance(nested, dict) else {}
    extra_resource = span.get("resource_attributes")
    if isinstance(extra_resource, dict):
        resource.update(extra_resource)
    resource.update(
        {
            key[len("resource.attributes.") :]: value
            for key, value in span.items()
            if key.startswith("resource.attributes.")
        }
    )
    return resource


def _span_evidence_key(span):
    if not isinstance(span, dict):
        return None
    attributes = span.get("attributes")
    if not isinstance(attributes, dict):
        return None
    resource = _span_resource(span)
    trace_id = str(span.get("trace_id") or "")
    try:
        trace = bytes.fromhex(trace_id) if len(trace_id) == 32 else b""
    except ValueError:
        trace = b""
    return _evidence_key(
        (
            str(resource.get("aivision.space.id") or ""),
            str(resource.get("aivision.agent.id") or ""),
        ),
        (
            trace,
            attributes.get("gen_ai.session.id"),
            attributes.get("gen_ai.turn.id"),
            attributes.get("gen_ai.agent.id") or "",
        ),
        attributes.get("gen_ai.tool.name") or attributes.get("agentic.tool.raw_name"),
        attributes.get("gen_ai.tool.call.id"),
    )


def prefetch_tool_evidence(spans, *, batch_size=None):
    """Fetch current evidence for many spans in bounded key batches.

    The returned mapping is authoritative for the supplied spans: keys with no
    current row are present with a ``None`` value so callers do not fall back
    to one SELECT per miss. Keys include the authenticated Space and Agent, so
    spans with the same trace and tool identity cannot reuse another project's
    evidence.
    """
    limit = _EVIDENCE_READ_BATCH if batch_size is None else int(batch_size)
    if limit < 1:
        raise ValueError("batch_size must be positive")
    keys = {key for span in spans if (key := _span_evidence_key(span)) is not None}
    cache = dict.fromkeys(keys)
    if not keys:
        return cache
    now = timezone.now()
    ordered = sorted(keys)
    manager = PilotToolEvidence.objects
    try:
        for offset in range(0, len(ordered), limit):
            batch = ordered[offset : offset + limit]
            for key, value, observed_ns in manager.filter(
                _current(now), pk__in=batch
            ).values_list("pk", "value", "observed_ns"):
                cache[key] = (value, observed_ns)
    except DatabaseError:
        logger.warning("Pilot evidence store unavailable; batch lookup skipped")
    return cache


def reconcile_tool_outcome(span, outcome, *, evidence_cache=None):
    """Merge stored cross-delivery evidence into a span-derived tool outcome."""
    if not isinstance(span, dict) or not isinstance(outcome, str):
        return outcome
    key = _span_evidence_key(span)
    if key is None:
        return outcome
    stored = (
        evidence_cache.get(key)
        if evidence_cache is not None
        else _stored_evidence_by_key(key)
    )
    if not stored:
        return outcome
    try:
        end_ns = int(span.get("end_time_unix_nano") or 0)
    except (TypeError, ValueError):
        end_ns = 0
    merged = merge_tool_outcome(
        (outcome, end_ns) if outcome != "unknown" else None,
        stored,
    )
    return merged[0] if merged and merged[0] else outcome


def correlate_tools(project, tools, declarations, outcomes):
    if not project or len(project) != 2 or not all(project):
        return
    keys = {}
    updates = {}
    trace_keys = {}
    declaration_keys = set()
    for (scope, name), value in declarations.items():
        if len(scope) == 4 and scope[0] and scope[1] and scope[2]:
            key = _key(project, scope, "server", name)
            declaration_keys.add(key)
            trace_keys[key] = _trace_key(project, scope[0])
            updates[key] = (
                _merge_declaration(updates[key], value)
                if key in updates
                else value
            )
    for index, tool in enumerate(tools):
        scope = tool.scope
        name = tool.attributes.get("gen_ai.tool.name") or tool.attributes.get(
            "agentic.tool.raw_name"
        )
        if not scope or len(scope) != 4 or not isinstance(name, str) or not name:
            continue
        identity = _key(project, scope, "server", name)
        keys[identity] = (scope, name)
        call_id = tool.attributes.get("gen_ai.tool.call.id")
        if isinstance(call_id, str) and call_id and tool.end:
            key = _key(project, scope, "outcome", name, call_id)
            keys.setdefault(key, []).append(index)
            outcome = outcomes[index]
            if tool.failed and outcome not in ("blocked", "cancelled"):
                outcome = "error"
            if outcome != "unknown":
                trace_keys[key] = _trace_key(project, scope[0])
                incoming = (outcome, tool.end)
                updates[key] = (
                    merge_tool_outcome(updates[key], incoming)
                    if key in updates
                    else incoming
                )
    if not keys and not updates:
        return
    now = timezone.now()
    manager = PilotToolEvidence.objects
    try:
        with transaction.atomic():
            if updates:
                _prune_expired_evidence(now, batch_size=_OPPORTUNISTIC_CLEANUP_BATCH)
                manager.bulk_create(
                    [
                        PilotToolEvidence(
                            pk=key,
                            trace_key=trace_keys[key],
                            value=value,
                            observed_ns=stamp,
                            expires_at=_expiry_for(
                                now,
                                value,
                                is_declaration=key in declaration_keys,
                            ),
                        )
                        for key, (value, stamp) in sorted(updates.items())
                    ],
                    ignore_conflicts=True,
                )
                changed = []
                for row in (
                    manager.select_for_update().filter(pk__in=updates).order_by("pk")
                ):
                    current = (
                        (row.value, row.observed_ns)
                        if row.expires_at is None or row.expires_at > now
                        else None
                    )
                    merged = (
                        _merge_declaration(current, updates[row.pk])
                        if row.pk in declaration_keys
                        else merge_tool_outcome(current, updates[row.pk])
                    )
                    if current != merged or row.trace_key is None:
                        row.trace_key = trace_keys[row.pk]
                        row.value, row.observed_ns = merged
                        if current != merged or (
                            row.pk not in declaration_keys and row.value in _LONG_LIVED_OUTCOMES
                        ):
                            row.expires_at = _expiry_for(
                                now, merged[0], is_declaration=row.pk in declaration_keys
                            )
                        changed.append(row)
                if changed:
                    manager.bulk_update(
                        changed, ["value", "observed_ns", "expires_at", "trace_key"]
                    )
                retired = DeletedPilotTrace.objects.select_for_update().in_bulk(
                    sorted(set(trace_keys.values()))
                )
                if retired:
                    manager.filter(trace_key__in=retired).delete()
            saved = manager.filter(_current(now)).in_bulk(keys)
    except DatabaseError:
        logger.warning("Pilot evidence store unavailable; using this delivery only")
        return
    for key, row in saved.items():
        target = keys[key]
        if isinstance(target, tuple):
            declarations[target] = (row.value, row.observed_ns)
        elif row.value:
            for index in target:
                current_outcome = outcomes[index]
                if tools[index].failed and current_outcome not in ("blocked", "cancelled"):
                    current_outcome = "error"
                if current_outcome == "unknown":
                    outcomes[index] = row.value
                else:
                    merged = merge_tool_outcome(
                        (current_outcome, tools[index].end),
                        (row.value, row.observed_ns),
                    )
                    if merged and merged[0]:
                        outcomes[index] = merged[0]
