"""AgentLens-side Space admission controls for Archive."""

from fastapi import APIRouter, Query

from agentlens.service.space_admission import (
    read_space_work,
    seal_space,
    unseal_space,
)
from agentlens.web.deps import SessionDep

router = APIRouter(prefix="/api/v1/space-admission", tags=["space-admission"])


@router.get("/{space_uuid}/work")
def work(space_uuid: str, session: SessionDep) -> dict:
    return read_space_work(session, space_uuid)


@router.post("/{space_uuid}/seal")
def seal(
    space_uuid: str,
    session: SessionDep,
    operation_id: str | None = Query(default=None, max_length=64),
) -> dict:
    return seal_space(session, space_uuid, operation_id)


@router.post("/{space_uuid}/unseal")
def unseal(
    space_uuid: str,
    session: SessionDep,
    operation_id: str | None = Query(default=None, max_length=64),
) -> dict:
    return unseal_space(session, space_uuid, operation_id)
