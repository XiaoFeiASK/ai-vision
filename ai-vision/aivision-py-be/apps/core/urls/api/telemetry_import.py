from django.urls import path

from apps.core.views.telemetry_import import (
    TelemetryImportActionView,
    TelemetryImportAuditView,
    TelemetryImportDetailView,
    TelemetryImportListView,
    TelemetryImportReadinessView,
    TelemetryImportReportView,
    TelemetryImportTestConnectionView,
    TelemetryImportVerifiedTracesView,
)

_base = "v1/spaces/<str:space_id>/telemetry-imports"
_job = _base + "/<str:job_uuid>"
urlpatterns = [
    path(_base + "/readiness", TelemetryImportReadinessView.as_view()),
    path(_base + "/test-connection", TelemetryImportTestConnectionView.as_view()),
    path(_base, TelemetryImportListView.as_view()),
    path(_job, TelemetryImportDetailView.as_view()),
    path(_job + "/report", TelemetryImportReportView.as_view()),
    path(_job + "/verified-traces", TelemetryImportVerifiedTracesView.as_view()),
    path(_job + "/imported-trace-ids", TelemetryImportAuditView.as_view()),
    *[
        path(_job + "/" + action, TelemetryImportActionView.as_view(action=action))
        for action in (
            "check",
            "start",
            "pause",
            "resume",
            "cancel",
            "retry-failed",
            "close",
        )
    ],
]
