"""Bounded, scope-checked display data when one Trace cannot be materialized."""
from decimal import Decimal

from ..content import parse_content_filter
from ..memory_budget import query_memory_scope
from ..native_query import NativeTraceWindow
from ..types import TraceQueryServiceError
from .read_model import PATH
from .snapshot_window import matches_agent_scope

CAPACITY_REASONS = frozenset({
    'source_trace_payload_limit', 'source_memory_budget', 'source_span_capacity',
    'summary_row_capacity', 'sort_key_capacity', 'content_inspection_limit',
})
AGENT = 'resource.attributes.aivision.agent.id'
SPACE = 'resource.attributes.aivision.space.id'
START = 'start_time_unix_nano'
END = 'end_time_unix_nano'
# Root name/status are display hints. SDK overrides and explicit root selection
# cannot be established without the body, even for a single physical root.
KNOWN = frozenset({'trace_id', AGENT, START, END, 'duration_ms', 'span_count'})
DISPLAY = KNOWN | {SPACE, 'name', 'status_code', 'summaryPartial', 'summaryReason', 'sourceRevision'}


def _invalid():
    raise TraceQueryServiceError('Invalid scoped Trace metadata', 3035, reason='invalid_trace_metadata')


def _text(value, limit):
    return isinstance(value, str) and bool(value.strip()) and len(value.encode()) <= limit


def _duration(row, scope):
    for key in (START, END):
        value = row.get(key)
        if (not isinstance(value, str) or not 1 <= len(value) <= 20 or not value.isascii()
                or not value.isdigit() or int(value) >= 2**64):
            _invalid()
    start, end = int(row[START]), int(row[END])
    if not scope['from'] * 1000000 <= start < scope['to'] * 1000000:
        _invalid()
    return float(Decimal(end - start) / Decimal(1000000000)) * 1000 if end >= start else None


def _match(row, params):
    """Return a proven match, proven exclusion, or unknown. All filters are ANDed."""
    known = KNOWN if row.get('duration_ms') is not None else KNOWN - {END, 'duration_ms'}
    filters = params.get('filters') or []
    safe = {key: params[key] for key in ('trace_id', 'traceId') if key in params}
    safe['filters'] = [f for f in filters if f['field'] in known]
    if params.get('searchType', params.get('search_type', 'traceId')) == 'traceId':
        safe['keyword'] = params.get('keyword')
    window = NativeTraceWindow.from_summary_rows([{**row, '_traceTags': [], '_sceneValues': []}])
    if not window._filtered(safe):
        return window, False
    if (len(filters) != len(safe['filters']) or params.get('keyword') and 'keyword' not in safe
            or any(params.get(k) for k in ('input_keyword', 'session_id', 'sessionId', 'env',
                                          'scene', 'username', 'tag', 'tags'))
            or parse_content_filter(params).active):
        return window, None
    return window, True


def validate_partial(row, scope, params):
    allowed = DISPLAY
    confirmed = '_confirmedMatchRevision' in row
    if confirmed:
        # Only a display overflow may retain the worker's canonical predicate
        # result. The prepared page also binds the query, scope and revision.
        if (row.get('summaryReason') != 'summary_row_capacity'
                or type(row['_confirmedMatchRevision']) is not int
                or row['_confirmedMatchRevision'] != row.get('sourceRevision')):
            _invalid()
        allowed = allowed | {'_confirmedMatchRevision'}
        if parse_content_filter(params).active:
            # The page adapter validates the locators against topics and permissions.
            allowed = allowed | {'_matchedContentSources'}
    if (row.keys() - allowed or row.get('summaryPartial') is not True
            or not isinstance(row.get('summaryReason'), str) or row['summaryReason'] not in CAPACITY_REASONS
            or not _text(row.get(AGENT), 255) or row.get(SPACE) != scope['space_id']
            or type(row.get('span_count')) is not int or row['span_count'] < 1
            or 'name' in row and not _text(row['name'], 512)
            or 'status_code' in row and (type(row['status_code']) is not int or row['status_code'] not in (0, 1, 2))
            or 'duration_ms' not in row or isinstance(row['duration_ms'], bool)
            or row['duration_ms'] != _duration(row, scope)):
        _invalid()
    _, match = _match(row, params)
    if match is False or match is None and not confirmed:
        _invalid()


def partial_candidate(client, candidate, job, reason, encode_sort_key, *, confirmed_key=None, sources=None):
    request = {'space_id': job['space_id'], 'trace_id': candidate['trace_id'], 'from': job['from'], 'to': job['to']}
    with query_memory_scope():
        proof = client.get(PATH + '/list-metadata', params=request)
    if (not isinstance(proof, dict) or proof.get('supported') is not True
            or proof.get('contract') != 'native-trace-list-metadata-v1' or proof.get('scope_valid') is not True
            or any(proof.get(k) != v for k, v in request.items())
            or any(type(proof.get(k)) is not int or proof[k] < 1 for k in ('source_revision', 'maintenance_generation'))
            or type(proof.get('span_count')) is not int or proof['span_count'] < 0):
        _invalid()
    if (proof['source_revision'] != candidate['source_revision']
            or proof['maintenance_generation'] != job['maintenance_generation']):
        return None
    for key, physical in [('user', 'source_user_id'), ('agent_product', 'source_agent_product')]:
        if not _text(proof.get(physical), 255) or job.get(key) and proof[physical] != job[key]:
            _invalid()
    item = {'trace_id': candidate['trace_id'], 'source_revision': candidate['source_revision'],
            'eligible': False, 'matches': False}
    if not proof['span_count']:
        return item
    agent = proof.get('agent_uuid')
    if not _text(agent, 255):
        _invalid()
    if not matches_agent_scope(job['agent_uuid'], [agent]):
        return item
    row = {'trace_id': candidate['trace_id'], SPACE: job['space_id'], AGENT: agent,
           'summaryPartial': True, 'summaryReason': reason, 'duration_ms': _duration(proof, job),
           START: proof[START], END: proof[END], 'span_count': proof['span_count']}
    if _text(proof.get('name'), 512):
        row['name'] = proof['name']
    if type(proof.get('status_code')) is int and proof['status_code'] in (0, 1, 2):
        row['status_code'] = proof['status_code']
    params = job['query_spec']
    window, match = _match(row, params)
    if confirmed_key is not None:
        if match is False:
            _invalid()
        row['_confirmedMatchRevision'] = candidate['source_revision']
        if sources is not None:
            row['_matchedContentSources'] = sources
        match = True
    item.update(eligible=True, summary_state='unknown' if match is None else 'partial')
    if match:
        item.update(matches=True, row=row, sort_key=confirmed_key or encode_sort_key(window, 0, params))
    return item
