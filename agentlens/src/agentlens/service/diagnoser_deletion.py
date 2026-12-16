"""Remove a diagnoser and its confirmed job bindings as one transaction."""

import json
from datetime import datetime

from sqlalchemy import func, select
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from agentlens.domain.enums import DiagnoserType, JobStatus
from agentlens.domain.errors import Conflict, NotFound
from agentlens.infra.ob.engine import is_lock_conflict
from agentlens.infra.ob.models import DiagnoserModel, JobModel


def delete_diagnoser(
    session: Session,
    uuid: str,
    *,
    unbind_jobs: bool,
    confirmed_jobs: dict[str, str],
    modifier: str | None,
) -> None:
    try:
        # Match edits and task creation: wait for the confirmed Jobs before
        # locking the Diagnoser. Never take Job locks outside its saved scope.
        if unbind_jobs and confirmed_jobs:
            scope = session.execute(
                select(DiagnoserModel.space_uuid, DiagnoserModel.agent_uuid).where(
                    DiagnoserModel.uuid == uuid
                )
            ).one_or_none()
            if scope is None:
                raise NotFound(f"diagnoser {uuid!r} not found")
            session.scalars(
                select(JobModel.id)
                .where(
                    JobModel.space_uuid == scope.space_uuid,
                    JobModel.agent_uuid == scope.agent_uuid,
                    JobModel.uuid.in_(confirmed_jobs),
                )
                .order_by(JobModel.id)
                .with_for_update()
            ).all()

        # Binding writers must hold this lock to add a reference.
        diagnoser = session.scalar(
            select(DiagnoserModel)
            .where(DiagnoserModel.uuid == uuid)
            .with_for_update(nowait=True)
            .execution_options(populate_existing=True)
        )
        if diagnoser is None:
            raise NotFound(f"diagnoser {uuid!r} not found")
        if unbind_jobs and diagnoser.type != DiagnoserType.CUSTOM.value:
            raise Conflict("automatic job unbinding requires a custom diagnoser")

        # Recheck current references, including new Jobs absent from the dialog.
        # Waiting for a late writer here would invert the lock order again.
        jobs = session.scalars(
            select(JobModel)
            .where(
                JobModel.space_uuid == diagnoser.space_uuid,
                JobModel.agent_uuid == diagnoser.agent_uuid,
                func.json_contains(JobModel.diagnoser_uuids, json.dumps(diagnoser.uuid)),
            )
            .order_by(JobModel.id)
            .with_for_update(nowait=True)
            .execution_options(populate_existing=True)
        )
        for job in jobs:
            if not unbind_jobs:
                raise Conflict(f"diagnoser {uuid!r} is referenced by job {job.uuid!r}")
            if (job.spec or {}).get("managed_by") == "aivision.quick_diagnosis":
                raise Conflict(f"managed quick job {job.uuid!r} cannot be edited")
            remaining = [item for item in job.diagnoser_uuids if item != diagnoser.uuid]
            if job.uuid not in confirmed_jobs or (
                not remaining and confirmed_jobs[job.uuid] != "disable"
            ):
                raise Conflict("affected jobs changed; review bindings before retrying deletion")
            job.diagnoser_uuids = remaining
            if not remaining:
                job.status = JobStatus.DISABLED.value
            if modifier:
                job.modifier = modifier
                job.creator = job.creator or modifier
            job.gmt_modified = datetime.now()

        session.delete(diagnoser)
        session.commit()
    except DBAPIError as exc:
        session.rollback()
        if is_lock_conflict(exc):
            raise Conflict("job bindings are being updated; retry deletion") from None
        raise
    except Exception:
        session.rollback()
        raise
