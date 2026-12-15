"""Foreground summary-only reads and exact background query preparation."""
from copy import deepcopy
from datetime import datetime, timezone
import json
from types import SimpleNamespace
from unittest.mock import Mock, patch

from django.test import SimpleTestCase, override_settings
from requests import HTTPError, Response

from apps.core.tests.test_native_query import trace
from apps.core.trace_query.signoz.provider import SignozTraceProvider
from apps.core.trace_query.types import TraceListQuery, TraceQueryServiceError
from apps.core.trace_query.native_query import NativeTraceWindow
from apps.core.trace_query.signoz import list_preparation
from apps.core.trace_query.signoz.read_model import projection_context, CONTRACT as READ_CONTRACT


@override_settings(AIVISION_QUERY_MODE='auto')
class PreparedListTests(SimpleTestCase):
    def setUp(self):
        self.provider = SignozTraceProvider()
        self.space = SimpleNamespace(uuid='space', type=2)
        self.query = TraceListQuery(self.space, None, {'agent_uuid': 'agent-a',
            'agent_product': 'public-product', 'from': 1790980000000, 'to': 1790990000000,
            'fields': ['trace_id', 'usage'], 'page': 1, 'limit': 20})
        self.client = Mock()
        self.client.get.return_value = {'supported': False, 'reason': 'coverage_incomplete'}
        def prepare(path, *, payload, headers=None):
            self.assertTrue(path.endswith('/list-prepare'))
            return {'supported': True, 'contract': 'native-trace-list-prepared-v1',
                'query_id': 'a' * 64, 'state': 'preparing', 'retryAfterMs': 2000,
                'scope': {key: value for key, value in payload.items() if key != 'query_spec'},
                'query_spec': payload['query_spec'], 'progress': {'prepared': 0, 'total': 40}}
        self.client.post.side_effect = prepare
        patcher = patch.object(self.provider, '_context', return_value=(self.client,
            {'agent_product_filter': 'stored-product'}))
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_unready_ordinary_list_returns_preparing_without_raw_reads(self):
        with (patch.object(self.provider, '_query_traces_legacy', side_effect=AssertionError('raw read')),
                self.assertRaises(TraceQueryServiceError) as error):
            self.provider.query_traces(self.query)
        self.assertEqual(error.exception.code, 3039)
        request = self.client.post.call_args.kwargs['payload']
        self.assertEqual(request['agent_product'], 'stored-product')
        self.assertNotIn('page', request['query_spec'])
        self.assertNotIn('limit', request['query_spec'])

    def test_preparation_range_is_inclusive_and_rejected_before_registration(self):
        from apps.core.views.trace_handlers import handle_query_error
        params = {**self.query.query_params, 'keyword': 'needle', 'searchType': 'input'}
        params['from'] = params['to'] - 31 * 86400000
        with self.assertRaises(TraceQueryServiceError) as pending:
            self.provider.query_traces(TraceListQuery(self.space, None, params))
        self.assertEqual(pending.exception.code, 3039)
        self.client.post.reset_mock()
        params['from'] -= 1
        for keyword in ('needle', ''):
            with self.subTest(keyword=keyword), self.assertRaises(TraceQueryServiceError) as rejected:
                self.provider.query_traces(TraceListQuery(self.space, None, {**params, 'keyword': keyword}))
            response = handle_query_error(rejected.exception, 'query traces')
            self.assertEqual((response.status_code, response.data['code']), (400, 3041))
            self.assertEqual(response.data['data']['reason'], 'preparation_range_limit')
            self.assertIn('31 days', response.data['message'])
            self.assertNotIn('Retry-After', response)
        self.client.post.assert_not_called()

    def test_other_storage_bad_requests_are_not_range_errors(self):
        from apps.core.views.trace_handlers import handle_query_error
        bad_request = Response()
        bad_request.status_code = 400
        self.client.post.side_effect = HTTPError(response=bad_request)
        with self.assertRaises(HTTPError) as error:
            self.provider.query_traces(self.query)
        response = handle_query_error(error.exception, 'query traces')
        self.assertEqual((response.status_code, response.data['code']), (400, 3012))

    def test_same_job_for_facet_witness_and_different_column_sets(self):
        bodies = []
        for fields in [['trace_id'], ['name', 'usage'], ['trace_id', 'ioPreview']]:
            query = TraceListQuery(self.space, None, {**self.query.query_params, 'fields': fields,
                'filters': [{'field': 'resource.attributes.ant.agent.scene', 'value': 'child'}]})
            with self.assertRaises(TraceQueryServiceError) as caught:
                self.provider.query_traces(query)
            self.assertEqual(caught.exception.code, 3039)
            bodies.append(self.client.post.call_args.kwargs['payload'])
        self.assertEqual(bodies, [bodies[0]] * 3)
        self.assertEqual(bodies[0]['query_spec']['scene'], 'child')
        self.assertEqual(bodies[0]['query_spec']['filters'], [])

    def test_escaped_query_capacity_is_checked_before_registration(self):
        query = TraceListQuery(self.space, None, {**self.query.query_params, 'searchType': 'input',
            'keyword': '<&>' * 4000})
        with self.assertRaises(TraceQueryServiceError) as caught:
            self.provider.query_traces(query)
        self.assertEqual(caught.exception.code, 3036)
        self.client.post.assert_not_called()

    def test_old_server_returns_terminal_state_without_raw_reads(self):
        self.client.get.side_effect = TraceQueryServiceError('not found', 3019)
        self.client.post.side_effect = TraceQueryServiceError('not found', 3019)
        with (patch.object(self.provider, '_query_traces_legacy', side_effect=AssertionError('raw read')),
                self.assertRaises(TraceQueryServiceError) as error):
            self.provider.query_traces(self.query)
        self.assertEqual(error.exception.code, 3040)

    def test_preparing_and_terminal_have_distinct_http_states(self):
        from apps.core.views.trace_handlers import handle_query_error
        response = handle_query_error(TraceQueryServiceError('preparing', 3039), 'query traces')
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response['Retry-After'], '2')
        failed = handle_query_error(TraceQueryServiceError('failed', 3040), 'query traces')
        self.assertEqual(failed.status_code, 409)

    def ready_storage(self, mutate=None, *, inline=False):
        detail = trace(1)
        detail['spans'][0]['resource_attributes'] = {'aivision.space.id': 'space', 'aivision.agent.id': 'agent-a'}
        window = NativeTraceWindow([detail], project_id='space', prices=[], include_previews=True)
        row = {**window.rows[0], '_traceTags': [], '_sceneValues': [], 'sourceRevision': 3}
        for key in list_preparation.CONTENT_FIELDS:
            row.pop(key, None)
        envelope = {}
        def prepare(path, *, payload, headers=None):
            envelope.update(supported=True, contract=list_preparation.CONTRACT, query_id='a' * 64, state='ready',
                scope={key: value for key, value in payload.items() if key != 'query_spec'}, query_spec=payload['query_spec'])
            if inline:
                self.assertEqual(headers, {'X-AIVision-Prepared-Page': '1', 'X-AIVision-Prepared-Limit': '20'})
                return get('/list-page', params={'page': 1, 'limit': 20})
            return deepcopy(envelope)
        def get(path, *, params):
            if not path.endswith('/list-page'):
                return {'supported': False, 'reason': 'coverage_incomplete'}
            result = {**deepcopy(envelope), 'data': [deepcopy(row)], 'facets': window.facets({}),
                'meta': {**envelope['scope'], 'query_spec': envelope['query_spec'], 'query_id': envelope['query_id'],
                    'complete': True, 'singleSnapshot': True, 'queryContract': list_preparation.CONTRACT,
                    'environmentSemantics': 'root-span-resource-v1', 'userIdentitySemantics': 'trace-sdk-user-id-v1',
                    'page': params['page'], 'limit': params['limit'], 'totalItems': 1, 'windowTotalItems': 40, 'totalPages': 1}}
            if mutate:
                mutate(result)
            return result
        self.client.post.side_effect = prepare
        self.client.get.side_effect = get

    def test_ready_page_can_arrive_on_prepare_with_the_same_scope_validation(self):
        self.ready_storage(inline=True)
        result = self.provider.query_traces(self.query)
        self.assertEqual(result['data'][0]['trace_id'], 'trace-0001')
        self.assertEqual(result['meta']['totalItems'], 1)
        self.ready_storage(lambda p: p['data'][0].update({'resource.attributes.aivision.space.id': 'other'}),
                           inline=True)
        with self.assertRaises(TraceQueryServiceError) as caught:
            self.provider.query_traces(self.query)
        self.assertEqual(caught.exception.code, 3035)
        self.assertFalse(any(call.args[0].endswith('/list-page') for call in self.client.get.call_args_list))

    def test_content_visibility_binds_pages_and_facet_witness_without_exposing_sources_in_facets(self):
        self.client._native_performance_capabilities = {'prepared_content_sources': True}
        mcp = {'topic': 'mcp', 'spanId': 'ca', 'spanStartNs': '1790980000000000123', 'sourceRevision': '41'}
        pdf = {**mcp, 'topic': 'pdf', 'spanId': 'be', 'direction': 'output'}
        params = {**self.query.query_params, 'content_types': 'pdf,mcp', 'content_mode': 'any',
                  'content_direction': 'output', 'fields': ['name']}
        for allowed, sources in [(False, [mcp]), (True, [pdf, mcp])]:
            query = TraceListQuery(self.space, None, params, allow_sensitive_media=allowed)
            self.ready_storage(lambda p: p['data'][0].update(_matchedContentSources=sources))
            with patch.object(self.provider, '_query_traces_legacy', side_effect=AssertionError('raw read')):
                page = self.provider.query_traces(query)
                facets = self.provider.list_facets(query)
            bodies = [call.kwargs['payload'] for call in self.client.post.call_args_list[-2:]]
            self.assertEqual(bodies[0], bodies[1])
            self.assertIs(bodies[0]['query_spec']['_allow_sensitive_media'], allowed)
            self.assertNotIn('trace_id', page['data'][0])
            self.assertEqual(page['data'][0]['matchedContentTypes'], [item['topic'] for item in sources])
            self.assertEqual(page['meta']['matchedContentSources'], {'trace-0001': sources})
            self.assertNotIn('matchedContentSources', facets['meta'])
            self.assertNotIn('_allow_sensitive_media', json.dumps(page))
            self.assertEqual(facets['data'], page['facets'])

    def test_old_storage_and_client_supplied_permissions_cannot_enqueue_content_work(self):
        params = {**self.query.query_params, 'content_types': 'pdf'}
        for extra, code in [({}, 3040), ({'_allow_sensitive_media': True}, 3027)]:
            with self.assertRaises(TraceQueryServiceError) as error:
                self.provider.query_traces(TraceListQuery(self.space, None, {**params, **extra}))
            self.assertEqual(error.exception.code, code)
        self.client.post.assert_not_called()

    def test_invalid_or_hidden_content_source_is_not_complete(self):
        self.client._native_performance_capabilities = {'prepared_content_sources': True}
        mcp = {'topic': 'mcp', 'spanId': 'ab', 'spanStartNs': '1790980000000000000', 'sourceRevision': '41'}
        pdf = {**mcp, 'topic': 'pdf', 'direction': 'input'}
        query = TraceListQuery(self.space, None, {**self.query.query_params, 'content_types': 'pdf,mcp',
                               'content_mode': 'any'}, allow_sensitive_media=False)
        for sources in ([], [mcp, mcp], [pdf], [{**mcp, 'body': 'secret'}], [{**mcp, 'sourceRevision': 12}],
                        [{**mcp, 'topic': 'skill'}], [{**mcp, 'spanId': '*'}]):
            self.ready_storage(lambda p: p['data'][0].update(_matchedContentSources=sources))
            with self.assertRaises(TraceQueryServiceError) as error:
                self.provider.query_traces(query)
            self.assertEqual(error.exception.code, 3035)

    def test_ready_page_projects_only_summary_and_preview(self):
        self.ready_storage()
        result = self.provider.query_traces(self.query)
        self.assertEqual(result['meta']['queryMode'], 'prepared_summary')
        self.assertEqual(result['meta']['totalItems'], 1)
        self.assertEqual(set(result['data'][0]), {'trace_id', 'usage', 'ioPreview'})
        self.assertEqual(result['data'][0]['usage']['total'], 12)

    def test_prepared_facets_preserve_complete_canonical_contract(self):
        self.ready_storage()
        with patch.object(self.provider, '_window', side_effect=AssertionError('raw read')):
            result = self.provider.list_facets(self.query)
        self.assertIs(result['meta']['environmentFacetsComplete'], True)
        self.assertEqual(result['meta']['environmentSemantics'], 'root-span-resource-v1')
        self.assertIs(result['meta']['userIdentityFacetsComplete'], True)
        self.assertEqual(result['meta']['userIdentitySemantics'], 'trace-sdk-user-id-v1')
        self.assertEqual(result['meta']['totalItems'], 40)
        self.assertEqual(result['meta']['queryMode'], 'prepared_summary')
        self.assertEqual(result['data'], {
            'env': [{'value': 'default', 'count': 1}], 'scene': [], 'username': [], 'tags': [],
        })

    def test_prepared_full_content_match_is_not_replayed_against_preview(self):
        self.ready_storage()
        query = TraceListQuery(self.space, None, {**self.query.query_params,
            'searchType': 'input', 'keyword': 'needle after truncated preview'})
        result = self.provider.query_traces(query)
        self.assertEqual(result['meta']['totalItems'], 1)
        self.assertEqual(result['data'][0]['trace_id'], 'trace-0001')

    def test_malformed_or_cross_scope_prepared_success_is_never_complete(self):
        mutations = [lambda p: p['meta'].update(complete=False), lambda p: p['meta'].update(windowTotalItems=0),
            lambda p: p['meta'].update(query_spec={}), lambda p: p.update(query_id='b' * 64),
            lambda p: p['data'][0].update({'resource.attributes.aivision.agent.id': 'another'}),
            lambda p: p['data'][0].update(sourceRevision=True), lambda p: p['data'].clear(),
            lambda p: p['data'][0].update({'attributes.gen_ai.input.messages': 'full IO leaked'}),
            lambda p: p['data'][0]['ioPreview'].update(input='x' * 1025)]
        for mutation in mutations:
            with self.subTest(mutation=mutation):
                self.ready_storage(mutation)
                with self.assertRaises(TraceQueryServiceError) as error:
                    self.provider.query_traces(self.query)
                self.assertEqual(error.exception.code, 3035)

    def test_full_io_list_fields_are_rejected_before_storage(self):
        query = TraceListQuery(self.space, None, {**self.query.query_params,
            'fields': ['trace_id', 'attributes.gen_ai.input.messages']})
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.query_traces(query)
        self.assertEqual(error.exception.code, 3027)
        self.client.get.assert_not_called()
        self.client.post.assert_not_called()

    def test_dynamic_projection_filter_and_sort_are_rejected_before_preparing(self):
        query = TraceListQuery(self.space, None, {**self.query.query_params, 'fields': ['attributes.custom']})
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.query_traces(query)
        self.assertEqual(error.exception.code, 3027)
        query = TraceListQuery(self.space, None, {**self.query.query_params,
            'filters': [{'field': 'attributes.custom', 'op': '=', 'value': 'x'}]})
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.query_traces(query)
        self.assertEqual(error.exception.code, 3027)
        query = TraceListQuery(self.space, None, {**self.query.query_params, 'orderBy': 'attributes.custom.desc'})
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.query_traces(query)
        self.assertEqual(error.exception.code, 3027)
        self.client.post.assert_not_called()

    def test_preparation_admission_busy_keeps_busy_contract(self):
        original = self.client.post.side_effect
        def busy(path, *, payload, headers=None):
            return {**original(path, payload=payload), 'failureCode': 3037, 'reason': 'preparation_busy'}
        self.client.post.side_effect = busy
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.query_traces(self.query)
        self.assertEqual(error.exception.code, 3037)

    def test_evicted_prepared_page_restarts_preparation_without_empty_success(self):
        self.ready_storage()
        original = self.client.get.side_effect
        def evicted(path, *, params):
            if path.endswith('/list-page'):
                return {'supported': False, 'reason': 'preparation_not_found'}
            return original(path, params=params)
        self.client.get.side_effect = evicted
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.query_traces(self.query)
        self.assertEqual(error.exception.code, 3039)

    def test_optional_agent_cli_query_prepares_and_accepts_authorized_space_rows(self):
        params = {key: value for key, value in self.query.query_params.items() if key != 'agent_uuid'}
        query = TraceListQuery(self.space, None, params)
        self.ready_storage()
        result = self.provider.query_traces(query)
        self.assertEqual(result['data'][0]['trace_id'], 'trace-0001')
        self.assertEqual(self.client.post.call_args.kwargs['payload']['agent_uuid'], '')
        self.assertEqual(result['meta']['totalItems'], 1)

    def test_unscoped_agent_query_still_rejects_foreign_space_page(self):
        params = {key: value for key, value in self.query.query_params.items() if key != 'agent_uuid'}
        self.ready_storage(lambda p: p['data'][0].update({'resource.attributes.aivision.space.id': 'other'}))
        with self.assertRaises(TraceQueryServiceError) as error:
            self.provider.query_traces(TraceListQuery(self.space, None, params))
        self.assertEqual(error.exception.code, 3035)

    def test_implicit_window_pending_response_supplies_stable_retry_boundaries(self):
        from apps.core.views.trace_handlers import handle_query_error
        params = {key: value for key, value in self.query.query_params.items() if key not in {'from', 'to'}}
        with patch('apps.core.trace_query.signoz.provider.datetime') as clock:
            clock.now.side_effect = [datetime(2026, 12, 11, tzinfo=timezone.utc),
                                     datetime(2026, 12, 11, 0, 1, tzinfo=timezone.utc)]
            with self.assertRaises(TraceQueryServiceError) as error:
                self.provider.query_traces(TraceListQuery(self.space, None, params))
            response = handle_query_error(error.exception, 'query traces')
            self.assertEqual(response.status_code, 503)
            self.assertEqual(response.data['data']['from'], 1796860800000)
            self.assertEqual(response.data['data']['to'], 1796947200000)
            first_body = deepcopy(self.client.post.call_args.kwargs['payload'])
            retry = {**params, **{key: response.data['data'][key] for key in ('from', 'to')}}
            with self.assertRaises(TraceQueryServiceError):
                self.provider.query_traces(TraceListQuery(self.space, None, retry))
            self.assertEqual(self.client.post.call_args.kwargs['payload'], first_body)
            self.assertEqual(clock.now.call_count, 1)


class PreparedWorkerTests(SimpleTestCase):
    def setUp(self):
        self.detail = trace(1)
        self.detail['spans'][0]['resource_attributes'] = {'aivision.space.id': 'space', 'aivision.agent.id': 'agent-a'}
        self.snapshot = {'supported': True, 'contract': 'native-trace-source-v1', 'complete': True,
            'trace_id': self.detail['traceId'], 'source_revision': 3, 'maintenance_generation': 7,
            'span_count': 1, 'spans': self.detail['spans'], 'scope_valid': True,
            'source_user_id': 'collector', 'source_agent_product': 'stored-product'}
        self.job = {'space_id': 'space', 'user': '', 'agent_product': 'stored-product', 'agent_uuid': 'agent-a',
            'from': 1790980000000, 'to': 1790990000000, 'projection_context': '',
            'query_spec': {'fields': ['trace_id', 'usage'], 'keyword': 'needle', 'searchType': 'input'},
            'maintenance_generation': 7}

    def build(self):
        function = getattr(list_preparation, 'build_prepared_row', None)
        self.assertIsNotNone(function, 'background canonical preparation is missing')
        return function(self.snapshot, self.job, prices=[])

    def test_compact_file_miss_avoids_summary_but_honors_recorded_attribute_precedence(self):
        self.job.update(compact_nonmatch=True, allow_sensitive_media=True, query_spec={'content_types': 'pdf'})
        span = self.detail['spans'][0]
        span.update(span_id='ab', source_row_revision='7')
        key = 'langfuse.trace.output'
        file = {'files': [{'filename': 'private.pdf'}]}
        span['payload'] = json.dumps({'attributes': {key: file}})
        self.assertTrue(self.build()['matches'])
        span['attributes'][key] = 'overridden'
        with patch.object(list_preparation, 'NativeTraceWindow', side_effect=AssertionError('unexpected summary')):
            self.assertEqual(self.build(), {'trace_id': self.snapshot['trace_id'], 'source_revision': 3,
                                            'matches': False, 'eligible': True})
        span['attributes.' + key] = file
        self.assertTrue(self.build()['matches'])
        self.job['allow_sensitive_media'] = False
        self.assertFalse(self.build()['matches'])

    def test_compact_file_miss_checks_only_authorized_window_and_combines_child_hits(self):
        self.job.update(compact_nonmatch=True, allow_sensitive_media=True,
                        query_spec={'content_types': 'image,pdf', 'content_direction': 'output'})
        root = self.snapshot['spans'][0]
        root.update(span_id='aa', source_row_revision='7')
        child = deepcopy(root)
        child.update(span_id='bb', parent_span_id='aa', source_row_revision='8')
        image = {'files': [{'filename': 'pic.png'}]}
        pdf = {'files': [{'filename': 'private.pdf'}]}
        root['attributes']['langfuse.trace.output'] = image
        child['attributes']['input.value'] = pdf
        outside = deepcopy(child)
        outside.update(span_id='cc', start_time_unix_nano=str(self.job['to'] * 1000000))
        outside['attributes']['output.value'] = pdf
        self.snapshot.update(spans=[outside, child, root], span_count=3)
        with patch.object(list_preparation, 'NativeTraceWindow', side_effect=AssertionError('unexpected summary')):
            missed = self.build()
        self.assertTrue(missed['eligible'])
        self.assertFalse(missed['matches'])
        self.job['query_spec']['content_mode'] = 'any'
        self.assertEqual([v['topic'] for v in self.build()['row']['_matchedContentSources']], ['image'])
        self.job['query_spec']['content_mode'] = 'all'
        child['attributes']['output.value'] = pdf
        sources = self.build()['row']['_matchedContentSources']
        self.assertEqual([(v['topic'], v['spanId']) for v in sources], [('image', 'aa'), ('pdf', 'bb')])
        self.job['allow_sensitive_media'] = False
        self.assertFalse(self.build()['matches'])
        child['resource_attributes']['aivision.agent.id'] = 'foreign'
        with self.assertRaises(TraceQueryServiceError) as caught:
            self.build()
        self.assertEqual(caught.exception.code, 3035)

    def test_compact_file_inspection_limit_preserves_ordinary_predicate_precedence(self):
        self.job.update(compact_nonmatch=True, allow_sensitive_media=True, query_spec={'content_types': 'pdf'})
        root = self.snapshot['spans'][0]
        child = deepcopy(root)
        child.update(span_id='bb', parent_span_id=root['span_id'], source_row_revision='8')
        child['attributes']['output.value'] = {'files': [{'filename': 'private.pdf'}]}
        self.snapshot.update(span_count=2, spans=[root, child])
        with patch('apps.core.trace_query.content._MAX_MEDIA_SCAN_NODES', 1):
            with self.assertRaises(TraceQueryServiceError) as caught:
                self.build()
            self.assertEqual(caught.exception.reason, 'content_inspection_limit')
            self.job['query_spec']['filters'] = [{'field': 'status_code', 'op': '=', 'value': 2}]
            self.assertFalse(self.build()['matches'])

    def test_prepared_content_finds_child_beyond_preview_and_respects_visibility(self):
        root = self.detail['spans'][0]
        root.update(span_id='aa', source_row_revision='42')
        root['attributes'].update({'agentic.tool.type': 'mcp', 'gen_ai.input.messages': 'x' * 4096})
        child = deepcopy(root)
        child.update(span_id='bb', parent_span_id='aa', source_row_revision='43',
                     attributes={'gen_ai.output.messages': {'files': [{'filename': 'private.pdf'}]}})
        self.snapshot.update(spans=[root, child], span_count=2)
        for allowed, topics in [(True, ['pdf', 'mcp']), (False, ['mcp'])]:
            self.job['query_spec'] = {'content_types': 'pdf,mcp', 'content_direction': 'output',
                                      'content_mode': 'any', '_allow_sensitive_media': allowed}
            client = self.storage_client()
            result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
            self.assertEqual(result['published'], 1)
            row = client.post.call_args.kwargs['payload']['rows'][0]['row']
            self.assertNotIn('private.pdf', json.dumps(row))
            sources = row['_matchedContentSources']
            self.assertEqual([source['topic'] for source in sources], topics)
            if allowed:
                self.assertEqual(sources[0]['spanId'], 'bb')
                self.assertEqual(sources[0]['direction'], 'output')
                self.assertEqual(sources[0]['sourceRevision'], '43')
        for bad in [None, 1, 'true']:
            self.job['query_spec']['_allow_sensitive_media'] = bad
            client = self.storage_client()
            result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
            self.assertEqual(result['failed'], 1)
            self.assertEqual(client.post.call_args.kwargs['payload']['rows'], [])

    def test_full_content_after_two_megabytes_matches_without_io_in_summary(self):
        self.detail['spans'][0]['attributes']['gen_ai.input.messages'] = 'x' * (2 * 1024 * 1024) + 'needle'
        item = self.build()
        self.assertTrue(item['matches'])
        self.assertTrue(item['eligible'])
        self.assertLessEqual(len(item['row']['ioPreview']['input']), 1024)
        self.assertNotIn('attributes.gen_ai.input.messages', item['row'])
        self.assertLess(len(__import__('json').dumps(item)), 64 * 1024)

    def test_oversized_display_data_only_skipped_for_proven_misses_on_capable_storage(self):
        attributes = self.detail['spans'][0]['attributes']
        attributes['langfuse.trace.tags'] = json.dumps([f'{i}-' + 'x' * 100 for i in range(360)])
        attributes['gen_ai.input.messages'] = 'ordinary'
        with self.assertRaises(TraceQueryServiceError) as legacy:
            self.build()
        self.assertEqual(legacy.exception.reason, 'summary_row_capacity')
        self.job['compact_nonmatch'] = True
        self.assertEqual(self.build(), {'trace_id': self.detail['traceId'], 'source_revision': 3,
                                       'eligible': True, 'matches': False})
        attributes['gen_ai.input.messages'] = 'needle'
        with self.assertRaises(TraceQueryServiceError) as matched:
            self.build()
        self.assertEqual(matched.exception.reason, 'summary_row_capacity')

    def test_window_excludes_root_before_canonical_status_and_content(self):
        root = self.detail['spans'][0]
        root['attributes']['gen_ai.input.messages'] = 'needle outside'
        root['start_time_unix_nano'] = str((self.job['from'] - 1) * 1000000)
        child = deepcopy(root)
        child.update(span_id='child', parent_span_id=root['span_id'], start_time_unix_nano='1790989323000000000', status={'code': '2'})
        child['attributes']['gen_ai.input.messages'] = 'inside'
        root['resource_attributes'].pop('aivision.agent.id')
        self.snapshot['spans'].append(child)
        self.snapshot['span_count'] = 2
        item = self.build()
        self.assertFalse(item['matches'])
        self.assertEqual(item['row']['status_code'], 2)
        self.assertEqual(item['row']['span_count'], 1)
        self.assertEqual(item['row']['rootObservationId'], 'child')

    def test_time_filtered_window_does_not_promote_an_agent_when_a_competitor_was_excluded(self):
        trace_id = self.detail['traceId']
        base_ms = self.job['from']
        resources = {'aivision.space.id': 'space', 'aivision.agent.id': 'agent-a'}

        def item(identifier, parent, start, end, attributes):
            value = {
                'trace_id': trace_id,
                'span_id': identifier,
                'name': identifier,
                'start_time_unix_nano': str((base_ms + start) * 1_000_000),
                'end_time_unix_nano': str((base_ms + end) * 1_000_000),
                'attributes': attributes,
                'resource_attributes': resources,
            }
            if parent:
                value['parent_span_id'] = parent
            return value

        spans = [
            item('root', None, 0, 9000, {'gen_ai.operation.name': 'invoke_agent'}),
            item('agent-a', 'root', 1000, 8000, {
                'gen_ai.operation.name': 'invoke_agent',
                'gen_ai.output.messages': [
                    {'role': 'assistant', 'content': 'Answer A'}
                ],
            }),
            item('model', 'agent-a', 2000, 7000, {'gen_ai.operation.name': 'chat'}),
            item('agent-b', 'root', 5000, 8000, {
                'gen_ai.operation.name': 'invoke_agent',
                'gen_ai.output.messages': [
                    {'role': 'assistant', 'content': 'Answer B'}
                ],
            }),
        ]
        self.snapshot.update(spans=spans, span_count=len(spans))
        self.job['to'] = base_ms + 10000
        full = self.build()['row']['ioPreview']
        self.assertIsNone(full['output'])
        self.assertIsNone(full['outputSource'])

        self.job['to'] = base_ms + 4000
        short = self.build()['row']['ioPreview']
        self.assertIsNone(short['output'])
        self.assertIsNone(short['outputSource'])

        self.snapshot.update(spans=[span for span in spans if span['span_id'] != 'agent-b'])
        self.snapshot['span_count'] = 3
        control = self.build()['row']['ioPreview']
        self.assertEqual(json.loads(control['output'])['content'], 'Answer A')
        self.assertEqual(control['outputSource'], {
            'spanId': 'agent-a',
            'rule': 'primary_agent_output_final_assistant',
        })

    def test_source_scope_and_generation_fail_closed(self):
        for key, value in [('maintenance_generation', 8), ('scope_valid', False), ('source_agent_product', 'other')]:
            with self.subTest(key=key):
                snapshot = deepcopy(self.snapshot)
                self.snapshot[key] = value
                with self.assertRaises(TraceQueryServiceError):
                    self.build()
                self.snapshot = snapshot

    def test_sort_key_preserves_native_null_numeric_string_and_tie_order(self):
        encoder = getattr(list_preparation, 'encode_sort_key', None)
        self.assertIsNotNone(encoder, 'canonical sort-key encoder is missing')
        window = NativeTraceWindow([trace(i) for i in range(8)], project_id='space', prices=[])
        for field, values in [('name', ['a', 'a\x00', 'a0', '', '中', 'é', 'a', None]),
                              ('total_tokens', [0, 1, -1, 2**80, -2**80, 12, None, 1]),
                              ('duration_ms', [-1.5, -0.0, 0.0, 2.5, None, 1e99, -1e99, 2.5])]:
            for row, value in zip(window.rows, values):
                row[field] = value
            for direction in ('asc', 'desc'):
                params = {'orderBy': field + '.' + direction, 'fields': ['trace_id']}
                expected = [row['trace_id'] for row in window.list(params)['data']]
                actual = [window.rows[i]['trace_id'] for i in sorted(range(len(window.rows)),
                          key=lambda i: bytes.fromhex(encoder(window, i, params)))]
                self.assertEqual(actual, expected, (field, direction))

    def storage_client(self, *, projected=False):
        client = Mock()
        client._projection_batch_sources = False
        job = {**self.job, 'projection_context': projection_context([]), 'query_id': 'b' * 64,
               'lease_token': 'lease', 'candidates': [{'trace_id': self.detail['traceId'], 'source_revision': 3}]}
        if projected:
            window = NativeTraceWindow([self.detail], project_id='space', prices=[], include_previews=True)
            job['candidates'][0]['projection'] = {**window.rows[0], '_traceTags': window.traces[0]['tags'], '_sceneValues': [], 'sourceRevision': 3}
            job['candidates'][0]['projection_content_complete'] = True
        def get(path, *, params):
            if path.endswith('/list-work'):
                return {'supported': True, 'contract': list_preparation.CONTRACT, 'job': job}
            if path.endswith('/page'):
                if not projected:
                    return {'supported': False, 'reason': 'coverage_incomplete'}
                window = NativeTraceWindow([self.detail], project_id='space', prices=[], include_previews=True)
                row = {**window.rows[0], '_traceTags': window.traces[0]['tags'], '_sceneValues': [], 'sourceRevision': 3}
                return {'supported': True, 'data': [row], 'facets': window.facets({}), 'meta': {
                    **{key: job[key] for key in ('space_id', 'user', 'agent_product', 'agent_uuid', 'from', 'to', 'projection_context')},
                    'contract': READ_CONTRACT, 'complete': True, 'page': 1, 'limit': 1, 'totalItems': 1, 'totalPages': 1,
                    'environmentSemantics': 'root-span-resource-v1', 'userIdentitySemantics': 'trace-sdk-user-id-v1'}}
            if path.endswith('/snapshot') and not projected:
                return self.snapshot
            raise AssertionError('unexpected raw read: ' + path)
        client.get.side_effect = get
        client.post.return_value = {'supported': True, 'published': True}
        return client

    def content_batch(self, count):
        self.job['query_spec'] = {'content_types': 'mcp', '_allow_sensitive_media': False}
        client = self.storage_client()
        client._projection_batch_sources = True
        job = client.get('/list-work', params={})['job']
        job['candidates'] = [{'trace_id': str(i), 'source_revision': 3} for i in range(count)]
        requests = []

        def get(path, *, params):
            if path.endswith('/list-work'):
                return {'supported': True, 'job': job, 'contract': list_preparation.CONTRACT}
            self.assertTrue(path.endswith('/batch-snapshot'))
            ids = json.loads(params['trace_ids'])
            requests.append(ids)
            spans = [dict(self.snapshot['spans'][0], trace_id=i, span_id='ab', source_row_revision='17',
                          attributes={'agentic.tool.type': 'mcp'}) for i in ids]
            return {'supported': True, 'contract': 'native-trace-source-batch-v1', 'data': [
                dict(self.snapshot, trace_id=span['trace_id'], spans=[span]) for span in spans]}

        client.get.side_effect = get
        return client, requests

    def test_content_batch_reads_only_uncovered_sources_and_keeps_order(self):
        client, requests = self.content_batch(5)
        job = client.get('/list-work', params={})['job']
        base = self.storage_client(projected=True).get('/list-work', params={})['job']['candidates'][0]['projection']
        mcp = {'topic': 'mcp', 'spanId': 'a1', 'spanStartNs': '1790989323000000012', 'sourceRevision': '17'}
        for index in (0, 2, 3):
            job['candidates'][index]['projection'] = {
                **base, 'trace_id': str(index), '_topicsAllowMedia': False,
                '_visibleTopicsV1': [mcp] if index != 2 else [],
            }
        result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        self.assertEqual(result['published'], 5)
        self.assertEqual(requests, [['1', '4']])
        rows = client.post.call_args.kwargs['payload']['rows']
        self.assertEqual([item['matches'] for item in rows], [True, True, False, True, True])
        self.assertEqual(rows[3]['row']['_matchedContentSources'], [mcp])
        self.assertNotIn('_visibleTopicsV1', json.dumps(rows))

    def test_content_projection_needs_direction_and_matching_permission(self):
        self.job['query_spec'] = {'content_types': 'pdf', 'content_direction': 'input'}
        candidate = self.storage_client(projected=True).get('/list-work', params={})['job']['candidates'][0]
        pdf = {'topic': 'pdf', 'spanId': 'aa', 'spanStartNs': '1790989323000000012', 'sourceRevision': '17'}
        first = {**pdf, 'direction': 'output'}
        second = {**pdf, 'direction': 'input', 'spanId': 'bb'}
        job = {**self.job, 'allow_sensitive_media': True}
        self.assertIsNone(list_preparation._projected_candidate(candidate, job))
        candidate['projection'].update(_topicsAllowMedia=True, _visibleTopicsV1=[first, second])
        result = list_preparation._projected_candidate(candidate, job)
        self.assertEqual(result['row']['_matchedContentSources'], [second])
        self.assertIsNone(list_preparation._projected_candidate(candidate, {**job, 'allow_sensitive_media': False}))
        self.job['query_spec'].pop('content_direction')
        result = list_preparation._projected_candidate(candidate, job)
        self.assertEqual(result['row']['_matchedContentSources'], [first])

    def test_content_batches_bound_reads_and_preserve_order_and_tail(self):
        client, requests = self.content_batch(18)
        result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        self.assertEqual(result['published'], 18)
        self.assertEqual(list(map(len, requests)), [8, 8, 2])
        rows = client.post.call_args.kwargs['payload']['rows']
        self.assertEqual([row['trace_id'] for row in rows], [str(i) for i in range(18)])
        for item in rows:
            self.assertTrue(item['matches'])
            self.assertEqual(item['row']['_matchedContentSources'][0]['topic'], 'mcp')
            self.assertNotIn('spans', item)

    def test_model_misses_share_bounded_source_reads_without_a_projection(self):
        client, requests = self.content_batch(10)
        job = client.get('/list-work', params={})['job']
        job['query_spec'] = {'filters': [{'field': 'attributes.gen_ai.request.model',
                                          'op': '=', 'value': 'missing'}]}
        result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        self.assertEqual(result['published'], 10)
        self.assertEqual(list(map(len, requests)), [8, 2])
        rows = client.post.call_args.kwargs['payload']['rows']
        self.assertTrue(all(row['eligible'] and not row['matches'] for row in rows))

    def test_content_batch_is_released_before_independent_large_source_recovery(self):
        client, requests = self.content_batch(2)
        get = client.get.side_effect

        def oversized(path, *, params):
            result = get(path, params=params)
            if path.endswith('/batch-snapshot') and len(result['data']) > 1:
                result['data'][1] = {'supported': False, 'reason': 'source_snapshot_payload_limit', 'trace_id': '1'}
            return result

        client.get.side_effect = oversized
        with patch('apps.core.trace_query.signoz.source_pages.read_source_pages',
                   side_effect=AssertionError('large source recovery inside a small batch')):
            result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        # A declined source must not make us re-read its healthy neighbor.
        self.assertEqual(requests, [['0', '1'], ['1']])
        self.assertEqual(result['published'], 2)

    def test_content_batch_failure_names_the_cross_space_source_only(self):
        client, requests = self.content_batch(2)
        get = client.get.side_effect

        def foreign(path, *, params):
            result = get(path, params=params)
            if path.endswith('/batch-snapshot'):
                for item in result['data']:
                    if item['trace_id'] == '1':
                        item['spans'][0]['resource_attributes'] = {'aivision.space.id': 'other-space'}
            return result

        client.get.side_effect = foreign
        result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        self.assertEqual(result['failed'], 1)
        receipt = client.post.call_args.kwargs['payload']
        self.assertEqual(receipt['rows'], [])
        self.assertEqual(receipt['failure']['trace_id'], '1')
        self.assertEqual(requests, [['0', '1'], ['0'], ['1']])

    def test_content_batch_does_not_publish_mismatched_or_stale_sources(self):
        client, _ = self.content_batch(2)
        get = client.get.side_effect

        def stale(path, *, params):
            result = get(path, params=params)
            if path.endswith('/batch-snapshot'):
                for item in result['data']:
                    if item['trace_id'] == '1':
                        item['source_revision'] += 1
            return result

        client.get.side_effect = stale
        result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        self.assertEqual(result['conflicts'], 1)
        client.post.assert_not_called()

    def test_worker_publishes_exact_match_without_retaining_source_in_payload(self):
        self.detail['spans'][0]['attributes']['gen_ai.input.messages'] = 'needle'
        client = self.storage_client()
        result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        self.assertEqual(result['published'], 1)
        item = client.post.call_args.kwargs['payload']['rows'][0]
        self.assertTrue(item['matches'])
        self.assertNotIn('spans', item)
        self.assertNotIn('attributes.gen_ai.input.messages', item['row'])

    def test_clean_projection_reuse_never_reads_source(self):
        self.detail['spans'][0]['attributes']['gen_ai.input.messages'] = 'needle beyond preview'
        client = self.storage_client(projected=True)
        result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        self.assertEqual(result['published'], 1)
        self.assertTrue(client.post.call_args.kwargs['payload']['rows'][0]['matches'])

    def proof_batch(self, *matches):
        client = self.storage_client(projected=True)
        job = client.get('/list-work', params={})['job']
        original = job['candidates'][0]
        row = original['projection']
        for field in list_preparation.CONTENT_FIELDS:
            row.pop(field, None)
        job['candidates'] = [dict(original, trace_id=str(i), projection_content_complete=False,
            projection_keyword_match=matched, projection=dict(row, trace_id=str(i), _contentComplete=True))
            for i, matched in enumerate(matches)]
        return client, job

    def test_prepared_name_filters_distinguish_missing_from_empty_without_source_reads(self):
        client, job = self.proof_batch(True, True, True, True)
        for candidate, name in zip(job['candidates'], [None, '', 'a', 'b'], strict=True):
            candidate['projection']['name'] = name
        for op, value, expected in [
            ('in', [''], ['1']), ('not_in', [''], ['0', '2', '3']),
            ('in', [None, 'a'], ['0', '2']), ('not_in', [None, 'a'], ['1', '3']),
            ('LIKE', '%', ['1', '2', '3']), ('<', 'b', ['1', '2']), ('<=', 'b', ['1', '2', '3']),
            ('>', 'a', ['3']), ('>=', 'a', ['2', '3']),
        ]:
            with self.subTest(op=op, value=value):
                job['query_spec'] = {'filters': [{'field': 'name', 'op': op, 'value': value}]}
                result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
                self.assertEqual(result['published'], 4)
                rows = client.post.call_args.kwargs['payload']['rows']
                self.assertEqual([r['trace_id'] for r in rows if r['matches']], expected)

    def test_compact_projection_miss_keeps_identity_and_requires_valid_scope(self):
        client, job = self.proof_batch(False, True)
        job['compact_nonmatch'] = True
        list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        miss, match = client.post.call_args.kwargs['payload']['rows']
        self.assertEqual(miss, {'trace_id': '0', 'source_revision': 3, 'eligible': True, 'matches': False})
        self.assertIn('row', match)
        job['candidates'][0]['projection']['resource.attributes.aivision.agent.id'] = ''
        result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        self.assertEqual(result['failed'], 1)
        self.assertEqual(client.post.call_args.kwargs['payload']['failure']['code'], 3035)

    def test_full_keyword_proof_combines_with_other_predicates_in_one_publication(self):
        client, job = self.proof_batch(True, False, True)
        job['query_spec'].update(keyword='0', searchType='traceId', input_keyword='outside-preview')
        result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        self.assertEqual(result['published'], 3)
        client.post.assert_called_once()
        rows = client.post.call_args.kwargs['payload']['rows']
        self.assertEqual([item['matches'] for item in rows], [True, False, False])
        self.assertTrue(all(item['eligible'] for item in rows))
        self.assertTrue(all(not list_preparation.CONTENT_FIELDS.intersection(item['row']) for item in rows))
        self.assertTrue(all('facets' not in item and 'sort_key' not in item for item in rows[1:]))
        self.assertEqual(job['query_spec']['input_keyword'], 'outside-preview')

    def test_keyword_proof_requires_complete_content_and_cannot_replace_other_filters(self):
        client, job = self.proof_batch(True)
        candidate = job['candidates'][0]
        self.assertTrue(list_preparation._projected_candidate(candidate, job)['matches'])
        for value in (None, False, 1, 'true'):
            projection = dict(candidate['projection'], _contentComplete=value)
            self.assertIsNone(list_preparation._projected_candidate(dict(candidate, projection=projection), job))
        for value in (None, 1, 'false'):
            self.assertIsNone(list_preparation._projected_candidate(dict(candidate, projection_keyword_match=value), job))
        job['query_spec']['filters'] = [{'field': 'attributes.gen_ai.request.model', 'op': '=', 'value': 'other'}]
        self.assertFalse(list_preparation._projected_candidate(candidate, job)['matches'])
        candidate['projection']['span_count'] = 2
        for field in ('attributes.gen_ai.input.messages', 'attributes.gen_ai.request.model', 'ioPreview'):
            job['query_spec']['filters'] = [{'field': field, 'op': '=', 'value': 'body'}]
            self.assertIsNone(list_preparation._projected_candidate(candidate, job))

    def test_model_filter_without_a_model_set_requires_a_single_proven_observation(self):
        model = 'attributes.gen_ai.request.model'
        client, job = self.proof_batch(True)
        candidate = job['candidates'][0]
        job['query_spec'] = {'fields': ['trace_id'], 'filters': [{'field': model, 'op': '=', 'value': 'model-b'}]}
        row = candidate['projection']
        for value in (None, '', 1):
            row[model] = value
            self.assertIsNone(list_preparation._projected_candidate(candidate, job))
        for value in ('model-a', 'model-b'):
            row[model] = value
            self.assertEqual(list_preparation._projected_candidate(candidate, job)['matches'], value == 'model-b')
        row[model] = 'model-a'
        row['span_count'] = 2
        self.assertIsNone(list_preparation._projected_candidate(candidate, job))
        self.job['query_spec'] = job['query_spec']
        root = self.snapshot['spans'][0]
        root['attributes']['gen_ai.request.model'] = 'model-a'
        child = deepcopy(root)
        child.update(span_id='child', parent_span_id=root['span_id'])
        child['attributes']['gen_ai.request.model'] = 'model-b'
        self.snapshot.update(span_count=2, spans=[root, child])
        self.assertTrue(self.build()['matches'])

    def test_model_equality_reuses_complete_sets_only_for_proven_candidates(self):
        model = 'attributes.gen_ai.request.model'
        _, job = self.proof_batch(True)
        candidate = job['candidates'][0]
        predicate = {'field': model, 'op': '=', 'value': 'child'}
        job['query_spec'] = {'fields': ['trace_id'], 'filters': [predicate]}
        row = candidate['projection']
        row.update(span_count=2, _observationModelsV1=['root', 'child'])
        row[model] = 'root'
        result = list_preparation._projected_candidate(candidate, job)
        self.assertTrue(result['matches'])
        self.assertEqual(result['row'][model], 'root')
        self.assertNotIn('_observationModelsV1', json.dumps(result))
        for op, value in [('!=', 'child'), ('LIKE', 'chi%'), ('=', ''), ('=', 1)]:
            predicate.update(op=op, value=value)
            self.assertIsNone(list_preparation._projected_candidate(candidate, job))
        predicate.update(op='=', value='child')
        for models in (None, [], ['child'], ['root', 7], ['root', 'child', 'extra']):
            row['_observationModelsV1'] = models
            self.assertIsNone(list_preparation._projected_candidate(candidate, job))
        row[model] = None
        row['_observationModelsV1'] = []
        self.assertFalse(list_preparation._projected_candidate(candidate, job)['matches'])
        row.pop('_observationModelsV1')
        self.assertIsNone(list_preparation._projected_candidate(candidate, job))

    def test_html_expansion_counts_and_nonmatches_skip_sort_key(self):
        client, job = self.proof_batch(False)
        candidate = job['candidates'][0]
        job['query_spec']['orderBy'] = 'name.asc'
        candidate['projection']['name'] = 'x' * 3000
        self.assertFalse(list_preparation._projected_candidate(candidate, job)['matches'])
        candidate['projection_keyword_match'] = True
        job['query_spec']['orderBy'] = 'start_time_unix_nano.desc'
        candidate['projection']['name'] = '<&>' * 4000
        with self.assertRaises(TraceQueryServiceError) as error:
            list_preparation._projected_candidate(candidate, job)
        self.assertEqual(error.exception.reason, 'summary_row_capacity')

    def test_publication_uses_the_validated_utf8_bytes_for_multilingual_rows(self):
        import json
        from apps.core.trace_query.signoz.provider import _SigNozClient

        client = _SigNozClient({'endpoint': 'http://localhost'})
        _, job = self.proof_batch(True)
        candidate = job['candidates'][0]
        candidate['projection']['name'] = '中文😀' * 3400
        item = list_preparation._projected_candidate(candidate, job)
        payload = {'rows': [item]}
        self.assertGreater(len(json.dumps(item)), list_preparation.ROW_BYTES)
        with (patch('apps.core.trace_query.signoz.provider.requests.post') as send,
              patch.object(client, '_decode', return_value={'supported': True})):
            client.post(list_preparation.PATH + '/list-publish', payload=payload)
        wire = send.call_args.kwargs
        self.assertEqual(wire['headers']['Content-Type'], 'application/json')
        self.assertEqual(json.loads(wire['data']), payload)
        self.assertLess(len(wire['data']), list_preparation.ROW_BYTES)

    def test_slow_batch_publishes_early_and_transport_errors_are_not_source_failures(self):
        client, job = self.proof_batch(True, True, True)
        with patch.object(list_preparation, 'time') as clock:
            clock.monotonic.side_effect = [0, 41, 41, 45, 45]
            counts = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        self.assertEqual(counts['published'], 3)
        self.assertEqual([len(call.kwargs['payload']['rows']) for call in client.post.call_args_list], [1, 2])
        client.reset_mock()
        client.post.side_effect = TraceQueryServiceError('invalid receipt', 3035)
        with self.assertRaises(TraceQueryServiceError):
            list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        client.post.assert_called_once()

    def test_failed_batch_never_reports_an_unconfirmed_prefix(self):
        for reply, key in [({'supported': False}, 'conflicts'),
                           ({'supported': True, 'published': True, 'state': 'failed'}, 'failed')]:
            client, job = self.proof_batch(True, False)
            client.post.return_value = reply
            result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
            self.assertEqual(result[key], 1)
            self.assertEqual(result['published'], 0)
            self.assertEqual(len(client.post.call_args.kwargs['payload']['rows']), 2)
        client, job = self.proof_batch(True, False)
        job['candidates'][1]['projection']['sourceRevision'] = 10
        self.assertEqual(list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])['failed'], 1)
        client.post.assert_called_once()
        payload = client.post.call_args.kwargs['payload']
        self.assertEqual(payload['rows'], [])
        self.assertEqual(payload['failure']['trace_id'], '1')

    def test_managed_iteration_progresses_preparation_before_regular_projection(self):
        from apps.core.trace_query.signoz.managed_projection import ManagedProjector, ProjectionTarget
        client = self.storage_client()
        target = ProjectionTarget('route', 'space', client, [])
        with (patch('apps.core.trace_query.signoz.managed_projection.discover_targets', return_value=[target]),
              patch('apps.core.trace_query.signoz.managed_projection.project_batch', return_value={'afterTraceId': ''})):
            ManagedProjector().iteration()
        self.assertEqual(client.post.call_count, 1)
        self.assertTrue(client.post.call_args.kwargs['payload']['rows'][0]['eligible'])

    def test_foreign_trace_identity_in_source_is_terminal(self):
        self.snapshot['spans'][0]['trace_id'] = 'another-trace'
        with self.assertRaises(TraceQueryServiceError) as error:
            self.build()
        self.assertEqual(error.exception.code, 3035)

    def test_iso_and_nanosecond_source_timestamps_obey_half_open_window(self):
        from apps.core.trace_query.semantics.observations import timestamp_ns
        self.job['from'] = timestamp_ns('2026-12-11T00:00:00Z') // 1000000
        self.job['to'] = self.job['from'] + 1000
        self.job['query_spec'] = {'fields': ['trace_id']}
        for timestamp, eligible in [('2026-12-11T00:00:00Z', True),
                                    ('2026-12-11T00:00:00.999999999Z', True),
                                    ('2026-12-11T00:00:01Z', False),
                                    ('2026-12-10T23:59:59.999999999Z', False),
                                    (str(self.job['from'] * 1000000), True),
                                    (str(self.job['to'] * 1000000), False)]:
            with self.subTest(timestamp=timestamp):
                self.snapshot['spans'][0]['start_time_unix_nano'] = timestamp
                self.snapshot['spans'][0]['end_time_unix_nano'] = '2026-12-11T00:00:01Z'
                self.assertEqual(self.build()['eligible'], eligible)
        for timestamp in (None, '', 'invalid'):
            self.snapshot['spans'][0]['start_time_unix_nano'] = timestamp
            with self.assertRaises(TraceQueryServiceError) as error:
                self.build()
            self.assertEqual(error.exception.code, 3035)

    def test_repeated_worker_calls_share_lease_identity_and_progress(self):
        client = self.storage_client()
        for _ in range(2):
            result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
            self.assertEqual(result['published'], 1)
        worker_ids = [call.kwargs['params']['worker_id'] for call in client.get.call_args_list
                      if call.args[0].endswith('/list-work')]
        self.assertEqual(len(set(worker_ids)), 1)

    def test_source_capacity_persists_terminal_reason_without_partial_rows(self):
        client = self.storage_client()
        self.snapshot = {'supported': False, 'reason': 'source_memory_budget', 'trace_id': self.detail['traceId']}
        result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        self.assertEqual(result['failed'], 1)
        request = client.post.call_args.kwargs['payload']
        self.assertEqual(request['rows'], [])
        self.assertEqual(request['failure'], {'code': 3036, 'reason': 'source_memory_budget',
            'trace_id': self.detail['traceId'], 'source_revision': 3})

    def test_scoped_worker_must_establish_identity_before_excluding_a_trace(self):
        self.job['compact_nonmatch'] = True
        template = self.snapshot['spans'][0]
        for agents in [(), (None,), ('',), ('  ',), ('agent-b', 'agent-c'), ('agent-b', None)]:
            with self.subTest(agents=agents):
                spans = [deepcopy(template) for _ in range(len(agents) or 1)]
                for index, span in enumerate(spans):
                    span['span_id'] = str(index)
                    if agents:
                        span['resource_attributes']['aivision.agent.id'] = agents[index]
                    else:
                        span['resource_attributes'].pop('aivision.agent.id')
                self.snapshot.update(spans=spans, span_count=len(spans))
                client = self.storage_client()
                result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
                self.assertEqual((result['published'], result['failed']), (0, 1))
                payload = client.post.call_args.kwargs['payload']
                self.assertEqual(payload['rows'], [])
                self.assertEqual(payload['failure']['code'], 3035)
        template['resource_attributes']['aivision.agent.id'] = 'agent-b'
        self.snapshot.update(spans=[template], span_count=1)
        self.assertEqual(self.build(), {'trace_id': self.detail['traceId'], 'source_revision': 3,
                                       'eligible': False, 'matches': False})

    def test_worker_does_not_count_or_publish_stale_rows(self):
        client = self.storage_client()
        self.snapshot['source_revision'] += 1
        result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        self.assertEqual((result['conflicts'], result['published'], result['failed']), (1, 0, 0))
        client.post.assert_not_called()
        self.snapshot['source_revision'] -= 1
        client.post.return_value = {'supported': False, 'reason': 'source_revision_changed'}
        result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        self.assertEqual((result['conflicts'], result['published'], result['failed']), (1, 0, 0))
        client.post.assert_called_once()

    def test_unscoped_worker_keeps_mixed_agent_trace_and_standard_agent_predicate(self):
        self.job['agent_uuid'] = ''
        self.job['query_spec'] = {'fields': ['trace_id'], 'filters': [
            {'field': 'resource.attributes.aivision.agent.id', 'op': '=', 'value': 'agent-b'}]}
        child = deepcopy(self.snapshot['spans'][0])
        child.update(span_id='child', parent_span_id=self.snapshot['spans'][0]['span_id'])
        child['resource_attributes']['aivision.agent.id'] = 'agent-b'
        self.snapshot['spans'].append(child)
        self.snapshot['span_count'] = 2
        item = self.build()
        self.assertTrue(item['eligible'])
        self.assertTrue(item['matches'])
        self.assertEqual(item['row']['resource.attributes.aivision.agent.id'], 'agent-a')
        self.assertEqual(item['row']['span_count'], 2)
        self.job['agent_uuid'] = 'agent-a'
        with self.assertRaises(TraceQueryServiceError):
            self.build()

    def test_unscoped_worker_reuses_clean_agent_projection(self):
        self.job['agent_uuid'] = ''
        self.job['query_spec'] = {'fields': ['trace_id']}
        client = self.storage_client(projected=True)
        result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
        self.assertEqual(result['published'], 1)
        self.assertTrue(client.post.call_args.kwargs['payload']['rows'][0]['eligible'])

    def test_rejected_failure_publication_counts_conflict_not_persisted_failure(self):
        self.snapshot = {'supported': False, 'reason': 'source_memory_budget', 'trace_id': self.detail['traceId']}
        for reason in ('source_revision_changed', 'maintenance_generation_changed', 'preparation_lease_expired'):
            with self.subTest(reason=reason):
                client = self.storage_client()
                client.post.return_value = {'supported': False, 'reason': reason}
                result = list_preparation.process_prepared_list_batch(client, space_id='space', prices=[])
                self.assertEqual(result, {'claimed': 1, 'published': 0, 'conflicts': 1, 'failed': 0})
