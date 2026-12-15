"""Native Langfuse tracing read API; shares the OTLP AgentUUID:SpaceKey identity."""

import hashlib
import json
import logging
import re
from urllib.parse import urlencode

import requests
from apps.core.services.model_pricing import get_space_model_prices
from django.conf import settings
from django.http import HttpResponseRedirect
from rest_framework.authentication import BaseAuthentication
from rest_framework.exceptions import AuthenticationFailed, PermissionDenied
from rest_framework.permissions import AllowAny
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.core.authentication import (
    LocalSessionAuthentication,
    UnifiedExternalAuthentication,
)
from apps.core.models import Agent, SpaceKey, SpaceMember, SpaceObservationProject
from apps.core.services.agent_installation import active_ingest_agents
from apps.core.services.key_cache import key_cache
from apps.core.services.trace_deletion import TraceDeletionError, submit_native_trace_deletion
from apps.core.throttling import UnifiedExternalRateThrottle
from apps.core.trace_query.langfuse.native import NativeLangfuseService
from apps.core.trace_query.rate_limit import upstream_rate_limit_error
from apps.core.trace_query.semantics.observations import iso_timestamp, timestamp_ns
from apps.core.trace_query.types import TraceQueryServiceError
from apps.core.views.langfuse_ingest import _basic_credentials
from apps.core.views.observation import (
    PublicObservationDetailView,
    PublicObservationListView,
    PublicProjectsView,
    PublicSessionDetailView,
    PublicSessionListView,
    PublicTraceDetailView,
    PublicTraceListView,
)

logger = logging.getLogger(__name__)
TRACE_DELETE_BODY_LIMIT = 64 * 1024
TRACE_DELETE_BATCH_LIMIT = 1000
NATIVE_TRACE_ID = re.compile(r"[0-9a-fA-F]{32}")


class NativeTraceDeletionAuthentication(BaseAuthentication):
    def authenticate_header(self, request):
        return 'Basic realm="AI Vision tracing"'

    def authenticate(self, request):
        agent_uuid, secret = _basic_credentials(request)
        if not agent_uuid or not secret or not secret.startswith("sk-aiv-"):
            raise AuthenticationFailed("Native tracing credentials are required")
        key = (
            SpaceKey.objects.select_related("space")
            .filter(
                key_hash=hashlib.sha256(secret.encode()).hexdigest(),
                enabled=True, space__status=1, space__gmt_deleted__isnull=True,
            )
            .first()
        )
        if key is None:
            raise AuthenticationFailed("Invalid or disabled tracing credentials")
        agent = active_ingest_agents(key.space).filter(uuid=agent_uuid).first()
        if agent is None:
            raise AuthenticationFailed("Invalid tracing project")
        request.native_space, request.native_agent = key.space, agent
        request.auth_type = "space_key"
        return None, key


def _trace_delete_batch(request):
    if request.query_params:
        raise ValueError("Delete requests accept only a traceIds body")
    if request.content_type.split(";", 1)[0].strip().lower() != "application/json":
        raise ValueError("Content-Type must be application/json")
    if int(request.META.get("CONTENT_LENGTH") or 0) > TRACE_DELETE_BODY_LIMIT:
        raise TraceDeletionError("batch_too_large", 413)
    stream = request.stream
    body = stream.read(TRACE_DELETE_BODY_LIMIT + 1) if stream is not None else b""
    if len(body) > TRACE_DELETE_BODY_LIMIT:
        raise TraceDeletionError("batch_too_large", 413)
    try:
        # The sole object can contain exactly one member, including on the wire.
        members = json.loads(body.decode("utf-8"), object_pairs_hook=list)
    except (ValueError, RecursionError) as exc:
        raise ValueError("Expected a JSON object with traceIds") from exc
    if (
        not isinstance(members, list) or len(members) != 1
        or not isinstance(members[0], tuple) or members[0][0] != "traceIds"
    ):
        raise ValueError("Expected a JSON object with traceIds")
    entries = members[0][1]
    if not isinstance(entries, list) or not 1 <= len(entries) <= TRACE_DELETE_BATCH_LIMIT:
        raise ValueError("traceIds must contain 1 to 1000 entries")
    if any(
        not isinstance(item, str) or NATIVE_TRACE_ID.fullmatch(item) is None
        or item == "0" * 32
        for item in entries
    ):
        raise ValueError("traceIds must contain nonzero 32-digit hexadecimal IDs")
    return list(dict.fromkeys(item.lower() for item in entries)), len(entries)


class NativeLangfuseAuthentication(BaseAuthentication):
    def authenticate_header(self, request):
        return 'Basic realm="AI Vision tracing"'

    def authenticate(self, request):
        public_key, secret = _basic_credentials(request)
        if public_key and secret and secret.startswith("sk-aiv-"):
            space_key = key_cache.get_space_key(
                hashlib.sha256(secret.encode()).hexdigest()
            )
            if space_key is None:
                raise AuthenticationFailed("Invalid or disabled tracing credentials")
            agent = (
                active_ingest_agents(space_key.space).filter(uuid=public_key).first()
            )
            if agent is None:
                raise AuthenticationFailed("Invalid tracing project")
            key_cache.mark_space_key_used(space_key.id)
            request.native_space, request.native_agent = space_key.space, agent
            request.auth_type = "space_key"
            return None, space_key
        # Legacy credentials keep their explicitly provisioned upstream project.
        # Native SDK credentials above always select the authenticated Agent.
        result = UnifiedExternalAuthentication().authenticate(request)
        if result is None:
            raise AuthenticationFailed("Tracing credentials are required")
        _, credential = result
        space = (
            credential.space
            if request.auth_type == "space_key"
            else credential.space_observation_project.space
        )
        project = getattr(request, "observation_project", None)
        if project is None:
            project = (
                SpaceObservationProject.objects.select_related("endpoint_config")
                .filter(space=space, gmt_deleted__isnull=True)
                .first()
            )
        if (
            project is not None
            and project.upstream_project_id
            and project.endpoint_config.backend_type == "langfuse"
        ):
            request.observation_project = project
            request.observation_endpoint = project.endpoint_config
            request.external_langfuse_project = project
            return result
        request.native_space = space
        requested_agent = request.query_params.get("agent_uuid")
        agents = active_ingest_agents(space)
        if requested_agent:
            agent = agents.filter(uuid=requested_agent).first()
            if agent is None:
                raise PermissionDenied("Agent does not belong to the authorized Space")
        else:
            candidates = list(agents[:2])
            agent = candidates[0] if len(candidates) == 1 else None
            if agent is None and space.type != 2:
                raise ValueError(
                    "agent_uuid is required for personal Space reads unless "
                    "exactly one active Agent is available"
                )
        request.native_agent = agent
        return result


class NativePublicAPIView(APIView):
    authentication_classes = [NativeLangfuseAuthentication]
    permission_classes = [AllowAny]
    throttle_classes = [UnifiedExternalRateThrottle]
    throttle_scope = "external_api"
    external_view_class = None

    def external_response(self, request, **kwargs):
        if getattr(request, "external_langfuse_project", None) is not None:
            return self.external_view_class().get(request, **kwargs)
        return None

    def service(self, request):
        agent = request.native_agent
        user = agent.observation_subject_binding.user if agent is not None else None
        return NativeLangfuseService(
            space=request.native_space,
            agent=agent,
            user=user,
            prices=get_space_model_prices(request.native_space),
        )

    def handle_exception(self, exc):
        if isinstance(exc, ValueError):
            return Response(
                {"message": str(exc), "error": "Invalid request"}, status=400
            )
        if isinstance(exc, TraceQueryServiceError):
            status = {3019: 404, 3027: 400, 3036: 413, 3037: 429}.get(exc.code, 503)
            retry_after = exc.public_retry_after()
            return Response(
                {"message": exc.message, "error": "Trace query failed"}, status=status,
                headers={"Retry-After": retry_after} if retry_after is not None else None,
            )
        if isinstance(exc, requests.RequestException):
            upstream_busy = upstream_rate_limit_error(getattr(exc, "response", None))
            if upstream_busy is not None:
                return self.handle_exception(upstream_busy)
            logger.warning("Native Langfuse query storage unavailable", exc_info=True)
            return Response(
                {
                    "message": "Telemetry storage unavailable",
                    "error": "Service unavailable",
                },
                status=503,
            )
        return super().handle_exception(exc)


class NativePublicProjectsView(NativePublicAPIView):
    external_view_class = PublicProjectsView

    def get(self, request):
        external = self.external_response(request)
        if external is not None:
            return external
        space, agent = request.native_space, request.native_agent
        return Response(
            {
                "data": [
                    {
                        "id": str(agent.uuid if agent else space.uuid),
                        "name": agent.name if agent else space.name,
                        "organization": {"id": str(space.uuid), "name": space.name},
                        "metadata": {},
                    }
                ]
            }
        )


class NativePublicTraceListView(NativePublicAPIView):
    external_view_class = PublicTraceListView

    def initialize_request(self, request, *args, **kwargs):
        if request.method == "DELETE":
            self.authentication_classes = [NativeTraceDeletionAuthentication]
        return super().initialize_request(request, *args, **kwargs)

    def get(self, request):
        external = self.external_response(request)
        if external is not None:
            return external
        return Response(self.service(request).traces(request.query_params))

    def delete(self, request):
        key, agent = request.auth, request.native_agent
        if not key.can_delete_native_trace(agent.uuid):
            raise PermissionDenied("Trace deletion is not granted for this Agent")
        if not settings.AIVISION_NATIVE_TRACE_DELETE_ENABLED:
            return Response({"code": "deletion_unavailable"}, status=503)
        try:
            trace_ids, submitted_count = _trace_delete_batch(request)
            request_id = submit_native_trace_deletion(
                space=request.native_space, agent=agent, key=key,
                trace_ids=trace_ids, submitted_count=submitted_count,
            )
        except TraceDeletionError as exc:
            headers = {}
            if exc.retry_after is not None:
                headers["Retry-After"] = str(exc.retry_after)
            if exc.request_id is not None:
                headers["X-Request-ID"] = str(exc.request_id)
            return Response({"code": exc.code}, status=exc.status, headers=headers)
        return Response(
            {"message": "Trace deletion accepted"},
            headers={"X-Request-ID": str(request_id)},
        )


class NativePublicTraceDetailView(NativePublicAPIView):
    external_view_class = PublicTraceDetailView

    def get(self, request, trace_id):
        external = self.external_response(request, trace_id=trace_id)
        if external is not None:
            return external
        return Response(self.service(request).traces(request.query_params, trace_id))


class NativePublicObservationListView(NativePublicAPIView):
    external_view_class = PublicObservationListView

    def get(self, request):
        external = self.external_response(request)
        if external is not None:
            return external
        return Response(self.service(request).observations(request.query_params))


class NativePublicObservationDetailView(NativePublicAPIView):
    external_view_class = PublicObservationDetailView

    def get(self, request, observation_id):
        external = self.external_response(request, observation_id=observation_id)
        if external is not None:
            return external
        return Response(
            self.service(request).observations(request.query_params, observation_id)
        )


class NativePublicSessionListView(NativePublicAPIView):
    external_view_class = PublicSessionListView

    def get(self, request):
        external = self.external_response(request)
        if external is not None:
            return external
        return Response(self.service(request).sessions(request.query_params))


class NativePublicSessionDetailView(NativePublicAPIView):
    external_view_class = PublicSessionDetailView

    def get(self, request, session_id):
        external = self.external_response(request, session_id=session_id)
        if external is not None:
            return external
        return Response(
            self.service(request).sessions(request.query_params, session_id)
        )


class NativeTraceURLView(NativePublicAPIView):
    """SDK-generated links enter the existing authenticated trace UI."""

    authentication_classes = [LocalSessionAuthentication]
    permission_classes = [AllowAny]
    throttle_classes = []

    def get(self, request, project_id, trace_id):
        if not request.user or not request.user.is_authenticated:
            return HttpResponseRedirect(
                "/login?" + urlencode({"redirect": request.get_full_path()})
            )
        agent = (
            Agent.objects.select_related("space")
            .filter(
                uuid=project_id,
                status__in=(1, 2),
                gmt_deleted__isnull=True,
                space__status=1,
                space__gmt_deleted__isnull=True,
                observation_subject_binding__status=1,
                observation_subject_binding__gmt_deleted__isnull=True,
            )
            .first()
        )
        if agent is None:
            return Response({"message": "Trace project not found"}, status=404)
        space = agent.space
        member = SpaceMember.objects.filter(
            space=space, user=request.user, gmt_deleted__isnull=True
        ).exists()
        if space.creator_id != request.user.id and not member:
            return Response({"message": "Trace project not found"}, status=404)
        request.native_space, request.native_agent = space, agent
        trace = self.service(request).traces({}, trace_id)
        start = timestamp_ns(trace["timestamp"])
        end = max(
            (
                timestamp_ns(item.get("endTime")) or timestamp_ns(item["startTime"])
                for item in trace["observations"]
            ),
            default=start,
        )
        return HttpResponseRedirect(
            "/trace?"
            + urlencode(
                {
                    "spaceId": space.uuid,
                    "agent": agent.agent_product,
                    "agent_uuid": agent.uuid,
                    "traceId": trace_id,
                    "trace_from": iso_timestamp(start - 1000000000),
                    "trace_to": iso_timestamp(end + 1000000000),
                }
            )
        )
