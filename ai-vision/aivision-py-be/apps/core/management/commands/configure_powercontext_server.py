"""Configure the dedicated PowerContext Server observation identity."""

from __future__ import annotations

from django.core.management import call_command
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

from apps.core.management.commands.configure_signoz_datasource import (
    _validate_endpoint,
)
from apps.core.models import AgentTypeConfig, DataSource

AGENT_NAME = "POWERCONTEXT_SERVER"
AGENT_PRODUCT = "powercontext-server"
DISPLAY_NAME = "PowerContext Server"
RUNTIME_TYPE = "powercontext-server"
DESCRIPTION = (
    "用于观测整个 PowerContext Server 流量的共享服务身份，不是 Agent 运行时。"
    "请在有 Server 流量上报权限的空间中创建该身份，并使用它的 Agent UUID + "
    "SpaceKey 上报，而不是复用调用方 Agent 的凭据。"
)
DATASOURCE_TYPES = ("traces", "logs", "metrics")
CONFIG_GUIDE = {
    "schema": "v2",
    "sections": [
        {
            "type": "prerequisites",
            "title": "PowerContext Server",
            "items": [
                {"label": "Server 版本", "value": "1.6.0"},
                {
                    "label": "Server 空间",
                    "value": "请选择一个可代表整个 Server 流量上报的空间。",
                },
                {
                    "label": "凭据",
                    "value": "创建该 Agent 后，使用它的 Agent UUID 和当前空间的 SpaceKey 进行 OTLP Basic 认证。",
                },
            ],
        },
        {
            "type": "verification",
            "title": "验证 Server 流量",
            "steps": [
                "在 Space 设置 → API Keys 中使用已保存的查询 SpaceKey；如需新建，选择 Create query key，并在创建后复制显示的值。",
                "设置 POWERCONTEXT_SERVER_TRACING_ENABLED=true。",
                "将 OTEL_EXPORTER_OTLP_ENDPOINT 设为上方复制的 OTLP Endpoint"
                "（https://<ai-vision>/api/public/otel）。",
                "设置 OTEL_EXPORTER_OTLP_HEADERS="
                "Authorization=Basic%20<单行 base64(agent-uuid:space-key)>。",
                "使用该 Agent UUID 运行 deploy/tests/powercontext_server_acceptance.py。",
            ],
        },
    ],
    "success_message": "PowerContext Server 遥测已就绪。",
}


def _identity_values() -> dict:
    return {
        "agent_product": AGENT_PRODUCT,
        "runtime_type": RUNTIME_TYPE,
        "display_name": DISPLAY_NAME,
        "icon": "/assets/agents/powercontext.png",
        "display_scope": "ALL",
        "category": "CUSTOM",
        "setup_mode": "OTHER",
        "description": DESCRIPTION,
        "capabilities": {
            "service_identity": True,
            "memory_provider": True,
            "supports_dashboard": True,
            "supports_trace": True,
        },
        "config_guide": CONFIG_GUIDE,
        "cli_command": "",
        "sort_order": 1000,
        "status": 1,
        "gmt_deleted": None,
    }


def _upsert_identity() -> AgentTypeConfig:
    named = AgentTypeConfig.objects.filter(agent_name=AGENT_NAME).first()
    if named is not None and named.agent_product != AGENT_PRODUCT:
        raise CommandError(
            f"{AGENT_NAME} already exists with agent_product={named.agent_product!r}; "
            f"expected {AGENT_PRODUCT!r}"
        )

    duplicates = (
        AgentTypeConfig.objects.filter(
            agent_product=AGENT_PRODUCT,
            gmt_deleted__isnull=True,
        )
        .exclude(agent_name=AGENT_NAME)
        .order_by("id")
    )
    duplicate_names = list(duplicates.values_list("agent_name", flat=True)[:5])
    if duplicate_names:
        raise CommandError(
            f"agent_product {AGENT_PRODUCT!r} is already used by another active "
            f"identity: {', '.join(duplicate_names)}"
        )

    if named is None:
        named = AgentTypeConfig(agent_name=AGENT_NAME, agent_product=AGENT_PRODUCT)
    for field, value in _identity_values().items():
        setattr(named, field, value)
    named.save()
    return named


class Command(BaseCommand):
    help = (
        "Create/update the PowerContext Server identity and its SigNoz routes "
        "filtered to agent_product=powercontext-server"
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--endpoint",
            required=True,
            help="SigNoz query service URL reachable from AI Vision",
        )

    @transaction.atomic
    def handle(self, *args, **options):
        endpoint = _validate_endpoint(options["endpoint"])
        identity = _upsert_identity()

        call_command(
            "configure_signoz_datasource",
            agent_product=AGENT_PRODUCT,
            agent_product_filter=AGENT_PRODUCT,
            endpoint=endpoint,
            make_default=False,
            stdout=self.stdout,
        )

        routes = list(
            DataSource.objects.filter(
                agent_type=identity,
                source_system="signoz",
                datasource_type__in=DATASOURCE_TYPES,
                gmt_deleted__isnull=True,
            )
        )
        # This is a service-scoped route. A pending PowerContext identity must
        # not replace the Space's existing default trace destination before it
        # has any telemetry. Service-scoped queries still resolve a single
        # non-default route for this Agent type.
        for route in routes:
            if route.is_default:
                route.is_default = 0
                route.save(update_fields=["is_default", "gmt_modified"])
        configured = {route.datasource_type: route for route in routes}
        if len(routes) != len(DATASOURCE_TYPES) or len(configured) != len(routes):
            raise CommandError(
                "Expected exactly one active SigNoz route for each signal type"
            )
        missing = set(DATASOURCE_TYPES) - set(configured)
        if missing:
            raise CommandError(
                "SigNoz routes missing for PowerContext Server: "
                + ", ".join(sorted(missing))
            )
        for datasource_type in DATASOURCE_TYPES:
            route = configured[datasource_type]
            if route.enabled != 1:
                raise CommandError(
                    f"SigNoz {datasource_type} route for PowerContext Server "
                    "must be enabled"
                )
            if route.config.get("agent_product_filter") != AGENT_PRODUCT:
                raise CommandError(
                    f"SigNoz {datasource_type} route for PowerContext Server "
                    "does not use the dedicated product filter"
                )

        self.stdout.write(
            self.style.SUCCESS(
                f"PowerContext Server identity {identity.agent_name} is ready "
                f"with agent_product={AGENT_PRODUCT}"
            )
        )
