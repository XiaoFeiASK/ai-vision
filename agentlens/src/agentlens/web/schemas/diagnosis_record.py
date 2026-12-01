from typing import Any

from pydantic import BaseModel

from agentlens.domain.enums import ExecutionStatus, ReviewStatus, TargetType, Verdict
from agentlens.service.execution_snapshot import record_snapshot_definition
from agentlens.web.schemas.common import LocalDateTime
from agentlens.web.schemas.feedback import FeedbackContent


class MetricOut(BaseModel):
    name: str
    verdict: Verdict
    reason: str
    evidence: dict[str, Any]


class ExecutionOut(BaseModel):
    status: ExecutionStatus
    code: str
    msg: str
    evidence: dict[str, Any]


class DiagnosisRecordListItemOut(BaseModel):
    space_uuid: str = ""
    diagnoser_definition: dict[str, Any] | None = None
    uuid: str
    task_uuid: str
    job_uuid: str
    diagnoser_uuid: str
    diagnoser_version: str
    target_type: TargetType
    target_id: str
    owner_id: str | None
    exp_ver_id: str
    model: str
    verdict: Verdict
    review_status: ReviewStatus
    summary: str
    reviewed_at: LocalDateTime | None
    diagnosed_at: LocalDateTime | None
    target_created_at: LocalDateTime | None


class DiagnosisRecordOut(BaseModel):
    space_uuid: str = ""
    diagnoser_definition: dict[str, Any] | None = None
    uuid: str
    task_uuid: str
    job_uuid: str
    diagnoser_uuid: str
    diagnoser_version: str
    target_type: TargetType
    target_id: str
    owner_id: str | None
    exp_ver_id: str
    model: str
    verdict: Verdict
    summary: str
    execution: ExecutionOut
    trace_snapshot: dict[str, Any]
    review_status: ReviewStatus
    feedback: FeedbackContent | None
    reviewed_by: str | None
    reviewed_at: LocalDateTime | None
    diagnosed_at: LocalDateTime | None
    target_created_at: LocalDateTime | None
    metrics: list[MetricOut]


def _metric_out(metric) -> MetricOut:
    return MetricOut(
        name=metric.name,
        verdict=metric.verdict,
        reason=metric.reason,
        evidence=metric.evidence,
    )


def record_detail_out(r) -> DiagnosisRecordOut:
    metrics_out = [_metric_out(metric) for metric in r.metrics]
    return DiagnosisRecordOut(
        space_uuid=r.space_uuid,
        diagnoser_definition=record_snapshot_definition(
            r.trace_snapshot, r.diagnoser_uuid, r.diagnoser_version
        ),
        uuid=r.uuid,
        task_uuid=r.task_uuid,
        job_uuid=r.job_uuid,
        diagnoser_uuid=r.diagnoser_uuid,
        diagnoser_version=r.diagnoser_version,
        target_type=r.target_type,
        target_id=r.target_id,
        owner_id=r.owner_id,
        exp_ver_id=r.exp_ver_id,
        model=r.model,
        verdict=r.verdict,
        summary=r.summary,
        execution=ExecutionOut(
            status=r.execution.status,
            code=r.execution.code,
            msg=r.execution.msg,
            evidence=r.execution.evidence,
        ),
        trace_snapshot=r.trace_snapshot,
        review_status=r.review_status,
        feedback=r.feedback,
        reviewed_by=r.reviewed_by,
        reviewed_at=r.reviewed_at,
        diagnosed_at=r.diagnosed_at,
        target_created_at=r.target_created_at,
        metrics=metrics_out,
    )
