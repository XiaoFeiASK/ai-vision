"""No DB initialization: targeted service authorization and gateway failure tests."""

import unittest
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import Mock, patch

from django.conf import settings
from django.test import override_settings

if not settings.configured:
    settings.configure(
        INSTALLED_APPS=[
            "django.contrib.contenttypes",
            "django.contrib.auth",
            "apps.core",
        ],
        DATABASES={"default": {"ENGINE": "django.db.backends.dummy"}},
        SECRET_KEY="offline-fixture",
        USE_TZ=True,
        REST_FRAMEWORK={},
    )
    import django

    with patch("aivision_backend.observability.init_observability"):
        django.setup()

from apps.core.permissions.space import SpaceAuthorizationError
from apps.core.services import diagnosis_quick_run as service
from apps.core.services.diagnosis_quick_input import QuickRunError


class QuickOfflineTests(unittest.TestCase):
    def test_job_configuration_scopes_write_and_sets_trusted_modifier(self):
        from rest_framework.response import Response
        from apps.core.views import agentlens_proxy as proxy

        request = SimpleNamespace(
            user=SimpleNamespace(uuid="editor"),
            data={
                "dataset_uuid": "ds",
                "dataset_query": {"time_range": "10m"},
                "modifier": "other",
            },
        )
        for owner in ("space", "elsewhere"):
            with (
                self.subTest(owner=owner),
                patch.object(proxy, "_check_space", return_value=(object(), None)),
                patch.object(
                    proxy,
                    "_forward_get",
                    return_value=Response({"data": {"space_uuid": owner}}),
                ),
                patch.object(proxy, "_audit_log"),
                patch.object(
                    proxy,
                    "transaction",
                    SimpleNamespace(atomic=nullcontext),
                ),
                patch.object(
                    proxy, "_forward_patch", return_value=Response(status=200)
                ) as write,
            ):
                response = proxy.DiagnoseJobConfigurationView().patch(
                    request, "space", "job"
                )
                if owner == "space":
                    self.assertEqual(response.status_code, 200)
                    write.assert_called_once_with(
                        "/api/v1/job/job/configuration",
                        {
                            **request.data,
                            "modifier": "editor",
                        },
                    )
                else:
                    self.assertEqual(response.status_code, 404)
                    write.assert_not_called()

    def test_operation_denial_precedes_remote_lookup_even_when_upstream_is_down(self):
        from rest_framework.test import APIRequestFactory, force_authenticate

        from apps.core.permissions.constants import (
            DIAGNOSIS_JOB_MANAGE,
            DIAGNOSIS_MANAGE,
            DIAGNOSIS_READ,
        )
        from apps.core.views import agentlens_proxy as proxy
        from apps.core.views import diagnosis_quick_run as views

        cases = (
            (
                views.OriginalTraceWindowView,
                "get",
                {"task_uuid": "task", "trace_id": "trace"},
                DIAGNOSIS_READ,
            ),
            (proxy.DiagnoserListView, "post", {}, DIAGNOSIS_MANAGE),
            (
                proxy.DiagnoserCopyView,
                "post",
                {"diagnoser_uuid": "d-source"},
                DIAGNOSIS_MANAGE,
            ),
            (
                proxy.DiagnoseRecordDetailView,
                "get",
                {"record_uuid": "record"},
                DIAGNOSIS_READ,
            ),
            (
                proxy.DiagnoseRecordFeedbackView,
                "post",
                {"record_uuid": "record"},
                DIAGNOSIS_MANAGE,
            ),
            (
                proxy.DiagnoseJobConfigurationView,
                "patch",
                {"job_uuid": "job"},
                DIAGNOSIS_JOB_MANAGE,
            ),
            (
                proxy.DiagnoseJobDetailView,
                "patch",
                {"job_uuid": "job"},
                DIAGNOSIS_JOB_MANAGE,
            ),
            (
                proxy.DiagnoseJobDetailView,
                "delete",
                {"job_uuid": "job"},
                DIAGNOSIS_JOB_MANAGE,
            ),
            (
                proxy.DiagnoseJobTriggerView,
                "post",
                {"job_uuid": "job"},
                DIAGNOSIS_JOB_MANAGE,
            ),
            (
                proxy.DiagnoseTaskCancelView,
                "post",
                {"task_uuid": "task"},
                DIAGNOSIS_JOB_MANAGE,
            ),
            (
                proxy.DiagnoseDatasetDetailView,
                "delete",
                {"dataset_uuid": "dataset"},
                DIAGNOSIS_JOB_MANAGE,
            ),
        )
        for view, method, kwargs, permission in cases:
            with self.subTest(view=view.__name__, method=method):
                request = getattr(APIRequestFactory(), method)("/fixture")
                force_authenticate(request, user=SimpleNamespace(is_authenticated=True))
                with (
                    patch.object(
                        views,
                        "require_space_permission",
                        side_effect=SpaceAuthorizationError(
                            "SPACE_PERMISSION_DENIED", status=403
                        ),
                    ) as authorize,
                    patch.object(
                        service,
                        "remote",
                        side_effect=QuickRunError(
                            "QUICK_UPSTREAM_UNAVAILABLE", 503, True
                        ),
                    ) as remote,
                    patch.object(views.DiagnosisQuickRunRequest, "objects") as receipts,
                ):
                    response = view.as_view()(request, space_id="space", **kwargs)
                self.assertEqual(response.status_code, 403)
                self.assertEqual(authorize.call_args.kwargs["permission"], permission)
                remote.assert_not_called()
                receipts.select_related.assert_not_called()

    def test_original_trace_window_requires_exact_authorized_task_agent_and_selection(
        self,
    ):
        from apps.core.views.diagnosis_quick_run import OriginalTraceWindowView

        view = OriginalTraceWindowView()
        view.quick_contexts = {
            "task": (
                None,
                {
                    "agent_uuid": "agent",
                    "job_uuid": "original",
                    "trace_ids": ["selected"],
                },
            )
        }
        with patch.object(
            service, "remote", return_value={"trace_id": "selected", "window": None}
        ) as remote:
            for task, agent, trace in (
                ("other", "agent", "selected"),
                ("task", "other", "selected"),
                ("task", None, "selected"),
                ("task", "agent", "outside"),
            ):
                with (
                    self.subTest(task=task, agent=agent, trace=trace),
                    self.assertRaises(QuickRunError),
                ):
                    view.get(
                        SimpleNamespace(query_params={"agent_uuid": agent}),
                        "space",
                        task,
                        trace,
                    )
            remote.assert_not_called()
            response = view.get(
                SimpleNamespace(
                    query_params={"agent_uuid": "agent", "job_uuid": "ignored"}
                ),
                "space",
                "task",
                "selected",
            )
            self.assertIsNone(response.data["data"]["window"])
            remote.assert_called_once_with(
                "GET", "trace/selected/source-window", params={"job_uuid": "original"}
            )

    def test_mixed_collection_hides_only_denied_quick_rows(self):
        from apps.core.views.diagnosis_quick_run import QuickGuardedAPIView

        request = SimpleNamespace(user=SimpleNamespace(pk=1))
        receipt = SimpleNamespace(user_id=1)
        for key, status in (
            ("QUICK_PERMISSION_DENIED", 403),
            ("QUICK_AGENT_UNAVAILABLE", 404),
            ("QUICK_RESOURCE_EXPIRED", 410),
        ):
            with self.subTest(key=key):
                view = QuickGuardedAPIView()
                view._guard = Mock(side_effect=QuickRunError(key, status))
                data = {
                    "items": [
                        {"uuid": "legacy", "spec": {}},
                        {
                            "uuid": "quick",
                            "spec": {"managed_by": "aivision.quick_diagnosis"},
                        },
                    ],
                    "total": 2,
                }
                with patch.object(
                    service.DiagnosisQuickRunRequest, "objects"
                ) as objects:
                    objects.select_related.return_value.filter.return_value.first.return_value = (
                        receipt
                    )
                    view._decorate(data, request)
                self.assertEqual(
                    data, {"items": [{"uuid": "legacy", "spec": {}}], "total": 1}
                )

    def test_job_list_projects_labels_only_from_authorized_original_task_context(self):
        from rest_framework.test import APIRequestFactory, force_authenticate

        from apps.core.views import agentlens_proxy as proxy
        from apps.core.views import diagnosis_quick_run as views

        user = SimpleNamespace(pk=1, is_authenticated=True)
        space = SimpleNamespace(uuid="space", type=2)
        agent = SimpleNamespace(uuid="agent")
        managed = {"managed_by": "aivision.quick_diagnosis"}
        started_at = "2026-12-01T14:32:08+08:00"
        traces = ["trace-a"]
        cases = [
            (
                "saved",
                "response",
                "Response Check",
                "task_snapshot",
                traces,
                started_at,
                1,
            ),
            (
                "specialist",
                "protected",
                "Protected Content Check",
                "task_snapshot",
                traces,
                None,
                1,
            ),
            (
                "legacy",
                None,
                "Unselected check",
                "task_snapshot",
                traces,
                started_at,
                1,
            ),
            (
                "unsupported",
                "response",
                None,
                "unsupported_snapshot",
                traces,
                started_at,
                1,
            ),
            (
                "mismatched",
                "response",
                "Wrong definition",
                "task_snapshot",
                traces,
                started_at,
                1,
            ),
            (
                "missing",
                "response",
                None,
                "legacy_current_definition",
                [],
                started_at,
                1,
            ),
            (
                "foreign",
                "protected",
                "Private check",
                "task_snapshot",
                traces,
                started_at,
                2,
            ),
        ]
        manual = {"uuid": "manual", "name": "diagnosis-manual", "spec": {}}
        items = [manual.copy()]
        receipts = {}
        contexts = {}
        for job, check, name, source, trace_ids, start, owner in cases:
            task = f"task-{job}"
            items.append({"uuid": job, "name": f"diagnosis-{job}", "spec": managed})
            receipts[job] = SimpleNamespace(
                user_id=owner,
                gmt_deleted=None,
                provisioning_step="accepted",
                space=space,
                agent=agent,
                job_uuid=job,
                task_uuid=task,
                dataset_uuid=f"dataset-{job}",
                canonical_input={
                    "trace_ids": traces,
                    **({"diagnoser_uuid": check} if check else {}),
                },
            )
            contexts[f"quick-runs/tasks/{task}/context"] = {
                "space_uuid": space.uuid,
                "agent_uuid": agent.uuid,
                "job_uuid": job,
                "task_uuid": task,
                "dataset_uuid": f"dataset-{job}",
                "trace_ids": trace_ids,
                "definition_source": source,
                "started_at": start,
                "definitions": (
                    {
                        (check or "other"): {
                            "uuid": "other" if job == "mismatched" else check,
                            "name": name,
                            "spec": {"prompt": "synthetic private field"},
                        }
                    }
                    if name
                    else {}
                ),
            }

        request = APIRequestFactory().get("/fixture", {"agent_uuid": agent.uuid})
        force_authenticate(request, user=user)
        with (
            patch.object(views, "require_space_permission"),
            patch.object(views.QuickGuardedAPIView, "_guard_personal_legacy"),
            patch.object(proxy, "_check_space", return_value=(space, None)),
            patch.object(
                proxy, "_require_scoped_agent", return_value=(agent.uuid, None)
            ),
            patch.object(
                proxy,
                "_forward_get",
                return_value=proxy.success_response(
                    {"items": items, "total": len(items)}
                ),
            ) as forward,
            patch.object(
                service, "authorize", return_value=(SimpleNamespace(space=space), agent)
            ),
            patch.object(
                service, "remote", side_effect=lambda method, path: contexts[path]
            ) as remote,
            patch.object(views.DiagnosisQuickRunRequest, "objects") as objects,
        ):
            objects.select_related.return_value.filter.side_effect = (
                lambda job_uuid: Mock(first=Mock(return_value=receipts[job_uuid]))
            )
            response = proxy.DiagnoseJobListView.as_view()(request, space_id=space.uuid)

        self.assertEqual(response.status_code, 200)
        payload = response.data["data"]
        self.assertEqual(payload["items"][0], manual)
        self.assertEqual(payload["total"], 6)
        self.assertEqual(
            [(row["uuid"], row["trace_run"]) for row in payload["items"][1:]],
            [
                (
                    "saved",
                    {
                        "check_name": "Response Check",
                        "started_at": started_at,
                        "task_uuid": "task-saved",
                    },
                ),
                (
                    "specialist",
                    {
                        "check_name": "Protected Content Check",
                        "started_at": None,
                        "task_uuid": "task-specialist",
                    },
                ),
                (
                    "legacy",
                    {
                        "check_name": None,
                        "started_at": started_at,
                        "task_uuid": "task-legacy",
                    },
                ),
                (
                    "unsupported",
                    {
                        "check_name": None,
                        "started_at": started_at,
                        "task_uuid": "task-unsupported",
                    },
                ),
                (
                    "mismatched",
                    {
                        "check_name": None,
                        "started_at": started_at,
                        "task_uuid": "task-mismatched",
                    },
                ),
            ],
        )
        self.assertNotIn("synthetic private field", str(payload))
        forward.assert_called_once_with(
            "/api/v1/jobs", {"space_uuid": "space", "agent_uuid": "agent"}
        )
        self.assertEqual(
            [call.args for call in remote.call_args_list],
            [("GET", path) for path in contexts if "task-foreign/" not in path],
        )

    def test_collection_upstream_failure_is_not_hidden_as_empty(self):
        from apps.core.views.diagnosis_quick_run import QuickGuardedAPIView

        view = QuickGuardedAPIView()
        view._guard = Mock(
            side_effect=QuickRunError("QUICK_UPSTREAM_UNAVAILABLE", 503, True)
        )
        data = {
            "items": [
                {"uuid": "quick", "spec": {"managed_by": "aivision.quick_diagnosis"}}
            ],
            "total": 1,
        }
        with patch.object(service.DiagnosisQuickRunRequest, "objects") as objects:
            objects.select_related.return_value.filter.return_value.first.return_value = SimpleNamespace(
                user_id=1
            )
            with self.assertRaisesRegex(QuickRunError, "QUICK_UPSTREAM_UNAVAILABLE"):
                view._decorate(data, SimpleNamespace(user=SimpleNamespace(pk=1)))

    def test_permission_denial_precedes_agent_db_read(self):
        with (
            patch.object(
                service,
                "require_space_permission",
                side_effect=SpaceAuthorizationError("denied", status=403),
            ),
            patch.object(service.Agent, "objects") as objects,
        ):
            with self.assertRaisesRegex(QuickRunError, "QUICK_PERMISSION_DENIED"):
                service.authorize(SimpleNamespace(pk=1), "s", "a")
            objects.select_related.assert_not_called()

    def test_foreign_binding_is_not_authorized_by_valid_subject(self):
        agent = SimpleNamespace(observation_subject_binding=SimpleNamespace(user_id=2))
        with (
            patch.object(
                service,
                "require_space_permission",
                return_value=SimpleNamespace(space="s"),
            ),
            patch.object(service.Agent, "objects") as objects,
            patch.object(service, "require_agent_subject", return_value="subject"),
        ):
            objects.select_related.return_value.filter.return_value.first.return_value = (
                agent
            )
            with self.assertRaisesRegex(QuickRunError, "QUICK_PERMISSION_DENIED"):
                service.authorize(SimpleNamespace(pk=1), "s", "a")

    def test_gateway_sanitizes_private_response_body(self):
        response = Mock(ok=False)
        response.json.return_value = {"msg": "private key must never escape"}
        with override_settings(
            AGENTLENS_BASE_URL="https://fixture.invalid",
            AGENTLENS_TOKEN="fixture",
        ):
            with patch.object(service.requests, "request", return_value=response):
                with self.assertRaisesRegex(
                    QuickRunError, "QUICK_UPSTREAM_UNAVAILABLE"
                ) as error:
                    service.remote("POST", "quick-runs")
                self.assertNotIn("private", str(error.exception))
