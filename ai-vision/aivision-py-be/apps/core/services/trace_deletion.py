"""Coordinate one durable native Trace deletion across its owning services."""

import logging
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import timedelta
from uuid import uuid4

import requests
from django.conf import settings
from django.db import Error, transaction
from django.db.models import Q
from django.utils import timezone

from apps.core.models import (
    DiagnosisQuickRunRequest,
    DiagnosisRunTrace,
    NativeTraceWriter,
    Session,
    SpaceKey,
    TraceDeleteQuota,
    TraceDeletionCommand,
)

from .agent_installation import active_ingest_agents
from .pilot_evidence import retire_pilot_traces
from .signoz_integration import current_ingest_org_id

Phase = TraceDeletionCommand.Phase
DRIVER_TTL = timedelta(minutes=2)
WRITER_TTL = timedelta(minutes=2)
CONFLICTS = {"source_busy", "trace_not_deletable"}
_QUICK_RUN_RECEIPT_BATCH_SIZE = 200
logger = logging.getLogger(__name__)
active_writers = ContextVar("native_trace_writers", default=())


class TraceDeletionError(Exception):
    def __init__(
        self, code, status=503, *, retry_after=None, request_id=None, upstream=None
    ):
        super().__init__(code)
        self.code = code
        self.status = status
        self.retry_after = retry_after
        self.request_id = request_id
        self.upstream = upstream


def trace_deletion_visibility_required():
    return bool(
        settings.AIVISION_NATIVE_TRACE_DELETE_ENABLED
        or settings.AIVISION_TRACE_DELETION_EPOCH
    )


def _consume_budget(*, space_id, key_id, count):
    now = int(timezone.now().timestamp())
    window = now // 60
    limits = [(f"key:{key_id}", 12, 6000), (f"space:{space_id}", 60, 30000)]
    for scope, max_requests, max_ids in limits:
        quota, _ = TraceDeleteQuota.objects.select_for_update().get_or_create(
            scope=scope
        )
        if quota.window != window:
            quota.window = window
            quota.requests = quota.submitted = 0
        if quota.requests >= max_requests or quota.submitted + count > max_ids:
            raise TraceDeletionError("rate_limited", 429, retry_after=60 - now % 60)
        quota.requests += 1
        quota.submitted += count
        quota.save(update_fields=["window", "requests", "submitted"])


def _post(url, headers, payload):
    dependency = "AgentLens" if "/internal/trace-deletion/" in url else "SigNoz"
    operation = url.rsplit("/", 1)[-1]
    status = None
    try:
        response = requests.post(
            url,
            headers=headers,
            json=payload,
            timeout=(2, 20),
            allow_redirects=False,
        )
        status = response.status_code
        if status == 409:
            code = response.json().get("code")
            if code in CONFLICTS:
                raise TraceDeletionError(
                    code,
                    409,
                    retry_after=3 if code == "source_busy" else None,
                    upstream=(dependency, operation, status),
                )
        if 200 <= status < 300:
            data = response.json() if response.content else {}
            if isinstance(data, dict):
                return data
    except (requests.RequestException, ValueError, AttributeError) as exc:
        raise TraceDeletionError(
            "deletion_unavailable", upstream=(dependency, operation, status)
        ) from exc
    raise TraceDeletionError(
        "deletion_unavailable", upstream=(dependency, operation, status)
    )


def _scope(command):
    return {
        "org_id": command.org_uuid,
        "space_id": command.space_uuid,
        "agent_id": command.agent_uuid,
        "request_id": command.request_id.hex,
    }


def _storage(command, action, **payload):
    secret = settings.SIGNOZ_TRACE_DELETION_KEY
    if not secret:
        raise TraceDeletionError("deletion_unavailable")
    return _post(
        f"{command.storage_url}/v1/trace-deletions/{action}",
        {"X-AIVision-Trace-Deletion-Key": secret},
        {**_scope(command), **payload},
    )


@contextmanager
def native_trace_writer(*, space_uuid, agent_uuid):
    """Keep the source open until a native derived writer finishes publication."""
    if not trace_deletion_visibility_required():
        yield
        return
    base = settings.SIGNOZ_INTERNAL_URL.rstrip("/")
    secret = settings.SIGNOZ_TRACE_DELETION_KEY
    if not base or not secret:
        raise TraceDeletionError("deletion_unavailable")
    writer = NativeTraceWriter.objects.create(
        org_uuid=current_ingest_org_id(),
        space_uuid=space_uuid,
        agent_uuid=agent_uuid,
        storage_url=base,
        active_until=timezone.now() + WRITER_TTL,
    )
    try:
        _require_phase(_writer_request(writer, "admit"), "open")
        token = active_writers.set((*active_writers.get(), writer.pk))
        try:
            yield
        finally:
            active_writers.reset(token)
    finally:
        # Release only after durable local fencing. Recovery also handles an
        # admission whose response or final release was lost.
        NativeTraceWriter.objects.filter(pk=writer.pk).update(stopped=True)
        _release_writer(writer)


def fence_native_trace_writes():
    """Call inside each SQL transaction that publishes quick-run receipts or indexes."""
    writer_ids = active_writers.get()
    if not writer_ids:
        return
    current = timezone.now()
    live = list(
        NativeTraceWriter.objects.select_for_update()
        .filter(pk__in=writer_ids, stopped=False, active_until__gt=current)
        .order_by("pk")
        .values_list("pk", flat=True)
    )
    if len(live) != len(writer_ids):
        raise TraceDeletionError("deletion_unavailable")
    NativeTraceWriter.objects.filter(pk__in=live).update(
        active_until=current + WRITER_TTL
    )


def _writer_request(writer, action):
    secret = settings.SIGNOZ_TRACE_DELETION_KEY
    if not secret:
        raise TraceDeletionError("deletion_unavailable")
    return _post(
        f"{writer.storage_url}/v1/trace-deletions/{action}",
        {"X-AIVision-Trace-Deletion-Key": secret},
        {
            "org_id": writer.org_uuid,
            "space_id": writer.space_uuid,
            "agent_id": writer.agent_uuid,
            "writer_id": writer.pk.hex,
        },
    )


def _release_writer(writer):
    try:
        _writer_request(writer, "release")
    except TraceDeletionError:
        logger.warning(
            "Native trace writer release will need recovery: writer=%s", writer.pk
        )
    else:
        NativeTraceWriter.objects.filter(pk=writer.pk, stopped=True).delete()


def _diagnosis(command, action, *, quick_run_receipts=None):
    token = settings.AGENTLENS_TOKEN
    if not token:
        raise TraceDeletionError("deletion_unavailable")
    payload = {**_scope(command), "sources": command.sources}
    if quick_run_receipts is not None:
        payload["quick_run_receipts"] = quick_run_receipts
    return _post(
        f"{command.diagnosis_url}/internal/trace-deletion/{action}",
        {"x-antmonitor-token": token},
        payload,
    )


def _require_phase(result, *expected):
    if result.get("phase") not in expected:
        raise TraceDeletionError("deletion_unavailable")


def _sources(result, command):
    entries = result.get("sources")
    requested = set(command.trace_ids)
    if not isinstance(entries, list) or len(entries) > len(requested):
        raise TraceDeletionError("deletion_unavailable")
    seen = set()
    normalized = []
    for entry in entries:
        if not isinstance(entry, dict):
            raise TraceDeletionError("deletion_unavailable")
        trace_id, source_id = entry.get("trace_id"), entry.get("source_id")
        if (
            not isinstance(trace_id, str)
            or trace_id not in requested
            or trace_id in seen
            or not isinstance(source_id, str)
            or not 1 <= len(source_id) <= 128
            or entry.get("org_id", command.org_uuid) != command.org_uuid
            or entry.get("space_id", command.space_uuid) != command.space_uuid
            or entry.get("agent_id", command.agent_uuid) != command.agent_uuid
        ):
            raise TraceDeletionError("deletion_unavailable")
        seen.add(trace_id)
        normalized.append({"trace_id": trace_id, "source_id": source_id})
    return sorted(normalized, key=lambda source: source["trace_id"])


def _checkpoint(command, token, phase, **fields):
    now = timezone.now()
    changed = TraceDeletionCommand.objects.filter(
        pk=command.pk,
        driver_token=token,
        phase=command.phase,
    ).update(phase=phase, gmt_modified=now, driver_until=now + DRIVER_TTL, **fields)
    if changed != 1:
        raise TraceDeletionError("deletion_unavailable")
    command.phase = phase
    for name, value in fields.items():
        setattr(command, name, value)


def _prepare_quick_run_receipts(command):
    sources = {item["trace_id"]: item["source_id"] for item in command.sources}
    if not sources:
        return []
    candidates = (
        DiagnosisQuickRunRequest.objects.filter(space_id=command.space_id_at_admission)
        .exclude(provisioning_step="source_deleted")
        .order_by("pk")
        .values_list("pk", "canonical_input", "resolved_plan")
    )
    target_receipts = []
    for receipt_id, intent, plan in candidates.iterator(chunk_size=200):
        if not isinstance(intent, dict) or not isinstance(plan, dict):
            raise TraceDeletionError("trace_not_deletable", 409)
        comparison = plan.get("comparison") or {}
        if not isinstance(comparison, dict):
            raise TraceDeletionError("trace_not_deletable", 409)
        lanes = (
            (intent.get("trace_ids", []), plan.get("native_trace_sources", [])),
            (
                comparison.get("before_trace_ids", []),
                plan.get("native_trace_comparison_sources", []),
            ),
        )
        retire = False
        for selected, refs in lanes:
            if not isinstance(selected, list) or not isinstance(refs, list):
                raise TraceDeletionError("trace_not_deletable", 409)
            hits = {
                item.lower() for item in selected if isinstance(item, str)
            } & sources.keys()
            if not hits:
                continue
            trusted = {
                ref["trace_id"]: (ref.get("agent_id"), ref.get("source_id"))
                for ref in refs
                if isinstance(ref, dict)
                and isinstance(ref.get("trace_id"), str)
                and ref.get("org_id") == command.org_uuid
                and ref.get("space_id") == command.space_uuid
                and isinstance(ref.get("agent_id"), str)
                and isinstance(ref.get("source_id"), str)
                and ref["agent_id"]
                and ref["source_id"]
            }
            if not hits <= trusted.keys():
                raise TraceDeletionError("trace_not_deletable", 409)
            retire |= any(
                trusted[trace_id] == (command.agent_uuid, sources[trace_id])
                for trace_id in hits
            )
        if retire:
            target_receipts.append(receipt_id)
            if len(target_receipts) > 10_000:
                raise TraceDeletionError("trace_not_deletable", 409)
    return target_receipts


def _quick_run_receipt_batches(command, *, resume=False):
    """Resolve captured receipt identities without holding locks over HTTP."""
    planned = command.receipt_ids or []
    for offset in range(0, len(planned), _QUICK_RUN_RECEIPT_BATCH_SIZE):
        batch = planned[offset : offset + _QUICK_RUN_RECEIPT_BATCH_SIZE]
        rows = list(
            DiagnosisQuickRunRequest.objects.filter(
                space_id=command.space_id_at_admission,
                pk__in=batch,
            )
            .order_by("pk")
            .values_list(
                "pk",
                "uuid",
                "dataset_uuid",
                "job_uuid",
                "task_uuid",
                "agent__uuid",
                "provisioning_step",
            )
        )
        if len(rows) != len(batch):
            raise TraceDeletionError("deletion_unavailable")
        ids = []
        associations = []
        for (
            pk,
            receipt_uuid,
            dataset_uuid,
            job_uuid,
            task_uuid,
            agent_uuid,
            step,
        ) in rows:
            if resume and step == "source_deleted":
                continue
            if not agent_uuid:
                raise TraceDeletionError("deletion_unavailable")
            ids.append(pk)
            associations.append(
                {
                    "receipt_uuid": receipt_uuid,
                    "dataset_uuid": dataset_uuid,
                    "job_uuid": job_uuid,
                    "task_uuid": task_uuid,
                    "agent_uuid": agent_uuid,
                }
            )
        if ids:
            yield ids, associations


def _validate_quick_run_receipts(command, token):
    for _, associations in _quick_run_receipt_batches(command):
        result = _diagnosis(
            command, "validate-receipts", quick_run_receipts=associations
        )
        if result.get("status") != "ok":
            raise TraceDeletionError("deletion_unavailable")
        _checkpoint(command, token, Phase.PREPARED)


def _withdraw_quick_run_receipts(command, token):
    for ids, associations in _quick_run_receipt_batches(command, resume=True):
        result = _diagnosis(
            command, "withdraw-receipts", quick_run_receipts=associations
        )
        if result.get("status") != "ok":
            raise TraceDeletionError("deletion_unavailable")
        # Record progress only after the corresponding remote redaction commits.
        with transaction.atomic():
            _checkpoint(command, token, Phase.COMMITTED)
            receipts = list(
                DiagnosisQuickRunRequest.objects.select_for_update()
                .filter(
                    space_id=command.space_id_at_admission,
                    pk__in=ids,
                )
                .exclude(provisioning_step="source_deleted")
                .order_by("pk")
            )
            for receipt in receipts:
                DiagnosisRunTrace.objects.filter(receipt=receipt).delete()
                receipt.provisioning_step = "source_deleted"
                receipt.safe_error_code = "QUICK_SOURCE_DELETED"
                receipt.canonical_input = {}
                receipt.resolved_plan = {}
                receipt.lease_until = None
                receipt.lease_epoch += 1
                receipt.save(
                    update_fields=[
                        "provisioning_step",
                        "safe_error_code",
                        "canonical_input",
                        "resolved_plan",
                        "lease_until",
                        "lease_epoch",
                        "gmt_modified",
                    ]
                )


def _withdraw_diagnosis(command, token):
    _withdraw_quick_run_receipts(command, token)
    while True:
        status = _diagnosis(command, "withdraw").get("status")
        if status == "ok":
            return
        if status != "pending":
            raise TraceDeletionError("deletion_unavailable")
        _checkpoint(command, token, Phase.COMMITTED)


def _record_source_commit(command, token, result):
    if result.get("phase") not in ("committed", "complete"):
        return False
    if command.receipt_ids is None or _sources(result, command) != command.sources:
        raise TraceDeletionError("deletion_unavailable")
    with transaction.atomic():
        _checkpoint(command, token, Phase.COMMITTED)
        retire_pilot_traces(
            (command.space_uuid, command.agent_uuid),
            [source["trace_id"] for source in command.sources],
        )
    return True


def _commit_prepared_command(command, token):
    # A lost commit response may leave Django behind the durable source phase.
    # Confirm the phase before asking dependent writers to prepare or cancel.
    source_state = _storage(command, "state")
    if _record_source_commit(command, token, source_state):
        return
    _require_phase(source_state, "prepared")
    try:
        if command.sources:
            _diagnosis(command, "prepare")
        if command.receipt_ids is None:
            _checkpoint(
                command,
                token,
                Phase.PREPARED,
                receipt_ids=_prepare_quick_run_receipts(command),
                legacy_session_ids=list(
                    Session.objects.filter(
                        agent_id=command.agent_id_at_admission,
                        trace_id__in=[source["trace_id"] for source in command.sources],
                    ).values_list("id", flat=True)
                ),
            )
        _validate_quick_run_receipts(command, token)
        committed = _storage(command, "commit")
    except TraceDeletionError as exc:
        if exc.status != 409:
            raise
        # An expired driver can still have an in-flight idempotent source call.
        # Only the authoritative source phase permits cancellation.
        source_state = _storage(command, "state")
        if _record_source_commit(command, token, source_state):
            return
        _require_phase(source_state, "prepared", "canceled")
        _checkpoint(command, token, Phase.CANCELING, rejection_code=exc.code)
        return
    if not _record_source_commit(command, token, committed):
        raise TraceDeletionError("deletion_unavailable")


def _cancel_prepared_command(command, token):
    source_state = _storage(command, "state")
    if _record_source_commit(command, token, source_state):
        return
    if source_state.get("phase") != "canceled":
        _require_phase(source_state, "prepared")
        _require_phase(_storage(command, "cancel"), "canceled")
    if command.sources:
        _diagnosis(command, "release")
    _checkpoint(
        command,
        token,
        Phase.REJECTED,
        trace_ids=[],
        sources=[],
        receipt_ids=None,
        legacy_session_ids=[],
    )


def drive_native_trace_deletion(command_id):
    """Advance a command by idempotent checkpoints and never hold SQL locks over HTTP."""
    token = uuid4()
    now = timezone.now()
    command = TraceDeletionCommand.objects.get(pk=command_id)
    if command.phase in (Phase.COMPLETE, Phase.REJECTED):
        return command
    claimed = (
        TraceDeletionCommand.objects.filter(pk=command_id, phase=command.phase)
        .filter(Q(driver_until__isnull=True) | Q(driver_until__lte=now))
        .update(driver_token=token, driver_until=now + DRIVER_TTL)
    )
    if not claimed:
        # Another driver may already have committed this command.
        raise TraceDeletionError(
            "deletion_unavailable", request_id=command.request_id.hex
        )
    try:
        if command.phase == Phase.PENDING:
            try:
                begun = _storage(
                    command,
                    "begin",
                    trace_ids=command.trace_ids,
                    actor_key_id=str(command.actor_key_id),
                )
                _require_phase(begun, "prepared")
            except TraceDeletionError as exc:
                if exc.status != 409:
                    raise
                _checkpoint(
                    command,
                    token,
                    Phase.REJECTED,
                    trace_ids=[],
                    rejection_code=exc.code,
                )
                return command
            _checkpoint(
                command,
                token,
                Phase.PREPARED,
                sources=_sources(begun, command),
            )
        if command.phase == Phase.PREPARED:
            _commit_prepared_command(command, token)
        if command.phase == Phase.CANCELING:
            _cancel_prepared_command(command, token)
        if command.phase == Phase.COMMITTED:
            if command.sources:
                _withdraw_diagnosis(command, token)
                with transaction.atomic():
                    current = TraceDeletionCommand.objects.select_for_update().get(
                        pk=command.pk
                    )
                    if (
                        current.driver_token != token
                        or current.phase != Phase.COMMITTED
                    ):
                        raise TraceDeletionError("deletion_unavailable")
                    Session.objects.filter(
                        pk__in=command.legacy_session_ids,
                        agent_id=command.agent_id_at_admission,
                        trace_id__in=[source["trace_id"] for source in command.sources],
                    ).delete()
            _checkpoint(command, token, Phase.WITHDRAWN)
        if command.phase == Phase.WITHDRAWN:
            if command.sources:
                _diagnosis(command, "release")
            _require_phase(_storage(command, "finish"), "complete")
            _checkpoint(
                command,
                token,
                Phase.COMPLETE,
                trace_ids=[],
                sources=[],
                receipt_ids=None,
                legacy_session_ids=[],
            )
        return command
    except TraceDeletionError as exc:
        if command.phase in (Phase.COMMITTED, Phase.WITHDRAWN) and exc.status == 409:
            raise TraceDeletionError(
                "deletion_unavailable", request_id=command.request_id.hex
            ) from exc
        exc.request_id = command.request_id.hex
        raise
    finally:
        TraceDeletionCommand.objects.filter(pk=command_id, driver_token=token).update(
            driver_token=None,
            driver_until=None,
            gmt_modified=timezone.now(),
        )


def submit_native_trace_deletion(*, space, agent, key, trace_ids, submitted_count):
    storage_url = settings.SIGNOZ_INTERNAL_URL.rstrip("/")
    diagnosis_url = settings.AGENTLENS_BASE_URL.rstrip("/")
    if not all(
        (
            storage_url,
            diagnosis_url,
            settings.SIGNOZ_TRACE_DELETION_KEY,
            settings.AGENTLENS_TOKEN,
        )
    ):
        raise TraceDeletionError("deletion_unavailable")
    org_uuid = current_ingest_org_id()
    if not org_uuid:
        raise TraceDeletionError("deletion_unavailable")
    with transaction.atomic():
        # The admission row is created in the same local transaction as the live
        # administrator grant check. Workers may recover an already admitted command.
        live = (
            SpaceKey.objects.select_for_update()
            .filter(
                pk=key.pk,
                space=space,
                enabled=True,
                space__status=1,
                space__gmt_deleted__isnull=True,
            )
            .first()
        )
        if live is None or not active_ingest_agents(space).filter(pk=agent.pk).exists():
            raise TraceDeletionError("credentials_invalid", 401)
        if not live.can_delete_native_trace(agent.uuid):
            raise TraceDeletionError("deletion_forbidden", 403)
        _consume_budget(space_id=space.pk, key_id=key.pk, count=submitted_count)
        command = TraceDeletionCommand.objects.create(
            space_id_at_admission=space.pk,
            agent_id_at_admission=agent.pk,
            actor_key_id=key.pk,
            org_uuid=org_uuid,
            space_uuid=space.uuid,
            agent_uuid=agent.uuid,
            storage_url=storage_url,
            diagnosis_url=diagnosis_url,
            trace_ids=trace_ids,
            submitted_count=submitted_count,
        )
    request_id = command.request_id.hex
    try:
        result = drive_native_trace_deletion(command.pk)
    except Error as exc:
        # The source may already have committed before a local checkpoint failed.
        raise TraceDeletionError("deletion_unavailable", request_id=request_id) from exc
    if result.phase == Phase.REJECTED:
        raise TraceDeletionError(
            result.rejection_code,
            409,
            retry_after=3 if result.rejection_code == "source_busy" else None,
        )
    if result.phase != Phase.COMPLETE:
        raise TraceDeletionError("deletion_unavailable", request_id=request_id)
    return request_id


def _recoverable_commands(now, *, respect_backoff):
    commands = TraceDeletionCommand.objects.exclude(
        phase__in=(Phase.COMPLETE, Phase.REJECTED)
    ).filter(Q(driver_until__isnull=True) | Q(driver_until__lte=now))
    if respect_backoff:
        recent = now - timedelta(seconds=30)
        stale = now - timedelta(minutes=2)
        # Use durable timestamps so another backend replica does not immediately
        # repeat a failed attempt. Older commands keep retrying, up to every 30s.
        commands = commands.filter(
            Q(gmt_create__gt=recent, gmt_modified__lte=now - timedelta(seconds=2))
            | Q(
                gmt_create__lte=recent,
                gmt_create__gt=stale,
                gmt_modified__lte=now - timedelta(seconds=10),
            )
            | Q(gmt_create__lte=stale, gmt_modified__lte=recent)
        )
    return commands.order_by("gmt_modified", "pk")


def recover_native_trace_deletions(*, limit=8, respect_backoff=False):
    now = timezone.now()
    writers = (
        NativeTraceWriter.objects.filter(Q(stopped=True) | Q(active_until__lte=now))
        .order_by("active_until")
        .values_list("pk", flat=True)[:limit]
    )
    for writer_id in list(writers):
        with transaction.atomic():
            writer = (
                NativeTraceWriter.objects.select_for_update()
                .filter(pk=writer_id)
                .first()
            )
            if (
                writer is None
                or not writer.stopped
                and writer.active_until > timezone.now()
            ):
                continue
            writer.stopped = True
            writer.active_until = timezone.now()
            writer.save(update_fields=["stopped", "active_until"])
        _release_writer(writer)
    pending = _recoverable_commands(
        timezone.now(), respect_backoff=respect_backoff
    ).only("pk", "request_id", "phase", "gmt_create")[:limit]
    for command in list(pending):
        try:
            drive_native_trace_deletion(command.pk)
        except TraceDeletionError as exc:
            command.refresh_from_db(fields=["phase"])
            age = int((timezone.now() - command.gmt_create).total_seconds())
            upstream = exc.upstream
            if upstream is None and isinstance(exc.__cause__, TraceDeletionError):
                upstream = exc.__cause__.upstream
            status = upstream[2] if upstream else None
            log = (
                logger.error
                if age >= 120 or status in (401, 403, 404, 422)
                else logger.warning
            )
            log(
                "Native Trace deletion still pending: request=%s phase=%s age=%ss code=%s upstream=%s",
                command.request_id.hex,
                command.phase,
                age,
                exc.code,
                "/".join(str(part) for part in upstream) if upstream else "unknown",
            )
