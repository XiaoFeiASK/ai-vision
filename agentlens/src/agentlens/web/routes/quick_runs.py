"""Platform-token-only trusted quick orchestration; end-user ACL lives in Django."""

from typing import Annotated

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter
from sqlalchemy import select

from agentlens.domain.errors import NotFound
from agentlens.infra.ob.models import TaskModel
from agentlens.service.datasource.signoz import TraceStore
from agentlens.service.diagnosis_record_store import DiagnosisRecordStore
from agentlens.service.quick_runs import (
    preflight,
    public_catalog,
    run_quick,
    saved_options,
    task_context,
    validate_plan_current,
)
from agentlens.service.trace_run_history import trace_run_history
from agentlens.web.deps import SessionDep, SettingsDep, get_record_store, get_trace_store
from agentlens.web.routes.diagnoser import TableDep, ensure_diagnoser_presets
from agentlens.web.schemas.common import LocalDateTime
from agentlens.web.schemas.diagnosis_record import record_detail_out

router = APIRouter(prefix="/api/v1/quick-runs", tags=["quick-runs"])
diagnosis_runs_router = APIRouter(prefix="/api/v1/runs", tags=["diagnosis-runs"])
TraceDep = Annotated[TraceStore, Depends(get_trace_store)]
_task_start_time = TypeAdapter(LocalDateTime | None)


class PreflightInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    space_uuid: str
    agent_uuid: str
    dataset_spec: dict
    trace_ids: list[str] = Field(min_length=1, max_length=10)
    builtin_keys: list[str] = Field(default_factory=list)
    scene_key: str = "quick_runtime"
    model_connection_uuid: str | None = None
    before_task_uuid: str | None = None


class RunInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    receipt_uuid: str = Field(pattern=r"^[a-f0-9]{32}$")
    request_identity: str = Field(pattern=r"^[a-f0-9]{64}$")
    input_digest: str = Field(pattern=r"^[a-f0-9]{64}$")
    plan_digest: str = Field(pattern=r"^[a-f0-9]{64}$")
    dataset_uuid: str = Field(pattern=r"^[a-f0-9]{32}$")
    job_uuid: str = Field(pattern=r"^[a-f0-9]{32}$")
    task_uuid: str = Field(pattern=r"^[a-f0-9]{32}$")
    plan: dict


class SavedScopeInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    space_uuid: str = Field(min_length=1, max_length=64)
    agent_uuid: str = Field(min_length=1, max_length=64)
    dataset_spec: dict


class SavedOptionsInput(SavedScopeInput):
    ensure_core_presets: bool = False


class SavedPreflightInput(SavedScopeInput):
    trace_ids: list[str] = Field(min_length=1, max_length=10)
    diagnoser_uuid: str = Field(pattern=r"^[A-Za-z0-9_-]{1,32}$")


@diagnosis_runs_router.post("/options")
def saved_choices(
    payload: SavedOptionsInput, session: SessionDep, table: TableDep, settings: SettingsDep
):
    if payload.ensure_core_presets:
        ensure_diagnoser_presets(
            table,
            payload.space_uuid,
            payload.agent_uuid,
            settings.default_builtin_scenario_list,
            include_core=True,
        )
    return saved_options(session, payload.model_dump(exclude={"ensure_core_presets"}))


@diagnosis_runs_router.post("/preflight")
def saved_check(payload: SavedPreflightInput, session: SessionDep, traces: TraceDep):
    return preflight(session, traces, payload.model_dump())


@router.get("/catalog")
def catalog():
    return public_catalog()


@router.post("/preflight")
def check(payload: PreflightInput, session: SessionDep, traces: TraceDep):
    return preflight(session, traces, payload.model_dump(exclude_none=True))


class TaskSchedulesInput(BaseModel):
    task_uuids: list[Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]] = Field(
        min_length=1, max_length=100
    )


def _task_schedules(session, uuids):
    return dict(
        session.execute(
            select(TaskModel.uuid, TaskModel.scheduled_at).where(TaskModel.uuid.in_(uuids))
        ).all()
    )


@diagnosis_runs_router.post("/task-schedules")
def task_schedules(payload: TaskSchedulesInput, session: SessionDep) -> dict[str, LocalDateTime]:
    """Batched platform backfill of durable ordering keys, including retained Tasks."""
    return _task_schedules(session, payload.task_uuids)


class AcceptedRun(BaseModel):
    dataset_uuid: str
    job_uuid: str
    task_uuid: str
    scheduled_at: LocalDateTime


@router.post("")
@diagnosis_runs_router.post("")
def create(payload: RunInput, session: SessionDep, traces: TraceDep) -> AcceptedRun:
    result = run_quick(session, traces, payload.model_dump())
    scheduled_at = _task_schedules(session, [result["task_uuid"]]).get(result["task_uuid"])
    if scheduled_at is None:
        raise NotFound("QUICK_RESOURCE_EXPIRED")
    return AcceptedRun(**result, scheduled_at=scheduled_at)


@router.get("/tasks/{uuid}/context")
def context(uuid: str, session: SessionDep):
    result = task_context(session, uuid)
    result["started_at"] = _task_start_time.dump_python(result["started_at"], mode="json")
    return result


class ValidateInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    plan: dict


@router.post("/validate")
@diagnosis_runs_router.post("/validate")
def validate(payload: ValidateInput, session: SessionDep, traces: TraceDep):
    validate_plan_current(session, traces, payload.plan)
    return {"valid": True}


class HistoryReceipt(BaseModel):
    dataset_spec: dict
    receipt_uuid: str = Field(pattern=r"^[a-f0-9]{32}$")
    job_uuid: str = Field(pattern=r"^[a-f0-9]{32}$")
    task_uuid: str = Field(pattern=r"^[a-f0-9]{32}$")
    dataset_uuid: str = Field(pattern=r"^[a-f0-9]{32}$")
    trace_ids: list[str] = Field(min_length=1, max_length=10)


class TraceHistoryInput(BaseModel):
    space_uuid: str = Field(min_length=1, max_length=64)
    agent_uuid: str = Field(min_length=1, max_length=64)
    trace_id: str = Field(pattern=r"^[A-Za-z0-9._:-]{1,128}$")
    receipts: list[HistoryReceipt] = Field(min_length=1, max_length=20)


@diagnosis_runs_router.post("/trace-history")
def history(
    payload: TraceHistoryInput,
    session: SessionDep,
    records: Annotated[DiagnosisRecordStore, Depends(get_record_store)],
):
    return trace_run_history(
        session, records, record_detail=record_detail_out, **payload.model_dump()
    )
