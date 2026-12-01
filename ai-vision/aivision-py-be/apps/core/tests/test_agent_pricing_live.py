"""Cross-repo parity test driven by SigNoz TestAgentPricingInventoryLongWindows."""
from contextlib import nullcontext
import json
import math
import statistics
import time
import os
from pathlib import Path
from unittest import skipUnless
from unittest.mock import patch
from urllib.request import urlopen

from django.test import TestCase, override_settings

from apps.core.services import model_pricing as pricing
from apps.core.tests import test_model_pricing as fixtures
from apps.core.tests.helpers import create_test_agent
from apps.core.trace_query.pricing_inventory import CONTRACT, MIXED_CONTRACT
from apps.core.trace_query.signoz.provider import _SigNozClient
from apps.core.trace_query.signoz.read_model import PATH, projection_context
from apps.core.trace_query.signoz.read_model_projection import _publish_chunk, _snapshot_chunk, build_projection
from apps.core.trace_query.types import TraceQueryServiceError


@skipUnless(os.environ.get('PRICING_TEST_ORACLE'), 'run through the SigNoz isolated SQL integration test')
@override_settings(AIVISION_QUERY_MODE='auto')
class AgentPricingLiveTests(TestCase):
    def test_long_window_parity(self):
        fixtures.PricingApiTests.setUp(self)
        self.space.uuid = os.environ['PRICING_TEST_SPACE']
        self.space.save(update_fields=['uuid'])
        create_test_agent(space=self.space, uuid='agent', agent_product='langfuse', name='Pricing fixture')
        self.base = f'/api/v1/spaces/{self.space.uuid}/model-pricing'
        pricing.store_catalog(fixtures.catalog())
        for model, rate in (('free', '0'), ('partial', '1.25')):
            pricing.create_rule(space=self.space, user=self.users[0], data={
                'model': model, 'provider': 'openai', 'kind': 'manual',
                'effectiveFrom': '2026-01-01T00:00:00Z', 'rates': {'input': rate, 'output': rate},
            })
        cfg = {'endpoint': os.environ['PRICING_TEST_SIGNOZ'], 'agent_product_filter': 'Codex'}
        self.enterContext(patch('apps.core.services.model_pricing.resolve_signoz_runtime_config', return_value=cfg))
        self.enterContext(patch('apps.core.trace_query.signoz.provider.resolve_signoz_runtime_config', return_value=cfg))
        raw = {d: json.loads((Path(os.environ['PRICING_TEST_ORACLE']) / f'{d}d.json').read_text()) for d in (1, 7)}

        def inventory(days):
            response = self.client.get(self.base + '/inventory', {
                **{key: raw[days]['meta'][key] for key in ('from', 'to')}, 'agent_uuid': 'agent',
            })
            self.assertEqual(response.status_code, 200, response.data)
            return response.data['data']

        def baseline(path, *, params, **kwargs):
            if path.endswith('/metrics-window'):
                return {'supported': False, 'reason': 'use original raw snapshot'}
            payload = next(p for p in raw.values() if p['meta']['from'] == params['from'])
            return {**payload, 'meta': {**payload['meta'], 'projection_context': params['projection_context']}}

        with patch.object(_SigNozClient, 'get', side_effect=baseline):
            expected = {d: inventory(d) for d in raw}
        for d, calls in ((1, 209), (7, 221)):
            totals = expected[d]['costCoverage']
            self.assertEqual(totals['billableCalls'], calls)
            self.assertGreater(totals['subscriptionCalls'], 0)
            self.assertGreater(totals['unknownCalls'], 0)
            self.assertGreater(totals['reportedCalls'], 0)
            self.assertFalse(totals['additive'])
            self.assertIsNone(totals['knownSubtotal'])
            by_model = {row['model']: row for row in expected[d]['models']}
            reported = by_model['reported']['costCoverage']
            self.assertEqual(reported['reportedCalls'], {1: 34, 7: 36}[d])
            self.assertEqual(reported['knownSubtotal'], {1: '0.41973', 7: '0.44442'}[d])
            self.assertEqual(by_model['free']['costCoverage']['knownSubtotal'], '0')
            for model in ('parent', 'child'):
                self.assertEqual(by_model[model]['calls'], 1)
                self.assertFalse(by_model[model]['costCoverage']['additive'])
                self.assertIsNone(by_model[model]['costCoverage']['knownSubtotal'])
        transport = _SigNozClient(cfg)
        prices = pricing.get_space_model_prices(self.space)
        samples = int(os.environ.get('AIVISION_PRICING_BENCH_SAMPLES') or '0')
        for d in (() if samples else (1, 7)):
            with self.assertRaises(TraceQueryServiceError) as failure:
                transport.get(PATH + '/metrics-window', params={
                    **{key: raw[d]['meta'][key] for key in ('from', 'to', 'space_id', 'agent_product', 'agent_uuid')},
                    'projection_context': projection_context(prices), 'raw': 'false',
                })
            self.assertEqual(failure.exception.code, 3036)
        original_get = _SigNozClient.get
        receipts = []

        def actual_get(client, path, **kwargs):
            data = original_get(client, path, **kwargs)
            receipts.append(data)
            return data

        def compare(stage):
            with patch.object(_SigNozClient, 'get', actual_get):
                for d in (1, 7):
                    with self.subTest(stage=stage, days=d):
                        receipts.clear()
                        self.assertEqual(inventory(d), expected[d])
                        self.assertEqual(len(receipts), 1)
                        if stage == 'aggregate':
                            self.assertEqual(receipts[0]['contract'], CONTRACT)
                        else:
                            self.assertEqual(receipts[0]['contract'], MIXED_CONTRACT)
                            self.assertGreater(len(receipts[0]['raw']), 0)
                            if stage == 'hybrid':
                                self.assertEqual(len(receipts[0]['raw']), 1)
                                self.assertEqual(receipts[0]['projected']['meta']['traceCount'], len(raw[d]['raw']) - 1)

            if samples:
                for days in (1, 7):
                    self.time_pair(stage, days, inventory, expected[days], original_get, samples)

        compare('raw')
        ids = [row['traceId'] for row in raw[7]['raw']]
        nested = next(row['traceId'] for row in raw[7]['raw'] if len(row['spans']) == 2)
        ids.remove(nested)
        def publish(batch, *, facts='current'):
            snapshots = _snapshot_chunk(transport, self.space.uuid, batch)
            documents = [build_projection(s, space_id=str(self.space.uuid), prices=prices) for s in snapshots]
            for document in documents:
                if facts == 'legacy':
                    del document['row']['_pricingInventoryV1']
                elif facts == 'declined':
                    document['row']['_pricingInventoryV1'] = None
            for receipt in _publish_chunk(transport, documents):
                self.assertTrue(receipt.get('published'), receipt)

        def needs_backfill():
            dirty = transport.get(PATH + '/dirty', params={
                'space_id': str(self.space.uuid), 'projection_context': projection_context(prices),
                'required_pricing': CONTRACT, 'limit': 500,
            })
            self.assertTrue(dirty['supported'])
            self.assertFalse(dirty['has_more'])
            return nested in {row['trace_id'] for row in dirty['data']}

        for start in range(0, len(ids), 16):
            publish(ids[start:start + 16])
        compare('hybrid')
        publish([nested], facts='legacy')
        self.assertTrue(needs_backfill())
        publish([nested], facts='declined')
        self.assertFalse(needs_backfill())
        for d in (1, 7):
            self.assertEqual(inventory(d), expected[d])
        publish([nested])
        self.assertFalse(needs_backfill())
        compare('aggregate')
        # Exercise the reverse mix too: the overlapping pair is now projected
        # while another model has calls on both sides of the merge.
        publish([ids[0]], facts='declined')
        for days in (1, 7):
            self.assertEqual(inventory(days), expected[days])
        publish([ids[0]])
        if samples and os.environ.get('AIVISION_PRICING_CONCURRENT_WRITES') != '1':
            # Publication of private pricing facts must not alter ordinary
            # Trace responses. Compare the actual uncompressed HTTP bodies.
            def ordinary(days):
                import requests
                params = {key: raw[days]['meta'][key] for key in ('from', 'to', 'space_id', 'agent_product', 'agent_uuid')}
                params.update(projection_context=projection_context(prices), raw='false')
                with requests.get(transport.endpoint + PATH + '/window', params=params, headers=transport.headers,
                                  timeout=30) as response:
                    response.raise_for_status()
                    body = response.content
                    data = response.json()
                rows = data.get('data', data)['rows']
                self.assertEqual(len(rows), {1: 208, 7: 220}[days])
                self.assertTrue(all('_pricingInventoryV1' not in row for row in rows))
                return body

            with_facts = {d: ordinary(d) for d in (1, 7)}
            all_ids = ids + [nested]
            for start in range(0, len(all_ids), 16):
                publish(all_ids[start:start + 16], facts='legacy')
            for d, with_body in with_facts.items():
                without_body = ordinary(d)
                self.assertEqual(json.loads(with_body), json.loads(without_body))
                self.assertEqual(len(with_body), len(without_body))
                print(f'ordinary-window days={d} bytes={len(with_body)}', flush=True)
            for start in range(0, len(all_ids), 16):
                publish(all_ids[start:start + 16])

    def control_calculator(self):
        # The fixed-revision benchmark overrides this with the historical calculator.
        return nullcontext()

    def time_pair(self, stage, days, inventory, expected, original_get, samples):
        """Alternate request order; every timed result still has to match the oracle."""
        def legacy_get(client, path, **kwargs):
            kwargs.pop('pricing_inventory', None)
            return original_get(client, path, **kwargs)

        def committed():
            with urlopen(os.environ['PRICING_TEST_SIGNOZ'] + '/bench/write-count', timeout=5) as response:
                return int(response.read())

        times = {'legacy': [], 'candidate': []}
        writes = committed()
        for i in range(samples + 1):
            for mode in (('legacy', 'candidate') if i % 2 == 0 else ('candidate', 'legacy')):
                control = self.control_calculator() if mode == 'legacy' else nullcontext()
                with control, patch.object(_SigNozClient, 'get', legacy_get if mode == 'legacy' else original_get):
                    start = time.perf_counter_ns()
                    result = inventory(days)
                    elapsed = (time.perf_counter_ns() - start) / 1e6
                self.assertEqual(result, expected)
                if i:
                    times[mode].append(elapsed)
        writes = committed() - writes
        if os.environ.get('AIVISION_PRICING_CONCURRENT_WRITES') == '1':
            self.assertGreater(writes, 0)
        summary = {}
        for mode, values in times.items():
            summary[mode] = (statistics.median(values), sorted(values)[math.ceil(samples * .95) - 1])
            print('pricing-benchmark', json.dumps({
                'stage': stage, 'days': days, 'mode': mode, 'pairs': samples, 'commitsInPairBlock': writes,
                'medianMs': round(summary[mode][0], 3), 'p95Ms': round(summary[mode][1], 3),
            }), flush=True)
        if os.environ.get('AIVISION_PRICING_CHECK_LATENCY') == '1':
            for candidate, baseline in zip(summary['candidate'], summary['legacy'], strict=True):
                self.assertLessEqual(candidate, baseline, (stage, days, summary))
