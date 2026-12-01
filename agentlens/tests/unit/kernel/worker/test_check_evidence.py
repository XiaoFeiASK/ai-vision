"""Trace/check attribution through the worker, terminal span and quality API."""

import json
from copy import deepcopy
from dataclasses import replace
from datetime import datetime
from types import SimpleNamespace

import pytest

from agentlens.diagnoser.base import ApplicabilitySkipped, Executor
from agentlens.domain.check_evidence import MAX_CHECK_EXAMPLES, read_check_examples
from agentlens.domain.enums import DiagnoserMode, DiagnoserType
from agentlens.domain.execution_policy import bounded_core_execution_policy
from agentlens.domain.task_stats import canonical_task_stats
from agentlens.kernel.worker.runner import Runner, _EvaluationTarget, _RunAcc
from agentlens.service.diagnosis_stats_service import DiagnosisStatsService
from agentlens.service.task_stats_store import TaskStatsSnapshot
from agentlens.web.schemas.diagnosis_stats import DiagnosisStatsResponse
from tests.unit.diagnoser.test_general_llm_templates import core, trace
from tests.unit.kernel.worker.test_runner import _test_record
from tests.unit.service.test_diagnosis_stats_service import _v3_stats
from tests.unit.service.test_task_stats_store import _store


@pytest.mark.parametrize(
    ("request_text", "final", "expected"),
    [
        ("", "reply", ["current_request"]),
        ("request", "", ["final_response"]),
        ("", "", ["current_request", "final_response"]),
        ("request", "reply", ["executed_artifact"]),
        ("[REDACTED]", "reply", ["current_request"]),
    ],
)
def test_delivery_gate_reports_only_the_items_it_checked(request_text, final, expected):
    from agentlens.diagnoser.base import execute_with_applicability

    result = execute_with_applicability(
        core("task_completion", "executed_artifact"), trace(request=request_text, final=final)
    )
    assert isinstance(result, ApplicabilitySkipped)
    assert list(result.evidence) == expected
    assert result.code == (
        "privacy_redacted" if request_text == "[REDACTED]" else "missing_required_evidence"
    )


class MixedExecutor(Executor):
    def applicability_skip(self, value):
        if value.trace_id == "trace-gate":
            return ApplicabilitySkipped(
                "missing_required_evidence: private gate message", evidence=("executed_artifact",)
            )
        return None

    def evaluate(self, value):
        if value.trace_id == "trace-budget":
            raise ApplicabilitySkipped("budget_exhausted: private evaluation message")
        return _test_record(value.trace_id)


def _mixed_run():
    dg = SimpleNamespace(
        uuid="dg",
        name="Frozen delivery",
        type=DiagnoserType.BUILTIN,
        mode=DiagnoserMode.RULE,
        version="v1",
        spec={"metrics": [{"name": "quality"}]},
    )
    meta = {
        "uuid": dg.uuid,
        "name": dg.name,
        "key": "delivery",
        "version": "v1",
        "revision": "1.1.0",
        "digest": "a" * 64,
        "spec": {**dg.spec, "category": "outcome", "score_role": "quality", "weight": 1},
    }
    acc = _RunAcc(
        owner_enabled=True,
        execution_snapshot={
            "schema_version": 1,
            "executor_revision": "1.1.0",
            "score_policy_version": "lightweight-v1",
            "diagnosers": [meta],
        },
    )
    written = []
    runner = Runner(
        task_table=None,
        job_table=None,
        dataset_table=None,
        diagnoser_table=None,
        trace_store=None,
        record_store=SimpleNamespace(write_record=lambda record, **kw: written.append(record)),
        self_uuid="w",
    )
    items = []
    for suffix, owner in [
        ("gate", "alice"),
        ("good", "alice"),
        ("budget", "bob"),
        ("screen", "bob"),
    ]:
        value = trace(request="private raw request", final="private tool response")
        value = replace(value, trace_id="trace-" + suffix, owner_id=owner)
        items.append(
            _EvaluationTarget(
                trace=value,
                evaluate_diagnoser_uuids=set(),
                skipped_diagnosers={"dg": "private phase one secret"},
            )
            if suffix == "screen"
            else value
        )
    for key, count in (("total", len(items)), ("invalid", 0), ("projection_failed", 0)):
        acc.record_source(key, count)
    runner._evaluate_all(
        SimpleNamespace(uuid="t", attempt=1),
        SimpleNamespace(uuid="j", spec={"save_badcase_only": False}),
        [dg],
        items,
        acc,
        prepared=[{"diagnoser": dg, "executor": MixedExecutor({})}],
    )
    assert [r.target_id for r in written] == ["trace-good"]
    return acc


def _selection(space="business-space"):
    ids = ["trace-gate", "trace-screen", "trace-good", "trace-budget"]
    return {
        "job": {"uuid": "j", "space_uuid": space, "agent_uuid": "agent", "dataset_uuid": "ds"},
        "dataset": {
            "uuid": "ds",
            "space_uuid": space,
            "agent_uuid": "agent",
            "type": "signoz",
            "spec": {
                "space_column": "space_id",
                "space_filter": space,
                "agent_product_column": "agent_product",
                "agent_product_filter": "product",
                "username_column": "user_id",
                "username": "subject",
                "trace_selection": {"mode": "explicit", "trace_ids": ids},
                "scope_type": "personal",
            },
        },
        "execution_policy": bounded_core_execution_policy(ids),
    }


@pytest.mark.parametrize("space", ["business-space", "s-user_shared"])
def test_mixed_run_is_bounded_to_the_queried_owner_and_uses_frozen_definition(space):
    acc = _mixed_run()
    assert acc.stats["skip_reasons"]["dg"] == {
        "budget_exhausted": 1,
        "missing_required_evidence": 1,
        "other": 1,
    }
    assert canonical_task_stats(acc.stats) == acc.stats
    assert "trace-gate" not in json.dumps(acc.stats)
    store, rows = _store()
    store.write_terminal_snapshots(
        task_uuid="t",
        job_uuid="j",
        attempt=1,
        status="succeeded",
        business_time=datetime.now(),
        space_uuid=space,
        stats=acc.stats,
        owner_stats=acc.owner_stats,
        check_examples=acc.check_examples,
        execution_snapshot=_selection(space),
    )
    assert "private" not in json.dumps(rows)
    for row in rows["agentlens_trace"]:
        assert "attributes.check_examples" not in row
        body = json.loads(row["attributes.record.body"])
        # A v3 reader extracts this exact closed-schema object from the envelope.
        assert set(body["stats"]) == {
            "source",
            "diagnosers",
            "schema_version",
            "score_policy_version",
            "diagnoser_definitions",
            "skip_reasons",
            "source_complete",
        }
        assert canonical_task_stats(body["stats"]) == body["stats"]

    service = DiagnosisStatsService(None, store)

    def read(owner):
        response = service.list_stats(
            job=SimpleNamespace(uuid="j", diagnoser_uuids=[]), task_uuid="t", owner_id=owner
        )
        return DiagnosisStatsResponse.model_validate(response).model_dump(by_alias=True)["tasks"][0]

    alice, bob, global_ = read("alice"), read("bob"), read(None)
    assert "trace-budget" not in json.dumps(alice, default=str)
    assert "trace-good" not in json.dumps(bob, default=str)
    if space == "s-user_shared":
        for point in (alice, bob, global_):
            assert point["check_examples"] is None
            assert "trace-" not in json.dumps(point, default=str)
        assert alice["skip_reasons"] == {"dg": {"missing_required_evidence": 1}}
        return
    assert alice["check_examples"]["skipped"] == [
        {
            "trace_id": "trace-gate",
            "diagnoser_uuid": "dg",
            "phase": "applicability",
            "reason": "missing_required_evidence",
            "evidence": ["executed_artifact"],
        }
    ]
    assert alice["check_examples"]["evaluated"] == [
        {"trace_id": "trace-good", "diagnoser_uuid": "dg", "good": 1, "bad": 0}
    ]
    assert [(c["trace_id"], c["phase"], c["reason"]) for c in bob["check_examples"]["skipped"]] == [
        ("trace-budget", "evaluate", "budget_exhausted"),
        ("trace-screen", "pre_evaluate", "other"),
    ]
    assert global_["global"]["score"] is None
    assert global_["global"]["categories"][0]["diagnosers"][0]["name"] == "Frozen delivery"
    assert len(global_["check_examples"]["skipped"]) == 3


def test_invalid_ids_and_overflow_do_not_change_counts_or_displace_another_owner():
    acc = _mixed_run()
    for index in range(MAX_CHECK_EXAMPLES + 1):
        acc.record_skip(
            "dg",
            ["quality"],
            owner_id="alice",
            reason="private text",
            phase="pre_evaluate",
            trace_id=f"extra-{index}",
        )
    for tid in ["x" * 129, "ID\nsecret"]:
        acc.record_skip(
            "dg",
            ["quality"],
            owner_id="new",
            reason="private text",
            phase="pre_evaluate",
            trace_id=tid,
        )
    acc.record_skip(
        "dg",
        ["quality"],
        owner_id="new",
        reason="private text",
        phase="pre_evaluate",
        trace_id="safe",
    )
    assert len(acc.check_examples[""].skipped) == MAX_CHECK_EXAMPLES
    assert len(acc.check_examples["alice"].skipped) == MAX_CHECK_EXAMPLES
    assert [c.trace_id for c in acc.check_examples["new"].skipped] == ["safe"]
    assert acc.owner_stats["new"]["skip_reasons"]["dg"] == {"other": 3}


@pytest.mark.parametrize(
    "extension",
    [
        None,
        {"skipped": [{"prompt": "private payload"}]},
        {"skipped": [{}] * (MAX_CHECK_EXAMPLES + 1)},
        {"evaluated": [{"trace_id": "t", "diagnoser_uuid": "unbound", "good": 2, "bad": 0}]},
    ],
)
def test_historical_and_malformed_extensions_preserve_the_frozen_point(extension):
    stats = _v3_stats()
    stats["skip_reasons"] = {"dg-old": {"private old reason": 1}}
    store, rows = _store()
    store.write_snapshot(
        TaskStatsSnapshot(
            "t",
            "j",
            1,
            "succeeded",
            "global",
            "",
            stats,
            period=datetime.now(),
            space_uuid="business",
        )
    )
    row = rows["agentlens_trace"][0]
    body = json.loads(row["attributes.record.body"])
    assert "private old reason" not in row["attributes.record.body"]
    # Older workers could put arbitrary strings in reason counters.
    body["stats"]["skip_reasons"] = stats["skip_reasons"]
    if extension is not None:
        body["scoped_check_examples"] = extension
    body["check_examples"] = {
        "evaluated": [{"trace_id": "private", "diagnoser_uuid": "dg-old", "good": 1, "bad": 0}]
    }
    row["attributes.record.body"] = json.dumps(body)
    task = DiagnosisStatsService(None, store).list_stats(
        job=SimpleNamespace(uuid="j", diagnoser_uuids=[]), task_uuid="t"
    )["tasks"][0]
    assert task["global"]["score"] == 50
    assert task["skip_reasons"] == {"dg-old": {"other": 1}}
    assert task["check_examples"] is None
    assert "private" not in json.dumps(task, default=str)


@pytest.mark.parametrize(
    "change",
    [
        "window",
        "no-filters",
        "space",
        "agent",
        "product",
        "user",
        "column",
        "selection",
        "policy",
        "job",
    ],
)
def test_unproven_frozen_scope_keeps_all_counters_without_ids(change):
    acc = _mixed_run()
    frozen = _selection()
    spec = frozen["dataset"]["spec"]
    if change == "window":
        del spec["trace_selection"]
        del frozen["execution_policy"]
    elif change == "no-filters":
        frozen["dataset"]["spec"] = {"query": {"table": "traces"}}
    elif change == "agent":
        frozen["dataset"]["agent_uuid"] = "other"
    elif change == "job":
        frozen["job"]["uuid"] = "other"
    elif change == "selection":
        ids = ["trace-good"]
        frozen["execution_policy"] = bounded_core_execution_policy(ids)
        spec["trace_selection"]["trace_ids"] = ids
    elif change == "policy":
        frozen["execution_policy"] = {"kind": "future"}
    else:
        del spec[
            {
                "space": "space_filter",
                "product": "agent_product_filter",
                "user": "username",
                "column": "username_column",
            }[change]
        ]
    store, rows = _store()
    store.write_terminal_snapshots(
        task_uuid="t",
        job_uuid="j",
        attempt=1,
        status="succeeded",
        business_time=datetime.now(),
        stats=acc.stats,
        owner_stats=acc.owner_stats,
        space_uuid="business-space",
        check_examples=acc.check_examples,
        execution_snapshot=frozen,
    )
    for row in rows["agentlens_trace"]:
        body = json.loads(row["attributes.record.body"])
        assert "trace-" not in json.dumps(body)
        assert body["stats"] == acc.owner_stats.get(body["owner_id"], acc.stats)


def test_duplicate_bindings_keep_counts_and_only_one_example_per_trace_and_check():
    acc = _mixed_run()
    for _ in range(2):
        acc.record_skip(
            "dg",
            ["quality"],
            owner_id="alice",
            trace_id="trace-gate",
            phase="applicability",
            reason="missing_required_evidence",
        )
        acc.record(_test_record("trace-good"), "dg", owner_id="alice", trace_id="trace-good")
    for scope, stats in [("", acc.stats), ("alice", acc.owner_stats["alice"])]:
        assert stats["diagnosers"]["dg"]["quality"]["good"] == 3
        assert stats["skip_reasons"]["dg"]["missing_required_evidence"] == 3
        accepted = read_check_examples(acc.check_examples[scope].model_dump(), stats)
        assert [c.trace_id for c in accepted.evaluated] == ["trace-good"]
        assert sum(c.trace_id == "trace-gate" for c in accepted.skipped) == 1


def test_evaluated_examples_cannot_create_or_reuse_frozen_verdicts_or_targets():
    acc = _mixed_run()
    examples = acc.check_examples[""].model_dump()
    assert read_check_examples(examples, acc.stats)
    for change in ("all-skipped", "verdict", "reused", "extra-target"):
        stats, raw = deepcopy(acc.stats), deepcopy(examples)
        if change == "all-skipped":
            stats["diagnosers"]["dg"]["quality"].update(good=0, total=0, skipped=4)
        elif change == "verdict":
            raw["evaluated"][0].update(good=0, bad=1)
        elif change == "reused":
            raw["evaluated"].append({**raw["evaluated"][0], "trace_id": "another"})
            stats["source"]["total"] += 1
        else:
            stats["source"]["total"] -= 1
        assert read_check_examples(raw, stats) is None


@pytest.mark.parametrize("scene", ["saved_delivery", "coding_result", "conversation_qa"])
def test_managed_framework_selection_roundtrips_real_gates_and_independent_score(
    session, monkeypatch, scene
):
    from unittest.mock import Mock
    from uuid import uuid4

    from sqlalchemy.orm import sessionmaker

    from agentlens.domain.enums import ModelConnectionStatus
    from agentlens.domain.model_connection import ModelConnection
    from agentlens.infra.ob.tables.diagnoser_table import DiagnoserTable
    from agentlens.infra.ob.tables.job_table import JobTable
    from agentlens.infra.ob.tables.model_connection_table import ModelConnectionTable
    from agentlens.infra.ob.tables.task_table import TaskTable
    from agentlens.service.datasource.signoz import TraceStore
    from agentlens.service.quick_runs import digest, preflight, run_quick
    from agentlens.web.routes.diagnoser import sync_canonical_builtin
    from tests.unit.service.test_quick_runs import scoped_payload

    models = ModelConnectionTable(session)
    model = ModelConnection(
        uuid=uuid4().hex,
        space_uuid="s",
        name="fixture",
        endpoint="https://fixture.invalid/v1",
        model_name="fixture",
        api_key="fixture",
        status=ModelConnectionStatus.AVAILABLE,
        gmt_create=datetime.now(),
        gmt_modified=datetime.now(),
        creator=None,
        modifier=None,
    )
    models.insert(model)
    store, rows = _store()
    traces = TraceStore(store.reader)
    root = {
        "trace_id": "trace-a",
        "span_id": "root",
        "parent_span_id": "",
        "name": "AGENT",
        "attributes.gen_ai.span.kind": "AGENT",
        "attributes.aivision.request.input": "return text",
        "attributes.aivision.request.output": "sample answer",
        "space_id": "s",
        "user_id": "u",
        "agent_product": "p",
        "status_code": 1,
        "start_time_unix_nano": 100,
        "end_time_unix_nano": 300,
    }
    rows["signoz_traces"] = [root, {**root, "trace_id": "foreign", "user_id": "other"}]
    payload = scoped_payload()
    if scene == "saved_delivery":
        checks = DiagnoserTable(session)
        saved, _ = sync_canonical_builtin(checks, "s", "a", "task_completion", "executed_artifact")
        checks.update_by_uuid(
            saved.uuid, {"spec": {**saved.spec, "model_connection_uuid": model.uuid}}
        )
        del payload["scene_key"], payload["builtin_keys"]
        payload["diagnoser_uuid"] = saved.uuid
    else:
        payload.update(
            scene_key=scene,
            builtin_keys=["task_completion", "tool_success"],
            model_connection_uuid=model.uuid,
        )
    payload["dataset_spec"]["runtime_type"] = "langfuse-sdk"
    prepared = preflight(session, traces, payload)
    result = run_quick(
        session,
        traces,
        {
            **prepared,
            "receipt_uuid": uuid4().hex,
            "request_identity": digest([uuid4().hex]),
            "input_digest": digest(payload),
            **{k: uuid4().hex for k in ("dataset_uuid", "job_uuid", "task_uuid")},
        },
    )
    task_uuid = result["task_uuid"]
    tasks = TaskTable(session)
    assert tasks.cas_dispatch(task_uuid, "w")
    judge = Mock()
    judge.judge.return_value = {
        "metrics": [
            {
                "name": "task_completion",
                "verdict": "good",
                "reason": "Supplied text.",
                "evidence": {
                    "citations": [
                        {"source_id": "request", "quote": "return text"},
                        {"source_id": "final", "quote": "sample answer"},
                    ]
                },
            }
        ]
    }
    monkeypatch.setattr("agentlens.diagnoser.executors.llm.base._build_judge", lambda spec: judge)
    jobs = JobTable(session)
    Runner(
        task_table=tasks,
        job_table=jobs,
        dataset_table=None,
        diagnoser_table=None,
        trace_store=traces,
        record_store=Mock(),
        self_uuid="w",
        model_connection_table=models,
        task_stats_store=store,
        session_factory=sessionmaker(bind=session.get_bind()),
    )._run_sync(task_uuid)
    task = tasks.get_by_uuid(task_uuid)
    assert task.status.value == "succeeded", task.msg
    point = DiagnosisStatsService(None, store).list_stats(
        job=jobs.get_by_uuid(result["job_uuid"]), task_uuid=task_uuid
    )["tasks"][0]
    ids = {
        d["spec"].get("builtin_key", d["key"]): d["uuid"]
        for d in task.execution_snapshot["diagnosers"]
    }
    examples = point["check_examples"]
    assert {c["trace_id"] for group in examples.values() for c in group} == {"trace-a"}
    if scene != "saved_delivery":
        assert any(c["diagnoser_uuid"] == ids["tool_success"] for c in examples["skipped"])
    if scene in ("saved_delivery", "coding_result"):
        judge.judge.assert_not_called()
        assert any(
            c["diagnoser_uuid"] == ids["task_completion"] and c["evidence"] == ["executed_artifact"]
            for c in examples["skipped"]
        )
        assert point["global"]["score"] is None
    else:
        judge.judge.assert_called_once()
        assert examples["evaluated"] == [
            {"trace_id": "trace-a", "diagnoser_uuid": ids["task_completion"], "good": 1, "bad": 0}
        ]
        assert point["global"]["score"] == 100
    body = rows["agentlens_trace"][0]["attributes.record.body"]
    assert all(x not in body for x in ("return text", "sample answer", "Supplied text.", "foreign"))


def test_unverified_prior_writer_does_not_grant_access_to_valid_looking_examples():
    acc = _mixed_run()
    frozen = _selection()
    # Older bounded writers kept the subject predicate but omitted scope_type.
    del frozen["dataset"]["spec"]["scope_type"]
    store, rows = _store()
    store.write_snapshot(
        TaskStatsSnapshot(
            "t",
            "j",
            1,
            "succeeded",
            "global",
            "",
            acc.stats,
            period=datetime.now(),
            space_uuid="business-space",
            check_examples=acc.check_examples[""],
        ),
        execution_snapshot=frozen,
    )
    row = rows["agentlens_trace"][0]
    body = json.loads(row["attributes.record.body"])
    assert body["scoped_check_examples"]["evaluated"][0]["trace_id"] == "trace-good"
    body["check_examples"] = body.pop("scoped_check_examples")
    row["attributes.record.body"] = json.dumps(body)
    point = store.latest_succeeded(job_uuid="j", task_uuid="t")
    assert point.stats == acc.stats
    assert point.check_examples is None


@pytest.mark.parametrize(
    ("trigger", "identity_fields"), [("manual", True), ("schedule", True), ("manual", False)]
)
def test_native_window_binds_only_observed_ids_to_business_source(
    engine, trigger, identity_fields, monkeypatch
):
    from unittest.mock import Mock

    from sqlalchemy import text

    from agentlens.domain.enums import JobTriggerType
    from agentlens.infra.signoz.dialect import SignozObDialect
    from agentlens.infra.signoz.ob_client import SignozObClient
    from agentlens.service.datasource.signoz import TraceStore
    from agentlens.service.execution_snapshot import build_execution_snapshot
    from agentlens.service.task_stats_store import TaskStatsStore
    from tests.unit.diagnoser.test_rule_identity_v3 import existing, task_inputs

    check = existing(version="3.0.0")
    job, ds = task_inputs(check)
    job = replace(job, trigger_type=JobTriggerType(trigger))
    store, rows = _store(service_token="worker-fixture")
    table = store.table
    ds.spec.update(
        scope_type="space",
        space_column="space_id",
        space_filter="space",
        agent_product_column="agent_product",
        agent_product_filter="product",
        query={"table": table, "time_range": "1h", "time_offset": "1h"},
    )
    frozen = build_execution_snapshot(job, ds, [check])
    assert frozen["dataset"]["spec"]["scope_type"] == "space"
    now = datetime.now().replace(microsecond=0)
    inside = int(now.timestamp() - 3610) * 10**9
    outside = inside - 86400 * 10**9
    stamps = {
        "aivision.space.id": "space",
        "aivision.agent.id": "agent",
        "aivision.agent.product": "product",
    }
    native = SignozObClient("", engine=engine)
    dialect = SignozObDialect(org_id="org")
    with engine.begin() as conn:
        conn.exec_driver_sql(
            f"CREATE TABLE {table} (org_id VARCHAR(24), space_id VARCHAR(24), "
            "agent_product VARCHAR(24), trace_id VARCHAR(32), span_id VARCHAR(32), "
            "span_name VARCHAR(32), timestamp BIGINT, start_time_unix_nano BIGINT, "
            "resource_attributes JSON, attributes JSON, end_time_unix_nano BIGINT)"
        )
    try:
        with engine.begin() as conn:
            for org, tid, ts, identity in [
                ("org", "own", inside, stamps),
                ("other", "own", inside, {}),
                ("org", "mixed", inside, stamps),
                ("org", "mixed", outside, {**stamps, "aivision.agent.id": "AGENT"}),
                ("org", "foreign", inside, {**stamps, "aivision.space.id": "another"}),
                ("org", "missing", inside, {}),
                ("org", "unobserved", outside, stamps),
            ]:
                conn.execute(
                    text(
                        f"INSERT INTO {table} VALUES "
                        "(:org, 'space', 'product', :tid, 'root', 'request', "
                        ":ts, :ts, :identity, NULL, :ts)"
                    ),
                    {"org": org, "tid": tid, "ts": ts, "identity": json.dumps(identity)},
                )
        task = SimpleNamespace(
            uuid="t", job_uuid=job.uuid, attempt=2, scheduled_at=now, execution_snapshot=frozen
        )
        tasks = Mock()
        tasks.get_by_uuid.return_value = task
        runner = Runner(
            task_table=tasks,
            job_table=None,
            dataset_table=None,
            diagnoser_table=None,
            trace_store=TraceStore(native, dialect=dialect),
            record_store=Mock(),
            task_stats_store=TaskStatsStore(
                native, store.writer, table=table, dialect=dialect, service_token="worker-fixture"
            ),
            self_uuid="worker",
        )
        if not identity_fields:
            from agentlens.infra.signoz.client import SignozQueryError

            read_targets = runner.traces.read_trace_targets

            def legacy_targets(spec, fields, span_names):
                if "resource.attributes.aivision.agent.id" in fields:
                    raise SignozQueryError("source lacks identity columns")
                return read_targets(spec, fields, span_names)

            monkeypatch.setattr(runner.traces, "read_trace_targets", legacy_targets)
        runner._run_sync(task.uuid)
        tasks.mark_succeeded.assert_called_once()
        assert tasks.mark_failed.call_count == 0
        # Simulate the collector transport only. Both source and stats reads use native SQL.
        row = rows[table][0]
        attrs = {
            key.removeprefix("attributes."): value
            for key, value in row.items()
            if key.startswith("attributes.") and key != "attributes.space_id"
        }
        with engine.begin() as conn:
            conn.execute(
                text(
                    f"INSERT INTO {table} VALUES "
                    "('org','space','product','stats','stats','task_stats',:ts,:ts,:identity,:attrs,:ts)"
                ),
                {"ts": inside, "attrs": json.dumps(attrs), "identity": json.dumps(stamps)},
            )
        service = DiagnosisStatsService(None, runner.task_stats)
        # A proxy from before the window protocol gets only ordinary counters.
        assert "window_checks" not in service.list_stats(job=job, task_uuid="t")["tasks"][0]

        def read(**kwargs):
            result = service.list_stats(
                job=job, task_uuid="t", include_window_checks=True, **kwargs
            )
            return DiagnosisStatsResponse.model_validate(result).model_dump(
                mode="json", by_alias=True
            )["tasks"][0]

        identified = read(window_table=table, window_product="product")
        wrapper = identified["window_checks"]
        assert wrapper["source"] == ([table, "product"] if identity_fields else None)
        assert (wrapper["task_uuid"], wrapper["attempt"], wrapper["agent_uuid"]) == (
            "t",
            2,
            "agent",
        )
        assert {entry["trace_id"] for entry in wrapper["checks"]["skipped"]} == (
            {None, "own"} if identity_fields else {None}
        )
        assert len(wrapper["checks"]["skipped"]) == identified["target_count"] == 4
        assert identified["skip_reasons"][check.uuid] == {"not_applicable": 4}
        for kwargs in (
            {},
            {"window_product": "product"},
            {"window_table": table, "window_product": "moved"},
        ):
            anonymous = read(**kwargs)["window_checks"]
            assert anonymous["source"] is None
            assert all(entry["trace_id"] is None for entry in anonymous["checks"]["skipped"])
        assert not any(
            x in rows[table][0]["attributes.record.body"]
            for x in ('"mixed"', '"foreign"', '"missing"', '"unobserved"')
        )
        # A telemetry row with plausible metadata cannot introduce an ID on its own.
        row = rows[table][0]
        body = json.loads(row["attributes.record.body"])
        body["window_checks"]["checks"]["skipped"][0]["trace_id"] = "unobserved"
        attrs["record.body"] = json.dumps(body)
        with engine.begin() as conn:
            conn.execute(
                text(f"UPDATE {table} SET attributes=:attrs WHERE span_name='task_stats'"),
                {"attrs": json.dumps(attrs)},
            )
        unverified = read(window_table=table, window_product="product")
        assert unverified["window_checks"] is None
        assert unverified["skip_reasons"] == identified["skip_reasons"]
    finally:
        with engine.begin() as conn:
            conn.exec_driver_sql(f"DROP TABLE {table}")


def test_personal_window_and_owner_snapshots_only_carry_their_own_anonymous_hints():
    store, _ = _store(service_token="worker-fixture")
    acc = _mixed_run()
    frozen = _selection()
    del frozen["execution_policy"], frozen["dataset"]["spec"]["trace_selection"]
    store.write_terminal_snapshots(
        task_uuid="t",
        job_uuid="j",
        attempt=3,
        status="succeeded",
        business_time=datetime.now(),
        space_uuid="business-space",
        stats=acc.stats,
        owner_stats=acc.owner_stats,
        check_examples=acc.check_examples,
        observed_window_ids={"trace-gate", "trace-good"},
        execution_snapshot=frozen,
    )
    service = DiagnosisStatsService(None, store)
    job = SimpleNamespace(
        uuid="j", space_uuid="business-space", agent_uuid="agent", diagnoser_uuids=[]
    )
    for owner, expected in [
        (None, ["trace-gate", "trace-budget", "trace-screen"]),
        ("alice", ["trace-gate"]),
        ("bob", ["trace-budget", "trace-screen"]),
    ]:
        point = service.list_stats(
            job=job,
            task_uuid="t",
            owner_id=owner,
            include_window_checks=True,
            window_table=store.table,
            window_product="product",
        )["tasks"][0]
        stored = point["window_checks"]
        assert stored["owner_id"] == (owner or "")
        assert stored["checks"]["evaluated"] == []
        expected_checks = [
            item.model_copy(update={"trace_id": None}).model_dump()
            for item in acc.check_examples[owner or ""].skipped
            if item.trace_id in expected
        ]
        assert stored["checks"]["skipped"] == expected_checks
        assert len(expected_checks) == len(expected)
        assert (
            point["skip_reasons"]
            == (acc.owner_stats[owner] if owner else acc.stats)["skip_reasons"]
        )
    job.agent_uuid = "different-instance"
    assert (
        "window_checks"
        not in service.list_stats(job=job, task_uuid="t", include_window_checks=True)["tasks"][0]
    )
