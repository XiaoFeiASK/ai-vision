"""Per-Space write admission shared with the platform archive operation.

Writers hold the admission row lock for the transaction that creates or enables
diagnosis work. The archive operation locks the same row before it counts work
and seals the Space, so a commit cannot slip past the archive check.
"""

from types import SimpleNamespace

from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.dialects.mysql import insert as mysql_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session as OrmSession

from agentlens.domain.errors import Conflict
from agentlens.infra.ob.engine import is_lock_conflict
from agentlens.infra.ob.models import (
    JobModel,
    SpaceAdmissionCancelModel,
    SpaceAdmissionModel,
    TaskModel,
)

_LIVE_TASK_STATUSES = ("pending", "dispatched", "running")


def _select_admission(session, space_uuid: str, *, nowait: bool):
    query = select(SpaceAdmissionModel).where(
        SpaceAdmissionModel.space_uuid == space_uuid
    )
    query = query.with_for_update(nowait=nowait) if nowait else query.with_for_update()
    try:
        return session.scalar(query)
    except DBAPIError as exc:
        if nowait and is_lock_conflict(exc):
            raise Conflict("SPACE_WRITE_IN_PROGRESS") from None
        raise


def _lock_admission(session, space_uuid: str, *, nowait: bool = False):
    if not isinstance(session, OrmSession):
        return SimpleNamespace(archived=False)
    row = _select_admission(session, space_uuid, nowait=nowait)
    if row is not None:
        return row
    table = SpaceAdmissionModel.__table__
    if session.get_bind().dialect.name == "sqlite":
        statement = sqlite_insert(table).values(
            space_uuid=space_uuid, archived=False
        ).on_conflict_do_nothing()
    else:
        statement = mysql_insert(table).values(
            space_uuid=space_uuid, archived=False
        ).prefix_with("IGNORE")
    session.execute(statement)
    return _select_admission(session, space_uuid, nowait=nowait)


def lock_space_write(session, space_uuid: str):
    row = _lock_admission(session, space_uuid)
    if row.archived:
        raise Conflict("SPACE_ARCHIVED")
    return row


def space_write_allowed(session, space_uuid: str) -> bool:
    return not _lock_admission(session, space_uuid).archived


def space_work_summary(session, space_uuid: str) -> dict:
    schedules = {
        agent_uuid: count
        for agent_uuid, count in session.execute(
            select(JobModel.agent_uuid, func.count())
            .where(
                JobModel.space_uuid == space_uuid,
                JobModel.status == "enabled",
                JobModel.trigger_type == "schedule",
            )
            .group_by(JobModel.agent_uuid)
        )
    }
    job_present = JobModel.uuid.is_not(None)
    snapshot_space = TaskModel.execution_snapshot["job"]["space_uuid"].as_string()
    snapshot_agent = TaskModel.execution_snapshot["job"]["agent_uuid"].as_string()
    agent_expr = case(
        (job_present, JobModel.agent_uuid), else_=snapshot_agent
    )
    counts: dict[str, dict[str, int]] = {}
    for agent_uuid, status, total in session.execute(
        select(agent_expr, TaskModel.status, func.count())
        .select_from(TaskModel)
        .outerjoin(JobModel, JobModel.uuid == TaskModel.job_uuid)
        .where(
            or_(
                JobModel.space_uuid == space_uuid,
                and_(
                    JobModel.uuid.is_(None),
                    snapshot_space == space_uuid,
                ),
            ),
            TaskModel.status.in_(_LIVE_TASK_STATUSES),
        )
        .group_by(agent_expr, TaskModel.status)
    ):
        agent_uuid = agent_uuid or ""
        counts.setdefault(agent_uuid, {"queued": 0, "running": 0})
        if status == "running":
            counts[agent_uuid]["running"] += total
        else:
            counts[agent_uuid]["queued"] += total
    agents = []
    for agent_uuid in sorted(set(schedules) | set(counts)):
        queued = counts.get(agent_uuid, {}).get("queued", 0)
        running = counts.get(agent_uuid, {}).get("running", 0)
        active_schedules = schedules.get(agent_uuid, 0)
        if active_schedules or queued or running:
            agents.append(
                {
                    "agent_uuid": agent_uuid,
                    "active_schedules": active_schedules,
                    "queued": queued,
                    "running": running,
                }
            )
    return {
        "active_schedules": sum(item["active_schedules"] for item in agents),
        "queued": sum(item["queued"] for item in agents),
        "running": sum(item["running"] for item in agents),
        "agents": agents,
    }


def read_space_work(session, space_uuid: str) -> dict:
    try:
        row = _lock_admission(session, space_uuid, nowait=True)
    except Conflict:
        return {
            "busy": True,
            "archived": False,
            "active_schedules": 0,
            "queued": 0,
            "running": 0,
            "agents": [],
        }
    summary = space_work_summary(session, space_uuid)
    return {
        "busy": False,
        "archived": bool(row.archived),
        **summary,
    }


def _cancelled(session, space_uuid: str, operation_id: str | None) -> bool:
    return (
        operation_id is not None
        and session.get(
            SpaceAdmissionCancelModel, (space_uuid, operation_id)
        )
        is not None
    )


def _remember_cancel(session, space_uuid: str, operation_id: str | None) -> None:
    if operation_id is None:
        return
    if not _cancelled(session, space_uuid, operation_id):
        session.add(
            SpaceAdmissionCancelModel(
                space_uuid=space_uuid, operation_id=operation_id
            )
        )


def seal_space(session, space_uuid: str, operation_id: str | None = None) -> dict:
    row = _lock_admission(session, space_uuid, nowait=True)
    if _cancelled(session, space_uuid, operation_id):
        session.commit()
        return {
            "sealed": False,
            "cancelled": True,
            "active_schedules": 0,
            "queued": 0,
            "running": 0,
            "agents": [],
        }
    summary = space_work_summary(session, space_uuid)
    if (
        summary["active_schedules"]
        or summary["queued"]
        or summary["running"]
    ):
        return {"sealed": False, **summary}
    if row.archived:
        if row.seal_id == operation_id:
            return {
                "sealed": True,
                "active_schedules": 0,
                "queued": 0,
                "running": 0,
                "agents": [],
            }
        return {"sealed": False, "archived_by_other": True, **summary}
    row.archived = True
    row.seal_id = operation_id
    session.commit()
    return {
        "sealed": True,
        "active_schedules": 0,
        "queued": 0,
        "running": 0,
        "agents": [],
    }


def unseal_space(
    session, space_uuid: str, operation_id: str | None = None
) -> dict:
    row = _lock_admission(session, space_uuid)
    if operation_id is not None and row.seal_id != operation_id:
        _remember_cancel(session, space_uuid, operation_id)
        sealed = bool(row.archived)
        session.commit()
        return {"released": False, "sealed": sealed}
    row.archived = False
    row.seal_id = None
    session.commit()
    return {"released": True, "sealed": False}
