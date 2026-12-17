import logging
import math
from collections import Counter
from collections.abc import Mapping
from contextlib import nullcontext
from threading import Lock

from django.conf import settings
from django.db import connection, transaction
from django.db.models import Count
from django.utils import timezone
from django.views.decorators.debug import sensitive_variables

from apps.core.models import (
    Agent,
    Space,
    SpaceOperationLog,
    TelemetryImportJob,
    TelemetryImportTrace,
)
from apps.core.permissions.constants import TELEMETRY_HISTORY_IMPORT_MANAGE
from apps.core.permissions.space import require_space_permission

from .contracts import (
    DELIVERY_STATE_VALUES,
    SOURCE_API_GENERATION_UNSUPPORTED,
    SOURCE_CONNECTION_ERROR_CODES,
    SOURCE_CREDENTIALS_INVALID,
    SourceConnectionError,
)
from .credentials import (
    JobCredentialsError,
    decrypt_job_credentials,
    encrypt_job_credentials,
    erase_job_credentials,
    resolve_source_datasource,
)
from .id_mapping import canonicalize_source_origin
from .journal import has_execution_evidence, persist_closed_report
from .preflight import (
    OVERLAPPING_SOURCE_WINDOW,
    CheckStaleError,
    has_overlapping_peer,
    preflight_blockers,
    queue_blockers,
    run_preflight_checks,
    valid_source_rate,
)
from .registry import get_default_registry
from .wake import touch_wake_file

logger = logging.getLogger(__name__)
State = TelemetryImportJob.State
Delivery = TelemetryImportTrace.DeliveryState
_sqlite_transition_lock = Lock()
IDLE_CANCEL_STATES = (State.DRAFT, State.READY, State.QUEUED, State.PAUSED)
TERMINAL_STATES = (
    State.COMPLETED,
    State.COMPLETED_WITH_ERRORS,
    State.FAILED,
    State.CANCELLED,
)
RETRYABLE_OUTCOMES = (
    Delivery.SOURCE_FAILED,
    Delivery.REJECTED,
    Delivery.PARTIALLY_REJECTED,
    Delivery.DELIVERY_UNCERTAIN,
    Delivery.VERIFY_MISMATCH,
)
FAILED_OUTCOMES = frozenset(
    {
        Delivery.SOURCE_FAILED,
        Delivery.SOURCE_CHANGED,
        Delivery.REJECTED,
        Delivery.PARTIALLY_REJECTED,
        Delivery.SPAN_TOO_LARGE,
        Delivery.VERIFICATION_LIMIT_EXCEEDED,
        Delivery.ID_COLLISION,
        Delivery.TRACE_WITHOUT_OBSERVATIONS,
        Delivery.ABSENT_AFTER_WRITE,
        Delivery.VERIFY_MISMATCH,
    }
)


def to_contract_delivery_state(persisted_state: str) -> str:
    """Translate a journal state into the shared adapter and verifier contract."""
    if persisted_state in (Delivery.DISCOVERED, Delivery.PENDING_DISPATCH):
        return "pending"
    if (
        persisted_state not in Delivery.values
        or persisted_state not in DELIVERY_STATE_VALUES
    ):
        raise ValueError(f"Unknown persisted delivery state: {persisted_state!r}")
    return persisted_state


def from_contract_delivery_state(contract_state: str, *, fetched: bool = False) -> str:
    """Recover the journal's pre-dispatch distinction using the fetch status."""
    if contract_state not in DELIVERY_STATE_VALUES:
        raise ValueError(f"Unknown contract delivery state: {contract_state!r}")
    if contract_state == "pending":
        return Delivery.PENDING_DISPATCH if fetched else Delivery.DISCOVERED
    return contract_state


class ImportJobError(Exception):
    def __init__(self, error_key, status=400, *, blockers=None):
        super().__init__(error_key)
        self.error_key = error_key
        self.status = status
        self.blockers = blockers


class InvalidJobStateError(ImportJobError):
    def __init__(self, error_key="invalid_job_state"):
        super().__init__(error_key, 409)


def require_enabled():
    if not settings.AIVISION_TELEMETRY_IMPORT_ENABLED:
        raise ImportJobError("telemetry_import_disabled", 503)


def _canonical_origin(value):
    try:
        origin = canonicalize_source_origin(value)
    except (SourceConnectionError, ValueError):
        raise ImportJobError("source_origin_invalid") from None
    if len(origin) > 512:
        raise ImportJobError("source_origin_invalid")
    return origin


def _contains_secret(value, secrets):
    if isinstance(value, str):
        return any(secret in value for secret in secrets)
    if isinstance(value, Mapping):
        return any(_contains_secret(item, secrets) for item in value.values())
    if isinstance(value, (tuple, list)):
        return any(_contains_secret(item, secrets) for item in value)
    return False


@sensitive_variables()
def _connect(space, user, payload):
    registry = get_default_registry()
    adapter = registry.get(payload["source_type"])
    datasource = None
    if payload.get("use_space_datasource"):
        datasource = resolve_source_datasource(
            space, adapter.source_type, payload.get("source_datasource_id"), user=user
        )
        payload = {**payload, "source_datasource_id": datasource.pk}
    try:
        credentials = adapter.resolve_credentials(space, payload)
        if not isinstance(credentials, dict) or not credentials:
            raise ImportJobError(SOURCE_CREDENTIALS_INVALID)
        http_client = registry.create_http_client(
            adapter.source_type,
            allowed_hosts=settings.AIVISION_TELEMETRY_IMPORT_ALLOWED_HOSTS,
        )
        info = adapter.test_connection(credentials, {}, http_client)
        if info.api_generation not in adapter.supported_api_generations:
            raise ImportJobError(SOURCE_API_GENERATION_UNSUPPORTED)
        rtt = info.rtt_ms
        if not info.projects or not (
            (type(rtt) is int and rtt >= 0)
            or (type(rtt) is float and math.isfinite(rtt) and rtt >= 0)
        ):
            raise ImportJobError("source_connection_failed")
        origin = _canonical_origin(info.canonical_origin)
        projects = []
        for project in info.projects:
            if (
                not isinstance(project.id, str)
                or not 0 < len(project.id) <= 256
                or not isinstance(project.name, str)
            ):
                raise ImportJobError("source_connection_failed")
            projects.append({"id": project.id, "name": project.name[:256]})
        result = {
            "canonical_origin": origin,
            "projects": projects,
            "rtt_ms": rtt,
            "api_generation": info.api_generation,
        }
        if info.scores_api_generation in ("v1", "v2", "v3", "none"):
            result["scores_api_generation"] = info.scores_api_generation
        keys = (
            "public_key",
            "secret_key",
            "langfuse_public_key",
            "langfuse_secret_key",
        )
        secrets = {
            value
            for fields in (payload, credentials)
            for key in keys
            if isinstance(value := fields.get(key), str) and value
        }
        if _contains_secret(result, secrets):
            raise ImportJobError("source_connection_failed")
    except ImportJobError:
        raise
    except SourceConnectionError as exc:
        code = exc.code
        raise ImportJobError(
            code
            if code in SOURCE_CONNECTION_ERROR_CODES
            else "source_connection_failed"
        ) from None
    except Exception:
        raise ImportJobError("source_connection_failed") from None
    return credentials, datasource, result


@sensitive_variables()
def test_source_connection(space, user, payload):
    require_enabled()
    _, _, result = _connect(space, user, payload)
    return result


def scoped_jobs(space, user):
    jobs = TelemetryImportJob.objects.filter(space=space)
    if space.type != 2:
        jobs = jobs.filter(target_agent__observation_subject_binding__user_id=user.pk)
    return jobs


def _audit(job, user, action):
    SpaceOperationLog.objects.create(
        space_id=job.space_id,
        operator=user,
        category=SpaceOperationLog.CATEGORY_AGENT_ACCESS,
        action=f"{action}_telemetry_import",
        target_display=job.uuid,
    )


@sensitive_variables()
def create_job(space, user, payload):
    require_enabled()
    get_default_registry().get(payload["source_type"])
    agent = (
        Agent.objects.select_related("observation_subject_binding")
        .filter(
            space=space, uuid=payload["target_agent_uuid"], gmt_deleted__isnull=True
        )
        .first()
    )
    if agent is None:
        raise ImportJobError("target_agent_not_found", 404)
    if space.type != 2 and agent.observation_subject_binding.user_id != user.pk:
        raise ImportJobError("target_agent_not_owned", 403)
    rate = payload.get("rate_limit_rps", 5.0)
    if not valid_source_rate(rate):
        raise ImportJobError("invalid_rate_limit")
    credentials, datasource, info = _connect(space, user, payload)
    project_id = payload.get("source_project_id")
    projects = info["projects"]
    if not project_id and len(projects) == 1:
        project_id = projects[0]["id"]
    project = next(
        (project for project in projects if project["id"] == project_id), None
    )
    if project is None:
        raise ImportJobError("source_project_selection_required")
    source_type = payload["source_type"]
    source_host = info["canonical_origin"]
    source_config = {
        key: info[key]
        for key in ("api_generation", "scores_api_generation")
        if key in info
    }
    with transaction.atomic():
        require_space_permission(
            user=user,
            space_id=space.uuid,
            permission=TELEMETRY_HISTORY_IMPORT_MANAGE,
        )
        job = TelemetryImportJob.objects.create(
            space=space,
            creator=user,
            target_agent=agent,
            source_type=source_type,
            credential_source=(
                TelemetryImportJob.CredentialSource.SPACE_DATASOURCE
                if datasource
                else TelemetryImportJob.CredentialSource.MANUAL
            ),
            source_datasource_id=datasource.pk if datasource else None,
            source_host=source_host,
            source_project_id=project_id,
            source_project_name=project["name"],
            source_namespace={
                "source_type": source_type,
                "canonical_source_origin": source_host,
                "source_project_id": project_id,
                "target_agent_uuid": str(agent.uuid),
            },
            source_config=source_config,
            credentials_ciphertext=encrypt_job_credentials(credentials),
            window_from=payload["window_from"],
            window_to=payload["window_to"],
            rate_limit_rps=rate,
        )
        _audit(job, user, "create")
    return job


def get_job(space, user, job_uuid, *, lock=False):
    query = scoped_jobs(space, user)
    if lock:
        query = query.select_for_update()
    job = query.filter(uuid=job_uuid).first()
    if job is None:
        raise ImportJobError("telemetry_import_not_found", 404)
    return job


def _require_state(job, states):
    if job.state not in states:
        raise InvalidJobStateError()


def _save_job(job, *fields):
    job.save(update_fields=[*fields, "gmt_modified"])


def check_job(space, user, job_uuid):
    require_enabled()
    job = get_job(space, user, job_uuid)
    _require_state(job, (State.DRAFT, State.READY))
    try:
        result = run_preflight_checks(
            job, user, get_default_registry().get(job.source_type)
        )
    except CheckStaleError as exc:
        raise InvalidJobStateError("telemetry_import_changed_during_check") from exc
    with transaction.atomic():
        require_space_permission(
            user=user,
            space_id=space.uuid,
            permission=TELEMETRY_HISTORY_IMPORT_MANAGE,
        )
        current = get_job(space, user, job_uuid, lock=True)
        _require_state(current, (State.DRAFT, State.READY))
        if (
            current.state != job.state
            or current.preflight_result != job.preflight_result
        ):
            raise InvalidJobStateError("telemetry_import_changed_during_check")
        current.preflight_result = result
        current.state = State.READY if result["passed"] else State.DRAFT
        _save_job(current, "state", "preflight_result")
    return current


def _retouch_wake_file():
    try:
        touch_wake_file()
    except (OSError, ValueError):
        logger.warning(
            "Could not signal the telemetry import worker after queue commit"
        )


def _queue(job, *, preserve_audit=False):
    job.state = State.QUEUED
    job.lease_owner = ""
    job.lease_expires_at = None
    # The last heartbeat remains evidence of prior work until the next claim.
    job.finished_at = None
    fields = [
        "state",
        "lease_owner",
        "lease_expires_at",
        "finished_at",
    ]
    if not preserve_audit:
        job.report_summary = {}
        job.last_error_code = ""
        job.last_error_message = ""
        fields.extend(("report_summary", "last_error_code", "last_error_message"))
    _save_job(job, *fields)
    try:
        # Fail the transaction if the configured wake file cannot be touched.
        touch_wake_file()
    except (OSError, ValueError):
        raise ImportJobError("wake_path_unwritable", 409) from None
    # Signal again after commit so a poll during this transaction is harmless.
    transaction.on_commit(_retouch_wake_file)


def _require_credentials(job):
    try:
        decrypt_job_credentials(job.credentials_ciphertext)
    except JobCredentialsError as exc:
        raise InvalidJobStateError(str(exc)) from None


def _block_queue(errors):
    if errors:
        raise ImportJobError("telemetry_import_preflight_blocked", 409, blockers=errors)


@transaction.atomic
def reset_retryable_traces_on_claim(job, *, now=None):
    """Reset outcomes in the worker's transaction that claims the queued retry."""
    retryable = job.traces.filter(delivery_state__in=RETRYABLE_OUTCOMES)
    reset = {"attempts": 0, "error_category": "", "gmt_modified": now or timezone.now()}
    # Reconcile previous writes before redispatch. Source failures need a fetch.
    retryable.exclude(delivery_state=Delivery.SOURCE_FAILED).update(
        delivery_state=Delivery.DELIVERY_UNCERTAIN, **reset
    )
    retryable.filter(delivery_state=Delivery.SOURCE_FAILED).update(
        delivery_state=Delivery.DISCOVERED, **reset
    )

    counts = Counter()
    stage_failures = Counter()
    outcomes = (
        job.traces.order_by()
        .values("stage_id", "delivery_state")
        .annotate(count=Count("pk"))
    )
    for outcome in outcomes:
        state = outcome["delivery_state"]
        count = outcome["count"]
        counts[state] += count
        if state in FAILED_OUTCOMES:
            stage_failures[outcome["stage_id"]] += count

    counters = {
        **job.counters,
        "discovered": sum(counts.values()),
        "failed": sum(stage_failures.values()),
        "verified": counts[Delivery.VERIFIED],
    }
    already_present = counts[Delivery.ALREADY_PRESENT]
    if already_present or "already_present" in counters:
        counters["already_present"] = already_present
    if "consecutive_verify_mismatches" in counters:
        counters["consecutive_verify_mismatches"] = 0

    changed_stages = []
    for stage in job.stages.only("failed_count"):
        failed = stage_failures[stage.pk]
        if stage.failed_count != failed:
            stage.failed_count = failed
            stage.gmt_modified = reset["gmt_modified"]
            changed_stages.append(stage)
    job.stages.bulk_update(changed_stages, ["failed_count", "gmt_modified"])

    job.report_summary = {}
    job.counters = counters
    job.last_error_code = ""
    job.last_error_message = ""
    _save_job(
        job, "report_summary", "counters", "last_error_code", "last_error_message"
    )


def transition_job(space, user, job_uuid, action):
    if action not in ("cancel", "close"):
        require_enabled()
    # SQLite ignores SELECT FOR UPDATE. Serialize transitions in the local process.
    lock = _sqlite_transition_lock if connection.vendor == "sqlite" else nullcontext()
    with lock, transaction.atomic():
        return _transition_job(space, user, job_uuid, action)


def _transition_job(space, user, job_uuid, action):
    # A consistent Space-then-job lock order serializes active-state changes.
    space = Space.objects.select_for_update().filter(pk=space.pk).first()
    if space is None:
        raise ImportJobError("telemetry_import_not_found", 404)
    require_space_permission(
        user=user,
        space_id=space.uuid,
        permission=TELEMETRY_HISTORY_IMPORT_MANAGE,
    )
    job = get_job(space, user, job_uuid, lock=True)
    if action == "start":
        if job.state == State.DRAFT and job.preflight_result:
            raise InvalidJobStateError("telemetry_import_check_required")
        _require_state(job, (State.READY,))
        _require_credentials(job)
        get_default_registry().get(job.source_type)
        estimate = job.preflight_result.get("estimate")
        if not job.preflight_result.get("passed") or estimate is None:
            raise InvalidJobStateError("telemetry_import_check_required")
        _block_queue(preflight_blockers(job, user, estimate, lock_active=True))
        warnings = job.preflight_result.get("warnings", [])
        if OVERLAPPING_SOURCE_WINDOW not in warnings and has_overlapping_peer(job):
            raise InvalidJobStateError("telemetry_import_check_required")
        _queue(job)
        _audit(job, user, "start")
    elif action == "resume":
        _require_state(job, (State.PAUSED,))
        _require_credentials(job)
        get_default_registry().get(job.source_type)
        if job.traces.exists() or job.stages.exists():
            _block_queue(queue_blockers(job, user, lock_active=True))
        else:
            estimate = job.preflight_result.get("estimate")
            _block_queue(preflight_blockers(job, user, estimate, lock_active=True))
        _queue(job, preserve_audit=True)
    elif action == "retry-failed":
        _require_state(job, (State.FAILED, State.COMPLETED_WITH_ERRORS))
        _require_credentials(job)
        get_default_registry().get(job.source_type)
        _block_queue(queue_blockers(job, user, lock_active=True))
        if not job.traces.filter(delivery_state__in=RETRYABLE_OUTCOMES).exists():
            raise InvalidJobStateError("no_retryable_traces")
        _queue(job, preserve_audit=True)
    elif action == "pause":
        _require_state(job, (State.QUEUED, State.RUNNING))
        job.state = State.PAUSED if job.state == State.QUEUED else State.PAUSING
        _save_job(job, "state")
    elif action == "cancel":
        _require_state(job, (*IDLE_CANCEL_STATES, State.RUNNING, State.PAUSING))
        if job.state in IDLE_CANCEL_STATES:
            job.state = State.CANCELLED
            job.finished_at = timezone.now()
            erase_job_credentials(job)
        else:
            require_enabled()
            job.state = State.CANCELLING
        _save_job(job, "state", "finished_at")
        _audit(job, user, "cancel")
    elif action == "close":
        _require_state(job, TERMINAL_STATES)
        if job.state != State.CANCELLED or has_execution_evidence(job):
            job.report_summary = {**job.report_summary, "execution_outcome": job.state}
        job.state = State.CLOSED
        job.closed_at = timezone.now()
        erase_job_credentials(job)
        _save_job(job, "state", "closed_at", "report_summary")
        _audit(job, user, "close")
        # A report failure must never roll back credential erasure.
        transaction.on_commit(lambda: persist_closed_report(job.pk), robust=True)
    else:
        raise ValueError("Unknown telemetry import action")
    return job
