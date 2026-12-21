"""Archive a Space while keeping its stored data.

An archive is owner-only. The Space disappears from active listings and its
credentials are revoked so new ingestion stops. Stored telemetry and the rows
that describe it stay; restore and permanent deletion are out of scope here.

Row locks follow the shared observation order:
Space -> SpaceObservationCredential -> DataSource(pk) -> ObservationUpstreamKeyCleanup.
"""

import logging
from contextlib import contextmanager
from datetime import timedelta
from uuid import uuid4

import requests
from django.conf import settings
from django.db import DatabaseError, connection, transaction
from django.db.models import Q
from django.utils import timezone

from apps.core.models import (
    Agent,
    AgentInstallation,
    DataSource,
    Space,
    SpaceArchiveAttempt,
    SpaceKey,
    SpaceObservationCredential,
    SpaceObservationProject,
)
from apps.core.services.credential_provider import LangfuseCredentialProvider
from apps.core.services.credential_service import (
    _stage_upstream_key_cleanup,
    _try_clear_upstream_key_cleanup,
)

logger = logging.getLogger(__name__)


class SpaceArchiveBlocked(Exception):
    def __init__(self, error_key: str, *, status: int = 409, details=None):
        self.error_key = error_key
        self.status = status
        self.details = details
        super().__init__(error_key)


def _agentlens_admission(
    space, action: str, method: str = "GET", operation_id: str | None = None
) -> dict:
    url = (
        settings.AGENTLENS_BASE_URL.rstrip("/")
        + f"/api/v1/space-admission/{space.uuid}/{action}"
    )
    try:
        response = requests.request(
            method,
            url,
            headers={"x-antmonitor-token": settings.AGENTLENS_TOKEN},
            params={"operation_id": operation_id} if operation_id else None,
            timeout=15,
        )
        payload = response.json()
    except (requests.RequestException, ValueError) as exc:
        raise SpaceArchiveBlocked(
            "SPACE_DIAGNOSIS_SCHEDULE_CHECK_FAILED", status=503
        ) from exc
    if response.status_code == 409:
        raise SpaceArchiveBlocked("SPACE_WRITE_IN_PROGRESS", status=409)
    if not response.ok or not isinstance(payload, dict):
        raise SpaceArchiveBlocked(
            "SPACE_DIAGNOSIS_SCHEDULE_CHECK_FAILED", status=503
        )
    return payload


def _admission_work(payload: dict, space) -> dict:
    counts = {
        "active_schedules": payload.get("active_schedules"),
        "queued": payload.get("queued"),
        "running": payload.get("running"),
    }
    items = payload.get("agents")
    if (
        not isinstance(items, list)
        or any(
            not isinstance(value, int) or value < 0 for value in counts.values()
        )
    ):
        raise SpaceArchiveBlocked(
            "SPACE_DIAGNOSIS_SCHEDULE_CHECK_FAILED", status=503
        )
    names = dict(
        Agent.objects.filter(space=space).values_list("uuid", "name")
    )
    agents = []
    for item in items:
        if not isinstance(item, dict):
            raise SpaceArchiveBlocked(
                "SPACE_DIAGNOSIS_SCHEDULE_CHECK_FAILED", status=503
            )
        agent_uuid = item.get("agent_uuid")
        values = {
            key: item.get(key)
            for key in ("active_schedules", "queued", "running")
        }
        if (
            not isinstance(agent_uuid, str)
            or any(
                not isinstance(value, int) or value < 0
                for value in values.values()
            )
        ):
            raise SpaceArchiveBlocked(
                "SPACE_DIAGNOSIS_SCHEDULE_CHECK_FAILED", status=503
            )
        agents.append(
            {
                "agent_uuid": agent_uuid,
                "agent_name": names.get(agent_uuid, agent_uuid),
                **values,
            }
        )
    return {
        **counts,
        "agents": agents,
    }


def diagnosis_archive_work(space) -> dict:
    """Read active schedules and live tasks from one AgentLens snapshot."""
    payload = _agentlens_admission(space, "work")
    work = _admission_work(payload, space)
    work["write_in_progress"] = bool(payload.get("busy") or payload.get("archived"))
    return work


def ensure_no_enabled_diagnosis_schedules(space) -> None:
    """Refuse archive while scheduled or outstanding diagnosis work remains."""
    work = diagnosis_archive_work(space)
    if work["write_in_progress"]:
        raise SpaceArchiveBlocked("SPACE_WRITE_IN_PROGRESS", details=work)
    if work["active_schedules"]:
        raise SpaceArchiveBlocked(
            "SPACE_ACTIVE_DIAGNOSIS_SCHEDULES", details=work
        )
    if work["queued"] or work["running"]:
        raise SpaceArchiveBlocked("SPACE_OUTSTANDING_DIAGNOSES", details=work)


def seal_diagnosis_archive_work(space, operation_id: str) -> None:
    """Atomically seal AgentLens work admission for this Space attempt."""
    payload = _agentlens_admission(
        space, "seal", method="POST", operation_id=operation_id
    )
    if payload.get("sealed") is True:
        return
    if payload.get("sealed") is not False:
        raise SpaceArchiveBlocked(
            "SPACE_DIAGNOSIS_SCHEDULE_CHECK_FAILED", status=503
        )
    work = _admission_work(payload, space)
    if work["active_schedules"]:
        raise SpaceArchiveBlocked(
            "SPACE_ACTIVE_DIAGNOSIS_SCHEDULES", details=work
        )
    if work["queued"] or work["running"]:
        raise SpaceArchiveBlocked("SPACE_OUTSTANDING_DIAGNOSES", details=work)
    raise SpaceArchiveBlocked(
        "SPACE_DIAGNOSIS_SCHEDULE_CHECK_FAILED", status=503
    )


def _lock_is_busy(exc: DatabaseError) -> bool:
    for source in (exc, getattr(exc, "__cause__", None)):
        args = getattr(source, "args", ())
        if args and args[0] in {1205, 1213, 3572, 6235}:
            return True
    text = str(exc)
    return any(code in text for code in ("1205", "1213", "3572", "6235", "NOWAIT"))


@contextmanager
def _archive_recovery_lock(space):
    features = connection.features
    with transaction.atomic():
        if features.has_select_for_update_skip_locked:
            locked = (
                Space.objects.select_for_update(skip_locked=True)
                .filter(pk=space.pk, status=1, gmt_deleted__isnull=True)
                .first()
            )
        else:
            try:
                query = Space.objects.select_for_update(
                    nowait=features.has_select_for_update_nowait
                )
                locked = query.filter(
                    pk=space.pk, status=1, gmt_deleted__isnull=True
                ).first()
            except DatabaseError as exc:
                if not _lock_is_busy(exc):
                    raise
                locked = None
        yield locked


def _attempt_needs_recovery(attempt) -> bool:
    return (
        attempt.status == "failed"
        or attempt.lease_until is None
        or attempt.lease_until <= timezone.now()
    )


def claim_archive_attempt(space, operation_id: str) -> bool:
    attempt = (
        SpaceArchiveAttempt.objects.select_for_update()
        .filter(space=space, operation_id=operation_id)
        .first()
    )
    if attempt is None or attempt.status != "active":
        return False
    attempt.lease_until = timezone.now() + timedelta(minutes=5)
    attempt.save(update_fields=["lease_until"])
    return True


def register_archive_attempt(space) -> str:
    operation_id = uuid4().hex
    SpaceArchiveAttempt.objects.create(
        space=space,
        operation_id=operation_id,
        status="active",
        lease_until=timezone.now() + timedelta(minutes=5),
    )
    return operation_id


def mark_archive_attempt_failed(operation_id: str) -> None:
    SpaceArchiveAttempt.objects.filter(operation_id=operation_id).update(
        status="failed"
    )


def discard_archive_attempt(operation_id: str) -> None:
    SpaceArchiveAttempt.objects.filter(operation_id=operation_id).delete()


def has_unresolved_archive_attempts(space) -> bool:
    return SpaceArchiveAttempt.objects.filter(space=space).exists()


def _release_under_space_lock(space, operation_id: str) -> bool:
    attempt = SpaceArchiveAttempt.objects.filter(
        space=space, operation_id=operation_id
    ).first()
    if attempt is None or not _attempt_needs_recovery(attempt):
        return False
    for attempt_number in range(3):
        try:
            _agentlens_admission(
                space, "unseal", method="POST", operation_id=operation_id
            )
        except SpaceArchiveBlocked:
            if attempt_number == 2:
                logger.exception(
                    "Failed to release AgentLens admission seal %s for %s",
                    operation_id,
                    space.uuid,
                )
        else:
            discard_archive_attempt(operation_id)
            return True
    return False


def release_archive_attempt(space, operation_id: str) -> bool:
    with _archive_recovery_lock(space) as locked:
        if locked is None:
            return False
        return _release_under_space_lock(space, operation_id)


def reconcile_archive_attempts_locked(space, *, exclude: str | None = None) -> None:
    attempts = (
        SpaceArchiveAttempt.objects.filter(space=space)
        .filter(
            Q(status="failed")
            | Q(lease_until__lt=timezone.now())
            | Q(lease_until__isnull=True)
        )
        .exclude(operation_id=exclude)
    )
    for operation_id in list(attempts.values_list("operation_id", flat=True)):
        _release_under_space_lock(space, operation_id)


def reconcile_archive_attempts(space, *, exclude: str | None = None) -> None:
    """Release failed or abandoned attempt seals when AgentLens is reachable.

    Takes the same Space row lock as archive with NOWAIT so recovery defers
    while archive holds its transaction open instead of releasing its seal.
    """
    if not SpaceArchiveAttempt.objects.filter(space=space).exists():
        return
    with _archive_recovery_lock(space) as locked:
        if locked is None:
            return
        reconcile_archive_attempts_locked(space, exclude=exclude)

def archive_space(space, *, now=None) -> int:
    """Archive the Space and revoke its credentials.

    The database changes commit together. Upstream Langfuse keys are deleted
    after the commit; a failed deletion stays in the durable cleanup queue for
    the existing retry command.
    """
    now = now or timezone.now()
    upstream_credentials: list[tuple[SpaceObservationProject, str, str]] = []
    with transaction.atomic():
        locked_space = Space.objects.select_for_update().get(pk=space.pk)
        locked_space.status = 2
        locked_space.gmt_deleted = now
        locked_space.save(update_fields=["status", "gmt_deleted", "gmt_modified"])

        SpaceKey.all_objects.filter(
            space=locked_space, gmt_deleted__isnull=True
        ).update(
            enabled=False,
            gmt_deleted=now,
            gmt_modified=now,
        )
        AgentInstallation.objects.filter(
            agent__space=locked_space, enabled=True
        ).update(
            enabled=False,
            gmt_modified=now,
        )

        projects = list(
            SpaceObservationProject.objects.filter(
                space=locked_space, gmt_deleted__isnull=True
            )
            .select_related("endpoint_config")
            .order_by("pk")
        )
        project_ids = [project.pk for project in projects]
        credentials = list(
            SpaceObservationCredential.objects.select_for_update()
            .filter(
                space_observation_project_id__in=project_ids,
                status=1,
                gmt_deleted__isnull=True,
            )
            .order_by("pk")
        )
        datasources = (
            list(
                DataSource.objects.select_for_update()
                .filter(
                    datasource_type="traces",
                    source_system="langfuse",
                    gmt_deleted__isnull=True,
                )
                .order_by("pk")
            )
            if credentials
            else []
        )
        credentials_by_project: dict[int, list[SpaceObservationCredential]] = {}
        for credential in credentials:
            credentials_by_project.setdefault(
                credential.space_observation_project_id, []
            ).append(credential)
        for project in projects:
            for credential in credentials_by_project.get(project.pk, []):
                for datasource in datasources:
                    config = (
                        datasource.config
                        if isinstance(datasource.config, dict)
                        else {}
                    )
                    if config.get("langfuse_public_key") != credential.public_key:
                        continue
                    if (
                        Agent.objects.filter(
                            agent_type_id=datasource.agent_type_id,
                            space__status=1,
                            space__gmt_deleted__isnull=True,
                            gmt_deleted__isnull=True,
                        )
                        .exclude(space=space)
                        .exists()
                    ):
                        raise SpaceArchiveBlocked(
                            "SPACE_ARCHIVE_LIVE_DATASOURCE"
                        )
                    updated = dict(config)
                    updated["langfuse_public_key"] = ""
                    updated["langfuse_secret_key"] = ""
                    datasource.config = updated
                    datasource.save(update_fields=["config", "gmt_modified"])
                if project.upstream_project_id:
                    upstream_id = credential.upstream_api_key_id or ""
                    _stage_upstream_key_cleanup(
                        project, upstream_id, credential.public_key
                    )
                    upstream_credentials.append(
                        (project, upstream_id, credential.public_key)
                    )
                credential.status = 0
                credential.gmt_deleted = now
                credential.save(
                    update_fields=["status", "gmt_deleted", "gmt_modified"]
                )
        space.status = locked_space.status
        space.gmt_deleted = locked_space.gmt_deleted
        space.gmt_modified = locked_space.gmt_modified

    if upstream_credentials:
        # The caller still owns an open transaction. Dispatch upstream deletion
        # only after the outermost commit; the staged cleanup records remain
        # the durable fallback if the process stops or the deletion fails.
        transaction.on_commit(
            lambda entries=list(upstream_credentials): _revoke_upstream_keys(entries)
        )
    return len(upstream_credentials)


def _revoke_upstream_keys(entries) -> None:
    for project, upstream_id, public_key in entries:
        _delete_upstream_key(project, upstream_id, public_key)


def _delete_upstream_key(project, upstream_id: str, public_key: str) -> None:
    try:
        endpoint = project.endpoint_config
        provider = LangfuseCredentialProvider(
            base_url=endpoint.base_url,
            admin_public_key=endpoint.admin_public_key or "",
            admin_secret_ciphertext=endpoint.admin_secret_ciphertext or "",
        )
        key_id = upstream_id or provider.find_api_key_id(
            project.upstream_project_id, public_key
        )
        if key_id:
            removed = provider.delete_api_key(project.upstream_project_id, key_id)
            if not removed:
                remaining = provider.find_api_key_id(
                    project.upstream_project_id, public_key
                )
                if remaining:
                    return
        _try_clear_upstream_key_cleanup(project, public_key)
    except Exception:
        logger.warning(
            "Failed to revoke archived Space upstream observation key",
            exc_info=True,
        )
