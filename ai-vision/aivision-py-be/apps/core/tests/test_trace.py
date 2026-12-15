import asyncio
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from inspect import isawaitable
from threading import Event, Thread
from time import monotonic, sleep
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

from django.test import SimpleTestCase, TestCase, override_settings
from django.urls import resolve
from httpx import AsyncClient, MockTransport, Response
from requests import Timeout
from rest_framework.test import APIClient, APIRequestFactory, force_authenticate

from apps.core.models import (
    AgentTypeConfig,
    DataSource,
    ObservationEndpointConfig,
    Space,
    SpaceDatasourceBinding,
    SpaceObservationCredential,
    SpaceObservationProject,
)
from apps.core.services.credential_service import encrypt_secret, hash_secret
from apps.core.tests.helpers import (
    create_local_user,
    create_test_agent,
    create_test_space_member,
)
from apps.core.trace_query.langfuse.provider import LangfuseTraceProvider
from apps.core.trace_query.memory_budget import query_memory_scope
from apps.core.trace_query.routing import resolve_trace_source_system
from apps.core.trace_query.types import TraceQueryServiceError
from apps.core.views import (
    SessionDetailView,
    SessionListView,
    TraceDetailView,
    TraceListView,
    build_langfuse_trace_filter,
)
from apps.core.views.langfuse import get_space_observation_runtime_config


class TraceRouteResolutionTests(SimpleTestCase):
    def test_specific_trace_session_routes_are_not_captured_by_trace_detail(self):
        routes = {
            "/api/v1/spaces/space-1/lftraces/sessions": "lf_session_list",
            "/api/v1/spaces/space-1/lftraces/sessions/session-123": "lf_session_detail",
            "/api/v1/spaces/space-1/lftraces/trace-123": "lf_trace_detail",
        }

        for route, expected_url_name in routes.items():
            with self.subTest(route=route):
                self.assertEqual(resolve(route).url_name, expected_url_name)


class LangfuseFilteredTracePaginationTests(SimpleTestCase):
    config = {
        "host": "https://langfuse.example.com",
        "public_key": "pk-test",
        "secret_key": "sk-test",
    }

    @patch("apps.core.trace_query.langfuse.provider.http_requests.get")
    def test_full_page_skips_delayed_or_timed_out_count_reads(self, mock_get):
        for later_read in ("delay", "timeout"):
            for match_count in (20, 21):
                with self.subTest(later_read=later_read, match_count=match_count):
                    first_page = Mock()
                    first_page.json.return_value = {
                        "data": [
                            {"id": str(i), "tags": ["match"] if i < match_count else []}
                            for i in range(100)
                        ],
                        "meta": {"totalPages": 5},
                    }

                    def upstream(
                        _url, *, params, first_page=first_page, later_read=later_read, **_kwargs
                    ):
                        if params["page"] == 1:
                            return first_page
                        if later_read == "timeout":
                            raise Timeout("count-only read timed out")
                        sleep(0.05)
                        return first_page

                    mock_get.reset_mock()
                    mock_get.side_effect = upstream
                    result = LangfuseTraceProvider._filter_traces(
                        self.config, {}, tags=["match"], page=1, limit=20
                    )

                    self.assertEqual(
                        [row["id"] for row in result["data"]],
                        [str(i) for i in range(20)],
                    )
                    self.assertEqual(result["meta"]["totalItems"], match_count)
                    self.assertFalse(result["meta"]["complete"])
                    self.assertIs(
                        result["meta"]["hasNext"], True if match_count > 20 else None
                    )
                    self.assertEqual(mock_get.call_count, 1)
                    self.assertEqual(mock_get.call_args.kwargs["params"]["page"], 1)

    @patch("apps.core.trace_query.langfuse.provider.http_requests.get")
    def test_scan_cap_keeps_known_matches_reachable_and_marks_incomplete_totals(
        self, mock_get
    ):
        for size, complete in ((500, True), (520, False)):
            traces = [
                {
                    "id": f"trace-{index}",
                    "tags": ["match"] if index in (1, 500, 501) else [],
                }
                for index in range(1, size + 1)
            ]

            def upstream(_url, *, params, traces=traces, size=size, **_kwargs):
                start = (params["page"] - 1) * params["limit"]
                response = Mock()
                response.json.return_value = {
                    "data": traces[start : start + params["limit"]],
                    "meta": {"totalPages": (size + params["limit"] - 1) // params["limit"]},
                }
                return response

            mock_get.side_effect = upstream
            for page, expected_ids in ((1, ["trace-1"]), (2, ["trace-500"]), (3, [])):
                with self.subTest(size=size, page=page):
                    mock_get.reset_mock()
                    result = LangfuseTraceProvider._filter_traces(
                        self.config, {}, tags=["match"], page=page, limit=1
                    )
                    self.assertEqual([row["id"] for row in result["data"]], expected_ids)
                    self.assertEqual(
                        result["meta"],
                        {
                            "page": page,
                            "limit": 1,
                            "totalItems": 1 if page == 1 else 2,
                            "totalPages": 1 if page == 1 else 2,
                            "complete": page > 1 and complete,
                            "hasNext": None if page == 1 else False,
                        },
                    )
                    self.assertEqual(
                        [
                            (call.kwargs["params"]["page"], call.kwargs["params"]["limit"])
                            for call in mock_get.call_args_list
                        ],
                        [
                            (upstream_page, 100)
                            for upstream_page in range(1, 2 if page == 1 else 6)
                        ],
                    )

    @patch("apps.core.trace_query.langfuse.provider.http_requests.get")
    def test_upstream_rate_limit_preserves_wait_on_filtered_reads(self, mock_get):
        for retry_after in ("7", "Tue, 15 Dec 2026 00:01:05 GMT", None):
            with self.subTest(retry_after=retry_after):
                response = Mock(status_code=429)
                response.headers = (
                    {"Retry-After": retry_after}
                    if retry_after is not None
                    else {}
                )
                mock_get.return_value = response
                with self.assertRaises(TraceQueryServiceError) as raised:
                    LangfuseTraceProvider._filter_traces(
                        self.config, {}, tags=["match"], page=1, limit=20
                    )
                self.assertEqual(raised.exception.code, 3037)
                self.assertEqual(raised.exception.public_retry_after(), retry_after)
                self.assertNotIn("rate limit", raised.exception.message.lower())


@override_settings(
    CREDENTIAL_ENCRYPTION_KEY="test-credential-key",
)
class SpaceTraceApiTests(TestCase):
    def setUp(self):
        self.user = create_local_user("100003", name="Trace User", status=1)
        self.endpoint = ObservationEndpointConfig.objects.create(
            name="default-langfuse",
            base_url="https://langfuse.example.com",
            tenant_name="tenant-a",
            backend_type="langfuse",
            is_default=1,
            status=1,
        )
        self.space = Space.objects.create(
            name="Business Trace Space",
            type=2,
            scope=1,
            creator=self.user,
            status=1,
        )
        create_test_space_member(space=self.space, user=self.user, role=1)
        self.project = SpaceObservationProject.objects.create(
            space=self.space,
            endpoint_config=self.endpoint,
            tenant_name="tenant-a",
            upstream_project_id="proj_xxx",
            upstream_project_name="Business Trace Space",
            status=1,
            provision_status=1,
        )
        self.trace_binding = SpaceDatasourceBinding.objects.create(
            space_observation_project=self.project,
            datasource_type="traces",
            source_system="langfuse",
            enabled=1,
            is_default=1,
            config={},
        )
        SpaceObservationCredential.objects.create(
            space_observation_project=self.project,
            scope="READ",
            public_key="pk-read-test",
            secret_hash=hash_secret("sk-read-test"),
            secret_ciphertext=encrypt_secret("sk-read-test"),
            name="default-read",
            status=1,
        )
        self.agent_type = AgentTypeConfig.objects.create(
            agent_name="eddy-trace",
            agent_product="eddy",
            status=1,
        )
        self.agent = create_test_agent(
            space=self.space,
            agent_type=self.agent_type,
            agent_product="eddy",
            name="Eddy Trace Agent",
            status=1,
        )
        self.langfuse_datasource = DataSource.objects.create(
            agent_type=self.agent_type,
            datasource_type="traces",
            source_system="langfuse",
            enabled=1,
            is_default=1,
            config={},
        )

    def configure_langfuse_datasource(self):
        self.langfuse_datasource.config = {
            "langfuse_host": "https://langfuse.example.com",
            "langfuse_public_key": "pk-agent-test",
            "langfuse_secret_key": "sk-agent-test",
            "langfuse_project_id": "proj-agent-test",
        }
        self.langfuse_datasource.save(update_fields=["config"])

    @patch("apps.core.views.trace.get_default_trace_query_service")
    @patch("apps.core.views.trace_lf.get_default_trace_query_service")
    def test_legacy_trace_and_session_routes_keep_truthful_capacity_responses(
        self, mock_lf_service, mock_legacy_service
    ):
        service = mock_legacy_service.return_value
        mock_lf_service.return_value = service
        client = APIClient()
        client.force_authenticate(user=self.user)
        routes = (
            (
                f"/api/v1/spaces/{self.space.uuid}/traces",
                "get",
                "list_traces",
                None,
            ),
            (
                f"/api/v1/spaces/{self.space.uuid}/sessions",
                "get",
                "list_sessions",
                None,
            ),
            (
                f"/api/v1/spaces/{self.space.uuid}/lftraces/list",
                "post",
                "list_traces",
                {"page": 1, "limit": 20},
            ),
            (
                f"/api/v1/spaces/{self.space.uuid}/lftraces/sessions",
                "get",
                "list_sessions",
                None,
            ),
            (
                f"/api/v1/spaces/{self.space.uuid}/traces/io",
                "post",
                "get_trace_io_batch",
                {"traceIds": ["trace-1"]},
            ),
            (
                f"/api/v1/spaces/{self.space.uuid}/lftraces/io",
                "post",
                "get_trace_io_batch",
                {"traceIds": ["trace-1"]},
            ),
        )
        failures = (
            (
                TraceQueryServiceError(
                    "upstream busy",
                    3037,
                    retry_after="7",
                    retry_after_from_upstream=True,
                ),
                429,
                "7",
            ),
            (
                TraceQueryServiceError(
                    "upstream busy",
                    3037,
                    retry_after="Tue, 15 Dec 2026 00:01:05 GMT",
                    retry_after_from_upstream=True,
                ),
                429,
                "Tue, 15 Dec 2026 00:01:05 GMT",
            ),
            (
                TraceQueryServiceError("busy", 3037),
                429,
                None,
            ),
            (
                TraceQueryServiceError(
                    "too large",
                    3036,
                    retry_after="7",
                    retry_after_from_upstream=True,
                ),
                413,
                None,
            ),
        )
        for path, method, service_method, payload in routes:
            for failure, expected_status, retry_after in failures:
                with self.subTest(path=path, retry_after=retry_after):
                    getattr(service, service_method).side_effect = failure
                    if method == "get":
                        response = client.get(path)
                    else:
                        response = client.post(path, payload, format="json")
                    self.assertEqual(response.status_code, expected_status)
                    self.assertEqual(response.json()["code"], failure.code)
                    if retry_after is None:
                        self.assertNotIn("Retry-After", response)
                    else:
                        self.assertEqual(response["Retry-After"], retry_after)

    @patch("apps.core.views.langfuse.http_requests.get")
    def test_session_list_preserves_upstream_rate_limit_and_wait(self, mock_get):
        self.configure_langfuse_datasource()
        client = APIClient()
        client.force_authenticate(user=self.user)
        for retry_after in ("7", "Tue, 15 Dec 2026 00:01:05 GMT", None):
            with self.subTest(retry_after=retry_after):
                response = Mock(status_code=429)
                response.headers = (
                    {"Retry-After": retry_after}
                    if retry_after is not None
                    else {}
                )
                mock_get.return_value = response
                result = client.get(
                    f"/api/v1/spaces/{self.space.uuid}/sessions",
                    {"page": 1, "limit": 20},
                )
                self.assertEqual(result.status_code, 429)
                self.assertEqual(result.json()["code"], 3037)
                if retry_after is None:
                    self.assertNotIn("Retry-After", result)
                else:
                    self.assertEqual(result["Retry-After"], retry_after)

    @patch("apps.core.trace_query.langfuse.provider.http_requests.get")
    def test_trace_list_hides_langfuse_link_by_default_for_space_project(
        self, mock_get
    ):
        mock_response = Mock()
        mock_response.raise_for_status.return_value = None
        mock_response.json.return_value = {
            "data": [],
            "meta": {"page": 1, "limit": 20, "totalPages": 1},
        }
        mock_get.return_value = mock_response

        request = APIRequestFactory().get(
            f"/api/v1/spaces/{self.space.uuid}/traces",
            {"page": 1, "limit": 20},
        )
        force_authenticate(request, user=self.user)

        response = TraceListView.as_view()(request, space_id=str(self.space.uuid))

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.data["data"]["langfuse_config"]["show_langfuse_link"],
            False,
        )
        self.assertEqual(
            response.data["data"]["langfuse_config"]["link_scope"],
            "project",
        )

    @patch("apps.core.trace_query.langfuse.provider.http_requests.get")
    def test_trace_list_can_enable_langfuse_link_from_binding_config(self, mock_get):
        self.trace_binding.config = {"show_langfuse_link": True}
        self.trace_binding.save(update_fields=["config"])
        mock_response = Mock()
        mock_response.raise_for_status.return_value = None
        mock_response.json.return_value = {
            "data": [],
            "meta": {"page": 1, "limit": 20, "totalPages": 1},
        }
        mock_get.return_value = mock_response

        request = APIRequestFactory().get(
            f"/api/v1/spaces/{self.space.uuid}/traces",
            {"page": 1, "limit": 20},
        )
        force_authenticate(request, user=self.user)

        response = TraceListView.as_view()(request, space_id=str(self.space.uuid))

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.data["data"]["langfuse_config"]["show_langfuse_link"],
            True,
        )
        self.assertEqual(
            response.data["data"]["langfuse_config"]["link_scope"],
            "project",
        )

    @patch("apps.core.views.http_requests.get")
    @patch("apps.core.services.credential_service.decrypt_secret")
    def test_trace_list_returns_explicit_error_when_read_credential_cannot_be_decrypted(
        self,
        mock_decrypt,
        mock_get,
    ):
        mock_decrypt.side_effect = ValueError("invalid token")

        request = APIRequestFactory().get(
            f"/api/v1/spaces/{self.space.uuid}/traces",
            {"page": 1, "limit": 20},
        )
        force_authenticate(request, user=self.user)

        response = TraceListView.as_view()(request, space_id=str(self.space.uuid))

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.data["code"], 3017)
        self.assertEqual(
            response.data["message"],
            "Failed to decrypt Langfuse READ credential for this space",
        )
        mock_get.assert_not_called()

    @patch("apps.core.views.http_requests.get")
    def test_trace_list_filters_by_tag_before_paginating(self, mock_get):
        mock_response = Mock()
        mock_response.raise_for_status.return_value = None
        mock_response.json.return_value = {
            "data": [
                {
                    "id": "trace-1",
                    "input": {"text": "alpha"},
                    "tags": ["sdk:anthropic", "mcp:chrome_devtools"],
                },
                {
                    "id": "trace-2",
                    "input": {"text": "beta"},
                    "tags": ["sdk:anthropic"],
                },
                {
                    "id": "trace-3",
                    "input": {"text": "gamma"},
                    "tags": ["mcp:chrome_devtools"],
                },
            ],
            "meta": {"page": 1, "limit": 100, "totalPages": 1},
        }
        mock_get.return_value = mock_response

        request = APIRequestFactory().get(
            f"/api/v1/spaces/{self.space.uuid}/traces",
            {"page": 1, "limit": 1, "tag": "mcp:chrome_devtools"},
        )
        force_authenticate(request, user=self.user)

        response = TraceListView.as_view()(request, space_id=str(self.space.uuid))

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data["code"], 0)
        self.assertEqual(
            [item["id"] for item in response.data["data"]["data"]],
            ["trace-1"],
        )
        self.assertEqual(response.data["data"]["meta"]["totalItems"], 2)
        self.assertEqual(response.data["data"]["meta"]["totalPages"], 2)

        _, kwargs = mock_get.call_args
        self.assertEqual(kwargs["params"]["page"], 1)
        self.assertEqual(kwargs["params"]["limit"], 100)

    @patch("apps.core.trace_query.langfuse.provider.http_requests.get")
    def test_langfuse_post_filter_can_continue_with_an_incomplete_total(self, mock_get):
        matching_indices = [*range(1, 100, 5), *range(115, 120)]
        traces = [
            {
                "id": f"trace-{index}",
                "input": {
                    "text": "A Long QuEsTiOn" if index in matching_indices else "other"
                },
                "tags": (
                    ["alpha" if index % 2 == 0 else "beta"]
                    if index in matching_indices
                    else ["other"]
                ),
            }
            for index in range(120)
        ]
        # A trace carrying both selected tags still counts once.
        traces[1]["tags"].append("alpha")
        from_timestamp = "2026-11-01T00:00:00Z"
        to_timestamp = "2026-11-02T00:00:00Z"

        def upstream(url, *, params, **_kwargs):
            self.assertEqual(url, "https://langfuse.example.com/api/public/traces")
            self.assertEqual(params["fromTimestamp"], from_timestamp)
            self.assertEqual(params["toTimestamp"], to_timestamp)
            self.assertEqual(params["limit"], 100)
            self.assertEqual(
                json.loads(params["filter"]),
                [{"type": "string", "column": "environment", "operator": "=", "value": "test"}],
            )
            start = (params["page"] - 1) * params["limit"]
            response = Mock()
            response.json.return_value = {
                "data": traces[start : start + params["limit"]],
                "meta": {"totalPages": 2, "totalItems": 120},
            }
            return response

        mock_get.side_effect = upstream
        client = APIClient()
        client.force_authenticate(user=self.user)
        for filters in ({"tags": ["alpha", "beta"]}, {"input_keyword": "question"}):
            for page in (1, 2):
                with self.subTest(filters=filters, page=page):
                    mock_get.reset_mock()
                    response = client.post(
                        f"/api/v1/spaces/{self.space.uuid}/lf/traces/list",
                        {
                            **filters,
                            "page": page,
                            "limit": 20,
                            "env": "test",
                            "from": from_timestamp,
                            "to": to_timestamp,
                        },
                        format="json",
                    )
                    self.assertEqual(response.status_code, 200)
                    payload = response.json()
                    self.assertEqual(payload["code"], 0)
                    data = payload["data"]
                    self.assertEqual(
                        data["meta"]["totalItems"], 20 if page == 1 else 25
                    )
                    self.assertEqual(data["meta"]["totalPages"], page)
                    self.assertIs(data["meta"]["complete"], page == 2)
                    self.assertIs(data["meta"]["hasNext"], None if page == 1 else False)
                    self.assertEqual(data["meta"]["page"], page)
                    self.assertEqual(data["meta"]["limit"], 20)
                    start = (page - 1) * 20
                    self.assertEqual(
                        [row["id"] for row in data["data"]],
                        [f"trace-{index}" for index in matching_indices[start : start + 20]],
                    )
                    # The list reads as needed. Facets still read both pages.
                    self.assertEqual(
                        [call.kwargs["params"]["page"] for call in mock_get.call_args_list],
                        ([1] if page == 1 else [1, 2]) + [1, 2],
                    )
                    self.assertIn({"value": "alpha", "count": 13}, data["facets"]["tags"])

    @patch("apps.core.trace_query.langfuse.provider.httpx.AsyncClient")
    def test_langfuse_content_facets_use_all_matches_even_on_an_empty_page(self, mock_client):
        mock_get = self._mock_trace_content_requests(mock_client)
        traces = [
            {"id": f"trace-{index}", "environment": "dev", "tags": ["other"]}
            for index in range(499)
        ]
        traces.append({
            "id": "trace-499",
            "environment": "prod",
            "userId": "matching-user",
            "metadata": {"resourceAttributes": {"ant.agent.scene": "matching-scene"}},
            "tags": ["matching-tag"],
        })

        def upstream(url, *, params=None, **_kwargs):
            if url.endswith("/traces"):
                start = (params["page"] - 1) * params["limit"]
                data = {
                    "data": traces[start : start + params["limit"]],
                    "meta": {"totalPages": 5, "totalItems": 500},
                }
            else:
                trace_id = url.rsplit("/", 1)[-1]
                observations = []
                if trace_id == "trace-499":
                    observations.append({"type": "TOOL", "metadata": {"agentic.tool.type": "mcp"}})
                data = {"id": trace_id, "observations": observations}
            return self._trace_upstream_response(data)

        mock_get.side_effect = upstream
        client = APIClient()
        client.force_authenticate(user=self.user)
        matched_facets = {
            "env": [{"value": "prod", "count": 1}],
            "scene": [{"value": "matching-scene", "count": 1}],
            "username": [{"value": "matching-user", "count": 1}],
            "tags": [{"value": "matching-tag", "count": 1}],
        }
        empty_facets = {name: [] for name in matched_facets}
        cases = [
            ("lf/traces/list", "mcp", 1, ["trace-499"], matched_facets),
            ("lf/traces/list", "mcp", 2, [], matched_facets),
            ("lf/traces/list", "skill", 1, [], empty_facets),
            ("lftraces/list", "mcp", 1, ["trace-499"], matched_facets),
        ]
        for route, content_type, page, expected_ids, expected_facets in cases:
            with self.subTest(route=route, content_type=content_type, page=page):
                mock_get.reset_mock()
                response = client.post(
                    f"/api/v1/spaces/{self.space.uuid}/{route}",
                    {"content_types": content_type, "page": page, "limit": 1},
                    format="json",
                )
                self.assertEqual(response.status_code, 200)
                result = response.json()["data"]
                self.assertEqual([item["id"] for item in result["data"]], expected_ids)
                self.assertEqual(result["meta"]["totalItems"], len(expected_facets["env"]))
                self.assertTrue(result["meta"]["complete"])
                self.assertEqual(result["facets"], expected_facets)
                list_calls = [call for call in mock_get.call_args_list if call.args[0].endswith("/traces")]
                self.assertEqual([call.kwargs["params"]["page"] for call in list_calls], [1, 2, 3, 4, 5])
                self.assertEqual(mock_get.call_count - len(list_calls), 500)

    @patch("apps.core.trace_query.langfuse.provider.httpx.AsyncClient")
    def test_langfuse_exact_content_lookup_and_facets_in_501_trace_window(self, mock_client):
        mock_get = self._mock_trace_content_requests(mock_client)
        self.configure_langfuse_datasource()
        trace = {
            "id": "trace-500", "environment": "prod", "tags": ["alpha"],
            "input": "A question", "observations": ["mcp-call"],
        }
        physical_traces = [{"id": f"trace-{index}"} for index in range(500)] + [trace]
        expected_filters = [
            {"type": "stringObject", "column": "metadata", "key": "attributes.ant.username", "operator": "=", "value": "alice"},
            {"type": "stringObject", "column": "metadata", "key": "resourceAttributes.ant.agent.product", "operator": "=", "value": "eddy"},
            {"type": "stringObject", "column": "metadata", "key": "resourceAttributes.aivision.agent.id", "operator": "=", "value": self.agent.uuid},
            {"type": "string", "column": "environment", "operator": "=", "value": "prod"},
            {"type": "stringObject", "column": "metadata", "key": "resourceAttributes.ant.agent.scene", "operator": "=", "value": "chat"},
        ]
        query = {
            "agent_product": "eddy", "agent_uuid": self.agent.uuid,
            "env": "prod", "scene": "chat", "username": "alice",
            "from": "2026-11-01T00:00:00Z", "to": "2026-11-02T00:00:00Z", "name": "route",
            "tags": ["alpha", "beta"], "input_keyword": "QUESTION",
            "trace_id": trace["id"], "content_types": "mcp", "page": 1, "limit": 1,
        }
        detail_status = 200
        observations = [{"id": "mcp-call", "type": "TOOL", "metadata": {"agentic.tool.type": "mcp"}}]

        def upstream(url, *, params=None, **_kwargs):
            if url.endswith("/traces"):
                filters = json.loads(params["filter"])
                exact = [item for item in filters if item["column"] == "id"]
                scoped = physical_traces
                if exact:
                    self.assertEqual(filters[:-1], expected_filters)
                    self.assertEqual(len(exact), 1)
                    self.assertEqual(exact[0]["type"], "string")
                    self.assertEqual(exact[0]["operator"], "=")
                    self.assertEqual(params["fromTimestamp"], query["from"])
                    self.assertEqual(params["toTimestamp"], query["to"])
                    self.assertEqual(params["name"], query["name"])
                    self.assertEqual(params["limit"], 1)
                    self.assertIn("io", params["fields"].split(","))
                    scoped = [row for row in scoped if row["id"] == exact[0]["value"]]
                return self._trace_upstream_response({
                    "data": scoped[:params["limit"]], "meta": {"totalItems": len(scoped)},
                })
            self.assertTrue(url.endswith("/traces/trace-500"))
            self.assertEqual(params["fields"], "core,io,observations")
            return self._trace_upstream_response({
                "id": trace["id"], "observations": observations,
            }, status=detail_status)

        mock_get.side_effect = upstream
        client = APIClient()
        client.force_authenticate(user=self.user)
        routes = (
            ("lf/traces/list", "facets"), ("lf/traces/facets", "data"), ("lftraces/list", "facets"),
        )
        for route, facets_key in routes:
            with self.subTest(route=route):
                mock_get.reset_mock()
                response = client.post(f"/api/v1/spaces/{self.space.uuid}/{route}", query, format="json")
                self.assertEqual(response.status_code, 200, response.json())
                result = response.json()["data"]
                self.assertEqual(result[facets_key]["tags"], [{"value": "alpha", "count": 1}])
                if facets_key == "facets":
                    self.assertEqual(result["data"], [{**trace, "matchedContentTypes": ["mcp"]}])
                    self.assertEqual(result["meta"]["totalItems"], 1)
                    self.assertTrue(result["meta"]["complete"])
                    self.assertFalse(result["meta"]["hasNext"])
                self.assertEqual(mock_get.call_count, 2)

        endpoint = f"/api/v1/spaces/{self.space.uuid}/lf/traces/list"
        for changed in ({"tags": ["other"]}, {"input_keyword": "absent"}, {"trace_id": "missing"}):
            with self.subTest(changed=changed):
                mock_get.reset_mock()
                response = client.post(endpoint, {**query, **changed}, format="json")
                self.assertEqual(response.status_code, 200, response.json())
                result = response.json()["data"]
                self.assertEqual(result["data"], [])
                self.assertEqual(result["meta"]["totalItems"], 0)
                self.assertTrue(result["meta"]["complete"])
                self.assertEqual(result["facets"]["tags"], [])
                self.assertEqual(mock_get.call_count, 1)

        for detail_status, observations in ((404, observations), (200, [])):
            with self.subTest(detail_status=detail_status, observations=observations):
                response = client.post(endpoint, query, format="json")
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json()["code"], 3035)

    @patch("apps.core.trace_query.langfuse.provider._CONTENT_SCAN_TIMEOUT_SECONDS", 1.5)
    @patch.dict("os.environ", {"NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1"})
    def test_langfuse_content_deadline_closes_dripping_response(self):
        disconnected = Event()
        detail_started = Event()

        class Upstream(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):
                if urlsplit(self.path).path == "/api/public/traces":
                    body = json.dumps({"data": [{"id": "drip"}], "meta": {"totalItems": 1}}).encode()
                    parts = [body]
                else:
                    detail_started.set()
                    # A valid JSON body with ongoing progress beyond the deadline.
                    parts = [b'{"id":"drip","observations":['] + [b" " * 128] * 80 + [b"]}"]
                self.send_response(200)
                self.send_header("Content-Length", str(sum(map(len, parts))))
                self.end_headers()
                try:
                    for index, part in enumerate(parts):
                        if index:
                            sleep(0.05)
                        self.wfile.write(part)
                        self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    disconnected.set()

        with ThreadingHTTPServer(("127.0.0.1", 0), Upstream) as server:
            listener = Thread(target=server.serve_forever, daemon=True)
            listener.start()
            try:
                self.endpoint.base_url = f"http://127.0.0.1:{server.server_port}"
                self.endpoint.save(update_fields=["base_url"])
                client = APIClient()
                client.force_authenticate(user=self.user)
                start = monotonic()
                response = client.post(
                    f"/api/v1/spaces/{self.space.uuid}/lf/traces/list",
                    {"content_types": "mcp"}, format="json",
                )
                elapsed = monotonic() - start
                self.assertEqual(response.status_code, 413, response.json())
                self.assertEqual(response.json()["code"], 3036)
                self.assertTrue(detail_started.is_set())
                self.assertLess(elapsed, 3.0)
                self.assertTrue(disconnected.wait(2))
            finally:
                server.shutdown()
                listener.join()

    @patch("apps.core.trace_query.langfuse.provider.httpx.AsyncClient")
    def test_langfuse_content_facets_use_agent_bound_subject(self, mock_client):
        self.configure_langfuse_datasource()
        self.space.type = 1
        self.space.save(update_fields=["type"])
        subject = self.agent.observation_subject_binding
        subject.subject_id = "agent-storage-subject"
        subject.save(update_fields=["subject_id"])
        mock_get = self._mock_trace_content_requests(mock_client)
        mock_get.side_effect = lambda *_args, **_kwargs: self._trace_upstream_response({
            "data": [{
                "id": "owned", "tags": ["owned"],
                "observations": [{"type": "TOOL", "metadata": {"agentic.tool.type": "mcp"}}],
            }],
            "meta": {"totalItems": 1},
        })
        client = APIClient()
        client.force_authenticate(user=self.user)
        for route, facets_key in (("list", "facets"), ("facets", "data")):
            with self.subTest(route=route):
                mock_get.reset_mock()
                response = client.post(
                    f"/api/v1/spaces/{self.space.uuid}/lf/traces/{route}",
                    {"agent_product": "eddy", "content_types": "mcp"}, format="json",
                )
                self.assertEqual(response.status_code, 200, response.json())
                self.assertEqual(response.json()["data"][facets_key]["tags"], [{"value": "owned", "count": 1}])
                self.assertEqual(mock_get.call_count, 1)
                self.assertIn(
                    {"type": "stringObject", "column": "metadata", "key": "attributes.ant.username", "operator": "=", "value": "agent-storage-subject"},
                    json.loads(mock_get.call_args.kwargs["params"]["filter"]),
                )

    @override_settings(AIVISION_TRACE_QUERY_CONCURRENCY=1)
    @patch("apps.core.trace_query.langfuse.provider.httpx.AsyncClient")
    def test_langfuse_content_capacity_errors_match_across_routes(self, mock_client):
        mock_get = self._mock_trace_content_requests(mock_client)
        mock_get.side_effect = lambda *_args, **_kwargs: self._trace_upstream_response({
            "data": [], "meta": {"totalItems": 501},
        })
        client = APIClient()
        client.force_authenticate(user=self.user)
        for route in ("lf/traces/list", "lf/traces/facets", "lftraces/list"):
            with self.subTest(route=route):
                mock_get.reset_mock()
                endpoint = f"/api/v1/spaces/{self.space.uuid}/{route}"
                response = client.post(endpoint, {"content_types": "mcp"}, format="json")
                self.assertEqual(response.status_code, 413, response.json())
                self.assertEqual(response.json()["code"], 3036)
                self.assertNotIn("Retry-After", response)
                self.assertEqual(mock_get.call_count, 1)

                with query_memory_scope():
                    response = client.post(endpoint, {"content_types": "mcp"}, format="json")
                self.assertEqual(response.status_code, 429, response.json())
                self.assertEqual(response.json()["code"], 3037)
                self.assertNotIn("Retry-After", response)
                self.assertEqual(mock_get.call_count, 1)

    @patch("apps.core.trace_query.langfuse.provider.httpx.AsyncClient")
    def test_langfuse_content_preserves_upstream_capacity_errors(self, mock_client):
        mock_get = self._mock_trace_content_requests(mock_client)
        client = APIClient()
        client.force_authenticate(user=self.user)
        oversized = self._trace_upstream_response({}, status=413)
        for route in ("lf/traces/list", "lf/traces/facets", "lftraces/list"):
            for phase in ("list", "detail"):
                with self.subTest(route=route, phase=phase):
                    mock_get.reset_mock()
                    first_page = self._trace_upstream_response({
                        "data": [{"id": "oversized"}],
                        "meta": {"totalItems": 1},
                    })
                    mock_get.side_effect = [oversized] if phase == "list" else [first_page, oversized]
                    response = client.post(
                        f"/api/v1/spaces/{self.space.uuid}/{route}",
                        {"content_types": "mcp"},
                        format="json",
                    )
                    self.assertEqual(response.status_code, 413, response.json())
                    self.assertEqual(response.json()["code"], 3036)
                    self.assertNotIn("Retry-After", response)
                    self.assertEqual(mock_get.call_count, 1 if phase == "list" else 2)

    @patch("apps.core.trace_query.langfuse.provider.httpx.AsyncClient")
    def test_langfuse_content_scan_stops_scheduling_after_missing_detail(self, mock_client):
        mock_get = self._mock_trace_content_requests(mock_client)

        async def upstream(url, **_kwargs):
            if url.endswith("/traces"):
                return self._trace_upstream_response({
                    "data": [{"id": f"trace-{index}"} for index in range(100)],
                    "meta": {"totalPages": 1, "totalItems": 100},
                })
            trace_id = url.rsplit("/", 1)[-1]
            if trace_id == "trace-0":
                return self._trace_upstream_response({}, status=404)
            # A missing first detail completes before the remaining in-flight reads.
            await asyncio.sleep(0.08)
            return self._trace_upstream_response({"id": trace_id, "observations": []})

        mock_get.side_effect = upstream
        client = APIClient()
        client.force_authenticate(user=self.user)
        response = client.post(
            f"/api/v1/spaces/{self.space.uuid}/lf/traces/list",
            {"content_types": "mcp"},
            format="json",
        )
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["code"], 3035)
        detail_calls = [call for call in mock_get.call_args_list if not call.args[0].endswith("/traces")]
        self.assertGreaterEqual(len(detail_calls), 1)
        self.assertLessEqual(len(detail_calls), 6)
        self.assertEqual(mock_get.call_count - len(detail_calls), 1)

    @staticmethod
    def _trace_upstream_response(data, *, status=200):
        return Response(status, json=data)

    @staticmethod
    def _mock_trace_content_requests(mock_client):
        mock_get = Mock()

        async def handle(request):
            params = dict(request.url.params)
            for key in ("page", "limit"):
                if key in params:
                    params[key] = int(params[key])
            response = mock_get(str(request.url.copy_with(query=None)), params=params)
            return await response if isawaitable(response) else response

        mock_client.side_effect = lambda **kwargs: AsyncClient(transport=MockTransport(handle), **kwargs)
        return mock_get

    @patch("apps.core.trace_query.langfuse.provider.http_requests.get")
    def test_langfuse_post_filter_preserves_required_read_timeouts(self, mock_get):
        first_page = Mock()
        first_page.json.return_value = {
            "data": [{"id": "trace-1", "tags": ["match"]}],
            "meta": {"totalPages": 5},
        }
        client = APIClient()
        client.force_authenticate(user=self.user)
        for failing_read in (1, 2):
            with self.subTest(failing_read=failing_read):
                mock_get.reset_mock()
                mock_get.side_effect = [first_page] * (failing_read - 1) + [
                    Timeout("required read timed out"),
                ]
                response = client.post(
                    f"/api/v1/spaces/{self.space.uuid}/lf/traces/list",
                    {"page": 1, "limit": 20, "tags": ["match"]},
                    format="json",
                )
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json()["code"], 3012)
                self.assertEqual(mock_get.call_count, failing_read)

    def test_build_langfuse_trace_filter_uses_business_space_agent_product_metadata_key(
        self,
    ):
        trace_filter = json.loads(build_langfuse_trace_filter(agent_product="eddy"))

        self.assertEqual(
            trace_filter,
            [
                {
                    "type": "stringObject",
                    "column": "metadata",
                    "key": "resourceAttributes.ant.agent.product",
                    "operator": "=",
                    "value": "eddy",
                }
            ],
        )

    @patch("apps.core.trace_query.langfuse.provider.http_requests.get")
    def test_trace_list_filters_business_space_by_selected_agent_product(
        self, mock_get
    ):
        self.configure_langfuse_datasource()
        mock_response = Mock()
        mock_response.raise_for_status.return_value = None
        mock_response.json.return_value = {
            "data": [],
            "meta": {"totalPages": 1},
        }
        mock_get.return_value = mock_response

        request = APIRequestFactory().get(
            f"/api/v1/spaces/{self.space.uuid}/traces",
            {"page": 1, "limit": 20, "agent_product": "eddy"},
        )
        force_authenticate(request, user=self.user)

        response = TraceListView.as_view()(request, space_id=str(self.space.uuid))

        self.assertEqual(response.status_code, 200)
        _, kwargs = mock_get.call_args
        self.assertEqual(
            json.loads(kwargs["params"]["filter"]),
            [
                {
                    "type": "stringObject",
                    "column": "metadata",
                    "key": "resourceAttributes.ant.agent.product",
                    "operator": "=",
                    "value": "eddy",
                },
            ],
        )

    @patch("apps.core.views.http_requests.get")
    def test_session_list_filters_business_space_by_selected_agent_product(
        self, mock_get
    ):
        self.configure_langfuse_datasource()
        mock_response = Mock()
        mock_response.raise_for_status.return_value = None
        mock_response.json.return_value = {
            "data": [],
            "meta": {"totalPages": 1},
        }
        mock_get.return_value = mock_response

        request = APIRequestFactory().get(
            f"/api/v1/spaces/{self.space.uuid}/sessions",
            {"page": 1, "limit": 20, "agent_product": "eddy"},
        )
        force_authenticate(request, user=self.user)

        response = SessionListView.as_view()(request, space_id=str(self.space.uuid))

        self.assertEqual(response.status_code, 200)
        _, kwargs = mock_get.call_args
        self.assertEqual(
            json.loads(kwargs["params"]["filter"]),
            [
                {
                    "type": "stringObject",
                    "column": "metadata",
                    "key": "resourceAttributes.ant.agent.product",
                    "operator": "=",
                    "value": "eddy",
                },
            ],
        )

    @patch("apps.core.views.http_requests.get")
    def test_session_detail_filters_business_space_by_selected_agent_product(
        self, mock_get
    ):
        self.configure_langfuse_datasource()
        mock_response = Mock()
        mock_response.raise_for_status.return_value = None
        mock_response.json.return_value = {
            "data": [],
            "meta": {"totalPages": 1},
        }
        mock_get.return_value = mock_response

        request = APIRequestFactory().get(
            f"/api/v1/spaces/{self.space.uuid}/sessions/session-123",
            {"agent_product": "eddy"},
        )
        force_authenticate(request, user=self.user)

        response = SessionDetailView.as_view()(
            request,
            space_id=str(self.space.uuid),
            session_id="session-123",
        )

        self.assertEqual(response.status_code, 400)
        _, kwargs = mock_get.call_args
        self.assertEqual(
            json.loads(kwargs["params"]["filter"]),
            [
                {
                    "type": "stringObject",
                    "column": "metadata",
                    "key": "resourceAttributes.ant.agent.product",
                    "operator": "=",
                    "value": "eddy",
                },
                {
                    "type": "string",
                    "column": "sessionId",
                    "operator": "=",
                    "value": "session-123",
                },
            ],
        )

    def test_explicit_agent_requires_langfuse_datasource_before_project_fallback(self):
        agent_type = AgentTypeConfig.objects.create(
            agent_name="native-only",
            agent_product="NativeOnly",
            status=1,
        )
        create_test_agent(
            space=self.space,
            agent_type=agent_type,
            agent_product="NativeOnly",
            name="Native Only Agent",
            status=1,
        )
        DataSource.objects.create(
            agent_type=agent_type,
            datasource_type="traces",
            source_system="signoz",
            enabled=1,
            is_default=1,
            config={},
        )

        with self.assertRaises(TraceQueryServiceError) as ctx:
            get_space_observation_runtime_config(
                self.space,
                agent_product="NativeOnly",
            )

        self.assertEqual(ctx.exception.code, 3011)
        self.assertEqual(ctx.exception.message, "Agent query route not found")

    def test_explicit_agent_with_incomplete_langfuse_datasource_fails_closed(self):
        with self.assertRaises(TraceQueryServiceError) as ctx:
            get_space_observation_runtime_config(
                self.space,
                agent_product="eddy",
            )

        self.assertEqual(ctx.exception.code, 3011)
        self.assertEqual(ctx.exception.message, "Agent query route not found")

    def test_productless_runtime_config_falls_back_to_space_project_when_langfuse_route_is_ambiguous(
        self,
    ):
        self.configure_langfuse_datasource()
        self.langfuse_datasource.is_default = 0
        self.langfuse_datasource.save(update_fields=["is_default"])
        other_agent_type = AgentTypeConfig.objects.create(
            agent_name="other-langfuse",
            agent_product="OtherLangfuse",
            status=1,
        )
        create_test_agent(
            space=self.space,
            agent_type=other_agent_type,
            agent_product="OtherLangfuse",
            name="Other Langfuse Agent",
            status=1,
        )
        DataSource.objects.create(
            agent_type=other_agent_type,
            datasource_type="traces",
            source_system="langfuse",
            enabled=1,
            is_default=0,
            config={
                "langfuse_host": "https://other-langfuse.example.com",
                "langfuse_public_key": "pk-other",
                "langfuse_secret_key": "sk-other",
            },
        )

        config = get_space_observation_runtime_config(self.space)

        self.assertEqual(config["source"], "space_project")
        self.assertEqual(config["public_key"], "pk-read-test")
        self.assertEqual(config["host"], "https://langfuse.example.com")

    def test_productless_source_resolution_skips_ambiguous_source_fallback(self):
        self.langfuse_datasource.is_default = 0
        self.langfuse_datasource.save(update_fields=["is_default"])
        for index in range(2):
            agent_type = AgentTypeConfig.objects.create(
                agent_name=f"ambiguous-stargazer-{index}",
                agent_product=f"AmbiguousStargazer{index}",
                status=1,
            )
            create_test_agent(
                space=self.space,
                agent_type=agent_type,
                agent_product=agent_type.agent_product,
                name=agent_type.agent_product,
                status=1,
            )
            DataSource.objects.create(
                agent_type=agent_type,
                datasource_type="traces",
                source_system="stargazer",
                enabled=1,
                is_default=0,
                config={},
            )

        self.assertEqual(resolve_trace_source_system(self.space), "langfuse")

    def test_productless_source_resolution_prefers_configured_default_signoz(self):
        self.langfuse_datasource.is_default = 0
        self.langfuse_datasource.save(update_fields=["is_default"])
        signoz_agent_type = AgentTypeConfig.objects.create(
            agent_name="default-signoz",
            agent_product="DefaultSignoz",
            status=1,
        )
        create_test_agent(
            space=self.space,
            agent_type=signoz_agent_type,
            agent_product=signoz_agent_type.agent_product,
            name=signoz_agent_type.agent_product,
            status=1,
        )
        DataSource.objects.create(
            agent_type=signoz_agent_type,
            datasource_type="traces",
            source_system="signoz",
            enabled=1,
            is_default=1,
            config={},
        )

        self.assertEqual(resolve_trace_source_system(self.space), "signoz")

    def test_productless_ambiguous_source_resolution_considers_signoz_first(self):
        self.langfuse_datasource.is_default = 0
        self.langfuse_datasource.save(update_fields=["is_default"])
        signoz_agent_type = AgentTypeConfig.objects.create(
            agent_name="fallback-signoz",
            agent_product="FallbackSignoz",
            status=1,
        )
        create_test_agent(
            space=self.space,
            agent_type=signoz_agent_type,
            agent_product=signoz_agent_type.agent_product,
            name=signoz_agent_type.agent_product,
            status=1,
        )
        DataSource.objects.create(
            agent_type=signoz_agent_type,
            datasource_type="traces",
            source_system="signoz",
            enabled=1,
            is_default=0,
            config={},
        )

        self.assertEqual(resolve_trace_source_system(self.space), "signoz")

    # --- TraceDetailView: not-found error handling ---

    @patch("apps.core.views.trace.get_default_trace_query_service")
    def test_trace_detail_returns_200_with_code_3019_when_trace_not_found(
        self, mock_svc
    ):
        mock_svc.return_value.get_trace_detail.side_effect = TraceQueryServiceError(
            "Trace not found", 3019
        )

        request = APIRequestFactory().get(
            f"/api/v1/spaces/{self.space.uuid}/traces/nonexistent-trace-id",
        )
        force_authenticate(request, user=self.user)

        response = TraceDetailView.as_view()(
            request,
            space_id=str(self.space.uuid),
            trace_id="nonexistent-trace-id",
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data["code"], 3019)
        self.assertEqual(response.data["message"], "Trace not found")
        self.assertIsNone(response.data["data"])

    @patch("apps.core.views.trace.get_default_trace_query_service")
    def test_trace_detail_returns_400_for_non_3019_service_errors(self, mock_svc):
        mock_svc.return_value.get_trace_detail.side_effect = TraceQueryServiceError(
            "Stargazer query failed", 3011
        )

        request = APIRequestFactory().get(
            f"/api/v1/spaces/{self.space.uuid}/traces/some-trace-id",
        )
        force_authenticate(request, user=self.user)

        response = TraceDetailView.as_view()(
            request,
            space_id=str(self.space.uuid),
            trace_id="some-trace-id",
        )

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.data["code"], 3011)

    @patch("apps.core.views.trace.get_default_trace_query_service")
    def test_trace_detail_returns_200_with_data_when_trace_exists(self, mock_svc):
        mock_trace = {
            "id": "existing-trace-id",
            "name": "test-trace",
            "observations": [],
            "scores": [],
        }
        mock_svc.return_value.get_trace_detail.return_value = mock_trace

        request = APIRequestFactory().get(
            f"/api/v1/spaces/{self.space.uuid}/traces/existing-trace-id",
        )
        force_authenticate(request, user=self.user)

        response = TraceDetailView.as_view()(
            request,
            space_id=str(self.space.uuid),
            trace_id="existing-trace-id",
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data["code"], 0)
        self.assertEqual(response.data["data"]["id"], "existing-trace-id")

    @patch("apps.core.trace_query.langfuse.provider.http_requests.get")
    def test_trace_detail_langfuse_404_returns_200_with_code_3019(self, mock_get):
        mock_response = Mock()
        mock_response.status_code = 404
        mock_get.return_value = mock_response

        request = APIRequestFactory().get(
            f"/api/v1/spaces/{self.space.uuid}/traces/nonexistent-trace-id",
        )
        force_authenticate(request, user=self.user)

        response = TraceDetailView.as_view()(
            request,
            space_id=str(self.space.uuid),
            trace_id="nonexistent-trace-id",
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data["code"], 3019)
        self.assertEqual(response.data["message"], "Trace not found")
        self.assertIsNone(response.data["data"])
