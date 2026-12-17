from datetime import UTC

from django.db.models import Count
from django.utils import timezone
from django.views.decorators.debug import sensitive_variables
from rest_framework import serializers
from rest_framework.exceptions import ParseError
from rest_framework.response import Response
from rest_framework.throttling import UserRateThrottle
from rest_framework.views import APIView

from apps.core.permissions.constants import TELEMETRY_HISTORY_IMPORT_MANAGE
from apps.core.permissions.space import require_space_permission
from apps.core.telemetry_import import service
from apps.core.telemetry_import.contracts import UnsupportedSourceTypeError
from apps.core.telemetry_import.credentials import JobCredentialsError
from apps.core.telemetry_import.journal import (
    DjangoJournalStore,
    compact_report,
    report_metadata,
)
from apps.core.telemetry_import.preflight import build_readiness_payload
from apps.core.telemetry_import.registry import get_default_registry
from apps.core.telemetry_import.report import (
    DEFAULT_VERIFIED_PAGE_LIMIT,
    MAX_VERIFIED_PAGE_LIMIT,
    JournalExpiredError,
    NavigationBoundsUnavailable,
    build_audit_export_response,
    list_verified_traces,
)

from .common import StandardPagination, error_response, success_response


class SourceSerializer(serializers.Serializer):
    source_type = serializers.CharField(max_length=32)
    use_space_datasource = serializers.BooleanField(required=False, default=False)
    source_datasource_id = serializers.IntegerField(
        required=False, min_value=1, max_value=2**63 - 1
    )
    host = serializers.CharField(required=False, max_length=512)
    public_key = serializers.CharField(
        required=False, max_length=512, trim_whitespace=False, write_only=True
    )
    secret_key = serializers.CharField(
        required=False, max_length=512, trim_whitespace=False, write_only=True
    )

    def validate(self, attrs):
        if attrs["use_space_datasource"]:
            if {"host", "public_key", "secret_key"} & attrs.keys():
                raise serializers.ValidationError("Choose one credential source")
        elif "source_datasource_id" in attrs:
            raise serializers.ValidationError("Choose Space DataSource credentials")
        return attrs


class CreateJobSerializer(SourceSerializer):
    target_agent_uuid = serializers.CharField(max_length=36)
    source_project_id = serializers.CharField(required=False, max_length=256)
    window_from = serializers.DateTimeField(default_timezone=UTC)
    window_to = serializers.DateTimeField(default_timezone=UTC)
    rate_limit_rps = serializers.FloatField(required=False)

    def to_internal_value(self, data):
        if isinstance(data, dict):
            data = dict(data)
            for alias, field in (("from", "window_from"), ("to", "window_to")):
                if alias in data:
                    if field in data:
                        raise serializers.ValidationError(
                            "Provide each window bound once"
                        )
                    data[field] = data[alias]
        return super().to_internal_value(data)


@sensitive_variables()
def _payload(request, serializer_class):
    serializer = serializer_class(data=request.data)
    if not serializer.is_valid():
        raise service.ImportJobError("invalid_telemetry_import_request")
    return serializer.validated_data


def _job_payload(job, *, detail=False):
    result = {
        "uuid": job.uuid,
        "space_uuid": job.space.uuid,
        "target_agent_uuid": job.target_agent.uuid,
        "source_type": job.source_type,
        "source_host": job.source_host,
        "source_project_id": job.source_project_id,
        "source_project_name": job.source_project_name,
        "credential_source": job.credential_source,
        "source_datasource_id": job.source_datasource_id,
        "source_config": {
            key: job.source_config[key]
            for key in ("api_generation", "scores_api_generation")
            if key in job.source_config
        },
        "window_from": job.window_from,
        "window_to": job.window_to,
        "rate_limit_rps": job.rate_limit_rps,
        "mapping_version": job.mapping_version,
        "id_scheme": job.id_scheme,
        "state": job.state,
        "counters": job.counters,
        "last_error_code": job.last_error_code,
        "gmt_create": job.gmt_create,
        "gmt_modified": job.gmt_modified,
        "finished_at": job.finished_at,
        "closed_at": job.closed_at,
    }
    if detail:
        outcomes = (
            job.traces.order_by().values("delivery_state").annotate(count=Count("pk"))
        )
        completeness = (
            job.traces.exclude(source_completeness="")
            .order_by()
            .values("source_completeness")
            .annotate(count=Count("pk"))
        )
        result.update(
            source_namespace=job.source_namespace,
            preflight_result=job.preflight_result,
            heartbeat_at=job.heartbeat_at,
            journal_pruned_at=job.journal_pruned_at,
            stages=list(
                job.stages.order_by("stage_from", "pk").values(
                    "id",
                    "stage_from",
                    "stage_to",
                    "state",
                    "discovered_count",
                    "fetched_count",
                    "verified_count",
                    "failed_count",
                )
            ),
            delivery_breakdown={
                row["delivery_state"]: row["count"] for row in outcomes
            },
            source_completeness_breakdown={
                row["source_completeness"]: row["count"] for row in completeness
            },
        )
    return result


class TelemetryImportView(APIView):
    def finalize_response(self, request, response, *args, **kwargs):
        response = super().finalize_response(request, response, *args, **kwargs)
        response["Cache-Control"] = "no-store"
        return response

    def initial(self, request, *args, **kwargs):
        super().initial(request, *args, **kwargs)
        self.space = require_space_permission(
            user=request.user,
            space_id=kwargs["space_id"],
            permission=TELEMETRY_HISTORY_IMPORT_MANAGE,
        ).space

    def handle_exception(self, exc):
        if isinstance(exc, JournalExpiredError):
            return Response(exc.to_api_error(), status=exc.http_status)
        if isinstance(exc, NavigationBoundsUnavailable):
            exc = service.ImportJobError("telemetry_import_bounds_unavailable", 409)
        if isinstance(exc, service.ImportJobError):
            data = {"error_key": exc.error_key}
            if exc.blockers is not None:
                data["blocking_errors"] = exc.blockers
            return error_response(exc.error_key, status=exc.status, data=data)
        if isinstance(exc, UnsupportedSourceTypeError):
            key = "unsupported_source_type"
            return error_response(key, data={"error_key": key})
        if isinstance(exc, JobCredentialsError):
            return error_response(str(exc), data={"error_key": str(exc)})
        if isinstance(exc, ParseError):
            key = "invalid_telemetry_import_request"
            return error_response(key, data={"error_key": key})
        response = super().handle_exception(exc)
        if isinstance(response.data, dict) and "code" not in response.data:
            key = getattr(exc, "default_code", "telemetry_import_request_failed")
            response.data = error_response(key, data={"error_key": key}).data
        return response


class TelemetryImportReadinessView(TelemetryImportView):
    def get(self, request, space_id):
        return success_response(build_readiness_payload())


class TelemetryImportConnectionThrottle(UserRateThrottle):
    scope = "telemetry_import_connection"
    rate = "10/min"


def _check_probe_throttle(request, view):
    throttle = TelemetryImportConnectionThrottle()
    if not throttle.allow_request(request, view):
        view.throttled(request, throttle.wait())


class TelemetryImportTestConnectionView(TelemetryImportView):
    def post(self, request, space_id):
        service.require_enabled()
        _check_probe_throttle(request, self)
        return success_response(
            service.test_source_connection(
                self.space, request.user, _payload(request, SourceSerializer)
            )
        )


class TelemetryImportListView(TelemetryImportView):
    def get(self, request, space_id):
        jobs = service.scoped_jobs(self.space, request.user).select_related(
            "space", "target_agent"
        )
        source_type = request.query_params.get("source_type")
        if source_type is not None:
            # Persisted jobs from a retired adapter remain available.
            if not jobs.filter(source_type=source_type).exists():
                get_default_registry().get(source_type)
            jobs = jobs.filter(source_type=source_type)
        paginator = StandardPagination()
        page = paginator.paginate_queryset(
            jobs.order_by("-gmt_create", "-pk"), request, view=self
        )
        return success_response(
            {
                "items": [_job_payload(job) for job in page],
                "total": paginator.page.paginator.count,
            }
        )

    def post(self, request, space_id):
        service.require_enabled()
        _check_probe_throttle(request, self)
        job = service.create_job(
            self.space, request.user, _payload(request, CreateJobSerializer)
        )
        response = success_response(_job_payload(job, detail=True))
        response.status_code = 201
        return response


class TelemetryImportDetailView(TelemetryImportView):
    def get(self, request, space_id, job_uuid):
        job = service.get_job(self.space, request.user, job_uuid)
        return success_response(_job_payload(job, detail=True))


class TelemetryImportActionView(TelemetryImportView):
    action = None

    def post(self, request, space_id, job_uuid):
        if self.action == "check":
            job = service.check_job(self.space, request.user, job_uuid)
        else:
            job = service.transition_job(
                self.space, request.user, job_uuid, self.action
            )
        return success_response(_job_payload(job, detail=True))


class VerifiedTraceQuery(serializers.Serializer):
    cursor = serializers.RegexField(r"\A[0-9]{1,19}\Z", required=False)
    limit = serializers.IntegerField(
        min_value=1,
        max_value=MAX_VERIFIED_PAGE_LIMIT,
        default=DEFAULT_VERIFIED_PAGE_LIMIT,
    )
    mapped_session_id = serializers.RegexField(
        r"\Aimp1-[0-9a-f]{64}\Z", required=False, trim_whitespace=False
    )

    def validate_cursor(self, value):
        if int(value) > 2**63 - 1:
            raise serializers.ValidationError("Invalid cursor")
        return value


class TelemetryImportReportView(TelemetryImportView):
    def get(self, request, space_id, job_uuid):
        job = service.get_job(self.space, request.user, job_uuid)
        return success_response(compact_report(job))


class TelemetryImportVerifiedTracesView(TelemetryImportView):
    def get(self, request, space_id, job_uuid):
        job = service.get_job(self.space, request.user, job_uuid)
        params = request.query_params
        # QueryDict treats an empty optional field as omitted, dropping the filter.
        query = VerifiedTraceQuery(data=params.dict())
        if not query.is_valid() or any(
            key not in query.fields or len(params.getlist(key)) != 1 for key in params
        ):
            raise service.ImportJobError("invalid_telemetry_import_request")
        return success_response(
            list_verified_traces(
                report_metadata(job),
                DjangoJournalStore(job),
                now=timezone.now(),
                **query.validated_data,
            )
        )


class TelemetryImportAuditView(TelemetryImportView):
    def perform_content_negotiation(self, request, force=False):
        # Success is streamed directly. DRF only renders the JSON error envelope.
        if request.accepts("application/x-ndjson"):
            renderer = self.get_renderers()[0]
            return renderer, renderer.media_type
        return super().perform_content_negotiation(request, force)

    def get(self, request, space_id, job_uuid):
        job = service.get_job(self.space, request.user, job_uuid)
        return build_audit_export_response(
            report_metadata(job), DjangoJournalStore(job), now=timezone.now()
        )
