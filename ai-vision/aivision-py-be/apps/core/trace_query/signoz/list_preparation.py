"""Summary-only foreground reads over exact, background-prepared queries."""
from __future__ import annotations

import json
import math
import struct
import time
import uuid
from contextlib import closing
from dataclasses import replace
from types import SimpleNamespace

from apps.core.services.model_pricing import get_space_model_prices
from ..content import CONTENT_PARAMS, CONTENT_TYPES, FILE_TYPES, native_trace_content_types, parse_content_filter
from ..native_query import (FIELDS, NativeTraceWindow, _decode, normalized_agent_params,
                            requests_input_evidence, validate_params, TOTAL_TOKEN_FIELDS)
from ..semantics.observations import observation_source, timestamp_ns
from ..semantics.primary_agent_io import has_competing_primary_agents
from ..types import TraceListQuery, TraceQueryServiceError
from .partial_summary import CAPACITY_REASONS, partial_candidate, validate_partial
from .read_model import MODEL_FIELD, PATH, fold_scene_equality, projection_context, _validate_summary, valid_preview
from .snapshot_window import matches_agent_scope

CONTRACT = 'native-trace-list-prepared-v1'
MAX_PREPARATION_RANGE_MS = 31 * 24 * 60 * 60 * 1000
ROW_BYTES = 64 * 1024
SORT_KEY_BYTES = 2048
# Rank, two string terminators and a Trace ID of up to 32 hex digits.
# Each UTF-8 byte takes two bytes in the order-preserving encoding.
SORT_PREFIX_BYTES = (SORT_KEY_BYTES - 3) // 2 - 32
CONTENT_BATCH_SIZE = 8
CONTENT_FIELDS = {'attributes.gen_ai.input.messages', 'attributes.gen_ai.output.messages',
                  'attributes.gen_ai.tool.call.arguments', 'attributes.gen_ai.tool.call.result'}
SUMMARY_FIELDS = [field for field in FIELDS if field not in CONTENT_FIELDS | {'inputEvidence'}]
PREPARED_FIELDS = frozenset(SUMMARY_FIELDS) | {
    'rootObservationId', 'rootSelectionReason', 'missingParentIds', 'resource.attributes.aivision.space.id',
    'root_status', 'root_end_time_unix_nano', 'root_error_marked'}
_WORKER_ID = uuid.uuid4().hex


def storage_json_size(value):
    """Compact UTF-8 with the HTML and line-separator escapes used by encoding/json."""
    encoded = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':'))
    return (len(encoded.encode()) + 5 * sum(encoded.count(c) for c in '<>&')
            + 3 * sum(encoded.count(c) for c in '\u2028\u2029'))


def ordinary_list(params):
    return not (params.get('purpose') in {'session_members', 'diagnosis_input'}
                or params.get('entry_only') or requests_input_evidence(params))


def summary_params(params):
    params = normalized_agent_params(params)
    validate_params(params)
    fields = _decode(params.get('fields'))
    if isinstance(fields, str):
        fields = [field.strip() for field in fields.split(',')]
    if fields is None:
        fields = list(SUMMARY_FIELDS)
    if (not isinstance(fields, list) or not fields
            or any(not isinstance(field, str) for field in fields)):
        raise TraceQueryServiceError('fields must be a non-empty array', 3027)
    if CONTENT_FIELDS.intersection(fields):
        raise TraceQueryServiceError('Trace lists return summaries; request full IO through Trace detail or IO endpoints', 3027)
    if any(field not in SUMMARY_FIELDS for field in fields):
        raise TraceQueryServiceError('Trace lists select standard summary fields; request other attributes through Trace detail', 3027)
    try:
        if any(isinstance(params.get(key), (bool, float)) for key in ('page', 'limit')):
            raise ValueError()
        page, limit = int(params.get('page', 1)), int(params.get('limit', 50))
        if page < 1 or not 1 <= limit <= 200:
            raise ValueError()
    except (ValueError, TypeError):
        raise TraceQueryServiceError('page must be positive and limit between 1 and 200', 3027)
    params = {**params, 'fields': fields, 'page': page, 'limit': limit}
    # The summary API has a stable typed schema. Dynamic attribute types are
    # inferred across a whole raw window and cannot be safely inferred per Trace.
    validator = NativeTraceWindow([], project_id='')
    try:
        validator.list(params)
    except TraceQueryServiceError as exc:
        if exc.code == 3027 and exc.message.startswith('Unknown trace field:'):
            raise TraceQueryServiceError(
                'Trace summaries support typed standard fields; use explicit raw queries for other attribute predicates or ordering',
                3027) from exc
        raise
    return params


def _normalized_params(params):
    params = summary_params(params)
    filters = _decode(params.get('filters') or [])
    if isinstance(filters, dict):
        filters = [filters] if 'field' in filters else [
            {'field': field, 'op': '=', 'value': value} for field, value in filters.items()]
    aliases = {'eq': '=', 'neq': '!=', 'IN': 'in', 'NOT_IN': 'not_in', 'like': 'LIKE',
               'is_null': 'IS_NULL', 'is_not_null': 'IS_NOT_NULL'}
    params['filters'] = [{'field': item['field'],
        'op': aliases.get(item.get('op', item.get('operator', '=')), item.get('op', item.get('operator', '='))),
        'value': item.get('value')} for item in fold_scene_equality(params, filters)]
    order = params.pop('order_by', params.get('orderBy', 'start_time_unix_nano.desc'))
    order = params.get('orderBy', order)
    descending = order.startswith('-') or order.endswith('.desc')
    params['orderBy'] = order.removeprefix('-').removesuffix('.desc').removesuffix('.asc') + ('.desc' if descending else '.asc')
    params['searchType'] = params.get('searchType', params.pop('search_type', 'traceId'))
    for key in ('keyword', 'input_keyword'):
        if params.get(key):
            params[key] = str(params[key]).lower()
        else:
            params.pop(key, None)
    if 'tag' in params and 'tags' not in params:
        params['tags'] = params['tag']
    params.pop('tag', None)
    if 'tags' in params:
        tags = _decode(params['tags'])
        params['tags'] = [tags] if isinstance(tags, str) else tags
    return params


def invalid(message):
    raise TraceQueryServiceError('Invalid prepared Trace list: ' + message, 3035)


def _state(payload, body):
    if not isinstance(payload, dict):
        invalid('invalid envelope')
    # Defaults are frozen once for this request. Callers can resume this exact
    # query even when their original request omitted one or both boundaries.
    retry = {key: body[key] for key in ('from', 'to')}
    identifier = payload.get('query_id')
    if isinstance(identifier, str) and len(identifier) == 64:
        retry['query_id'] = identifier
    if payload.get('supported') is False:
        reason = payload.get('reason')
        if not isinstance(reason, str) or not reason:
            invalid('missing decline reason')
        if reason == 'preparation_not_found':
            raise TraceQueryServiceError('Trace summaries are being prepared', 3039, reason=reason, details=retry)
        raise TraceQueryServiceError('Trace summaries could not be prepared', 3040, reason=reason)
    expected_scope = {key: value for key, value in body.items() if key != 'query_spec'}
    if (payload.get('supported') is not True or payload.get('contract') != CONTRACT
            or payload.get('scope') != expected_scope or payload.get('query_spec') != body['query_spec']
            or not isinstance(payload.get('query_id'), str) or len(payload['query_id']) != 64):
        invalid('query or authorized scope differs')
    state = payload.get('state')
    if state == 'preparing':
        if payload.get('failureCode') == 3037:
            raise TraceQueryServiceError('Trace summary preparation is busy; retry shortly', 3037,
                                         reason='preparation_busy', details=retry)
        raise TraceQueryServiceError('Trace summaries are being prepared', 3039, reason='preparing', details=retry)
    if state == 'failed':
        reason = payload.get('reason')
        if not isinstance(reason, str) or not reason:
            invalid('missing failure reason')
        raise TraceQueryServiceError('Trace summaries could not be prepared', 3040, reason=reason)
    if state != 'ready':
        invalid('unknown preparation state')


def query_prepared_list(provider, query):
    params = _normalized_params(query.query_params)
    frozen = replace(query, query_params=params)
    client, config = provider._context(frozen)
    physical = provider._params(replace(frozen, query_params={
        key: value for key, value in params.items() if key != 'username'}), config, agent_filter=False)
    if physical['to'] - physical['from'] > MAX_PREPARATION_RANGE_MS:
        raise TraceQueryServiceError(
            'This Trace search requires preparation. Narrow the time range to 31 days or less.',
            3041, reason='preparation_range_limit')
    body = {key: physical.get(key, '') for key in ('space_id', 'user', 'agent_product', 'from', 'to')}
    body.update(agent_uuid=query.agent_uuid or '',
                projection_context=projection_context(get_space_model_prices(query.space)))
    body['query_spec'] = {key: value for key, value in params.items() if key not in {
        'page', 'limit', 'from', 'to', 'fromTimestamp', 'toTimestamp', 'agent_uuid', 'agent_product',
        'source_system', 'sourceSystem'}}
    # Workers persist the same validated summary for every column selection.
    # A facet witness and a list page can therefore share one preparation slot.
    body['query_spec']['fields'] = SUMMARY_FIELDS
    if parse_content_filter(params).active:
        from .performance_capabilities import performance_capabilities
        if performance_capabilities(client).get('prepared_content_sources') is not True:
            raise TraceQueryServiceError('Content search requires a compatible storage service',
                                         3040, reason='capability_unavailable')
        # A server-only permission participates in the query ID and work lease.
        # Public parameters have already passed the strict native allowlist.
        body['query_spec']['_allow_sensitive_media'] = query.allow_sensitive_media
    if storage_json_size(body['query_spec']) > 64 * 1024:
        raise TraceQueryServiceError('Trace query specification exceeds preparation capacity', 3036)
    try:
        # Request the page as part of the ready response. Older stores ignore
        # the headers and return the original envelope followed by a page GET.
        prepared = client.post(PATH + '/list-prepare', payload=body, headers={
            'X-AIVision-Partial-Summaries': '1',
            'X-AIVision-Prepared-Page': str(params['page']),
            'X-AIVision-Prepared-Limit': str(params['limit']),
        })
        _state(prepared, body)
        if 'data' in prepared:
            return validate_prepared_page(prepared, query, params, body)
        page = client.get(PATH + '/list-page', params={'space_id': body['space_id'],
            'query_id': prepared['query_id'], 'page': params['page'], 'limit': params['limit']})
    except TraceQueryServiceError as exc:
        if exc.code == 3019:
            raise TraceQueryServiceError('Trace summary preparation requires a compatible storage service',
                                         3040, reason='capability_unavailable') from exc
        raise
    _state(page, body)
    if page['query_id'] != prepared['query_id']:
        invalid('query identity changed')
    return validate_prepared_page(page, query, params, body)


def _content_sources(row, content, allow_media):
    sources = row.get('_matchedContentSources')
    if not isinstance(sources, list) or not 1 <= len(sources) <= len(CONTENT_TYPES):
        invalid('missing or excessive content sources')
    topics = []
    for source in sources:
        if not isinstance(source, dict):
            invalid('invalid content source')
        topic = source.get('topic')
        if not isinstance(topic, str) or topic not in CONTENT_TYPES:
            invalid('unknown content topic')
        fields = {'topic', 'spanId', 'spanStartNs', 'sourceRevision'}
        if topic in FILE_TYPES:
            fields.add('direction')
            direction = source.get('direction')
            if not allow_media or direction not in ('input', 'output') or content.direction not in ('any', direction):
                invalid('content direction or visibility differs')
        span = source.get('spanId')
        if (set(source) != fields or not isinstance(span, str) or not 1 <= len(span) <= 16
                or any(c not in '0123456789abcdef' for c in span)):
            invalid('invalid source span')
        for key in ('spanStartNs', 'sourceRevision'):
            value = source[key]
            if (not isinstance(value, str) or not value.isascii() or not value.isdigit()
                    or len(value) > 20 or int(value) >= 2**64 or key == 'sourceRevision' and not int(value)):
                invalid('invalid content source timestamp or revision')
        topics.append(topic)
    if content.matching_types(set(topics)) != topics:
        invalid('content topics differ from predicate')
    return topics, sources


def validate_prepared_page(payload, query, params, body):
    meta, rows, facets = payload.get('meta'), payload.get('data'), payload.get('facets')
    if (not isinstance(meta, dict) or meta.get('complete') is not True
            or meta.get('singleSnapshot') is not True or meta.get('queryContract') != CONTRACT
            or meta.get('query_id') != payload['query_id'] or meta.get('query_spec') != body['query_spec']):
        invalid('missing complete query proof')
    for key, value in body.items():
        if key != 'query_spec' and meta.get(key, '') != value:
            invalid('page scope differs')
    for key in ('page', 'limit', 'totalItems', 'totalPages', 'windowTotalItems'):
        if type(meta.get(key)) is not int or meta[key] < 0:
            invalid('invalid count')
    total, page, limit = meta['totalItems'], params['page'], params['limit']
    if (meta['page'] != page or meta['limit'] != limit or meta['totalPages'] != math.ceil(total / limit)
            or meta['windowTotalItems'] < total or not isinstance(rows, list)
            or len(rows) != max(0, min(limit, total - (page - 1) * limit))):
        invalid('incomplete page')
    partial, unknown = meta.get('partialItems', 0), meta.get('incompleteItems', 0)
    if (type(partial) is not int or type(unknown) is not int
            or not 0 <= unknown <= partial <= meta['windowTotalItems']
            or total + unknown > meta['windowTotalItems']):
        invalid('invalid partial counts')
    visible_partial = 0
    ids = set()
    for row in rows:
        if not isinstance(row, dict) or storage_json_size(row) > ROW_BYTES:
            invalid('summary exceeds row bound')
        identifier = row.get('trace_id')
        if not isinstance(identifier, str) or not identifier or identifier in ids:
            invalid('duplicate or missing Trace')
        ids.add(identifier)
        if (query.agent_uuid and row.get('resource.attributes.aivision.agent.id') != query.agent_uuid
                or row.get('resource.attributes.aivision.space.id') != str(query.space.uuid)
                or type(row.get('sourceRevision')) is not int or row['sourceRevision'] < 1
                or CONTENT_FIELDS.intersection(row)):
            invalid('invalid scoped summary or preview')
        if 'summaryPartial' in row or 'summaryReason' in row:
            validate_partial(row, body, params)
            visible_partial += 1
            continue
        _validate_summary(row, include_content=False)
        if (not valid_preview(row.get('ioPreview'), row.get('rootObservationId'))
                or type(row.get('span_count')) is not int or row['span_count'] < 1
                or type(row.get('status_code')) is not int or row['status_code'] not in (0, 1, 2)):
            invalid('invalid summary count or status')
    if visible_partial > partial - unknown or len(rows) - visible_partial > meta['windowTotalItems'] - partial:
        invalid('partial count differs from page')
    if not isinstance(facets, dict) or set(facets) != {'env', 'scene', 'username', 'tags'}:
        invalid('missing facets')
    unavailable = meta.get('unavailableFacets', [])
    if (not isinstance(unavailable, list) or len(unavailable) > len(facets)
            or any(not isinstance(k, str) or facets.get(k) != [] for k in unavailable)
            or len(set(unavailable)) != len(unavailable)):
        invalid('invalid unavailable facets')
    for values in facets.values():
        if not isinstance(values, list):
            invalid('invalid facets')
        seen = set()
        for item in values:
            if (not isinstance(item, dict) or not isinstance(item.get('value'), str)
                    or item['value'] in seen or type(item.get('count')) is not int
                    or not 0 < item['count'] <= total):
                invalid('invalid facet count')
            seen.add(item['value'])
    # Predicates and ordering were evaluated on complete canonical source by
    # the worker. Replaying them on display previews would change semantics.
    output = []
    for row in rows:
        public = {field: row.get(field) for field in params['fields'] if field != 'ioPreview'}
        if row.get('summaryPartial'):
            public.update(summaryPartial=True, summaryReason=row['summaryReason'])
        else:
            public['ioPreview'] = row['ioPreview']
        output.append(public)
    meta = {**meta, 'queryMode': 'prepared_summary', 'complete': not unknown, 'ioPreviewComplete': not partial,
            'environmentFacetsComplete': not partial and 'env' not in unavailable,
            'userIdentityFacetsComplete': not partial and 'username' not in unavailable,
            'agent_product': query.agent_product, 'agent_uuid': query.agent_uuid,
            'filters': query.get_param('filters', []), 'timeBoundary': 'fromInclusiveToExclusive'}
    # The storage query spec is proof for this adapter, not public filter state.
    meta.pop('query_spec', None)
    content = parse_content_filter(params)
    if content.active and rows:
        sources = {}
        for row, public in zip(rows, output, strict=True):
            topics, matches = _content_sources(row, content, query.allow_sensitive_media)
            public['matchedContentTypes'] = topics
            sources[row['trace_id']] = matches
        meta['matchedContentSources'] = sources
    return {'data': output, 'meta': meta, 'facets': facets}


def encode_sort_key(window, index, params, *, bounded=False):
    """Encode tuple order for binary SQL, retaining the ID tie-break on long values."""
    order = params.get('orderBy', params.get('order_by', 'start_time_unix_nano.desc'))
    if not isinstance(order, str):
        raise TraceQueryServiceError('orderBy must be a string', 3027)
    descending = order.startswith('-') or order.endswith('.desc')
    field = order.removeprefix('-').removesuffix('.desc').removesuffix('.asc')
    kind = window._field(field)
    if kind == 'json':
        raise TraceQueryServiceError('Cannot sort a JSON field', 3027)
    row = window.rows[index]
    value = window._value(field, row.get(field))
    missing = value is None
    rank = missing != (descending and field in TOTAL_TOKEN_FIELDS)
    def invert(data):
        return bytes(byte ^ 255 for byte in data)
    def string(value, *, prefix=False):
        # Slice before encoding. A source string can be much larger than a key.
        limit = SORT_PREFIX_BYTES if prefix else SORT_KEY_BYTES // 2
        data = value[:limit + 1].encode('utf-8')
        # The continuation marker sorts a long value after its exact prefix.
        # It cannot collide with a terminator (0) or an embedded byte (1).
        end = b'\x02' if len(data) > limit else b'\0'
        return b''.join(bytes((1, byte)) for byte in data[:limit]) + end
    encoded = b''
    if not missing:
        if kind in {'integer', 'nanoseconds'}:
            digits = str(abs(value)).encode('ascii')
            encoded = len(digits).to_bytes(4, 'big') + digits
            encoded = b'\0' + invert(encoded) if value < 0 else b'\1' + encoded
        elif kind == 'number':
            # Python compares negative and positive zero equal.
            bits = int.from_bytes(struct.pack('>d', value if value else 0.0), 'big')
            bits = bits ^ ((1 << 64) - 1) if bits >> 63 else bits ^ (1 << 63)
            encoded = bits.to_bytes(8, 'big')
        else:
            encoded = string(value, prefix=bounded)
    result = bytes((int(rank),)) + encoded + string(row['trace_id'])
    if len(result) > SORT_KEY_BYTES:
        raise TraceQueryServiceError('Trace sort key exceeds preparation capacity', 3036, reason='sort_key_capacity')
    return (invert(result) if descending else result).hex()


def build_prepared_row(snapshot, job, *, prices):
    """Read a complete source, select its frozen span window, then summarize."""
    from .provider import SignozTraceProvider
    if (not isinstance(snapshot, dict) or snapshot.get('supported') is not True
            or snapshot.get('contract') != 'native-trace-source-v1' or snapshot.get('complete') is not True
            or snapshot.get('scope_valid') is not True):
        raise TraceQueryServiceError('Trace preparation source is incomplete', 3035, reason='source_unavailable')
    trace_id, revision, spans = snapshot.get('trace_id'), snapshot.get('source_revision'), snapshot.get('spans')
    if (not isinstance(trace_id, str) or not trace_id or type(revision) is not int or revision < 1
            or type(snapshot.get('maintenance_generation')) is not int
            or snapshot['maintenance_generation'] != job['maintenance_generation']
            or not isinstance(spans, list) or type(snapshot.get('span_count')) is not int
            or len(spans) != snapshot['span_count'] or not spans):
        invalid('source revision, generation or count differs')
    if len(spans) > 100000:
        raise TraceQueryServiceError('Trace source exceeds preparation span capacity', 3036, reason='source_span_capacity')
    if (job.get('agent_product') and snapshot.get('source_agent_product') != job['agent_product']
            or job.get('user') and snapshot.get('source_user_id') != job['user']):
        invalid('source physical scope differs')
    ids = [span.get('span_id') for span in spans if isinstance(span, dict)]
    if (len(ids) != len(spans) or any(not isinstance(value, str) or not value for value in ids)
            or len(set(ids)) != len(ids) or any(span.get('trace_id') != trace_id for span in spans)):
        invalid('duplicate or invalid source spans')
    SignozTraceProvider._verify_scope(TraceListQuery(SimpleNamespace(uuid=job['space_id']), None, {}), spans)
    selected = []
    for span in spans:
        start = timestamp_ns(span.get('start_time_unix_nano'))
        if start is None or not 0 <= start < 2**64:
            invalid('invalid source timestamp')
        if job['from'] * 1000000 <= start < job['to'] * 1000000:
            selected.append(span)
    item = {'trace_id': trace_id, 'source_revision': revision, 'eligible': False, 'matches': False}
    if not selected:
        return item
    agents = (SignozTraceProvider._span_resource(span).get('aivision.agent.id') for span in selected)
    if not matches_agent_scope(job['agent_uuid'], agents):
        return item
    # Without a projection, a file-only miss needs no pricing, skill tags,
    # preview or sort keys. Leave hits and inspection limits to the full path
    # so ordinary predicates can still exclude a row before media inspection.
    if job.get('compact_nonmatch') is True and 'allow_sensitive_media' in job:
        content = parse_content_filter(job['query_spec'])
        if content.active and FILE_TYPES.issuperset(content.types):
            if not job['allow_sensitive_media']:
                return {**item, 'eligible': True}
            # File matching reads only recorded attributes. Stream all selected
            # Spans together because separate children can satisfy an AND.
            observations = ({'attributes': observation_source(span)[1]} for span in selected)
            try:
                topics = native_trace_content_types({'observations': observations}, content, allow_media=True)
            except TraceQueryServiceError as exc:
                if exc.reason != 'content_inspection_limit':
                    raise
            else:
                if content.matching_types(topics) is None:
                    return {**item, 'eligible': True}
    detail = {'traceId': trace_id, 'spans': selected}
    if len(selected) != len(spans) and has_competing_primary_agents(spans):
        detail['_sourcePrimaryAgentAmbiguous'] = True
    window = NativeTraceWindow([detail], project_id=job['space_id'],
                               prices=prices, include_previews=True)
    return _prepared_window_row(window, job, revision)


class _ConfirmedRowOverflow(TraceQueryServiceError):
    """Only raised after canonical filtering. Retain bounded evidence, never the source."""

    def __init__(self, sort_key, sources):
        super().__init__('Trace summary exceeds preparation row capacity', 3036, reason='summary_row_capacity')
        self.sort_key = sort_key
        self.sources = sources


def _prepared_window_row(window, job, revision, *, keyword_match=True, projected_sources=None):
    trace_id = window.rows[0]['trace_id']
    item = {'trace_id': trace_id, 'source_revision': revision}
    params = {**job['query_spec'], 'agent_uuid': job['agent_uuid']}
    content = parse_content_filter(params)
    allow_media = job['allow_sensitive_media'] if content.active else False
    predicates = params
    if projected_sources is not None:
        # Complete, direction-specific witnesses replace only content matching.
        # All other predicates and sort keys still use the canonical window.
        predicates = {key: value for key, value in params.items() if key not in CONTENT_PARAMS}
    matches = keyword_match and projected_sources != [] and bool(window._filtered(predicates, allow_media=allow_media))
    # Older storage requires a display row even for a proven miss.
    if not matches and job.get('compact_nonmatch') is True:
        return {**item, 'eligible': True, 'matches': False}
    canonical = window.rows[0]
    row = {key: value for key, value in canonical.items() if key in PREPARED_FIELDS}
    scenes = sorted({str(value) for value in window.observation_values[0].get('resource.attributes.ant.agent.scene', [])
                     if value not in (None, '')})
    row.update(sourceRevision=revision, _traceTags=window.traces[0]['tags'], _sceneValues=scenes)
    _validate_summary(row, include_content=False)
    # Each window contains one Trace. Avoid searching its full IO a second time.
    item.update(eligible=True, matches=matches, row=row)
    if matches:
        if content.active:
            row['_matchedContentSources'] = (projected_sources if projected_sources is not None
                                              else window.matched_sources(0, content, allow_media=allow_media))
            _content_sources(row, content, allow_media)
        sort_key = encode_sort_key(window, 0, params, bounded=job.get('partial_summaries') is True)
        facets = {name: [value['value'] for value in values] for name, values in window.facets({}).items()}
        if any(len(values) > 1000 or any(len(v.encode()) > 1024 for v in values) for values in facets.values()):
            raise _ConfirmedRowOverflow(sort_key, row.get('_matchedContentSources'))
        item.update(facets=facets, sort_key=sort_key)
    if storage_json_size(item) > ROW_BYTES:
        if matches:
            raise _ConfirmedRowOverflow(sort_key, row.get('_matchedContentSources'))
        raise TraceQueryServiceError('Trace summary exceeds preparation row capacity', 3036, reason='summary_row_capacity')
    return item


def _projected_candidate(candidate, job):
    from .snapshot_window import metrics_need_content, needs_raw_observations
    row = candidate.get('projection')
    if row is None:
        return None
    if not isinstance(row, dict):
        invalid('invalid reusable projection')
    predicates = job['query_spec']
    content = parse_content_filter(predicates)
    sources = None
    if content.active:
        # No root-only summary (including a complete root IO) proves a
        # negative on child Spans. A legacy/mismatched proof needs the source.
        from .topic_index import select_sources
        sources = select_sources(row, content, job['allow_sensitive_media'])
        if sources is None:
            return None
        predicates = {key: value for key, value in predicates.items() if key not in CONTENT_PARAMS}
    models = None
    if needs_raw_observations(predicates):
        filters = predicates.get('filters')
        if (type(row.get('span_count')) is not int or row['span_count'] < 1
                or not isinstance(filters, list) or needs_raw_observations({
                    **predicates, 'filters': [f for f in filters if f['field'] != MODEL_FIELD]})):
            return None
        # A single observation proves every operator. For a multi-Span Trace
        # the complete set omits nulls and empty names, so only use it for
        # non-empty equality. Missing evidence must still read the source.
        display = row.get(MODEL_FIELD)
        if row['span_count'] == 1 and isinstance(display, str) and display:
            models = [display]
        else:
            from .topic_index import valid_models
            targets = [f for f in filters if f['field'] == MODEL_FIELD]
            models = row.get('_observationModelsV1')
            if (len(targets) != 1 or targets[0].get('op') != '='
                    or not isinstance(targets[0].get('value'), str) or not targets[0]['value']
                    or not valid_models(models) or len(models) > row['span_count']
                    or display not in (None, '') and display not in models):
                return None
    needs_content = metrics_need_content(job['query_spec'])
    keyword_match = True
    if needs_content:
        if candidate.get('projection_content_complete') is True:
            if (row.get('_contentComplete', True) is not True or any(key not in row for key in (
                    'attributes.gen_ai.input.messages', 'attributes.gen_ai.output.messages'))):
                return None
        else:
            # SigNoz can check both literal keywords against the complete,
            # lowercased index. A preview cannot prove a match or a miss.
            keyword_match = candidate.get('projection_keyword_match')
            if (type(keyword_match) is not bool or row.get('_contentComplete') is not True
                    or candidate.get('projection_content_complete') is not False):
                return None
            remaining = dict(job['query_spec'])
            remaining.pop('input_keyword', None)
            if remaining.get('searchType', remaining.get('search_type')) in ('input', 'output'):
                remaining.pop('keyword', None)
            if metrics_need_content(remaining):
                return None
            job = {**job, 'query_spec': remaining}
            needs_content = False
    _validate_summary(row, include_content=needs_content)
    if (row.get('trace_id') != candidate['trace_id'] or row.get('sourceRevision') != candidate['source_revision']
            or row.get('resource.attributes.aivision.space.id') != job['space_id']
            or not valid_preview(row.get('ioPreview'), row.get('rootObservationId'))
            or not isinstance(row.get('_traceTags'), list) or not isinstance(row.get('_sceneValues'), list)):
        invalid('reusable projection scope or revision differs')
    if not matches_agent_scope(job['agent_uuid'], (row.get('resource.attributes.aivision.agent.id'),)):
        return {'trace_id': candidate['trace_id'], 'source_revision': candidate['source_revision'],
                'eligible': False, 'matches': False}
    window = NativeTraceWindow.from_summary_rows([row], include_previews=True)
    if models is not None:
        window.observation_values[0][MODEL_FIELD] = models
    return _prepared_window_row(window, job, candidate['source_revision'], keyword_match=keyword_match,
                                projected_sources=sources)


def _small_content_rows(client, candidates, job, *, prices):
    """Amortize source reads while retaining only summaries between batches."""
    from ..memory_budget import positive_setting, query_memory_scope
    from .read_model_projection import _snapshot_chunk
    if len(candidates) < 2:
        return {}
    identifiers = [candidate['trace_id'] for candidate in candidates]
    try:
        # Respect a smaller deployment budget. A larger one is only available
        # for single-Trace recovery after this scope has released all sources.
        capacity = min(16 << 20, positive_setting('AIVISION_TRACE_PROJECTION_MAX_BYTES', 192 << 20))
        with query_memory_scope(max_bytes=capacity):
            sources = _snapshot_chunk(client, job['space_id'], identifiers, recover=False)
            if not sources:
                return {}
            prepared = {}
            for candidate, source in zip(candidates, sources, strict=True):
                # A per-Trace decline has no body. Recover just that Trace
                # after this small batch has released its admission slot.
                if source.get('supported') is False:
                    continue
                if (source.get('source_revision') != candidate['source_revision']
                        or source.get('maintenance_generation') != job['maintenance_generation']):
                    return {}
                prepared[source['trace_id']] = build_prepared_row(source, job, prices=prices)
            return prepared
    except TraceQueryServiceError as exc:
        if exc.code not in (3019, 3027, 3035, 3036):
            raise
    except (TypeError, KeyError, ValueError):
        pass
    # Revalidate individually so a failure or conflict is attributed to its
    # actual candidate. No rows are published from a partially validated batch.
    return {}


def _prepare_candidate(client, candidate, job, prices):
    """Release raw data and its admission slot before recovering one item."""
    from .read_model_projection import _bounded_snapshot_chunks
    confirmed_key = sources = None
    try:
        item = _projected_candidate(candidate, job)
        if item is not None:
            return item
        with closing(_bounded_snapshot_chunks(client, job['space_id'], [candidate['trace_id']])) as batches:
            _, snapshots = next(batches)
            snapshot = snapshots[0]
            if snapshot.get('trace_id', candidate['trace_id']) != candidate['trace_id']:
                invalid('snapshot belongs to another Trace')
            if snapshot.get('supported') is False:
                reason = snapshot.get('reason', 'source_unavailable')
                if reason == 'source_empty_or_too_large':
                    # Metadata still has to prove the source exists and belongs to this scope.
                    reason = 'source_span_capacity'
                code = 3036 if reason in CAPACITY_REASONS or any(
                    part in reason for part in ('limit', 'budget', 'bounds')) else 3035
                raise TraceQueryServiceError('Trace preparation source unavailable', code, reason=reason)
            if (snapshot.get('source_revision') != candidate['source_revision']
                    or snapshot.get('maintenance_generation') != job['maintenance_generation']):
                return None
            return build_prepared_row(snapshot, job, prices=prices)
    except TraceQueryServiceError as exc:
        if job.get('partial_summaries') is not True or exc.code != 3036 or exc.reason not in CAPACITY_REASONS:
            raise
        reason = exc.reason
        if isinstance(exc, _ConfirmedRowOverflow):
            confirmed_key, sources = exc.sort_key, exc.sources
    snapshots = snapshot = None
    return partial_candidate(client, candidate, job, reason, encode_sort_key,
                             confirmed_key=confirmed_key, sources=sources)


def process_prepared_list_batch(client, *, space_id, prices, limit=25, worker_id=None):
    """Claim one bounded background batch; raw sources never reach web workers."""
    if type(limit) is not int or not 1 <= limit <= 25:
        raise ValueError('Preparation limit must be between 1 and 25')
    counts = {'claimed': 0, 'published': 0, 'conflicts': 0, 'failed': 0}
    context = projection_context(prices)
    last_publish = time.monotonic()
    try:
        response = client.get(PATH + '/list-work', params={'space_id': str(space_id),
            'projection_context': context, 'worker_id': worker_id or _WORKER_ID, 'limit': limit})
    except TraceQueryServiceError as exc:
        if exc.code == 3019:
            return counts
        raise
    if isinstance(response, dict) and response.get('supported') is False:
        return counts
    if not isinstance(response, dict) or response.get('supported') is not True or response.get('contract') != CONTRACT:
        invalid('invalid work response')
    job = response.get('job')
    if job is None:
        return counts
    if (not isinstance(job, dict) or job.get('space_id') != str(space_id)
            or job.get('projection_context') != context
            or not isinstance(job.get('query_id'), str) or len(job['query_id']) != 64
            or not isinstance(job.get('lease_token'), str) or not job['lease_token']
            or type(job.get('maintenance_generation')) is not int or job['maintenance_generation'] < 1
            or not isinstance(job.get('query_spec'), dict) or not isinstance(job.get('candidates'), list)
            or not 1 <= len(job['candidates']) <= limit):
        invalid('invalid work lease or scope')
    envelope = {key: job[key] for key in ('space_id', 'query_id', 'lease_token', 'maintenance_generation')}
    counts['claimed'] = len(job['candidates'])
    seen = set()
    for candidate in job['candidates']:
        if (not isinstance(candidate, dict) or not isinstance(candidate.get('trace_id'), str)
                or not candidate['trace_id'] or candidate['trace_id'] in seen
                or type(candidate.get('source_revision')) is not int or candidate['source_revision'] < 1):
            invalid('invalid work candidate')
        seen.add(candidate['trace_id'])
    pending = []
    prefetched = {}
    for index, candidate in enumerate(job['candidates']):
        item = None
        try:
            if index == 0:
                spec = dict(job['query_spec'])
                content_active = parse_content_filter(spec).active
                if content_active:
                    allow_media = spec.pop('_allow_sensitive_media', None)
                    if type(allow_media) is not bool:
                        invalid('missing content visibility')
                    job = {**job, 'query_spec': spec, 'allow_sensitive_media': allow_media}
                summary_params(spec)
                filters = spec.get('filters')
                batch_sources = content_active or (isinstance(filters, list) and any(
                    f.get('field') == MODEL_FIELD for f in filters))
            if batch_sources and index % CONTENT_BATCH_SIZE == 0:
                missing = [item for item in job['candidates'][index:index + CONTENT_BATCH_SIZE]
                           if item.get('projection') is None]
                prefetched = _small_content_rows(client, missing, job, prices=prices)
            item = prefetched.pop(candidate['trace_id'], None)
            if item is None:
                item = _prepare_candidate(client, candidate, job, prices)
            if item is None:
                counts['conflicts'] += 1
                return counts
            pending.append(item)
        except TraceQueryServiceError as exc:
            if exc.code not in (3027, 3035, 3036, 3019):
                raise
            receipt = client.post(PATH + '/list-publish', payload={**envelope, 'rows': [],
                'failure': {'code': 3036 if exc.code == 3036 else 3035,
                            'reason': exc.reason or 'invalid_canonical_source',
                            'trace_id': candidate['trace_id'], 'source_revision': candidate['source_revision']}})
            counts[_failure_publication_outcome(receipt)] += 1
            return counts
        except (ValueError, TypeError, KeyError):
            receipt = client.post(PATH + '/list-publish', payload={**envelope, 'rows': [],
                'failure': {'code': 3035, 'reason': 'invalid_canonical_source',
                            'trace_id': candidate['trace_id'], 'source_revision': candidate['source_revision']}})
            counts[_failure_publication_outcome(receipt)] += 1
            return counts
        finally:
            item = None
        # Keep at most 25 bounded summaries. Renew the 120 s lease early when
        # large raw sources take time. Never attribute a transport error to a row.
        if index + 1 < counts['claimed'] and time.monotonic() - last_publish < 40:
            continue
        last_publish = time.monotonic()
        receipt = client.post(PATH + '/list-publish', payload={**envelope, 'rows': pending})
        if not isinstance(receipt, dict):
            invalid('invalid publication receipt')
        if receipt.get('supported') is False:
            counts['conflicts'] += 1
            return counts
        if receipt.get('supported') is not True or receipt.get('published') is not True:
            invalid('incomplete publication receipt')
        if receipt.get('state') == 'failed':
            counts['failed'] += 1
            return counts
        counts['published'] += len(pending)
        pending = []
    return counts


def _failure_publication_outcome(receipt):
    if not isinstance(receipt, dict):
        invalid('invalid failure publication receipt')
    if receipt.get('supported') is False and receipt.get('reason') in {
            'source_revision_changed', 'maintenance_generation_changed', 'preparation_lease_expired',
            'preparation_not_found'}:
        return 'conflicts'
    if receipt.get('supported') is not True or receipt.get('published') is not True:
        invalid('failure publication was not accepted')
    return 'failed'
