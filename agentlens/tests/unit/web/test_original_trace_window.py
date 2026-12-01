import json
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine, text

from agentlens.domain.errors import NotFound
from agentlens.infra.signoz.client import InMemorySignozClient
from agentlens.infra.signoz.dialect import SignozObDialect
from agentlens.infra.signoz.ob_client import SignozObClient
from agentlens.service.datasource.signoz import TraceStore
from agentlens.web.routes.trace import selected_trace_window


@pytest.fixture(params=["sqlite", "native"])
def source_engine(request):
    if request.param == "sqlite":
        engine = create_engine("sqlite://")
        with engine.connect() as conn:
            # SQLite JSON_EXTRACT already returns an unquoted string.
            conn.connection.driver_connection.create_function("JSON_UNQUOTE", 1, lambda v: v)
    else:
        engine = request.getfixturevalue("engine")
    with engine.begin() as conn:
        conn.exec_driver_sql(
            "CREATE TABLE source_spans (org_id VARCHAR(64), space VARCHAR(64), "
            "product VARCHAR(64), owner VARCHAR(64), trace_id VARCHAR(64), "
            "timestamp BIGINT, resource_attributes JSON)"
        )
    try:
        yield engine
    finally:
        with engine.begin() as conn:
            conn.exec_driver_sql("DROP TABLE source_spans")
        if request.param == "sqlite":
            engine.dispose()


def test_original_window_uses_all_scoped_rows_without_execution_or_list_cutoff(source_engine):
    first = 1_700_000_000_000_000_000
    last = first + 9_000_000_000_000
    own = {"aivision.agent.id": "instance"}
    foreign = {"aivision.agent.id": "sibling"}
    base = dict(
        org_id="tenant", space="checkout", product="eino", owner="member", trace_id="opaque"
    )

    def row(timestamp, resource, **overrides):
        return {**base, **overrides, "timestamp": timestamp, "resource": json.dumps(resource)}

    with source_engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO source_spans VALUES (:org_id, :space, :product, :owner, "
                ":trace_id, :timestamp, :resource)"
            ),
            [
                row(first, own),
                row(last, own),
                row(first - 1_000_000, foreign),
                row(last + 1_000_000, foreign),
                row(last * 2, {}),
                row(first, {}, trace_id="unstamped"),
                row(first, foreign, trace_id="sibling-only"),
                *(row(last * 2, own, **{key: "other"}) for key in base),
            ],
        )
    spec = {
        "query": {"table": "source_spans", "time_range": "1h", "limit": 1},
        "trace_selection": {
            "mode": "explicit",
            "trace_ids": ["opaque", "expired", "unstamped", "sibling-only"],
        },
        "scope_type": "personal",
        "space_column": "space",
        "space_filter": "checkout",
        "agent_product_column": "product",
        "agent_product_filter": "eino",
        "username_column": "owner",
        "username": "member",
    }
    job = SimpleNamespace(dataset_uuid="dataset", agent_uuid="instance")
    jobs = SimpleNamespace(get_by_uuid=lambda _: job)
    datasets = SimpleNamespace(get_by_uuid=lambda _: SimpleNamespace(spec=spec))
    store = TraceStore(
        SignozObClient("", engine=source_engine), dialect=SignozObDialect(org_id="tenant")
    )

    def lookup(trace_id):
        return selected_trace_window(trace_id, "job", store, jobs, datasets)

    assert lookup("opaque") == {
        "trace_id": "opaque",
        "window": {"start_ms": first // 1_000_000, "end_ms": last // 1_000_000},
    }
    for missing in ["expired", "sibling-only", "unstamped"]:
        assert lookup(missing) == {"trace_id": missing, "window": None}
    job.agent_uuid = "sibling"
    assert lookup("opaque")["window"] == {
        "start_ms": first // 1_000_000 - 1,
        "end_ms": last // 1_000_000 + 1,
    }
    with pytest.raises(NotFound):
        lookup("other")
    del spec["trace_selection"]
    with pytest.raises(NotFound):
        lookup("opaque")


def test_flat_source_window_orders_mixed_offsets_by_instant():
    client = InMemorySignozClient()
    spec = {
        "query": {"table": "spans"},
        "space_column": "space",
        "space_filter": "checkout",
        "agent_product_column": "product",
        "agent_product_filter": "eino",
    }
    base = {
        "trace_id": "opaque",
        "space": "checkout",
        "product": "eino",
        "resource.attributes.aivision.agent.id": "instance",
    }
    client.seed(
        "spans",
        [
            {**base, "period": "2023-11-14T19:13:20-04:00"},
            {**base, "period": "2023-11-15T06:13:20+08:00"},
        ],
    )
    store = TraceStore(client)
    assert store.explicit_trace_window(spec, "opaque", "instance") == (1700000000000, 1700003600000)
    assert store.explicit_trace_window(spec, "expired", "instance") is None
