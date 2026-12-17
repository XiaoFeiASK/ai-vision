"""Exercise the import audit endpoints against persisted jobs without a live source."""

import json
from datetime import timedelta
from unittest.mock import patch

from django.db import OperationalError
from django.test import TestCase, override_settings
from django.utils import timezone
from rest_framework.test import APIClient

from apps.core.models import (
    AgentTypeConfig,
    Space,
    TelemetryImportJob,
    TelemetryImportTrace,
)
from apps.core.telemetry_import.contracts import SourceNamespace
from apps.core.telemetry_import.journal import persist_closed_report
from apps.core.telemetry_import.report import (
    build_compact_report,
    derive_mapped_session_filter,
)
from apps.core.tests.helpers import (
    create_local_user,
    create_test_agent,
    create_test_space_member,
)

ENDPOINTS = ("verified-traces", "report", "imported-trace-ids")


@override_settings(AIVISION_TELEMETRY_IMPORT_ENABLED=False)
class ImportReportAPITests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.admin = create_local_user("report-admin")
        cls.member = create_local_user("report-member")
        cls.space = Space.objects.create(name="Team", type=2, creator=cls.admin)
        cls.personal = Space.objects.create(name="Personal", type=1, creator=cls.admin)
        for space in (cls.space, cls.personal):
            create_test_space_member(space=space, user=cls.admin, role=1)
        create_test_space_member(space=cls.space, user=cls.member, role=2)
        cls.agent_type = AgentTypeConfig.objects.create(
            agent_name="audit-import", agent_product="audit-import"
        )
        cls.agent = create_test_agent(
            space=cls.space, agent_type=cls.agent_type, agent_product="audit-import"
        )

    def setUp(self):
        self.client = APIClient()
        self.client.force_authenticate(self.admin)
        self.job = self.make_job(self.agent)
        self.base = self.url(self.job)

    def make_job(self, agent):
        namespace = SourceNamespace(
            "langfuse", "https://example.org", "project", agent.uuid
        )
        return TelemetryImportJob.objects.create(
            space=agent.space,
            target_agent=agent,
            source_type="langfuse",
            source_host=namespace.canonical_source_origin,
            source_project_id=namespace.source_project_id,
            source_namespace=namespace.to_dict(),
            source_config={"api_generation": "legacy", "private": "sensitive-config"},
            credentials_ciphertext="sensitive-credential",
            credential_source="manual",
            rate_limit_rps=2.5,
            window_from=timezone.now() - timedelta(days=2),
            window_to=timezone.now() - timedelta(days=1),
            state="running",
        )

    @staticmethod
    def url(job):
        return f"/api/v1/spaces/{job.space.uuid}/telemetry-imports/{job.uuid}/"

    def trace(self, index, state="verified", *, job=None, **changes):
        fields = {
            "job": job or self.job,
            "mapped_trace_id": f"{index:032x}",
            "source_trace_id": f"source-{index}",
            "delivery_state": state,
            "source_observation_count": 1,
            "expected_span_count": 2,
            "source_completeness": "complete",
            "observed_start_ns": 2_000_000,
            "observed_end_ns": 2_000_000,
            "verified_at": timezone.now(),
        }
        return TelemetryImportTrace(**{**fields, **changes})

    def test_reads_require_admin_and_scope_space_and_personal_agent(self):
        agent = create_test_agent(
            space=self.personal,
            agent_type=self.agent_type,
            agent_product="audit-import",
        )
        personal_job = self.make_job(agent)
        personal_url = self.url(personal_job)
        other_space = self.base.replace(self.space.uuid, self.personal.uuid)
        for suffix in ENDPOINTS:
            self.assertEqual(self.client.get(personal_url + suffix).status_code, 200)
            self.assertEqual(self.client.get(other_space + suffix).status_code, 404)
        binding = agent.observation_subject_binding
        binding.user = self.member
        binding.save(update_fields=["user"])
        for suffix in ENDPOINTS:
            self.assertEqual(self.client.get(personal_url + suffix).status_code, 404)
        self.client.force_authenticate(self.member)
        for suffix in ENDPOINTS:
            self.assertEqual(self.client.get(self.base + suffix).status_code, 403)

    def test_first_verified_page_and_exact_session_while_running(self):
        url = self.base + "verified-traces"
        namespace = SourceNamespace.from_dict(self.job.source_namespace)
        session = derive_mapped_session_filter(namespace, "turns")
        self.trace(1, "pending_dispatch").save()
        self.assertEqual(
            self.client.get(url).json()["data"]["status"], "pending_verification"
        )
        first = self.trace(
            2, mapped_session_id=session, source_completeness="missing_parent"
        )
        first.save()
        self.trace(3).save()
        self.trace(4, "already_present", mapped_session_id=session).save()
        last = self.trace(5, mapped_session_id=session)
        last.save()
        self.trace(6, job=self.make_job(self.agent), mapped_session_id=session).save()
        params = {"limit": 1, "mapped_session_id": session}
        result = self.client.get(url, params)
        self.assertEqual(result["Cache-Control"], "no-store")
        data = result.json()["data"]
        self.assertEqual(data["status"], "verified_available")
        self.assertEqual(data["target_agent_uuid"], self.agent.uuid)
        self.assertEqual(data["already_present_count"], 1)
        (item,) = data["items"]
        self.assertEqual(item["mapped_trace_id"], first.mapped_trace_id)
        self.assertTrue(item["incomplete_source_warning"])
        self.assertEqual((item["navigation_from_ms"], item["navigation_to_ms"]), (2, 3))
        self.assertTrue(data["has_more"])
        params["cursor"] = data["next_cursor"]
        page = self.client.get(url, params).json()["data"]
        self.assertFalse(page["has_more"])
        self.assertEqual(
            [i["mapped_trace_id"] for i in page["items"]], [last.mapped_trace_id]
        )

    def test_missing_readback_bounds_cannot_produce_an_unscoped_link(self):
        self.trace(1, observed_end_ns=None).save()
        response = self.client.get(self.base + "verified-traces")
        self.assertEqual(response.status_code, 409)
        self.assertEqual(
            response.json()["data"]["error_key"], "telemetry_import_bounds_unavailable"
        )

    def test_expired_job_without_snapshot_never_aggregates_a_partial_journal(self):
        self.trace(1).save()
        self.job.state = "closed"
        self.job.closed_at = timezone.now() - timedelta(days=31)
        self.job.save()
        self.assertEqual(self.client.get(self.base + "report").status_code, 410)

    def test_invalid_filters_do_not_broaden_queries(self):
        for params in (
            {"limit": 0},
            {"limit": 201},
            {"cursor": -1},
            {"cursor": 2**63},
            {"mapped_session_id": "raw-id"},
            {"mapped_session_id": ""},
            {"session_id": "raw-id"},
            {"limit": [1, 2]},
        ):
            with self.subTest(params=params):
                response = self.client.get(self.base + "verified-traces", params)
                self.assertEqual(response.status_code, 400)
                self.assertNotIn(b"raw-id", response.content)

    def test_report_counts_verified_usage_only_and_caps_failures(self):
        self.job.counters = {
            "write_requests": 4,
            "partial_acceptance_batches": 1,
            "rejected_spans": 3,
            "end_time_missing": 2,
        }
        self.job.report_summary = {
            "left_behind": {"scores_left_behind": 0, "raw": "sensitive-data"}
        }
        self.job.save()
        self.trace(
            1,
            verification_expectation={
                "known_usage": {"input": 0, "total": 23},
                "usage_coverage": {"billable_calls": 1, "known_calls": 1},
                "span_digests": {"ignored": "sensitive-digest"},
            },
        ).save()
        self.trace(
            2,
            source_completeness="missing_parent",
            verification_expectation={
                "usage_coverage": {
                    "billable_calls": 1,
                    "known_calls": 0,
                    "unknown_reason": "usage_missing",
                }
            },
        ).save()
        self.trace(
            3,
            "already_present",
            verification_expectation={"known_usage": {"input": 1000}},
        ).save()
        self.trace(4, "pending_dispatch").save()
        self.trace(
            5, "discovered", source_completeness="", source_observation_count=None
        ).save()
        self.trace(6, job=self.make_job(self.agent)).save()
        TelemetryImportTrace.objects.bulk_create(
            [
                self.trace(
                    i,
                    "source_failed",
                    source_completeness="",
                    source_observation_count=None,
                )
                for i in range(10, 211)
            ]
        )
        result = self.client.get(self.base + "report")
        self.assertEqual(result.status_code, 200)
        self.assertNotIn(b"sensitive", result.content)
        self.assertNotIn(b'"source-1"', result.content)
        data = result.json()["data"]
        self.assertEqual(
            data["counts"],
            {
                "discovered_traces": 206,
                "fetched_traces": 4,
                "verified": 2,
                "already_present": 1,
                "accepted_unverified": 0,
                "non_success": 201,
            },
        )
        self.assertEqual(data["delivery"]["pending"], 2)
        self.assertEqual(data["source_completeness"]["complete"], 3)
        self.assertEqual(data["source_completeness"]["missing_parent"], 1)
        totals = data["verified_totals"]
        self.assertEqual(totals["spans"], 4)
        self.assertEqual(totals["known_usage"]["input"], 0)
        self.assertEqual(totals["known_usage"]["total"], 23)
        self.assertIsNone(totals["known_usage"]["output"])
        self.assertFalse(totals["usage_coverage"]["complete"])
        self.assertEqual(totals["usage_coverage"]["billable_calls"], 2)
        self.assertEqual(data["batch_audit"]["partial_acceptances"], 1)
        self.assertEqual(data["batch_audit"]["rejected_spans"], 3)
        self.assertEqual(data["anomalies"], {"end_time_missing": 2})
        self.assertEqual(data["left_behind"]["scores_left_behind"], 0)
        failures = data["non_success_source_trace_ids"]["source_failed"]
        self.assertEqual(len(failures["source_trace_ids"]), 200)
        self.assertTrue(failures["truncated"])

    def test_stream_is_bounded_and_excludes_other_jobs_and_failures(self):
        self.trace(1, "source_failed").save()
        self.trace(2, job=self.make_job(self.agent)).save()
        self.trace(3, "already_present", source_trace_id="Case 空 ").save()
        TelemetryImportTrace.objects.bulk_create(
            [self.trace(i) for i in range(10, 510)]
        )
        response = self.client.get(
            self.base + "imported-trace-ids", HTTP_ACCEPT="application/x-ndjson"
        )
        self.assertTrue(response.streaming)
        self.assertEqual(response["X-AIVision-Audit-Only"], "true")
        self.assertEqual(response["Cache-Control"], "no-store")
        self.assertIn("application/x-ndjson", response["Content-Type"])
        with self.assertNumQueries(2):
            chunks = list(response.streaming_content)
        self.assertEqual([len(chunk.splitlines()) for chunk in chunks], [500, 1])
        rows = [json.loads(line) for chunk in chunks for line in chunk.splitlines()]
        self.assertEqual(
            rows[0],
            {
                "mapped_trace_id": f"{3:032x}",
                "source_trace_id": "Case 空 ",
                "outcome": "already_present",
            },
        )
        self.assertEqual(
            [row["source_trace_id"] for row in rows[1:]],
            [f"source-{i}" for i in range(10, 510)],
        )

    def test_close_persists_report_and_expiry_precedes_streaming(self):
        self.trace(1).save()
        self.job.state = "completed"
        self.job.report_summary = {"delivery_breakdown": {"verified": 1}}
        self.job.save()
        with self.captureOnCommitCallbacks(execute=True):
            self.assertEqual(self.client.post(self.base + "close").status_code, 200)
        self.job.refresh_from_db()
        self.assertEqual(self.job.credentials_ciphertext, "")
        self.assertEqual(self.job.report_summary["delivery_breakdown"], {"verified": 1})
        frozen = self.job.report_summary["compact_report"]
        self.assertEqual(frozen["verified_totals"]["spans"], 2)
        self.assertFalse(frozen["verified_totals"]["usage_coverage"]["complete"])
        self.assertIsNone(frozen["left_behind"]["scores_left_behind"])
        self.job.closed_at = timezone.now() - timedelta(days=30)
        self.job.save()
        for pruned in (False, True):
            if pruned:
                self.job.traces.all().delete()
                self.job.journal_pruned_at = timezone.now()
                self.job.save()
            for suffix in ("verified-traces", "imported-trace-ids"):
                response = self.client.get(self.base + suffix)
                self.assertFalse(response.streaming)
                self.assertEqual(response.status_code, 410)
                self.assertEqual(
                    response.json()["error_code"], "telemetry_import_journal_expired"
                )
            self.assertEqual(
                self.client.get(self.base + "report").json()["data"], frozen
            )

    def test_cancelled_and_closed_jobs_do_not_wait_for_unsent_traces(self):
        self.trace(
            1, "discovered", source_observation_count=None, source_completeness=""
        ).save()
        self.job.state = "paused"
        self.job.save()
        for action in ("cancel", "close"):
            with self.captureOnCommitCallbacks(execute=True):
                self.assertEqual(self.client.post(self.base + action).status_code, 200)
            result = self.client.get(self.base + "verified-traces").json()["data"]
            self.assertEqual(result["status"], "no_verified_writes")
            self.assertEqual(self.job.traces.get().delivery_state, "discovered")

    def test_empty_executed_job_keeps_a_snapshot(self):
        self.job.state = "failed"
        self.job.heartbeat_at = timezone.now()
        self.job.save()
        with self.captureOnCommitCallbacks(execute=True):
            self.assertEqual(self.client.post(self.base + "close").status_code, 200)
        self.job.refresh_from_db()
        self.assertEqual(
            self.job.report_summary["compact_report"]["counts"]["discovered_traces"], 0
        )

    def test_transient_snapshot_failure_does_not_lose_report_or_credentials_cleanup(
        self,
    ):
        self.trace(1).save()
        self.job.state = "completed"
        self.job.save()
        failures = [OperationalError("interrupted read")]

        def build(*args):
            if failures:
                raise failures.pop()
            return build_compact_report(*args)

        with patch(
            "apps.core.telemetry_import.journal.build_compact_report", side_effect=build
        ):
            with self.captureOnCommitCallbacks(execute=True):
                self.assertEqual(self.client.post(self.base + "close").status_code, 200)
        self.job.refresh_from_db()
        self.assertEqual(self.job.credentials_ciphertext, "")
        self.assertEqual(
            self.job.report_summary["compact_report"]["verified_totals"]["traces"], 1
        )

    def test_closed_job_can_recover_a_missing_snapshot_before_expiry(self):
        self.job.state = "closed"
        self.job.closed_at = timezone.now()
        self.job.credentials_ciphertext = ""
        self.job.save()
        self.trace(1).save()
        persist_closed_report(self.job.pk)
        self.job.refresh_from_db()
        frozen = self.job.report_summary["compact_report"]
        self.job.traces.all().delete()
        persist_closed_report(self.job.pk)
        self.assertEqual(self.client.get(self.base + "report").json()["data"], frozen)
        self.assertEqual(frozen["counts"]["verified"], 1)
        self.assertIsNone(frozen["execution_outcome"])

    def test_close_retains_execution_outcome_before_snapshot_and_after_pruning(self):
        for state in ("completed", "cancelled", "failed", "completed_with_errors"):
            with self.subTest(state=state):
                job = self.make_job(self.agent)
                job.state = state
                if state != "cancelled":
                    job.report_summary = {"left_behind": {"scores_left_behind": 2}}
                job.save()
                self.trace(1, "already_present", job=job).save()
                base = self.url(job)
                status = (
                    "unchanged_only" if state == "completed" else "no_verified_writes"
                )
                self.assertEqual(
                    self.client.get(base + "verified-traces").json()["data"]["status"],
                    status,
                )
                with self.captureOnCommitCallbacks(execute=True):
                    response = self.client.post(base + "close")
                    self.assertEqual(response.json()["data"]["state"], "closed")
                    job.refresh_from_db()
                    self.assertEqual(job.credentials_ciphertext, "")
                    self.assertNotIn("compact_report", job.report_summary)
                    self.assertEqual(
                        self.client.get(base + "verified-traces").json()["data"][
                            "status"
                        ],
                        status,
                    )
                    live = self.client.get(base + "report").json()["data"]
                    self.assertEqual(live["job_state"], "closed")
                    self.assertEqual(live["execution_outcome"], state)
                job.refresh_from_db()
                self.assertEqual(job.report_summary["compact_report"], live)
                self.assertEqual(
                    live["left_behind"]["scores_left_behind"],
                    None if state == "cancelled" else 2,
                )
                self.assertEqual(
                    self.client.get(base + "verified-traces").json()["data"]["status"],
                    status,
                )
                job.closed_at = timezone.now() - timedelta(days=31)
                job.journal_pruned_at = timezone.now()
                job.save()
                job.traces.all().delete()
                self.assertEqual(
                    self.client.get(base + "verified-traces").status_code, 410
                )
                self.assertEqual(self.client.get(base + "report").json()["data"], live)

    def test_placement_counts_are_allowlisted_in_live_and_saved_reports(self):
        placements = {
            "trace_io_placement:single_parentless": 1,
            "trace_io_placement:earliest_parentless": 2,
            "trace_io_placement:earliest_observation": 3,
        }
        self.job.state = "completed"
        self.job.counters = {**placements, "trace_io_placement:unknown": 9, "other": 4}
        self.job.save()
        live = self.client.get(self.base + "report").json()["data"]
        self.assertEqual(live["anomalies"], placements)
        with self.captureOnCommitCallbacks(execute=True):
            self.assertEqual(self.client.post(self.base + "close").status_code, 200)
        self.job.refresh_from_db()
        self.assertEqual(
            self.job.report_summary["compact_report"]["anomalies"], placements
        )
