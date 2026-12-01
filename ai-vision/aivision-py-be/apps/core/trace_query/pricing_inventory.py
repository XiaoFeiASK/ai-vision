"""Additive model-pricing facts for a complete, individually verified Trace."""
from collections import defaultdict
from decimal import Decimal

from .semantics.usage import ambiguous_call_ids, combine_cost_coverage, cost_coverage, pricing_identity
from .types import TraceQueryServiceError

CONTRACT = 'native-agent-pricing-inventory-v1'
MIXED_CONTRACT = 'native-agent-pricing-mixed-v1'
MONEY = ('knownSubtotal', 'referenceSubtotal', 'listPriceEquivalentSubtotal')
MAPS = ('unknownReasons', 'partialCostSources', 'listPriceEquivalentSources', 'listPriceEquivalentUnknownReasons')
COUNTS = tuple(key for key, value in cost_coverage([]).items() if type(value) is int)


def project_pricing_groups(observations, *, ambiguous=None, trace_coverage=None):
    groups = defaultdict(list)
    for call in observations:
        if call['type'] not in {'GENERATION', 'EMBEDDING'}:
            continue
        cost = call['usage']['cost']
        for evidence in (cost, cost.get('listPriceEquivalent') or {}):
            for field in ('total', 'knownSubtotal'):
                if evidence.get(field) is None:
                    continue
                amount = Decimal(str(evidence[field]))
                # Exact additions in both the canonical Decimal context and the
                # integer accumulator, up to the 500,000-span snapshot bound.
                if (not amount.is_finite() or amount < 0 or amount.adjusted() > 8
                        or amount != amount.quantize(Decimal('1e-12'))):
                    return None
        groups[pricing_identity(call['provider']), pricing_identity(call['model'])].append(call)
    if ambiguous is None:
        ambiguous = ambiguous_call_ids(observations)
    rows = []
    for (provider, model), calls in groups.items():
        coverage = (trace_coverage if len(groups) == 1 and trace_coverage is not None
                    else cost_coverage(calls, _ambiguous_calls=ambiguous))
        values = {key: str(coverage[key]) for key in COUNTS if coverage[key]}
        if not coverage['additive']:
            values['overlap'] = '1'
        for key in MONEY:
            if coverage[key] is not None:
                values[key] = str(int(Decimal(coverage[key]).scaleb(12)))
        for key in MAPS:
            for reason, count in coverage.get(key, {}).items():
                values[key + '/' + reason] = str(count)
        rows.append({'provider': provider or '', 'model': model or '', 'values': values})
    return rows


def decode_pricing_inventory(payload, wire):
    def invalid():
        raise TraceQueryServiceError('Invalid complete Agent pricing inventory', 3035)

    meta, groups = payload.get('meta'), payload.get('groups')
    if (payload.get('contract') != CONTRACT or payload.get('complete') is not True or payload.get('supported') is not True
            or not isinstance(meta, dict) or not isinstance(groups, list)
            or not wire['agent_uuid'] or any(meta.get(k) != wire.get(k, '') for k in (
                'from', 'to', 'space_id', 'user', 'agent_product', 'agent_uuid', 'projection_context'))
            or any(type(meta.get(k)) is not int for k in ('from', 'to', 'traceCount', 'spanCount', 'billableCalls'))
            or not 0 <= meta['traceCount'] <= min(50000, meta['spanCount']) or not 0 <= meta['spanCount'] <= 500000
            or (meta['traceCount'] == 0) != (meta['spanCount'] == 0)
            or not 0 <= meta['billableCalls'] <= meta['spanCount'] or len(groups) > meta['billableCalls']):
        invalid()
    seen, models = set(), []
    for row in groups:
        if not isinstance(row, dict) or not isinstance(row.get('values'), dict):
            invalid()
        identity = (row.get('provider'), row.get('model'))
        if any(not isinstance(v, str) or v != (pricing_identity(v) or '') for v in identity) or identity in seen:
            invalid()
        seen.add(identity)
        coverage = cost_coverage([])
        for key, value in row['values'].items():
            if not isinstance(value, str) or len(value) > 28 or not value.isascii() or not value.isdigit():
                invalid()
            count = int(value)
            name, sep, reason = key.partition('/')
            if key in MONEY:
                coverage[key] = format(Decimal(count).scaleb(-12).normalize(), 'f')
            elif count > meta['billableCalls']:
                invalid()
            elif key in COUNTS:
                coverage[key] = count
            elif key == 'overlap':
                coverage['additive'] = count == 0
            elif sep and name in MAPS and reason:
                coverage.setdefault(name, {})[reason] = count
            else:
                invalid()
        calls = coverage['billableCalls']
        if (not calls or coverage['knownCostCalls'] + coverage['unknownCalls'] != calls
                or any(coverage[k] > calls for k in COUNTS)
                or sum(coverage['unknownReasons'].values()) != coverage['unknownCalls']
                or any(sum(coverage.get(k, {}).values()) > calls for k in MAPS)):
            invalid()
        priced = sum(coverage[k] for k in ('reportedCalls', 'manualCalls', 'aliasCalls', 'catalogCalls', 'referenceCalls'))
        if priced > coverage['knownCostCalls'] or coverage['listPriceEquivalentCalls'] > coverage['subscriptionCalls']:
            invalid()
        if coverage['additive']:
            partial = coverage.get('partialCostSources', {})
            for field, evidence in (
                ('knownSubtotal', coverage['knownCostCalls'] or partial),
                ('referenceSubtotal', coverage['referenceCalls'] or partial.get('reference')),
                ('listPriceEquivalentSubtotal', coverage['listPriceEquivalentCalls'] or coverage.get('listPriceEquivalentSources')),
            ):
                if evidence and coverage[field] is None:
                    invalid()
        else:
            coverage.update(dict.fromkeys(MONEY))
        models.append({'provider': identity[0] or None, 'model': identity[1] or None,
                       'calls': calls, 'costCoverage': coverage})
    if sum(row['calls'] for row in models) != meta['billableCalls']:
        invalid()
    models.sort(key=lambda row: (row['provider'] or '', row['model'] or ''))
    return {'models': models, 'costCoverage': combine_cost_coverage(row['costCoverage'] for row in models)}


def _invalid_mixed():
    raise TraceQueryServiceError('Invalid complete mixed Agent pricing inventory', 3035)


def _residual_observations(details, expected_spans, wire, query, provider, prices):
    from .semantics.observations import project_observation, timestamp_ns
    from .semantics.usage import indexed_model_prices

    seen = set()
    observations = []
    span_count = 0
    prices = indexed_model_prices(prices)
    for detail in details:
        if not isinstance(detail, dict):
            _invalid_mixed()
        trace_id, spans = detail.get('traceId'), detail.get('spans')
        if (not isinstance(trace_id, str) or not trace_id or trace_id in seen
                or not isinstance(spans, list) or not spans):
            _invalid_mixed()
        seen.add(trace_id)
        span_count += len(spans)
        span_ids, owners = set(), set()
        for span in spans:
            if not isinstance(span, dict):
                _invalid_mixed()
            sid = span.get('span_id')
            start = timestamp_ns(span.get('start_time_unix_nano'))
            if (not isinstance(sid, str) or not sid or sid in span_ids or span.get('trace_id') != trace_id
                    or start is None or not wire['from'] * 1000000 <= start < wire['to'] * 1000000):
                _invalid_mixed()
            span_ids.add(sid)
            owners.add(str(provider._span_resource(span).get('aivision.agent.id') or ''))
        provider._verify_scope(query, spans, verify_agent=False)
        if len(owners) != 1 or '' in owners:
            _invalid_mixed()
        if owners != {wire['agent_uuid']}:
            continue
        try:
            calls = [project_observation(span, project_id=wire['space_id'], trace_id=trace_id, prices=prices)
                     for span in spans]
            observations.extend(sorted(calls, key=lambda item: (item['startTime'], item['id'])))
        except (KeyError, TypeError, ValueError):
            _invalid_mixed()
    if span_count != expected_spans:
        _invalid_mixed()
    return observations


def read_mixed_pricing(payload, wire, query, provider, prices):
    """Reduce residual Spans without building Trace previews, lists or metrics."""
    projected = payload.get('projected')
    details = payload.get('raw')
    if (payload.get('complete') is not True or payload.get('supported') is not True
            or not isinstance(projected, dict) or not isinstance(details, list) or not details):
        _invalid_mixed()
    decode_pricing_inventory(projected, wire)
    meta = projected['meta']
    if (type(payload.get('traceCount')) is not int or type(payload.get('spanCount')) is not int
            or payload['traceCount'] != meta['traceCount'] + len(details)
            or not payload['traceCount'] <= payload['spanCount'] <= 500000 or payload['traceCount'] > 50000):
        _invalid_mixed()
    observations = _residual_observations(details, payload['spanCount'] - meta['spanCount'], wire, query, provider, prices)
    ambiguous = ambiguous_call_ids(observations)
    if meta['billableCalls']:
        # Reuse integer receipts only when the residual amounts satisfy the
        # same precision bound as the already reduced observations.
        extra = project_pricing_groups(observations, ambiguous=ambiguous)
        if extra is None:
            return None
        groups = defaultdict(dict)
        for row in [*projected['groups'], *extra]:
            totals = groups[row['provider'], row['model']]
            for key, amount in row['values'].items():
                totals[key] = str(int(totals.get(key, '0')) + int(amount))
        combined = [{'provider': key[0], 'model': key[1], 'values': values} for key, values in groups.items()]
        counts = dict(traceCount=payload['traceCount'], spanCount=payload['spanCount'],
                      billableCalls=sum(int(row['values']['billableCalls']) for row in combined))
        return decode_pricing_inventory({**projected, 'groups': combined, 'meta': {**meta, **counts}}, wire)
    groups = defaultdict(list)
    for call in observations:
        if call['type'] in {'GENERATION', 'EMBEDDING'}:
            groups[pricing_identity(call['provider']), pricing_identity(call['model'])].append(call)
    models = []
    for (provider_name, model), calls in sorted(groups.items(), key=lambda row: (row[0][0] or '', row[0][1] or '')):
        coverage = cost_coverage(calls, _ambiguous_calls=ambiguous)
        models.append({'provider': provider_name, 'model': model, 'calls': coverage['billableCalls'], 'costCoverage': coverage})
    return {'models': models, 'costCoverage': cost_coverage(observations, _ambiguous_calls=ambiguous)}
