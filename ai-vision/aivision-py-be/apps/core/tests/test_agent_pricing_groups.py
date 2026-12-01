from copy import deepcopy

from django.test import SimpleTestCase

from apps.core.trace_query.pricing_inventory import CONTRACT, decode_pricing_inventory, project_pricing_groups
from apps.core.trace_query.semantics.usage import cost_coverage
from apps.core.trace_query.types import TraceQueryServiceError


class AgentPricingGroupsTests(SimpleTestCase):
    wire = dict(space_id='s', user='', agent_product='p', agent_uuid='a', projection_context='prices',
                **{'from': 10, 'to': 20})

    def call(self, index, model, **cost):
        return {'id': str(index), 'traceId': 'trace', 'parentObservationId': None, 'type': 'GENERATION',
                'model': model, 'provider': 'provider', 'usage': {'cost': {'currency': 'USD', **cost}}}

    def receipt(self, calls):
        return {'supported': True, 'complete': True, 'contract': CONTRACT,
                'meta': {**self.wire, 'traceCount': 1, 'spanCount': len(calls), 'billableCalls': len(calls)},
                'groups': project_pricing_groups(calls)}

    def test_additive_totals_and_price_sources_match_canonical_coverage(self):
        calls = [self.call(1, 'free', total='0', pricingSource='manual'),
                 self.call(2, 'alias', total='0.000000000001', pricingSource='alias'),
                 self.call(3, 'reference', total='0.123', pricingSource='reference'),
                 self.call(4, 'partial', total=None, knownSubtotal='0.234', reason='price_bucket_missing', pricingSource='catalog'),
                 self.call(5, 'plan', total=None, billingMode='subscription', estimateListPrice=True,
                           listPriceEquivalent={'total': None, 'knownSubtotal': '1.3', 'pricingSource': 'manual', 'reason': 'price_bucket_missing'}),
                 self.call(6, 'plan', total=None, billingMode='subscription', estimateListPrice=True,
                           listPriceEquivalent={'total': '1.2', 'pricingSource': 'catalog'}),
                 self.call(7, None, total=None, reason='model_unknown')]
        result = decode_pricing_inventory(self.receipt(calls), self.wire)
        self.assertEqual(result['costCoverage'], cost_coverage(calls))
        for row in result['models']:
            self.assertEqual(row['costCoverage'], cost_coverage([c for c in calls if c['model'] == row['model']]))
        for exact in ('0.0000000000005', '1000000000'):
            self.assertIsNone(project_pricing_groups([self.call(1, 'precise', total=exact)]))

    def test_rejects_wrong_scope_missing_groups_and_inconsistent_billing(self):
        receipt = self.receipt([self.call(1, 'paid', total='1')])
        for field, wrong in (('agent_uuid', 'other'), ('user', 'other'), ('to', 21), ('projection_context', 'old')):
            with self.subTest(field=field), self.assertRaises(TraceQueryServiceError):
                decode_pricing_inventory({**receipt, 'meta': {**receipt['meta'], field: wrong}}, self.wire)
        for key, value in (('groups', []), ('complete', False)):
            with self.assertRaises(TraceQueryServiceError):
                decode_pricing_inventory({**receipt, key: value}, self.wire)
        for field, value in (('unknownCalls', '1'), ('knownSubtotal', '-1'), ('reportedCalls', '100')):
            broken = deepcopy(receipt)
            broken['groups'][0]['values'][field] = value
            with self.assertRaises(TraceQueryServiceError):
                decode_pricing_inventory(broken, self.wire)
        del receipt['groups'][0]['values']['knownSubtotal']
        with self.assertRaises(TraceQueryServiceError):
            decode_pricing_inventory(receipt, self.wire)
