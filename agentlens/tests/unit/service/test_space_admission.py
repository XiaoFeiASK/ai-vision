"""Space admission and live diagnosis work snapshot."""

from datetime import datetime

import pytest

from agentlens.domain.errors import Conflict
from agentlens.infra.ob.models import JobModel, TaskModel
from agentlens.service.space_admission import (
    lock_space_write,
    read_space_work,
    seal_space,
    unseal_space,
)


def _job(space_uuid="admission-space"):
    now = datetime.now()
    return JobModel(
        uuid="admission-job",
        space_uuid=space_uuid,
        agent_uuid="admission-agent",
        name="manual",
        description="",
        trigger_type="manual",
        schedule_cron=None,
        status="enabled",
        dataset_uuid="admission-dataset",
        diagnoser_uuids=[],
        spec={},
        gmt_create=now,
        gmt_modified=now,
    )


def _task(status="pending"):
    now = datetime.now()
    return TaskModel(
        uuid="admission-task",
        job_uuid="admission-job",
        status=status,
        worker=None,
        scheduled_at=now,
        attempt=0,
        msg="",
        gmt_create=now,
        gmt_modified=now,
    )


def test_seal_counts_live_states_and_blocks_until_cleared(session):
    session.add(_job())
    task = _task()
    session.add(task)
    session.commit()

    work = read_space_work(session, "admission-space")
    assert work["queued"] == 1
    assert work["agents"] == [
        {
            "agent_uuid": "admission-agent",
            "active_schedules": 0,
            "queued": 1,
            "running": 0,
        }
    ]
    assert seal_space(session, "admission-space")["sealed"] is False

    task.status = "dispatched"
    session.commit()
    assert seal_space(session, "admission-space")["queued"] == 1

    task.status = "running"
    session.commit()
    running = seal_space(session, "admission-space")
    assert running["sealed"] is False
    assert running["running"] == 1

    task.status = "succeeded"
    session.commit()
    assert seal_space(session, "admission-space")["sealed"] is True
    with pytest.raises(Conflict):
        lock_space_write(session, "admission-space")
    unseal_space(session, "admission-space")
    lock_space_write(session, "admission-space")


def test_conditional_release_does_not_clear_a_later_seal(session):
    session.add(_job())
    session.commit()

    assert seal_space(session, "admission-space", "attempt-a")["sealed"] is True
    stale = seal_space(session, "admission-space", "attempt-b")
    assert stale["sealed"] is False
    assert stale["archived_by_other"] is True
    assert unseal_space(session, "admission-space", "attempt-b") == {
        "released": False,
        "sealed": True,
    }
    with pytest.raises(Conflict):
        lock_space_write(session, "admission-space")
    assert unseal_space(session, "admission-space", "attempt-a")["released"] is True
    assert seal_space(session, "admission-space", "attempt-c")["sealed"] is True
    assert unseal_space(session, "admission-space", "attempt-a") == {
        "released": False,
        "sealed": True,
    }
    with pytest.raises(Conflict):
        lock_space_write(session, "admission-space")
    assert unseal_space(session, "admission-space", "attempt-c")["released"] is True
    lock_space_write(session, "admission-space")


def test_live_task_without_job_is_counted_from_snapshot(session):
    now = datetime.now()
    session.add(
        TaskModel(
            uuid="orphan-task",
            job_uuid="deleted-job",
            status="pending",
            worker=None,
            scheduled_at=now,
            attempt=0,
            msg="",
            execution_snapshot={
                "job": {
                    "space_uuid": "admission-space",
                    "agent_uuid": "admission-agent",
                }
            },
            gmt_create=now,
            gmt_modified=now,
        )
    )
    session.commit()
    work = read_space_work(session, "admission-space")
    assert work["queued"] == 1
    assert work["agents"] == [
        {
            "agent_uuid": "admission-agent",
            "active_schedules": 0,
            "queued": 1,
            "running": 0,
        }
    ]
    assert seal_space(session, "admission-space", "attempt")["sealed"] is False


def test_early_release_prevents_a_late_seal(session):
    session.add(_job())
    session.commit()

    assert unseal_space(session, "admission-space", "attempt") == {
        "released": False,
        "sealed": False,
    }
    assert seal_space(session, "admission-space", "attempt")["sealed"] is False
    work = read_space_work(session, "admission-space")
    assert work["archived"] is False
    assert work["queued"] == 0
