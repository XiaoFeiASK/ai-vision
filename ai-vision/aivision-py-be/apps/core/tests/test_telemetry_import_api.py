from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
from unittest.mock import patch

from django.core.cache import cache
from django.db import IntegrityError, connections, transaction
from django.test import SimpleTestCase, TestCase, TransactionTestCase, override_settings
from django.utils import timezone
from rest_framework.test import APIClient

from apps.core.models import (
    AgentTypeConfig,
    DataSource,
    ObservationSubjectBinding,
    Space,
    SpaceOperationLog,
    TelemetryImportJob,
    TelemetryImportStage,
    TelemetryImportTrace,
)
from apps.core.services.local_session_service import create_session
from apps.core.telemetry_import.contracts import (
    DELIVERY_STATE_VALUES,
    SourceConnectionInfo,
    SourceProjectInfo,
)
from apps.core.telemetry_import.credentials import (
    decrypt_job_credentials,
    encrypt_job_credentials,
)
from apps.core.telemetry_import.fixtures import (
    PRIMARY_WINDOW_FROM,
    PRIMARY_WINDOW_TO,
    LocalLangfuseV3Server,
    ProjectDataset,
    build_langfuse_v3_sample_dataset,
)
from apps.core.telemetry_import.preflight import target_error
from apps.core.telemetry_import.registry import (
    TelemetryImportAdapterRegistry,
    default_registry,
)
from apps.core.telemetry_import.service import (
    RETRYABLE_OUTCOMES,
    from_contract_delivery_state,
    reset_retryable_traces_on_claim,
    to_contract_delivery_state,
    transition_job,
)
from apps.core.telemetry_import.testing import FixtureTelemetryImportAdapter
from apps.core.telemetry_import.wake import check_wake_path_writable, resolve_wake_path
from apps.core.tests.helpers import (
    create_local_user,
    create_test_agent,
    create_test_space_member,
)
from apps.core.trace_query.semantics.observations import timestamp_ns

State = TelemetryImportJob.State
Delivery = TelemetryImportTrace.DeliveryState
REGISTRY_MODULE = "apps.core.telemetry_import.registry"


class _MillisExclusiveLangfuseServer(LocalLangfuseV3Server):
    """Apply JavaScript Date precision and Langfuse's half-open filter."""

    @staticmethod
    def _filter_by_timestamp(items, *, field_name, from_ts, to_ts):
        def truncate(timestamp):
            if timestamp is None:
                return None
            return datetime.fromisoformat(timestamp).isoformat(timespec="milliseconds")

        upper = truncate(to_ts)
        rows = LocalLangfuseV3Server._filter_by_timestamp(
            items, field_name=field_name, from_ts=truncate(from_ts), to_ts=upper
        )
        end = timestamp_ns(upper)
        return [row for row in rows if timestamp_ns(row[field_name]) != end]


class TelemetryImportDeliveryStateTests(SimpleTestCase):
    def test_journal_and_contract_states_round_trip(self):
        self.assertEqual(
            {to_contract_delivery_state(state) for state in Delivery.values},
            DELIVERY_STATE_VALUES,
        )
        for state in Delivery.values:
            with self.subTest(persisted=state):
                contract_state = to_contract_delivery_state(state)
                self.assertEqual(
                    contract_state,
                    "pending"
                    if state in (Delivery.DISCOVERED, Delivery.PENDING_DISPATCH)
                    else state,
                )
                self.assertEqual(
                    from_contract_delivery_state(
                        contract_state, fetched=state == Delivery.PENDING_DISPATCH
                    ),
                    state,
                )
        for state in DELIVERY_STATE_VALUES:
            for fetched in (False, True):
                with self.subTest(contract=state, fetched=fetched):
                    self.assertEqual(
                        to_contract_delivery_state(
                            from_contract_delivery_state(state, fetched=fetched)
                        ),
                        state,
                    )
        self.assertEqual(from_contract_delivery_state("pending"), Delivery.DISCOVERED)

    def test_journal_and_contract_reject_unknown_states(self):
        for state in ("unknown", "pending"):
            with self.assertRaises(ValueError):
                to_contract_delivery_state(state)
        for state in ("unknown", Delivery.DISCOVERED, Delivery.PENDING_DISPATCH):
            with self.assertRaises(ValueError):
                from_contract_delivery_state(state)


@override_settings(
    AIVISION_TELEMETRY_IMPORT_ENABLED=True,
    AIVISION_TELEMETRY_IMPORT_BACKEND_REPLICAS=1,
    AIVISION_TELEMETRY_IMPORT_WORKER_MODE="embedded",
    AIVISION_TELEMETRY_IMPORT_MAX_WINDOW_DAYS=30,
    AIVISION_TELEMETRY_IMPORT_MAX_TRACES=100_000,
    AIVISION_NATIVE_TRACE_FUTURE_SKEW_SECONDS=300,
    AIVISION_NATIVE_TRACE_MAX_WINDOWS=120,
)
class TelemetryImportAPITests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.admin = create_local_user("import-admin")
        cls.developer = create_local_user("import-developer")
        cls.viewer = create_local_user("import-viewer")
        cls.outsider = create_local_user("import-outsider")
        cls.space = Space.objects.create(
            name="Team",
            type=2,
            creator=cls.admin,
            owner=cls.admin,
        )
        cls.personal = Space.objects.create(
            name="Personal",
            type=1,
            creator=cls.admin,
        )
        for space, user, role in (
            (cls.space, cls.admin, 1),
            (cls.space, cls.developer, 2),
            (cls.space, cls.viewer, 3),
            (cls.personal, cls.admin, 1),
        ):
            create_test_space_member(space=space, user=user, role=role)
        cls.agent_type = AgentTypeConfig.objects.create(
            agent_name="import", agent_product="import"
        )
        cls.agent = create_test_agent(
            space=cls.space,
            agent_type=cls.agent_type,
            agent_product="import",
            name="Target",
        )
        cls.personal_agent = create_test_agent(
            space=cls.personal,
            agent_type=cls.agent_type,
            agent_product="import",
            name="Personal target",
        )
        other_binding = ObservationSubjectBinding.objects.create(
            space=cls.personal,
            user=cls.developer,
            source_system="collector",
            subject_id="personal-foreign",
            binding_source="test",
        )
        cls.foreign_agent = create_test_agent(
            space=cls.personal,
            agent_type=cls.agent_type,
            agent_product="import",
            name="Foreign target",
            observation_subject_binding=other_binding,
        )
        cls.target_source = DataSource.objects.create(
            agent_type=cls.agent_type,
            datasource_type="traces",
            source_system="signoz",
            enabled=1,
            config={"agent_product_filter": "target-product"},
        )
        cls.source = DataSource.objects.create(
            agent_type=cls.agent_type,
            datasource_type="traces",
            source_system="langfuse",
            enabled=1,
            config={
                "langfuse_host": "https://fixture.example",
                "langfuse_public_key": "external-public-sensitive",
                "langfuse_secret_key": "external-secret-sensitive",
            },
        )

    def setUp(self):
        self.directory = self.enterContext(TemporaryDirectory())
        self.wake = Path(self.directory) / ".wake"
        self.now = timezone.now()
        self.start = self.now - timedelta(days=3)
        self.end = self.now - timedelta(days=2)
        self.enterContext(
            override_settings(
                AIVISION_TELEMETRY_IMPORT_WAKE_FILE=str(self.wake),
                AIVISION_NATIVE_TRACE_HISTORY_START=(
                    self.start - timedelta(days=1)
                ).isoformat(),
            )
        )
        self.adapter = FixtureTelemetryImportAdapter()
        registry = TelemetryImportAdapterRegistry()
        registry.register(self.adapter)
        self.enterContext(patch(f"{REGISTRY_MODULE}.default_registry", registry))
        self.client = APIClient()
        self.client.force_authenticate(self.admin)
        cache.clear()

    def request(self, method="get", suffix="", body=None, *, space=None):
        url = f"/api/v1/spaces/{(space or self.space).uuid}/telemetry-imports{suffix}"
        if method == "post":
            return self.client.post(url, body or {}, format="json")
        return self.client.get(url, body or {})

    def source_payload(self):
        return {
            "source_type": "langfuse",
            "host": "https://FIXTURE.example:443/",
            "public_key": "manual-public-sensitive",
            "secret_key": "manual-secret-sensitive",
        }

    def create(self, *, space=None, agent=None, using_datasource=False, **overrides):
        payload = self.source_payload()
        if using_datasource:
            payload = {
                "source_type": "langfuse",
                "use_space_datasource": True,
                "source_datasource_id": self.source.pk,
            }
        payload.update(
            target_agent_uuid=(agent or self.agent).uuid,
            window_from=self.start.isoformat(),
            window_to=self.end.isoformat(),
        )
        return self.request("post", body={**payload, **overrides}, space=space)

    def job(self, **kwargs):
        response = self.create(**kwargs)
        self.assertEqual(response.status_code, 201, response.data)
        return TelemetryImportJob.objects.get(uuid=response.data["data"]["uuid"])

    def action(self, job, action):
        return self.request("post", f"/{job.uuid}/{action}", space=job.space)

    def set_state(self, job, state):
        job.state = state
        job.save(update_fields=["state", "gmt_modified"])

    def assert_error(self, response, status, key):
        self.assertEqual(response.status_code, status, response.data)
        self.assertEqual(response.data["data"]["error_key"], key)

    def assert_blocked(self, key, job=None):
        response = self.action(job or self.job(), "check")
        self.assertEqual(response.status_code, 200, response.data)
        data = response.data["data"]
        self.assertEqual(data["state"], State.DRAFT)
        self.assertIn(key, data["preflight_result"]["blocking_errors"])
        return data

    def assert_no_credentials(self, response):
        for value in (
            "manual-public-sensitive",
            "manual-secret-sensitive",
            "external-public-sensitive",
            "external-secret-sensitive",
            "credentials_ciphertext",
        ):
            self.assertNotIn(value, response.content.decode())

    def test_admin_permission_precedes_feature_flag_on_every_endpoint(self):
        job = self.job()
        endpoints = [
            ("get", "/readiness"),
            ("post", "/test-connection"),
            ("get", ""),
            ("post", ""),
            ("get", f"/{job.uuid}"),
        ] + [
            ("post", f"/{job.uuid}/{action}")
            for action in (
                "check",
                "start",
                "pause",
                "resume",
                "cancel",
                "retry-failed",
                "close",
            )
        ]
        for enabled in (True, False):
            with override_settings(AIVISION_TELEMETRY_IMPORT_ENABLED=enabled):
                for user, status in (
                    (self.developer, 403),
                    (self.viewer, 403),
                    (self.outsider, 404),
                ):
                    self.client.force_authenticate(user)
                    for method, endpoint in endpoints:
                        with self.subTest(
                            enabled=enabled, user=user.pk, endpoint=endpoint
                        ):
                            self.assertEqual(
                                self.request(method, endpoint).status_code, status
                            )

    def test_personal_owner_has_access_and_must_own_the_agent(self):
        self.assertEqual(
            self.request(suffix="/readiness", space=self.personal).status_code, 200
        )
        self.assertEqual(
            self.request(
                "post",
                "/test-connection",
                self.source_payload(),
                space=self.personal,
            ).status_code,
            200,
        )
        self.assert_error(
            self.create(space=self.personal, agent=self.foreign_agent),
            403,
            "target_agent_not_owned",
        )
        self.assert_error(
            self.create(space=self.personal, agent=self.agent),
            404,
            "target_agent_not_found",
        )
        job = self.job(space=self.personal, agent=self.personal_agent)
        self.assertEqual(self.action(job, "check").data["data"]["state"], State.READY)
        TelemetryImportJob.objects.filter(pk=job.pk).update(
            target_agent=self.foreign_agent
        )
        self.assert_error(
            self.request(suffix=f"/{job.uuid}", space=self.personal),
            404,
            "telemetry_import_not_found",
        )
        self.assertEqual(self.request(space=self.personal).data["data"]["total"], 0)

    def test_browser_mutations_require_csrf_with_cookie_authentication(self):
        browser = APIClient(enforce_csrf_checks=True)
        browser.cookies["aivision_access"] = create_session(self.admin).access_token
        path = f"/api/v1/spaces/{self.space.uuid}/telemetry-imports/test-connection"
        payload = self.source_payload()
        self.assertEqual(browser.post(path, payload, format="json").status_code, 403)
        browser.get("/api/v1/auth/csrf")
        response = browser.post(
            path,
            payload,
            format="json",
            HTTP_X_CSRFTOKEN=browser.cookies["csrftoken"].value,
        )
        self.assertEqual(response.status_code, 200)
        self.assert_no_credentials(response)

    def test_disabled_mode_allows_reads_and_idle_cleanup(self):
        jobs = {
            state: self.job(using_datasource=True)
            for state in (
                State.DRAFT,
                State.READY,
                State.QUEUED,
                State.PAUSED,
                State.PAUSING,
                State.RUNNING,
                State.COMPLETED,
                State.COMPLETED_WITH_ERRORS,
                State.FAILED,
                State.CANCELLED,
            )
        }
        for state, job in jobs.items():
            self.set_state(job, state)
        source_config = dict(self.source.config)
        with override_settings(AIVISION_TELEMETRY_IMPORT_ENABLED=False):
            readiness = self.request(suffix="/readiness")
            self.assertEqual(readiness.status_code, 200)
            self.assertIs(readiness.data["data"]["enabled"], False)
            self.assertEqual(self.request().status_code, 200)
            self.assertEqual(
                self.request(suffix=f"/{jobs[State.RUNNING].uuid}").status_code, 200
            )
            with patch.object(self.adapter, "test_connection") as probe:
                for suffix in ("/test-connection", ""):
                    self.assert_error(
                        self.request("post", suffix), 503, "telemetry_import_disabled"
                    )
                probe.assert_not_called()
            for action in ("check", "start", "pause", "resume", "retry-failed"):
                self.assert_error(
                    self.action(jobs[State.READY], action),
                    503,
                    "telemetry_import_disabled",
                )
            for state in (State.RUNNING, State.PAUSING):
                job = jobs[state]
                self.assert_error(
                    self.action(job, "cancel"), 503, "telemetry_import_disabled"
                )
                job.refresh_from_db()
                self.assertEqual(job.state, state)
                self.assertTrue(job.credentials_ciphertext)
            for state, job in jobs.items():
                if state in (State.RUNNING, State.PAUSING):
                    continue
                if state in (State.DRAFT, State.READY, State.QUEUED, State.PAUSED):
                    action, expected = "cancel", State.CANCELLED
                else:
                    action, expected = "close", State.CLOSED
                response = self.action(job, action)
                self.assertEqual(response.status_code, 200, response.data)
                self.assert_no_credentials(response)
                job.refresh_from_db()
                self.assertEqual(job.state, expected)
                self.assertEqual(job.credentials_ciphertext, "")
        self.source.refresh_from_db()
        self.assertEqual(self.source.config, source_config)

    def test_unknown_source_and_illegal_transitions(self):
        self.assert_error(
            self.create(source_type="unknown"), 400, "unsupported_source_type"
        )
        self.assert_error(
            self.request("post", "/test-connection", {"source_type": "unknown"}),
            400,
            "unsupported_source_type",
        )
        self.assert_error(
            self.request(body={"source_type": "unknown"}),
            400,
            "unsupported_source_type",
        )
        job = self.job()
        for action in ("start", "pause", "resume", "retry-failed", "close"):
            self.assert_error(self.action(job, action), 409, "invalid_job_state")
        self.assert_error(
            self.request(suffix=f"/{job.uuid}", space=self.personal),
            404,
            "telemetry_import_not_found",
        )

    def test_test_connection_is_throttled_per_user_across_spaces(self):
        for _ in range(10):
            response = self.request("post", "/test-connection", self.source_payload())
            self.assertEqual(response.status_code, 200)
            self.assert_no_credentials(response)
        self.assertEqual(
            self.request(
                "post", "/test-connection", self.source_payload(), space=self.personal
            ).status_code,
            429,
        )
        create_test_space_member(space=self.space, user=self.outsider, role=1)
        self.client.force_authenticate(self.outsider)
        self.assertEqual(
            self.request("post", "/test-connection", self.source_payload()).status_code,
            200,
        )
        self.assertFalse(TelemetryImportJob.objects.exists())

    def test_preflight_agent_and_signoz_requirements(self):
        job = self.job()
        self.agent.status = 0
        self.agent.save(update_fields=["status"])
        self.assert_blocked("target_agent_unavailable", job)
        self.agent.status = 2
        self.agent.save(update_fields=["status"])
        binding = self.agent.observation_subject_binding
        binding.status = 0
        binding.save(update_fields=["status"])
        self.assert_blocked("target_agent_unavailable", job)
        binding.status = 1
        binding.save(update_fields=["status"])
        self.target_source.enabled = 0
        self.target_source.save(update_fields=["enabled"])
        self.assert_blocked("target_datasource_unavailable", job)
        self.target_source.enabled = 1
        self.target_source.config = {
            "agent_product_filter": "  ",
            "agent_product": "legacy",
        }
        self.target_source.save(update_fields=["enabled", "config"])
        self.assert_blocked("target_datasource_unavailable", job)
        self.target_source.config = {"agent_product_filter": "real-filter"}
        self.target_source.save(update_fields=["config"])
        self.assertEqual(self.action(job, "check").data["data"]["state"], State.READY)

    def test_preflight_prefers_default_signoz_then_lowest_id(self):
        job = self.job()
        other_type = AgentTypeConfig.objects.create(
            agent_name="another-import", agent_product="another-import"
        )
        higher_id = DataSource.objects.create(
            agent_type=other_type,
            datasource_type="traces",
            source_system="signoz",
            enabled=1,
            config={"agent_product_filter": "valid"},
        )
        DataSource.objects.filter(pk=self.target_source.pk).update(config={})
        # The schema allows one SigNoz row per AgentType. Supply two real rows
        # at the filter boundary to exercise ordering for a multi-row result.
        candidates = DataSource.objects.filter(
            pk__in=[self.target_source.pk, higher_id.pk]
        )
        with patch.object(DataSource.objects, "filter", return_value=candidates):
            self.assertEqual(
                target_error(job, self.admin), "target_datasource_unavailable"
            )
            candidates.filter(pk=higher_id.pk).update(is_default=1)
            self.assertIsNone(target_error(job, self.admin))
            candidates.filter(pk=self.target_source.pk).update(is_default=1)
            self.assertEqual(
                target_error(job, self.admin), "target_datasource_unavailable"
            )

    def test_preflight_history_and_window_requirements(self):
        job = self.job()
        for origin, maximum, error in (
            ("", 120, "history_origin_missing"),
            ("2026-01-01", 120, "history_origin_invalid"),
            (self.now.isoformat(), 120, "history_origin_after_window_start"),
            (
                (self.now + timedelta(days=1)).isoformat(),
                120,
                "history_origin_in_future",
            ),
            (
                (self.now - timedelta(days=32)).isoformat(),
                1,
                "history_window_capacity_exceeded",
            ),
        ):
            with override_settings(
                AIVISION_NATIVE_TRACE_HISTORY_START=origin,
                AIVISION_NATIVE_TRACE_MAX_WINDOWS=maximum,
            ):
                self.assert_blocked(error, job)
        self.assert_blocked(
            "invalid_window", self.job(window_to=self.start.isoformat())
        )
        self.assert_blocked(
            "window_end_too_recent",
            self.job(
                window_to=(self.now - timedelta(minutes=45)).isoformat(),
            ),
        )
        with override_settings(AIVISION_TELEMETRY_IMPORT_MAX_WINDOW_DAYS=0):
            self.assert_blocked("window_limit_exceeded", job)

    def test_preflight_runtime_requirements_and_wake_probe(self):
        job = self.job()
        self.assertTrue(check_wake_path_writable())
        self.assertFalse(self.wake.exists())
        self.wake.touch()
        before = self.wake.stat().st_mtime_ns
        self.assertTrue(check_wake_path_writable())
        self.assertEqual(self.wake.stat().st_mtime_ns, before)
        for settings_override, error in (
            (
                {"AIVISION_TELEMETRY_IMPORT_BACKEND_REPLICAS": 2},
                "multiple_backend_replicas",
            ),
            (
                {"AIVISION_TELEMETRY_IMPORT_WORKER_MODE": "external"},
                "unsupported_worker_mode",
            ),
            (
                {"AIVISION_TELEMETRY_IMPORT_WAKE_FILE": str(self.wake / "child")},
                "wake_path_unwritable",
            ),
            (
                {"AIVISION_TELEMETRY_IMPORT_WAKE_FILE": self.directory},
                "wake_path_unwritable",
            ),
        ):
            with override_settings(**settings_override):
                self.assert_blocked(error, job)
        with override_settings(
            AIVISION_TELEMETRY_IMPORT_WAKE_FILE="", AIVISION_LOG_DIR=self.directory
        ):
            self.assertEqual(
                resolve_wake_path(), Path(self.directory) / ".telemetry-import-wake"
            )
        with override_settings(
            AIVISION_TELEMETRY_IMPORT_WAKE_FILE="", AIVISION_LOG_DIR=""
        ):
            self.assertEqual(resolve_wake_path().name, ".telemetry-import-wake")

    def test_preflight_active_conflicts_limit_and_warnings(self):
        peer = self.job()
        self.set_state(peer, State.COMPLETED)
        job = self.job()
        other_space = self.job(space=self.personal, agent=self.personal_agent)
        self.set_state(other_space, State.QUEUED)
        self.adapter.estimate = replace(
            self.adapter.estimate,
            estimated_traces=10_001,
            media_references_detected=True,
        )
        with patch(
            "apps.core.telemetry_import.preflight._memory_headroom",
            return_value={"pressure": True},
        ):
            result = self.action(job, "check").data["data"]["preflight_result"]
        self.assertTrue(result["passed"])
        self.assertEqual(
            set(result["warnings"]),
            {
                "overlapping_source_window",
                "native_trace_limit_warning",
                "media_references_stay_external",
                "memory_pressure",
            },
        )
        self.assertEqual(result["estimate"]["estimated_raw_bytes"], 2_048)
        self.adapter.estimate = replace(self.adapter.estimate, estimated_traces=100_001)
        self.assert_blocked("trace_limit_exceeded", job)
        for state in (
            State.QUEUED,
            State.RUNNING,
            State.PAUSING,
            State.CANCELLING,
            State.PAUSED,
        ):
            self.set_state(peer, state)
            self.assert_blocked("space_import_already_active", job)

    def test_preflight_warns_when_newer_overlapping_job_has_completed(self):
        older_draft = self.job()
        newer_job = self.job()
        self.set_state(newer_job, State.COMPLETED)

        response = self.action(older_draft, "check")

        self.assertEqual(response.status_code, 200, response.data)
        result = response.data["data"]["preflight_result"]
        self.assertTrue(result["passed"])
        self.assertIn("overlapping_source_window", result["warnings"])

    def test_preflight_ignores_unstarted_peers_and_adjacent_completed_windows(self):
        self.job()
        ready_peer = self.job()
        self.set_state(ready_peer, State.READY)
        for start, end in (
            (self.start - timedelta(days=1), self.start),
            (self.end, self.end + timedelta(days=1)),
        ):
            finished = self.job(
                window_from=start.isoformat(), window_to=end.isoformat()
            )
            self.set_state(finished, State.COMPLETED)
        job = self.job()

        response = self.action(job, "check")

        self.assertEqual(response.status_code, 200, response.data)
        result = response.data["data"]["preflight_result"]
        self.assertTrue(result["passed"])
        self.assertNotIn("overlapping_source_window", result["warnings"])

    def test_preflight_ignores_cancelled_and_closed_drafts(self):
        draft = self.job()
        peer = self.job()
        for action, state in (("cancel", State.CANCELLED), ("close", State.CLOSED)):
            with self.subTest(state=state):
                with self.captureOnCommitCallbacks(execute=True):
                    response = self.action(draft, action)
                self.assertEqual(response.status_code, 200, response.data)
                draft.refresh_from_db()
                self.assertEqual(draft.report_summary, {})
                self.assertEqual(response.data["data"]["state"], state)
                response = self.action(peer, "check")
                self.assertEqual(response.status_code, 200, response.data)
                result = response.data["data"]["preflight_result"]
                self.assertTrue(result["passed"])
                self.assertNotIn("overlapping_source_window", result["warnings"])

    def test_preflight_warns_after_dispatched_job_is_cancelled_and_closed(self):
        dispatched = self.job()
        self.assertEqual(self.action(dispatched, "check").status_code, 200)
        self.assertEqual(self.action(dispatched, "start").status_code, 200)
        dispatched.traces.create(source_trace_id="dispatched", mapped_trace_id="a" * 32)
        peer = self.job()
        for action, state in (("cancel", State.CANCELLED), ("close", State.CLOSED)):
            with self.subTest(state=state):
                response = self.action(dispatched, action)
                self.assertEqual(response.status_code, 200, response.data)
                self.assertEqual(response.data["data"]["state"], state)
                response = self.action(peer, "check")
                self.assertEqual(response.status_code, 200, response.data)
                result = response.data["data"]["preflight_result"]
                self.assertTrue(result["passed"])
                self.assertIn("overlapping_source_window", result["warnings"])

    def test_preflight_warns_when_resumed_peer_only_recorded_a_heartbeat(self):
        dispatched = self.job()
        self.assertEqual(self.action(dispatched, "check").status_code, 200)
        self.assertEqual(self.action(dispatched, "start").status_code, 200)
        TelemetryImportJob.objects.filter(pk=dispatched.pk).update(
            state=State.PAUSED, heartbeat_at=self.now
        )
        self.assertEqual(self.action(dispatched, "resume").status_code, 200)
        self.assertEqual(self.action(dispatched, "cancel").status_code, 200)

        response = self.action(self.job(), "check")
        self.assertEqual(response.status_code, 200, response.data)
        result = response.data["data"]["preflight_result"]
        self.assertTrue(result["passed"])
        self.assertIn("overlapping_source_window", result["warnings"])

    def test_start_requires_fresh_check_when_overlap_appears(self):
        job = self.job()
        peer = self.job()
        for candidate in (job, peer):
            response = self.action(candidate, "check")
            self.assertEqual(response.status_code, 200, response.data)
            result = response.data["data"]["preflight_result"]
            self.assertTrue(result["passed"])
            self.assertNotIn("overlapping_source_window", result["warnings"])

        self.assertEqual(self.action(peer, "start").status_code, 200)
        self.wake.unlink()
        peer.traces.create(
            source_trace_id="verified",
            mapped_trace_id="a" * 32,
            delivery_state=Delivery.VERIFIED,
        )
        self.set_state(peer, State.COMPLETED)

        self.assert_error(
            self.action(job, "start"), 409, "telemetry_import_check_required"
        )
        job.refresh_from_db()
        self.assertEqual(job.state, State.READY)
        self.assertFalse(self.wake.exists())

        response = self.action(job, "check")
        self.assertEqual(response.status_code, 200, response.data)
        result = response.data["data"]["preflight_result"]
        self.assertTrue(result["passed"])
        self.assertIn("overlapping_source_window", result["warnings"])
        response = self.action(job, "start")
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(response.data["data"]["state"], State.QUEUED)

    def test_start_rechecks_blockers_and_rolls_back_on_wake_failure(self):
        job = self.job()
        self.action(job, "check")
        with override_settings(AIVISION_TELEMETRY_IMPORT_MAX_TRACES=1):
            response = self.action(job, "start")
        self.assert_error(response, 409, "telemetry_import_preflight_blocked")
        self.assertIn("trace_limit_exceeded", response.data["data"]["blocking_errors"])
        peer = self.job()
        self.set_state(peer, State.PAUSED)
        response = self.action(job, "start")
        self.assert_error(response, 409, "telemetry_import_preflight_blocked")
        self.assertIn(
            "space_import_already_active", response.data["data"]["blocking_errors"]
        )
        self.set_state(peer, State.CANCELLED)
        with patch(
            "apps.core.telemetry_import.service.touch_wake_file",
            side_effect=PermissionError,
        ):
            self.assert_error(self.action(job, "start"), 409, "wake_path_unwritable")
        job.refresh_from_db()
        self.assertEqual(job.state, State.READY)
        self.assertFalse(
            SpaceOperationLog.objects.filter(action="start_telemetry_import").exists()
        )

    def test_production_langfuse_connection_create_check_and_start(self):
        alpha, beta = build_langfuse_v3_sample_dataset()
        server = self.enterContext(LocalLangfuseV3Server([alpha, beta]))
        self.enterContext(
            patch(f"{REGISTRY_MODULE}.default_registry", default_registry)
        )
        self.enterContext(
            patch(
                "django.utils.timezone.now",
                return_value=PRIMARY_WINDOW_TO + timedelta(days=2),
            )
        )
        self.enterContext(
            override_settings(
                AIVISION_NATIVE_TRACE_HISTORY_START=(
                    PRIMARY_WINDOW_FROM - timedelta(days=1)
                ).isoformat(),
                AIVISION_TELEMETRY_IMPORT_ALLOWED_HOSTS=[],
            )
        )
        source_payload = {
            "source_type": "langfuse",
            "host": f"{server.base_url}/",
            "public_key": alpha.public_key,
            "secret_key": alpha.secret_key,
        }
        self.assert_error(
            self.request("post", "/test-connection", source_payload),
            400,
            "source_address_blocked",
        )
        self.assertEqual(server.request_log, [])
        self.enterContext(
            override_settings(AIVISION_TELEMETRY_IMPORT_ALLOWED_HOSTS=[server.base_url])
        )
        readiness = self.request(suffix="/readiness")
        self.assertEqual(readiness.status_code, 200, readiness.data)
        self.assertEqual(readiness.data["data"]["supported_sources"], ["langfuse"])
        self.assertEqual(
            readiness.data["data"]["supported_api_generations"],
            {"langfuse": ["legacy"]},
        )
        probe = self.request("post", "/test-connection", source_payload)
        self.assertEqual(probe.status_code, 200, probe.data)
        connection = probe.json()["data"]
        self.assertEqual(connection["canonical_origin"], server.base_url)
        self.assertEqual(
            connection["projects"],
            [{"id": alpha.project_id, "name": alpha.project_name}],
        )
        self.assertIsInstance(connection["rtt_ms"], float)
        self.assertGreaterEqual(connection["rtt_ms"], 0)

        self.source.config = {
            "langfuse_host": source_payload["host"],
            "langfuse_public_key": alpha.public_key,
            "langfuse_secret_key": alpha.secret_key,
        }
        self.source.save(update_fields=["config"])
        foreign_type = AgentTypeConfig.objects.create(
            agent_name="foreign-import", agent_product="foreign-import"
        )
        self.foreign_agent.agent_type = foreign_type
        self.foreign_agent.save(update_fields=["agent_type"])
        DataSource.objects.create(
            agent_type=foreign_type,
            datasource_type="traces",
            source_system="langfuse",
            enabled=1,
            is_default=1,
            config={
                "langfuse_host": source_payload["host"],
                "langfuse_public_key": beta.public_key,
                "langfuse_secret_key": beta.secret_key,
            },
        )
        created = self.request(
            "post",
            body={
                "source_type": "langfuse",
                "use_space_datasource": True,
                "target_agent_uuid": self.personal_agent.uuid,
                "window_from": PRIMARY_WINDOW_FROM.isoformat(),
                "window_to": PRIMARY_WINDOW_TO.isoformat(),
            },
            space=self.personal,
        )
        self.assertEqual(created.status_code, 201, created.data)
        draft = created.json()["data"]
        self.assertEqual(draft["state"], State.DRAFT)
        self.assertEqual(draft["source_host"], server.base_url)
        self.assertEqual(
            draft["source_namespace"]["canonical_source_origin"], server.base_url
        )
        self.assertEqual(draft["source_datasource_id"], self.source.pk)
        self.assertEqual(draft["source_project_id"], alpha.project_id)
        self.assertEqual(draft["source_project_name"], alpha.project_name)
        job = TelemetryImportJob.objects.get(uuid=draft["uuid"])

        checked = self.action(job, "check")
        self.assertEqual(checked.status_code, 200, checked.data)
        ready = checked.json()["data"]
        self.assertEqual(ready["state"], State.READY)
        preflight = ready["preflight_result"]
        self.assertTrue(preflight["passed"], preflight)
        estimate = preflight["estimate"]
        self.assertGreater(estimate["estimated_traces"], 0)
        self.assertGreater(estimate["estimated_raw_bytes"], 0)
        self.assertIsInstance(estimate["estimated_duration_seconds"], float)
        self.assertGreater(estimate["estimated_duration_seconds"], 0)
        self.assertFalse(self.wake.exists())

        started = self.action(job, "start")
        self.assertEqual(started.status_code, 200, started.data)
        self.assertEqual(started.json()["data"]["state"], State.QUEUED)
        job.refresh_from_db()
        self.assertEqual(job.state, State.QUEUED)
        self.assertTrue(self.wake.is_file())

    def test_repeated_checks_share_the_source_request_budget(self):
        alpha, _ = build_langfuse_v3_sample_dataset()
        server = self.enterContext(LocalLangfuseV3Server([alpha]))
        self.enterContext(
            patch(f"{REGISTRY_MODULE}.default_registry", default_registry)
        )
        self.enterContext(
            override_settings(AIVISION_TELEMETRY_IMPORT_ALLOWED_HOSTS=[server.base_url])
        )
        job = self.job(
            host=server.base_url,
            public_key=alpha.public_key,
            secret_key=alpha.secret_key,
            rate_limit_rps=5,
        )
        requests_before_checks = len(server.request_log)
        clock = self.now

        def advance_clock(seconds):
            nonlocal clock
            clock += timedelta(seconds=seconds)

        with (
            patch(
                "apps.core.telemetry_import.preflight.source_request_now",
                side_effect=lambda: clock,
            ),
            patch(
                "apps.core.telemetry_import.preflight.sleep", side_effect=advance_clock
            ),
        ):
            for _ in range(2):
                response = self.action(job, "check")
                self.assertEqual(response.status_code, 200, response.data)
                self.assertTrue(response.json()["data"]["preflight_result"]["passed"])

        self.assertEqual(len(server.request_log) - requests_before_checks, 10)
        self.assertEqual(clock - self.now, timedelta(seconds=1.8))
        job.refresh_from_db()
        self.assertEqual(job.source_request_not_before, self.now + timedelta(seconds=2))

    @override_settings(AIVISION_TELEMETRY_IMPORT_MAX_TRACES=1)
    def test_langfuse_check_and_queue_use_half_open_trace_estimate(self):
        window_start = self.start.replace(hour=0, minute=0, second=0, microsecond=0)
        window_end = window_start + timedelta(hours=5)
        alpha, _ = build_langfuse_v3_sample_dataset()
        alpha.traces = [
            {"id": trace_id, "timestamp": (window_start + offset).isoformat()}
            for trace_id, offset in (
                ("lower-bound", timedelta()),
                ("in-window", timedelta(minutes=30, seconds=1)),
                ("upper-bound", timedelta(hours=5)),
            )
        ]
        server = self.enterContext(LocalLangfuseV3Server([alpha]))
        self.enterContext(
            patch(f"{REGISTRY_MODULE}.default_registry", default_registry)
        )
        self.enterContext(
            override_settings(AIVISION_TELEMETRY_IMPORT_ALLOWED_HOSTS=[server.base_url])
        )
        source = {
            "host": server.base_url,
            "public_key": alpha.public_key,
            "secret_key": alpha.secret_key,
            "window_to": window_end.isoformat(),
            "rate_limit_rps": 100,
        }
        filter_by_timestamp = server._filter_by_timestamp

        def truncate_to_ms(timestamp):
            if timestamp is None:
                return None
            return datetime.fromisoformat(timestamp).isoformat(timespec="milliseconds")

        def filter_with_ms_timestamps(items, *, field_name, from_ts, to_ts):
            return filter_by_timestamp(
                items,
                field_name=field_name,
                from_ts=truncate_to_ms(from_ts),
                to_ts=truncate_to_ms(to_ts),
            )

        for microsecond, truncate in ((500, False), (500, True), (1000, False)):
            with (
                self.subTest(microsecond=microsecond, truncate=truncate),
                patch.object(
                    server,
                    "_filter_by_timestamp",
                    side_effect=filter_with_ms_timestamps
                    if truncate
                    else filter_by_timestamp,
                ),
            ):
                job = self.job(
                    window_from=window_start.replace(
                        microsecond=microsecond
                    ).isoformat(),
                    **source,
                )
                checked = self.action(job, "check")
                self.assertEqual(checked.status_code, 200, checked.data)
                result = checked.data["data"]["preflight_result"]
                self.assertTrue(result["passed"], result)
                self.assertEqual(result["estimate"]["estimated_traces"], 1)
                started = self.action(job, "start")
                self.assertEqual(started.status_code, 200, started.data)
                if microsecond == 500:
                    paused = self.action(job, "pause")
                    self.assertEqual(paused.status_code, 200, paused.data)
                    self.assertEqual(paused.data["data"]["state"], State.PAUSED)
                    self.assertFalse(job.traces.exists())
                    self.assertFalse(job.stages.exists())
                    resumed = self.action(job, "resume")
                    self.assertEqual(resumed.status_code, 200, resumed.data)
                cancelled = self.action(job, "cancel")
                self.assertEqual(cancelled.status_code, 200, cancelled.data)

        job = self.job(window_from=window_start.isoformat(), **source)
        result = self.assert_blocked("trace_limit_exceeded", job)["preflight_result"]
        self.assertEqual(result["estimate"]["estimated_traces"], 2)
        self.assert_error(
            self.action(job, "start"), 409, "telemetry_import_check_required"
        )
        with override_settings(AIVISION_TELEMETRY_IMPORT_MAX_TRACES=2):
            checked = self.action(job, "check")
            self.assertEqual(checked.status_code, 200, checked.data)
            self.assertTrue(checked.data["data"]["preflight_result"]["passed"])
        blocked_start = self.action(job, "start")
        self.assert_error(blocked_start, 409, "telemetry_import_preflight_blocked")
        self.assertEqual(
            blocked_start.data["data"]["blocking_errors"], ["trace_limit_exceeded"]
        )

        with override_settings(AIVISION_TELEMETRY_IMPORT_MAX_TRACES=2):
            started = self.action(job, "start")
            self.assertEqual(started.status_code, 200, started.data)
        paused = self.action(job, "pause")
        self.assertEqual(paused.status_code, 200, paused.data)
        self.assertFalse(job.traces.exists())
        self.assertFalse(job.stages.exists())
        blocked_resume = self.action(job, "resume")
        self.assert_error(blocked_resume, 409, "telemetry_import_preflight_blocked")
        self.assertEqual(blocked_resume.data["data"], blocked_start.data["data"])

    def langfuse_millis_source(self, traces):
        project = ProjectDataset("project", "Test", "pk-test", "sk-test", traces=traces)
        server = self.enterContext(_MillisExclusiveLangfuseServer([project]))
        self.enterContext(
            patch(f"{REGISTRY_MODULE}.default_registry", default_registry)
        )
        self.enterContext(
            override_settings(AIVISION_TELEMETRY_IMPORT_ALLOWED_HOSTS=[server.base_url])
        )
        return {
            "host": server.base_url,
            "public_key": project.public_key,
            "secret_key": project.secret_key,
            "rate_limit_rps": 100,
        }

    @override_settings(AIVISION_TELEMETRY_IMPORT_MAX_TRACES=10)
    def test_langfuse_admits_ten_traces_with_midnight_outside_window(self):
        midnight = self.start.astimezone(UTC).replace(
            hour=0, minute=0, second=0, microsecond=0
        )
        window_to = (midnight + timedelta(hours=5)).isoformat()
        # Newest first. A start rounded down to midnight includes an eleventh
        # trace in totalItems, with the midnight row on page two.
        source = self.langfuse_millis_source(
            [
                {
                    "id": str(second),
                    "timestamp": (midnight + timedelta(seconds=second)).isoformat(),
                }
                for second in range(10, -1, -1)
            ]
        )

        for microseconds in (500, 1000):
            with self.subTest(microseconds=microseconds):
                job = self.job(
                    window_from=midnight.replace(microsecond=microseconds).isoformat(),
                    window_to=window_to,
                    **source,
                )
                checked = self.action(job, "check")
                self.assertEqual(checked.status_code, 200, checked.data)
                result = checked.data["data"]["preflight_result"]
                self.assertTrue(result["passed"], result)
                self.assertEqual(result["estimate"]["estimated_traces"], 10)
                started = self.action(job, "start")
                self.assertEqual(started.status_code, 200, started.data)
                self.assertEqual(started.data["data"]["state"], State.QUEUED)
                if microseconds == 500:
                    paused = self.action(job, "pause")
                    self.assertEqual(paused.status_code, 200, paused.data)
                    self.assertEqual(paused.data["data"]["state"], State.PAUSED)
                    self.assertFalse(job.traces.exists())
                    self.assertFalse(job.stages.exists())
                    resumed = self.action(job, "resume")
                    self.assertEqual(resumed.status_code, 200, resumed.data)
                    self.assertEqual(resumed.data["data"]["state"], State.QUEUED)
                cancelled = self.action(job, "cancel")
                self.assertEqual(cancelled.status_code, 200, cancelled.data)

        job = self.job(window_from=midnight.isoformat(), window_to=window_to, **source)
        result = self.assert_blocked("trace_limit_exceeded", job)["preflight_result"]
        self.assertFalse(result["passed"], result)
        self.assertEqual(result["estimate"]["estimated_traces"], 11)
        self.assert_error(
            self.action(job, "start"), 409, "telemetry_import_check_required"
        )

    @override_settings(AIVISION_TELEMETRY_IMPORT_MAX_TRACES=1)
    def test_langfuse_blocks_two_traces_across_fractional_slice_boundary(self):
        midnight = self.start.astimezone(UTC).replace(
            hour=0, minute=0, second=0, microsecond=0
        )
        # The first third of 59 seconds ends at 19.666667 seconds.
        source = self.langfuse_millis_source(
            [
                {
                    "id": str(milliseconds),
                    "timestamp": (
                        midnight + timedelta(milliseconds=milliseconds)
                    ).isoformat(),
                }
                for milliseconds in (20_000, 19_666)
            ]
        )
        job = self.job(
            window_from=midnight.isoformat(),
            window_to=(midnight + timedelta(seconds=59)).isoformat(),
            **source,
        )
        result = self.assert_blocked("trace_limit_exceeded", job)["preflight_result"]
        self.assertFalse(result["passed"], result)
        self.assertEqual(result["estimate"]["estimated_traces"], 2)
        self.assert_error(
            self.action(job, "start"), 409, "telemetry_import_check_required"
        )

        with override_settings(AIVISION_TELEMETRY_IMPORT_MAX_TRACES=2):
            checked = self.action(job, "check")
            self.assertEqual(checked.status_code, 200, checked.data)
            result = checked.data["data"]["preflight_result"]
            self.assertTrue(result["passed"], result)
            self.assertEqual(result["estimate"]["estimated_traces"], 2)
            started = self.action(job, "start")
            self.assertEqual(started.status_code, 200, started.data)
            self.assertEqual(started.data["data"]["state"], State.QUEUED)
            paused = self.action(job, "pause")
            self.assertEqual(paused.status_code, 200, paused.data)
            self.assertEqual(paused.data["data"]["state"], State.PAUSED)

        self.assertFalse(job.traces.exists())
        self.assertFalse(job.stages.exists())
        blocked = self.action(job, "resume")
        self.assert_error(blocked, 409, "telemetry_import_preflight_blocked")
        self.assertEqual(
            blocked.data["data"]["blocking_errors"], ["trace_limit_exceeded"]
        )
        job.refresh_from_db()
        self.assertEqual(job.state, State.PAUSED)

    def test_stale_langfuse_check_stops_before_the_next_source_request(self):
        alpha, _ = build_langfuse_v3_sample_dataset()
        server = self.enterContext(LocalLangfuseV3Server([alpha]))
        self.enterContext(
            patch(f"{REGISTRY_MODULE}.default_registry", default_registry)
        )
        self.enterContext(
            override_settings(AIVISION_TELEMETRY_IMPORT_ALLOWED_HOSTS=[server.base_url])
        )
        job = self.job(
            host=server.base_url,
            public_key=alpha.public_key,
            secret_key=alpha.secret_key,
            rate_limit_rps=100,
        )
        requests_before_check = len(server.request_log)
        adapter = default_registry.get(job.source_type)
        request_json = adapter._request_json
        newer_result = {"passed": False, "checked_at": self.now.isoformat()}

        def save_newer_check_after_first_slice(*args, **kwargs):
            response = request_json(*args, **kwargs)
            if len(server.request_log) == requests_before_check + 1:
                TelemetryImportJob.objects.filter(pk=job.pk).update(
                    preflight_result=newer_result
                )
            return response

        with (
            patch.object(
                adapter, "_request_json", side_effect=save_newer_check_after_first_slice
            ),
            patch(
                "apps.core.telemetry_import.preflight.source_request_now",
                return_value=self.now,
            ),
            patch(
                "apps.core.telemetry_import.preflight.sleep",
                side_effect=AssertionError("A stale Check must not sleep"),
            ) as sleep,
        ):
            response = self.action(job, "check")

        self.assert_error(response, 409, "telemetry_import_changed_during_check")
        sleep.assert_not_called()
        self.assertEqual(
            [request["path"] for request in server.request_log[requests_before_check:]],
            ["/api/public/traces"],
        )
        job.refresh_from_db()
        self.assertEqual(job.state, State.DRAFT)
        self.assertEqual(job.preflight_result, newer_result)
        self.assertEqual(
            job.source_request_not_before, self.now + timedelta(milliseconds=10)
        )

    def test_create_enforces_the_adapter_source_rate_minimum(self):
        with patch.object(self.adapter, "test_connection") as probe:
            self.assert_error(
                self.create(rate_limit_rps=0.01), 400, "invalid_rate_limit"
            )
        probe.assert_not_called()
        self.assertFalse(TelemetryImportJob.objects.exists())
        job = self.job(rate_limit_rps=0.1)
        self.assertEqual(job.rate_limit_rps, 0.1)

    def test_lifecycle_and_progress(self):
        probe = self.request("post", "/test-connection", self.source_payload())
        self.assertEqual(probe.status_code, 200)
        self.assertEqual(probe.data["data"]["projects"][0]["id"], "fixture-project")
        self.assert_no_credentials(probe)
        self.assertFalse(TelemetryImportJob.objects.exists())
        job = self.job()
        self.assertEqual(job.source_host, "https://fixture.example")
        self.assertEqual(
            job.source_namespace,
            {
                "source_type": "langfuse",
                "canonical_source_origin": "https://fixture.example",
                "source_project_id": "fixture-project",
                "target_agent_uuid": self.agent.uuid,
            },
        )
        self.assertEqual(
            decrypt_job_credentials(job.credentials_ciphertext),
            {
                key: value
                for key, value in self.source_payload().items()
                if key != "source_type"
            },
        )
        self.assertNotIn("manual-secret-sensitive", job.credentials_ciphertext)
        for action, state in (
            ("check", State.READY),
            ("start", State.QUEUED),
            ("pause", State.PAUSED),
            ("resume", State.QUEUED),
            ("cancel", State.CANCELLED),
            ("close", State.CLOSED),
        ):
            with (
                self.subTest(action=action),
                self.captureOnCommitCallbacks(execute=True),
            ):
                response = self.action(job, action)
                self.assertEqual(response.status_code, 200, response.data)
                self.assertEqual(response.data["data"]["state"], state)
                self.assert_no_credentials(response)
            if action == "start":
                self.assertTrue(self.wake.is_file())
                self.wake.unlink()
            if action == "resume":
                self.assertTrue(self.wake.is_file())
        job.refresh_from_db()
        self.assertEqual(job.credentials_ciphertext, "")
        stages = TelemetryImportStage.objects.create(
            job=job,
            stage_from=self.start,
            stage_to=self.end,
            discovered_count=1,
            verified_count=1,
        )
        TelemetryImportTrace.objects.create(
            job=job,
            stage=stages,
            source_trace_id="source",
            mapped_trace_id="abc",
            delivery_state=Delivery.VERIFIED,
            source_completeness="missing_parent",
        )
        detail = self.request(suffix=f"/{job.uuid}")
        self.assert_no_credentials(detail)
        data = detail.data["data"]
        self.assertEqual(data["delivery_breakdown"], {"verified": 1})
        self.assertEqual(data["source_completeness_breakdown"], {"missing_parent": 1})
        self.assertEqual(data["stages"][0]["verified_count"], 1)
        newer = self.job()
        listing = self.request(body={"source_type": "langfuse"})
        self.assert_no_credentials(listing)
        self.assertEqual(
            [row["uuid"] for row in listing.data["data"]["items"]],
            [newer.uuid, job.uuid],
        )
        audit = SpaceOperationLog.objects.filter(target_display=job.uuid)
        self.assertEqual(
            list(audit.order_by("pk").values_list("action", flat=True)),
            [
                "create_telemetry_import",
                "start_telemetry_import",
                "cancel_telemetry_import",
                "close_telemetry_import",
            ],
        )
        self.assertTrue(
            all(
                row.category == SpaceOperationLog.CATEGORY_AGENT_ACCESS for row in audit
            )
        )
        self.assertTrue(
            all(
                row.space_id == self.space.pk and row.operator_id == self.admin.pk
                for row in audit
            )
        )

    def test_running_pause_and_cancel_defer_erasure_until_halted(self):
        job = self.job()
        self.set_state(job, State.RUNNING)
        self.assertEqual(self.action(job, "pause").data["data"]["state"], State.PAUSING)
        self.assertEqual(
            self.action(job, "cancel").data["data"]["state"], State.CANCELLING
        )
        job.refresh_from_db()
        self.assertTrue(job.credentials_ciphertext)

    def test_resume_and_retry_recheck_native_history(self):
        paused = self.job()
        self.set_state(paused, State.PAUSED)
        failed = self.job()
        self.set_state(failed, State.FAILED)
        trace = failed.traces.create(
            source_trace_id="failed-source",
            mapped_trace_id="a" * 32,
            delivery_state=Delivery.SOURCE_FAILED,
            attempts=3,
        )
        for job, action in ((paused, "resume"), (failed, "retry-failed")):
            initial_state = job.state
            for origin, max_windows, blocker in (
                ("", 120, "history_origin_missing"),
                (self.end.isoformat(), 120, "history_origin_after_window_start"),
                (
                    (self.now - timedelta(days=32)).isoformat(),
                    1,
                    "history_window_capacity_exceeded",
                ),
            ):
                with (
                    self.subTest(action=action, blocker=blocker),
                    override_settings(
                        AIVISION_NATIVE_TRACE_HISTORY_START=origin,
                        AIVISION_NATIVE_TRACE_MAX_WINDOWS=max_windows,
                    ),
                ):
                    response = self.action(job, action)
                    self.assert_error(
                        response, 409, "telemetry_import_preflight_blocked"
                    )
                    self.assertEqual(
                        response.data["data"]["blocking_errors"], [blocker]
                    )
                    job.refresh_from_db()
                    self.assertEqual(job.state, initial_state)
            # A paused job is active, so release it before testing retry.
            if job == paused:
                self.set_state(paused, State.CANCELLED)
        trace.refresh_from_db()
        self.assertEqual(trace.delivery_state, Delivery.SOURCE_FAILED)
        self.assertEqual(trace.attempts, 3)
        self.assertFalse(self.wake.exists())

    def assert_untouched_resume_rechecks_limit(self, setting, blocker):
        job = self.job(window_to=(self.start + timedelta(days=2)).isoformat())
        response = self.action(job, "check")
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(response.data["data"]["state"], State.READY)
        with override_settings(**{setting: 1}):
            blocked_start = self.action(job, "start")
        self.assert_error(blocked_start, 409, "telemetry_import_preflight_blocked")
        self.assertEqual(blocked_start.data["data"]["blocking_errors"], [blocker])

        self.assertEqual(self.action(job, "start").status_code, 200)
        response = self.action(job, "pause")
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(response.data["data"]["state"], State.PAUSED)
        self.assertFalse(job.traces.exists())
        self.assertFalse(job.stages.exists())
        self.wake.unlink()

        with (
            override_settings(**{setting: 1}),
            self.captureOnCommitCallbacks(execute=True),
        ):
            response = self.action(job, "resume")
        self.assert_error(response, 409, "telemetry_import_preflight_blocked")
        self.assertEqual(response.data["data"], blocked_start.data["data"])
        job.refresh_from_db()
        self.assertEqual(job.state, State.PAUSED)
        self.assertFalse(self.wake.exists())

        response = self.action(job, "resume")
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(response.data["data"]["state"], State.QUEUED)
        self.assertTrue(self.wake.is_file())

    def test_untouched_resume_rechecks_window_limit(self):
        self.assert_untouched_resume_rechecks_limit(
            "AIVISION_TELEMETRY_IMPORT_MAX_WINDOW_DAYS", "window_limit_exceeded"
        )

    def test_untouched_resume_rechecks_trace_limit(self):
        self.assert_untouched_resume_rechecks_limit(
            "AIVISION_TELEMETRY_IMPORT_MAX_TRACES", "trace_limit_exceeded"
        )

    def test_cancelling_unclaimed_retry_preserves_terminal_audit(self):
        job = self.job()
        job.state = State.COMPLETED_WITH_ERRORS
        job.last_error_code = "source_unreachable"
        job.last_error_message = "The source did not respond."
        job.counters = {"discovered": 3, "failed": 2, "verified": 1}
        job.report_summary = {
            "delivery_breakdown": {
                "source_failed": 1,
                "verify_mismatch": 1,
                "verified": 1,
            }
        }
        job.save(
            update_fields=[
                "state",
                "counters",
                "report_summary",
                "last_error_code",
                "last_error_message",
            ]
        )
        for index, (delivery, error, attempts) in enumerate(
            (
                (Delivery.SOURCE_FAILED, "source_timeout", 3),
                (Delivery.VERIFY_MISMATCH, "span_digest_mismatch", 3),
                (Delivery.VERIFIED, "", 1),
            )
        ):
            job.traces.create(
                source_trace_id=delivery,
                mapped_trace_id=f"{index:032x}",
                delivery_state=delivery,
                error_category=error,
                attempts=attempts,
                verified_at=self.now if delivery == Delivery.VERIFIED else None,
                part_manifest=[{"span_ids": ["123"]}],
                verification_expectation={"span_digests": {"123": "abc"}},
            )
        before = list(job.traces.order_by("pk").values())
        self.assertTrue(job.credentials_ciphertext)

        for action, state in (
            ("retry-failed", State.QUEUED),
            ("cancel", State.CANCELLED),
            ("close", State.CLOSED),
        ):
            response = self.action(job, action)
            self.assertEqual(response.status_code, 200, response.data)
            data = response.data["data"]
            self.assertEqual(data["state"], state)
            self.assertEqual(data["last_error_code"], job.last_error_code)
            self.assertEqual(data["counters"], job.counters)
            self.assertEqual(
                data["delivery_breakdown"], job.report_summary["delivery_breakdown"]
            )
        closed = TelemetryImportJob.objects.get(pk=job.pk)
        self.assertEqual(closed.state, State.CLOSED)
        self.assertEqual(closed.credentials_ciphertext, "")
        self.assertEqual(
            closed.report_summary,
            {**job.report_summary, "execution_outcome": State.CANCELLED},
        )
        self.assertEqual(closed.counters, job.counters)
        self.assertEqual(closed.last_error_code, job.last_error_code)
        self.assertEqual(closed.last_error_message, job.last_error_message)
        self.assertEqual(list(closed.traces.order_by("pk").values()), before)

    def test_retry_claim_clears_the_only_failure_from_job_and_stage_counts(self):
        job = self.job()
        job.state = State.COMPLETED_WITH_ERRORS
        job.counters = {"discovered": 1, "failed": 1}
        job.last_error_code = "source_unreachable"
        job.last_error_message = "The source did not respond."
        summary = {"delivery_breakdown": {"source_failed": 1}}
        job.report_summary = summary
        job.save(
            update_fields=[
                "state",
                "counters",
                "report_summary",
                "last_error_code",
                "last_error_message",
            ]
        )
        stage = job.stages.create(
            stage_from=job.window_from, stage_to=job.window_to, failed_count=1
        )
        trace = job.traces.create(
            stage=stage,
            source_trace_id="failed-trace",
            mapped_trace_id="1" * 32,
            delivery_state=Delivery.SOURCE_FAILED,
        )
        queued = self.action(job, "retry-failed")
        self.assertEqual(queued.status_code, 200, queued.data)
        self.assertEqual(queued.json()["data"]["state"], State.QUEUED)
        job.refresh_from_db()
        self.assertEqual(job.counters["failed"], 1)
        self.assertEqual(job.report_summary, summary)
        self.assertEqual(job.last_error_code, "source_unreachable")

        reset_retryable_traces_on_claim(job)

        job.refresh_from_db()
        trace.refresh_from_db()
        stage.refresh_from_db()
        self.assertEqual(trace.delivery_state, Delivery.DISCOVERED)
        self.assertEqual(to_contract_delivery_state(trace.delivery_state), "pending")
        self.assertEqual(job.report_summary, {})
        self.assertEqual(job.last_error_code, "")
        self.assertEqual(job.last_error_message, "")
        self.assertEqual(job.counters, {"discovered": 1, "failed": 0, "verified": 0})
        self.assertEqual(stage.failed_count, 0)

    def test_retry_claim_counts_only_remaining_failures_with_mixed_outcomes(self):
        job = self.job()
        job.state = State.QUEUED
        job.counters = {
            "discovered": 10,
            "failed": 3,
            "verified": 0,
            "already_present": 3,
            "consecutive_verify_mismatches": 2,
        }
        job.report_summary = {"failed": 3}
        job.save(update_fields=["state", "counters", "report_summary"])
        stage = job.stages.create(
            stage_from=job.window_from, stage_to=job.window_to, failed_count=3
        )
        for index, state in enumerate(
            (
                Delivery.VERIFIED,
                Delivery.SOURCE_FAILED,
                Delivery.VERIFY_MISMATCH,
                Delivery.ID_COLLISION,
            )
        ):
            job.traces.create(
                stage=stage,
                source_trace_id=state,
                mapped_trace_id=f"{index:032x}",
                delivery_state=state,
            )

        reset_retryable_traces_on_claim(job)

        job.refresh_from_db()
        stage.refresh_from_db()
        self.assertEqual(job.report_summary, {})
        self.assertEqual(
            job.counters,
            {
                "discovered": 4,
                "failed": 1,
                "verified": 1,
                "already_present": 0,
                "consecutive_verify_mismatches": 0,
            },
        )
        self.assertEqual(stage.failed_count, 1)
        self.assertCountEqual(
            job.traces.values_list("delivery_state", flat=True),
            [
                Delivery.VERIFIED,
                Delivery.DISCOVERED,
                Delivery.DELIVERY_UNCERTAIN,
                Delivery.ID_COLLISION,
            ],
        )

    def test_retry_resets_only_retryable_outcomes_and_preserves_evidence(self):
        job = self.job()
        self.set_state(job, State.COMPLETED_WITH_ERRORS)
        self.assert_error(self.action(job, "retry-failed"), 409, "no_retryable_traces")
        for index, delivery in enumerate(Delivery.values):
            TelemetryImportTrace.objects.create(
                job=job,
                source_trace_id=delivery,
                mapped_trace_id=f"{index:032x}",
                delivery_state=delivery,
                error_category="previous",
                attempts=3,
                verification_expectation={"span_digests": {"123": "abc"}},
                part_manifest=[{"span_ids": ["123"]}],
            )
        job.report_summary = {"verified": 1}
        job.save(update_fields=["report_summary"])
        peer = self.job()
        self.set_state(peer, State.PAUSED)
        self.assert_error(
            self.action(job, "retry-failed"), 409, "telemetry_import_preflight_blocked"
        )
        self.assertEqual(job.traces.filter(attempts=3).count(), len(Delivery.values))
        self.set_state(peer, State.CANCELLED)
        self.assertEqual(
            self.action(job, "retry-failed").data["data"]["state"], State.QUEUED
        )
        self.assertTrue(self.wake.exists())
        job.refresh_from_db()
        self.assertEqual(job.report_summary, {"verified": 1})
        self.assertEqual(job.traces.filter(attempts=3).count(), len(Delivery.values))
        reset_retryable_traces_on_claim(job, now=self.now)
        job.refresh_from_db()
        self.assertEqual(job.report_summary, {})
        for trace in job.traces.all():
            expected = trace.source_trace_id
            self.assertEqual(trace.part_manifest, [{"span_ids": ["123"]}])
            self.assertEqual(
                trace.verification_expectation, {"span_digests": {"123": "abc"}}
            )
            if expected in RETRYABLE_OUTCOMES:
                self.assertEqual(trace.attempts, 0)
                self.assertEqual(trace.error_category, "")
                self.assertEqual(trace.gmt_modified, self.now)
                expected = (
                    Delivery.DISCOVERED
                    if expected == Delivery.SOURCE_FAILED
                    else Delivery.DELIVERY_UNCERTAIN
                )
            else:
                self.assertEqual(trace.attempts, 3)
                self.assertEqual(trace.error_category, "previous")
            self.assertEqual(trace.delivery_state, expected)
        self.set_state(job, State.FAILED)
        TelemetryImportJob.objects.filter(pk=job.pk).update(credentials_ciphertext="")
        self.assert_error(
            self.action(job, "retry-failed"), 409, "source_credentials_erased"
        )

    def test_adapter_exceptions_do_not_disclose_keys(self):
        with (
            patch.object(
                self.adapter,
                "test_connection",
                side_effect=ValueError("manual-secret-sensitive"),
            ),
            self.assertLogs("django.request", level="WARNING") as logs,
        ):
            self.assert_no_credentials(
                self.request("post", "/test-connection", self.source_payload())
            )
            self.assert_error(self.create(), 400, "source_connection_failed")
        self.assertNotIn("manual-secret-sensitive", "\n".join(logs.output))
        job = self.job()
        with patch.object(
            self.adapter,
            "estimate_window",
            side_effect=ValueError("manual-secret-sensitive"),
        ):
            result = self.assert_blocked("source_estimate_failed", job)
        self.assertNotIn("manual-secret-sensitive", str(result))

    def test_connection_rejects_upstream_metadata_that_echoes_keys(self):
        with patch.object(
            self.adapter,
            "test_connection",
            return_value=SourceConnectionInfo(
                canonical_origin="https://fixture.example",
                projects=(SourceProjectInfo("fixture", "manual-secret-sensitive"),),
                api_generation="legacy",
                scores_api_generation="none",
                capabilities={},
                rtt_ms=1,
            ),
        ):
            response = self.request("post", "/test-connection", self.source_payload())
            self.assert_error(response, 400, "source_connection_failed")
            self.assert_no_credentials(response)

    def test_connection_rejects_invalid_rtt_and_canonical_origin(self):
        payload = self.source_payload()
        info = self.adapter.test_connection(payload, {}, None)
        cases = [
            ({"rtt_ms": value}, "source_connection_failed")
            for value in (True, -1, float("nan"), float("inf"))
        ]
        cases += [
            ({"canonical_origin": "ftp://fixture.example"}, "source_origin_invalid"),
            ({"canonical_origin": "https://" + "a" * 505}, "source_origin_invalid"),
        ]
        for overrides, error in cases:
            with (
                self.subTest(overrides=overrides),
                patch.object(
                    self.adapter,
                    "test_connection",
                    return_value=replace(info, **overrides),
                ),
            ):
                self.assert_error(
                    self.request("post", "/test-connection", payload), 400, error
                )

    def test_preflight_rejects_invalid_estimate_metrics(self):
        job = self.job()
        estimate = self.adapter.estimate
        for field, invalid_values in (
            ("estimated_traces", (True, -1, 1.5)),
            ("estimated_raw_bytes", (True, -1, 1.5)),
            ("estimated_duration_seconds", (True, -0.5, float("nan"), float("inf"))),
        ):
            for value in invalid_values:
                with self.subTest(field=field, value=value):
                    self.adapter.estimate = replace(estimate, **{field: value})
                    self.assert_blocked("source_estimate_failed", job)

    def test_trace_uniqueness_preserves_case_and_trailing_space(self):
        job = self.job()
        ids = ("Trace", "trace", "Trace ", "é", "e\u0301", "🧪" * 255)
        for index, trace_id in enumerate(ids):
            job.traces.create(source_trace_id=trace_id, mapped_trace_id=f"{index:032x}")
        for trace_id in ids:
            trace = job.traces.get(source_trace_id=trace_id)
            self.assertEqual(trace.source_trace_id, trace_id)
        with self.assertRaises(IntegrityError), transaction.atomic():
            job.traces.create(source_trace_id="Trace", mapped_trace_id="f" * 32)
        with self.assertRaises(IntegrityError), transaction.atomic():
            job.traces.create(source_trace_id="Other", mapped_trace_id="0" * 32)

    def test_datasource_id_cannot_select_another_spaces_source(self):
        other_type = AgentTypeConfig.objects.create(
            agent_name="other-import", agent_product="other"
        )
        other_source = DataSource.objects.create(
            agent_type=other_type,
            datasource_type="traces",
            source_system="langfuse",
            enabled=1,
            config=self.source.config,
        )
        create_test_agent(
            space=self.personal,
            agent_type=other_type,
            agent_product="other",
            name="Unrelated source",
        )
        self.assert_error(
            self.create(
                using_datasource=True,
                source_datasource_id=other_source.pk,
            ),
            400,
            "source_datasource_unavailable",
        )


class TelemetryImportStartConcurrencyTests(TransactionTestCase):
    @override_settings(
        AIVISION_TELEMETRY_IMPORT_ENABLED=True,
        AIVISION_TELEMETRY_IMPORT_BACKEND_REPLICAS=1,
        AIVISION_TELEMETRY_IMPORT_WORKER_MODE="embedded",
        AIVISION_TELEMETRY_IMPORT_MAX_WINDOW_DAYS=30,
        AIVISION_TELEMETRY_IMPORT_MAX_TRACES=100_000,
        AIVISION_NATIVE_TRACE_MAX_WINDOWS=120,
    )
    def test_concurrent_starts_only_queue_one_job_in_space(self):
        user = create_local_user("import-concurrent")
        space = Space.objects.create(name="Concurrent imports", type=2, creator=user)
        create_test_space_member(space=space, user=user, role=1)
        agent_type = AgentTypeConfig.objects.create(
            agent_name="import", agent_product="import"
        )
        agent = create_test_agent(
            space=space, agent_type=agent_type, agent_product="import", name="Target"
        )
        DataSource.objects.create(
            agent_type=agent_type,
            datasource_type="traces",
            source_system="signoz",
            enabled=1,
            config={"agent_product_filter": "target-product"},
        )
        now = timezone.now()
        credentials = encrypt_job_credentials({"host": "https://fixture.example"})
        jobs = [
            TelemetryImportJob.objects.create(
                space=space,
                target_agent=agent,
                creator=user,
                source_type="langfuse",
                credential_source=TelemetryImportJob.CredentialSource.MANUAL,
                source_host="https://fixture.example",
                source_project_id="fixture-project",
                credentials_ciphertext=credentials,
                window_from=now - timedelta(days=3),
                window_to=now - timedelta(days=2),
                rate_limit_rps=1,
                state=State.READY,
                preflight_result={"passed": True, "estimate": {"estimated_traces": 2}},
            )
            for _ in range(2)
        ]
        registry = TelemetryImportAdapterRegistry()
        registry.register(FixtureTelemetryImportAdapter())
        directory = self.enterContext(TemporaryDirectory())
        barrier = Barrier(2)

        def start_together(*args):
            barrier.wait(timeout=10)
            return transition_job(*args)

        def post(job):
            try:
                client = APIClient()
                client.force_authenticate(user)
                path = f"/api/v1/spaces/{space.uuid}/telemetry-imports/{job.uuid}/start"
                return client.post(path, {}, format="json")
            finally:
                connections.close_all()

        with (
            override_settings(
                AIVISION_TELEMETRY_IMPORT_WAKE_FILE=str(Path(directory) / ".wake"),
                AIVISION_NATIVE_TRACE_HISTORY_START=(
                    now - timedelta(days=4)
                ).isoformat(),
            ),
            patch(f"{REGISTRY_MODULE}.default_registry", registry),
            patch(
                "apps.core.telemetry_import.service.transition_job",
                side_effect=start_together,
            ),
            ThreadPoolExecutor(max_workers=2) as workers,
        ):
            pending = [workers.submit(post, job) for job in jobs]
            responses = [future.result(timeout=20) for future in pending]

        self.assertCountEqual(
            [response.status_code for response in responses], [200, 409]
        )
        winner, conflict = sorted(responses, key=lambda response: response.status_code)
        self.assertEqual(winner.data["data"]["state"], State.QUEUED)
        self.assertEqual(
            conflict.data["data"]["blocking_errors"], ["space_import_already_active"]
        )
        self.assertEqual(
            TelemetryImportJob.objects.filter(space=space, state=State.QUEUED).count(),
            1,
        )
