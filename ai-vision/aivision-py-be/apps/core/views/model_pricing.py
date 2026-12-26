"""Space-authorized pricing; catalog refresh affects shared public metadata only."""
import logging

from django.db import transaction
from django.utils import timezone
from requests import ConnectionError, RequestException, Timeout
from rest_framework.views import APIView
from urllib3.exceptions import ReadTimeoutError

from apps.core.models import ModelPricingRule, Space
from apps.core.permissions.constants import MODEL_PRICING_READ, MODEL_PRICING_MANAGE
from apps.core.permissions.space import require_space_permission
from apps.core.services import model_pricing as pricing
from apps.core.trace_query.types import TraceQueryServiceError
from .common import success_response, error_response

logger = logging.getLogger(__name__)


def _context(request, space_id, permission=MODEL_PRICING_READ):
    return require_space_permission(user=request.user, space_id=space_id, permission=permission)


class ModelPricingView(APIView):
    def get(self, request, space_id):
        ctx = _context(request, space_id)
        rules = ModelPricingRule.objects.filter(space=ctx.space, gmt_deleted__isnull=True).order_by('-gmt_create')
        return success_response({'catalog': pricing.catalog_status(), 'rules': [pricing.serialize_rule(rule) for rule in rules],
                                 'canManage': MODEL_PRICING_MANAGE in ctx.permissions})


class ModelPricingCatalogView(APIView):
    def get(self, request, space_id):
        _context(request, space_id)
        candidates = pricing.search_catalog(provider=request.query_params.get('provider', '')[:128],
            model=request.query_params.get('model', '')[:256], q=request.query_params.get('q', '')[:256],
            reference=request.query_params.get('reference') == 'true')
        return success_response({'catalog': pricing.catalog_status(), 'candidates': candidates, 'warnings': list(pricing.WARNINGS)})


class ModelPricingSyncView(APIView):
    def post(self, request, space_id):
        _context(request, space_id, MODEL_PRICING_MANAGE)
        options = request.data
        if not isinstance(options, dict) or set(options) - {'source', 'revision'}:
            return error_response('Unsupported catalog sync options')
        source, revision = options.get('source', 'auto'), options.get('revision')
        try:
            pricing.validate_sync_options(source, revision)
        except pricing.PricingValidationError as exc:
            return error_response(exc.public_message)
        try:
            pricing.sync_catalog(source=source, revision=revision)
        except pricing.PricingError:
            return error_response(
                'The models.dev pricing catalog could not be refreshed. Try again later.',
                status=502,
                data={'catalog': pricing.catalog_status()},
            )
        return success_response({'catalog': pricing.catalog_status()})


class ModelPricingRuleCreateView(APIView):
    def post(self, request, space_id):
        ctx = _context(request, space_id, MODEL_PRICING_MANAGE)
        try:
            rule = pricing.create_rule(space=ctx.space, user=request.user, data=request.data)
        except pricing.PricingRuleConflict as exc:
            return error_response(exc.public_message, data={'error_key': 'PRICING_RULE_CONFLICT'})
        except pricing.PricingValidationError as exc:
            return error_response(exc.public_message)
        except pricing.PricingError as exc:
            logger.warning("Could not save pricing rule (%s)", type(exc).__name__)
            return error_response("Could not save the pricing rule. Try again later.")
        return success_response(pricing.serialize_rule(rule))


class ModelPricingRuleDetailView(APIView):
    @transaction.atomic
    def delete(self, request, space_id, rule_id):
        ctx = _context(request, space_id, MODEL_PRICING_MANAGE)
        Space.objects.select_for_update().get(pk=ctx.space.pk)
        ctx = require_space_permission(user=request.user, space_id=space_id, permission=MODEL_PRICING_MANAGE, lock=True)
        rule = ModelPricingRule.objects.filter(space=ctx.space, uuid=rule_id, gmt_deleted__isnull=True).first()
        if rule is None:
            return error_response('Pricing rule not found', status=404)
        rule.gmt_deleted = timezone.now()
        rule.save(update_fields=['gmt_deleted'])
        return success_response({'uuid': rule.uuid, 'deleted': True})


class ModelPricingInventoryView(APIView):
    def get(self, request, space_id):
        ctx = _context(request, space_id)
        try:
            data = pricing.native_inventory(space=ctx.space, user=request.user, params=request.query_params)
        except pricing.InventoryScopeNotFound:
            return error_response("Agent not found in this Space", status=404)
        except pricing.PricingValidationError as exc:
            return error_response(exc.public_message)
        except pricing.PricingError as exc:
            logger.warning("Could not query pricing inventory (%s)", type(exc).__name__)
            return error_response("Could not query the pricing inventory. Try again later.")
        except TraceQueryServiceError as exc:
            if exc.code == 3036:
                return error_response(
                    'Pricing inventory exceeds the query budget. Narrow the time range.',
                    code=exc.code, status=413,
                )
            if exc.code == 3037:
                response = error_response('Pricing inventory is busy. Retry shortly.', code=exc.code, status=429)
                retry_after = exc.public_retry_after()
                if retry_after is not None:
                    response['Retry-After'] = retry_after
                return response
            return error_response(exc.message, code=exc.code, status=422)
        except RequestException as exc:
            # Requests wraps streamed body read timeouts as connection errors.
            if isinstance(exc, Timeout) or (
                isinstance(exc, ConnectionError) and exc.args and isinstance(exc.args[0], ReadTimeoutError)
            ):
                return error_response('Native pricing inventory query timed out; retry shortly', code=3035, status=504)
            # Do not expose upstream URLs, credentials or database error bodies.
            return error_response('Native pricing inventory query failed; retry shortly', code=3035, status=502)
        return success_response(data)
