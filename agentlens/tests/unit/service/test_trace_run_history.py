import json
import time
from copy import deepcopy
from unittest.mock import Mock
from uuid import uuid4

import pytest
from sqlalchemy import select, text

from agentlens.domain.task_stats import new_task_stats
from agentlens.infra.ob.models import TaskModel
from agentlens.infra.signoz.dialect import SignozObDialect
from agentlens.infra.signoz.ob_client import SignozObClient
from agentlens.service.diagnosis_record_store import DiagnosisRecordStore
from agentlens.service.execution_snapshot import snapshot_definitions
from agentlens.service.quick_runs import digest, preflight
from agentlens.web import deps
from tests.unit.service.test_quick_runs import scoped_payload


@pytest.fixture
def record_table(engine):
    # The production reader projects JSON attributes from the SigNoz OB schema.
    with engine.begin() as conn:
        conn.execute(
            text("""CREATE TABLE history_records (
            id BIGINT AUTO_INCREMENT PRIMARY KEY, org_id VARCHAR(64),
            space_id VARCHAR(64), span_name VARCHAR(64),
            `timestamp` BIGINT, attributes JSON)""")
        )
    try:
        yield DiagnosisRecordStore(
            SignozObClient("", engine=engine),
            Mock(),
            table="history_records",
            dialect=SignozObDialect(org_id="local"),
        )
    finally:
        with engine.begin() as conn:
            conn.execute(text("DROP TABLE history_records"))


@pytest.fixture
def executions(session, record_table, client):
    trace_id = "Trace:1.2"
    receipts = []
    tasks = []
    traces = Mock()
    client.app.dependency_overrides[deps.get_trace_store] = lambda: traces
    for ids in ([trace_id], [trace_id, "sibling"]):
        traces.read_explicit_trace_rows.return_value = [{"trace_id": id_} for id_ in ids]
        prepared = preflight(session, traces, {**scoped_payload(), "trace_ids": ids})
        receipt = {
            k: uuid4().hex for k in ("receipt_uuid", "dataset_uuid", "job_uuid", "task_uuid")
        }
        payload = {
            **prepared,
            **receipt,
            "request_identity": digest(receipt),
            "input_digest": digest(ids),
        }
        response = client.post("/api/v1/quick-runs", json=payload)
        assert response.status_code == 200, response.text
        accepted = response.json()
        assert client.post("/api/v1/quick-runs", json=payload).json() == accepted
        assert client.post(
            "/api/v1/runs/task-schedules", json={"task_uuids": [receipt["task_uuid"], uuid4().hex]}
        ).json() == {receipt["task_uuid"]: accepted["scheduled_at"]}
        receipts.append(
            {**receipt, "trace_ids": ids, "dataset_spec": prepared["plan"]["dataset_spec"]}
        )
        task = session.scalar(select(TaskModel).where(TaskModel.uuid == receipt["task_uuid"]))
        defs = snapshot_definitions(task.execution_snapshot)
        check, definition = next(iter(defs.items()))
        stats = new_task_stats(definitions=defs)
        stats["source"] = {"total": len(ids), "invalid": 0, "projection_failed": 0}
        stats["diagnosers"] = {
            check: {
                metric["name"]: {
                    "good": len(ids) - 1,
                    "bad": 0,
                    "failed": 0,
                    "total": len(ids) - 1,
                    "skipped": 1,
                }
                for metric in definition["metrics"]
            }
        }
        if len(ids) == 1:
            # A projection warning is separate from this check's recorded skip.
            stats["source_complete"] = False
            stats["source"]["projection_failed"] = 1
        task.status = "succeeded"
        task.attempt = 2
        task.stats = stats
        tasks.append(task)
    session.commit()

    client.app.dependency_overrides[deps.get_record_store] = lambda: record_table

    def history(**changes):
        args = {"space_uuid": "s", "agent_uuid": "a", "trace_id": trace_id, "receipts": receipts}
        response = client.post("/api/v1/runs/trace-history", json=args | changes)
        assert response.status_code == 200, response.text
        return response.json()

    return tasks, receipts, history


def test_accepted_selection_and_frozen_source(executions, session):
    (skipped, mixed), receipts, history = executions
    trace_id = receipts[0]["trace_ids"][0]
    check, definition = next(iter(snapshot_definitions(skipped.execution_snapshot).items()))
    initial = history()
    assert initial[skipped.uuid]["checks"] == [
        {
            "diagnoser_uuid": check,
            "name": definition["name"],
            "outcome": "skipped",
            "record_uuid": None,
        }
    ]
    assert initial[mixed.uuid]["checks"][0]["outcome"] == "unknown"
    assert history(space_uuid="other") == history(agent_uuid="other") == {}
    for change in (
        {"job_uuid": uuid4().hex},
        {"dataset_uuid": uuid4().hex},
        {"receipt_uuid": uuid4().hex},
        {"trace_ids": [trace_id, "different"]},
    ):
        assert history(receipts=[receipts[1] | change]) == {}

    snapshot = mixed.execution_snapshot
    for path, wrong in (
        (("job", "uuid"), skipped.job_uuid),
        (("job", "dataset_uuid"), receipts[0]["dataset_uuid"]),
        (("job", "agent_uuid"), "other"),
        (("job", "space_uuid"), "other"),
        (("dataset", "uuid"), receipts[0]["dataset_uuid"]),
        (("dataset", "agent_uuid"), "other"),
        (("dataset", "space_uuid"), "other"),
        (("dataset", "type"), "remote"),
        (("dataset", "spec", "space_filter"), None),
        (("dataset", "spec", "space_filter"), "different-space"),
        (("dataset", "spec", "space_column"), "other_column"),
        (("dataset", "spec", "username"), "other-owner"),
        (("dataset", "spec", "username_column"), "other_user"),
        (("dataset", "spec", "agent_product_column"), "other_product"),
        (("dataset", "spec", "agent_product_filter"), "another"),
        (("dataset", "spec", "query", "table"), "other_traces"),
        (("dataset", "spec", "runtime_type"), "other-runtime"),
        (("dataset", "spec", "trace_selection", "mode"), "filter"),
        (("dataset", "spec", "trace_selection", "trace_ids"), [trace_id]),
        (("execution_policy", "fixed_trace_ids"), [trace_id]),
        (("execution_policy", "kind"), "unbounded"),
    ):
        changed = deepcopy(snapshot)
        part = changed
        for key in path[:-1]:
            part = part[key]
        if wrong is None:
            del part[path[-1]]
        else:
            part[path[-1]] = wrong
        mixed.execution_snapshot = changed
        session.commit()
        assert list(history()) == [skipped.uuid], path
    mixed.execution_snapshot = snapshot
    session.commit()

    skipped.status = "running"
    session.commit()
    assert history()[skipped.uuid]["checks"][0]["outcome"] == "unknown"
    session.delete(skipped)
    session.commit()
    assert list(history()) == [mixed.uuid]


def test_history_link_resolves_the_standard_detail_version(executions, engine, client):
    (skipped, mixed), receipts, history = executions
    trace_id = receipts[0]["trace_ids"][0]
    check = next(iter(snapshot_definitions(mixed.execution_snapshot)))
    common = {
        "uuid": "matching",
        "job_uuid": mixed.job_uuid,
        "task_uuid": mixed.uuid,
        "target_type": "trace",
        "target_id": trace_id,
        "diagnoser_uuid": check,
        "attempt": mixed.attempt,
        "verdict": "good",
    }

    def insert(
        changes, *, org="local", space=None, age_days=0, body=None, ts=None, legacy_attempt=False
    ):
        attrs = common | changes
        canonical = {
            **{
                key: attrs[key]
                for key in (
                    "uuid",
                    "job_uuid",
                    "task_uuid",
                    "target_id",
                    "target_type",
                    "diagnoser_uuid",
                )
            },
            "space_uuid": space,
            "diagnoser_version": "v1",
            "review_status": "pending",
            "metrics": [{"name": "score", "verdict": attrs["verdict"], "reason": "Scoped fixture"}],
            "execution": {"status": "succeeded"},
            **(body or {}),
        }
        if legacy_attempt:
            canonical["attempt"] = attrs.pop("attempt")
        attrs.setdefault("record.body", json.dumps(canonical))
        with engine.begin() as conn:
            conn.execute(
                text("""INSERT INTO history_records
                       (org_id, space_id, span_name, `timestamp`, attributes)
                       VALUES (:org, :space, 'diagnosis_record', :ts, :attrs)"""),
                {
                    "org": org,
                    "space": space,
                    "ts": ts or time.time_ns() - age_days * 86400 * 10**9,
                    "attrs": json.dumps(attrs),
                },
            )

    def mixed_check():
        return history()[mixed.uuid]["checks"][0]

    def unavailable():
        result = mixed_check()
        assert (result["outcome"], result["record_uuid"]) == ("unknown", None)

    def linked(verdict):
        result = mixed_check()
        assert result["record_uuid"] == "matching"
        response = client.get("/api/v1/diagnosis-record/" + result["record_uuid"])
        assert response.status_code == 200, response.text
        detail = response.json()
        assert detail["verdict"] == result["outcome"] == verdict
        assert (
            detail["uuid"],
            detail["job_uuid"],
            detail["task_uuid"],
            detail["target_id"],
            detail["diagnoser_uuid"],
        ) == ("matching", mixed.job_uuid, mixed.uuid, trace_id, check)

    for patch in (
        {"target_id": "sibling"},
        {"target_id": trace_id.lower()},
        {"attempt": 1},
        {"job_uuid": "other"},
        {"target_type": "session"},
    ):
        insert({"uuid": uuid4().hex, **patch})
    insert({"uuid": "other-org"}, org="another")
    insert({"uuid": "outside-detail-window"}, age_days=91)
    insert({"uuid": "wrong-legacy-attempt", "attempt": 1}, legacy_attempt=True)
    insert({"uuid": "bodyless", "record.body": ""})
    insert({"uuid": "wrong-body"}, body={"target_id": "different-trace"})
    insert({"uuid": "bad-feedback"}, body={"feedback": {"remark": ["invalid"]}})
    unavailable()

    # The legacy null Space is linkable with a valid canonical body and immutable identity.
    insert({"space_id": None}, legacy_attempt=True)
    linked("good")
    insert({"verdict": "bad", "space_id": "s"}, space="s")
    linked("bad")
    insert({"verdict": "good"}, org="another")
    insert({"verdict": "good", "attempt": 1})
    linked("bad")

    for mismatch in (
        {"space_id": "S"},
        {"space_id": "null"},
        {"target_id": "sibling"},
        {"job_uuid": skipped.job_uuid},
    ):
        insert({"verdict": "good", **mismatch})
        assert client.get("/api/v1/diagnosis-record/matching").json()["verdict"] == "good"
        unavailable()
        insert({"verdict": "bad"}, space="s")
        linked("bad")
    insert({}, body={"space_uuid": "other"})
    assert client.get("/api/v1/diagnosis-record/matching").json()["space_uuid"] == "other"
    unavailable()
    insert({}, space="other")
    unavailable()
    insert({}, body={"metrics": [{"name": "score", "verdict": "bad", "reason": "Body verdict"}]})
    assert client.get("/api/v1/diagnosis-record/matching").json()["verdict"] == "bad"
    unavailable()
    # Standard detail has no tie breaker for different versions with the same rank.
    tied = time.time_ns()
    insert({}, ts=tied)
    insert({"verdict": "bad"}, ts=tied)
    unavailable()
    insert({}, space="s")
    linked("good")
    # Global detail prefers the higher attempt even when that physical row is older.
    insert({"attempt": mixed.attempt + 1, "verdict": "bad"}, age_days=1)
    assert client.get("/api/v1/diagnosis-record/matching").json()["verdict"] == "bad"
    unavailable()
