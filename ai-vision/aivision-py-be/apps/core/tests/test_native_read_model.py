"""Read-model modes, contract validation and idempotent canonical projection."""
from copy import deepcopy
import hashlib
from types import SimpleNamespace
from unittest.mock import Mock, patch

from django.test import SimpleTestCase, override_settings

from apps.core.tests.test_native_query import trace
from apps.core.trace_query.native_query import NativeTraceWindow
from apps.core.trace_query.semantics.observations import project_trace
from apps.core.trace_query.signoz.provider import SignozTraceProvider
from apps.core.trace_query.signoz.read_model import CONTRACT, projection_context, query_read_model
from apps.core.trace_query.signoz.read_model_projection import ProjectionDeferred, build_projection, project_batch
from apps.core.trace_query.types import TraceListQuery, TraceQueryServiceError


class ReadModelTests(SimpleTestCase):
    def setUp(self):
        self.provider = SignozTraceProvider()
        self.space = SimpleNamespace(uuid='space', type=2)
        self.query = TraceListQuery(self.space, None, {'agent_uuid': 'agent-a', 'agent_product': 'public-product',
            'from': 1790980000000, 'to': 1790990000000, 'fields': ['trace_id', 'usage'], 'page': 1, 'limit': 20})
        self.detail = trace(1)
        self.detail['spans'][0]['resource_attributes'] = {'aivision.space.id': 'space', 'aivision.agent.id': 'agent-a'}
        window = NativeTraceWindow([self.detail], project_id='space', prices=[], include_previews=True)
        row = {**window.rows[0], '_traceTags': window.traces[0]['tags'], '_sceneValues': [], 'sourceRevision': 1}
        self.payload = {'supported': True, 'data': [row], 'facets': window.facets({}), 'meta': {
            'contract': CONTRACT, 'queryContract': CONTRACT, 'queryMode': 'read_model', 'complete': True,
            'environmentSemantics': 'root-span-resource-v1', 'userIdentitySemantics': 'trace-sdk-user-id-v1',
            'from': self.query.get_param('from'), 'to': self.query.get_param('to'), 'space_id': 'space',
            'agent_uuid': 'agent-a', 'agent_product': 'stored-product', 'user': '', 'page': 1, 'limit': 20,
            'totalItems': 1, 'totalPages': 1, 'projection_context': projection_context([])}}
        self.client = Mock()
        self.client.get.return_value = self.payload
        patcher = patch.object(self.provider, '_context', return_value=(self.client, {'agent_product_filter': 'stored-product'}))
        patcher.start()
        self.addCleanup(patcher.stop)

    def snapshot(self):
        return {'supported': True, 'contract': 'native-trace-source-v1', 'complete': True, 'trace_id': self.detail['traceId'],
                'source_revision': 3, 'maintenance_generation': 7, 'span_count': 1, 'spans': deepcopy(self.detail['spans']), 'scope_valid': True,
                'source_user_id': 'collector-subject', 'source_agent_product': 'stored-product'}

    @override_settings(AIVISION_QUERY_MODE='auto')
    def test_indexed_topics(self):
        self.client._native_performance_capabilities = {'trace_topics_v1': True}
        params = {**self.query.query_params, 'content_types': 'pdf,mcp', 'content_mode': 'any'}
        query = TraceListQuery(self.space, None, params, allow_sensitive_media=False)
        source = {'topic': 'mcp', 'spanId': 'a1', 'spanStartNs': '1790989323000000000', 'sourceRevision': '7'}
        self.payload['meta'].update(topicFilterV1='any:any:mcp', windowTotalItems=12)
        self.payload['data'][0]['_matchedContentSources'] = [source]
        result = self.provider.query_traces(query)
        self.assertEqual(self.client.get.call_args.kwargs['params']['topic_filter_v1'], 'any:any:mcp')
        self.assertEqual(result['data'][0]['matchedContentTypes'], ['mcp'])
        self.assertEqual(result['meta']['matchedContentSources'], {self.detail['traceId']: [source]})
        self.assertNotIn('topicFilterV1', result['meta'])
        self.payload['meta']['limit'] = 1
        facets = self.provider.list_facets(query)
        self.payload['meta']['limit'] = 20
        self.assertEqual(facets['meta']['totalItems'], 12)
        self.assertNotIn('matchedContentSources', facets['meta'])
        self.client.post.assert_not_called()
        self.payload['data'][0]['_matchedContentSources'] = [{**source, 'topic': 'pdf', 'direction': 'input'}]
        with self.assertRaises(TraceQueryServiceError) as caught:
            self.provider.query_traces(query)
        self.assertEqual(caught.exception.code, 3035)
        self.payload.update(data=[])
        self.payload['meta'].update(topicFilterV1='any:any:pdf', totalItems=0, totalPages=0)
        with self.assertRaises(TraceQueryServiceError) as caught:
            self.provider.query_traces(query)
        self.assertEqual(caught.exception.code, 3035)

    def test_optional_indexes_cannot_bypass_predicate_capability_or_window_limits(self):
        field = 'attributes.gen_ai.request.model'
        for features, extra in (
            ({}, {'content_types': 'mcp'}),
            ({}, {'filters': {field: 'child'}}),
            ({'trace_topics_v1': True}, {'content_types': 'pdf', 'content_mode': 'all',
                                        'to': self.query.query_params['from'] + 31 * 86400000 + 1}),
            ({'trace_models_v1': True}, {'filters': [{'field': field, 'op': '!=', 'value': 'child'}]}),
            ({'trace_models_v1': True}, {'filters': {field: ''}}),
            ({'trace_models_v1': True}, {'filters': {field: '界' * 86}}),
            ({'trace_models_v1': True}, {'filters': {field: 'child'}, 'content_types': 'mcp'}),
        ):
            with self.subTest(extra=extra):
                self.client._native_performance_capabilities = features
                query = TraceListQuery(self.space, None, {**self.query.query_params, **extra},
                                       allow_sensitive_media=True)
                result, diagnostic = query_read_model(self.provider, query, bounded_summary=True)
                self.assertIsNone(result)
                self.assertEqual(diagnostic['state'], 'fallback')
        self.client.get.assert_not_called()

    def test_leading_minus_takes_precedence_on_filtered_pages(self):
        self.client._native_performance_capabilities = {'trace_topics_v1': True, 'trace_models_v1': True}
        self.client.get.return_value = {'supported': False, 'reason': 'fixture'}
        for predicate in ({'content_types': 'mcp'}, {'filters': {'attributes.gen_ai.request.model': 'child'}}):
            params = {**self.query.query_params, **predicate, 'orderBy': '-start_time_unix_nano.asc', 'limit': 1}
            query_read_model(self.provider, TraceListQuery(self.space, None, params), bounded_summary=True)
            wire = self.client.get.call_args.kwargs['params']
            self.assertEqual(wire['orderBy'], 'start_time_unix_nano.desc')
            self.assertNotIn('token_nulls_last', wire)

    def test_topic_projection(self):
        snapshot = self.snapshot()
        root = snapshot['spans'][0]
        root.update(span_id='fa', source_row_revision='17')
        pdf = '{"files":[{"filename":"private.pdf"}]}'
        root['attributes']['langfuse.trace.output'] = pdf
        child = deepcopy(root)
        child.update(span_id='fb', parent_span_id='fa', source_row_revision='19',
                     start_time_unix_nano='1790989323000000001')
        child['attributes'] = {'langfuse.trace.input': pdf}
        snapshot.update(spans=[root, child], span_count=2)

        def index():
            return build_projection(snapshot, space_id='space', prices=[], include_topics=True)['row']['_contentIndexV1']

        projected = index()
        self.assertEqual([(v['topic'], v['spanId'], v['sourceRevision'], v['direction'])
                          for v in projected['sources'] if v['topic'] == 'pdf'], [('pdf', 'fa', '17', 'output'), ('pdf', 'fb', '19', 'input')])
        self.assertNotIn('private.pdf', str(projected))
        child.pop('source_row_revision')
        self.assertEqual(index()['mask'], -1)
        child['attributes'] = {'langfuse.trace.input': '[' + 'a' * (4 << 20)}
        self.assertEqual(index()['mask'], -1)
        child['attributes'] = {}
        root['attributes'] = {}
        self.assertEqual(index(), {'mask': 0, 'sources': [], 'models': []})
        root['attributes']['gen_ai.request.model'] = 'first'
        child['attributes']['gen_ai.request.model'] = 'child'
        self.assertEqual(index()['models'], ['child', 'first'])
        child['attributes']['gen_ai.request.model'] = 'x' * 256
        self.assertNotIn('models', index())

    @override_settings(AIVISION_QUERY_MODE='auto')
    def test_model_predicate_checks_all_observations_and_keeps_root_display(self):
        model = 'attributes.gen_ai.request.model'
        params = {**self.query.query_params, 'filters': [{'field': model, 'op': '=', 'value': 'child'}],
                  'fields': [model]}
        self.client._native_performance_capabilities = {'trace_models_v1': True}
        self.payload['meta'].update(windowTotalItems=12, modelFilterV1='child')
        self.payload['data'][0].update(_observationModelsV1=['fixture', 'child'], span_count=2)
        query = TraceListQuery(self.space, None, params)
        result = self.provider.query_traces(query)
        self.assertEqual(result['data'][0][model], 'fixture')
        self.assertNotIn('_observationModelsV1', result['data'][0])
        self.assertEqual(self.client.get.call_args.kwargs['params']['model_filter_v1'], 'child')
        self.payload['data'][0]['_observationModelsV1'] = ['fixture']
        with self.assertRaises(TraceQueryServiceError) as caught:
            self.provider.query_traces(query)
        self.assertEqual(caught.exception.code, 3035)

    def test_verified_page_uses_no_legacy_span_reads_and_keeps_previews(self):
        with override_settings(AIVISION_QUERY_MODE='auto'), patch.object(self.provider, '_query_traces_legacy') as legacy:
            result = self.provider.query_traces(self.query)
        legacy.assert_not_called()
        self.assertEqual(result['meta']['queryMode'], 'read_model')
        self.assertEqual(result['data'][0]['trace_id'], self.detail['traceId'])
        self.assertNotIn('_traceTags', result['data'][0])
        self.assertTrue(result['data'][0]['ioPreview']['complete'])
        sent = self.client.get.call_args.kwargs['params']
        self.assertEqual(sent['agent_product'], 'stored-product')
        self.assertEqual(sent['projection_context'], projection_context([]))
        self.assertNotIn('fields', sent)

    @override_settings(AIVISION_QUERY_MODE='auto')
    def test_healthy_index_is_not_limited_to_preparation_range(self):
        params = dict(self.query.query_params)
        params['from'] = params['to'] - 32 * 86400000
        self.payload['meta']['from'] = params['from']
        result = self.provider.query_traces(TraceListQuery(self.space, None, params))
        self.assertEqual(result['meta']['queryMode'], 'read_model')
        self.assertEqual(self.client.get.call_args.kwargs['params']['from'], params['from'])
        self.client.post.assert_not_called()

    def test_projection_requires_and_preserves_shared_maintenance_generation(self):
        snapshot = self.snapshot()
        payload = build_projection(snapshot, space_id='space', prices=[])
        self.assertEqual(payload['maintenance_generation'], 7)
        for value in (None, True, 0, -1, '7'):
            with self.subTest(value=value):
                snapshot['maintenance_generation'] = value
                with self.assertRaises(TraceQueryServiceError):
                    build_projection(snapshot, space_id='space', prices=[])

    def test_generation_change_is_a_retryable_publication_conflict(self):
        client = Mock()
        client._projection_batch_sources = False
        client._projection_batch_publish = False
        snapshot = self.snapshot()
        client.get.side_effect = [{'supported': True, 'data': [{'trace_id': snapshot['trace_id']}]}, snapshot]
        client.post.return_value = {'supported': False, 'reason': 'maintenance_generation_changed'}
        result = project_batch(client, space_id='space', prices=[], limit=10)
        self.assertEqual(result['conflicts'], 1)
        self.assertEqual(result['published'], 0)

    @override_settings(AIVISION_QUERY_MODE='raw')
    def test_legacy_kill_switch_never_calls_new_api(self):
        with patch.object(self.provider, '_query_traces_legacy', return_value={'marker': True}) as legacy:
            self.assertEqual(self.provider.query_traces(self.query), {'marker': True})
        legacy.assert_called_once_with(self.query)
        self.client.get.assert_not_called()

    @override_settings(AIVISION_QUERY_MODE='auto')
    def test_explicit_stale_disabled_and_old_api_use_prepared_summary(self):
        for reason in ('read_model_disabled', 'coverage_incomplete', 'projection_coverage_stale',
                       'source_revision_changed', 'boundary_trace'):
            self.client.get.return_value = {'supported': False, 'reason': reason}
            with patch.object(self.provider, '_query_traces_legacy') as legacy, \
                 patch('apps.core.trace_query.signoz.list_preparation.query_prepared_list',
                       return_value={'data': [], 'meta': {'queryMode': 'prepared_summary'}}) as prepared:
                result = self.provider.query_traces(self.query)
            legacy.assert_not_called()
            prepared.assert_called_once_with(self.provider, self.query)
            self.assertEqual(result['meta']['queryMode'], 'prepared_summary')
            self.assertEqual(result['meta']['readModel']['reason'], reason)
        self.client.get.side_effect = TraceQueryServiceError('not found', 3019)
        with patch.object(self.provider, '_query_traces_legacy') as legacy, \
             patch('apps.core.trace_query.signoz.list_preparation.query_prepared_list',
                   return_value={'data': [], 'meta': {'queryMode': 'prepared_summary'}}) as prepared:
            self.assertEqual(self.provider.query_traces(self.query)['meta']['readModel']['reason'], 'capability_unavailable')
        legacy.assert_not_called()
        prepared.assert_called_once_with(self.provider, self.query)

    @override_settings(AIVISION_QUERY_MODE='auto')
    def test_malformed_success_and_auth_errors_never_hide_in_fallback(self):
        mutations = [lambda p: p['meta'].update(space_id='other'), lambda p: p['meta'].update(projection_context='0' * 64),
            lambda p: p['data'][0].update(sourceRevision=True), lambda p: p['data'][0].update(status_code=True),
            lambda p: p['data'][0].update({'resource.attributes.aivision.agent.id': 'other'}),
            lambda p: p['data'][0].pop('_traceTags'), lambda p: p['data'][0].pop('usage'),
            lambda p: p['data'][0].update(end_time_unix_nano='not-a-time'), lambda p: p['data'].clear(),
            lambda p: p['data'][0]['ioPreview'].update(complete=False), lambda p: p['meta'].update(totalItems=2),
            lambda p: p['facets']['env'][0].update(count=2), lambda p: p['data'][0].update(start_time_unix_nano='not-a-time')]
        for mutation in mutations:
            with self.subTest(mutation=mutation):
                payload = deepcopy(self.payload)
                mutation(payload)
                self.client.get.return_value = payload
                with patch.object(self.provider, '_query_traces_legacy') as legacy, \
                     patch('apps.core.trace_query.signoz.list_preparation.query_prepared_list') as prepared, \
                     self.assertRaises(TraceQueryServiceError) as error:
                    self.provider.query_traces(self.query)
                self.assertEqual(error.exception.code, 3035)
                legacy.assert_not_called()
                prepared.assert_not_called()
        self.client.get.side_effect = TraceQueryServiceError('permission denied', 3013)
        with patch.object(self.provider, '_query_traces_legacy') as legacy, \
             patch('apps.core.trace_query.signoz.list_preparation.query_prepared_list') as prepared, \
             self.assertRaises(TraceQueryServiceError) as error:
            self.provider.query_traces(self.query)
        self.assertEqual(error.exception.code, 3013)
        legacy.assert_not_called()
        prepared.assert_not_called()

    def test_metadata_page_accepts_bounded_storage_row_without_full_io_aliases(self):
        from apps.core.trace_query.types import TraceListQuery
        query = TraceListQuery(self.space, None, {**self.query.query_params, 'fields': ['trace_id', 'usage']})
        self.client.get.return_value = deepcopy(self.payload)
        for field in ('attributes.gen_ai.input.messages', 'attributes.gen_ai.output.messages'):
            self.client.get.return_value['data'][0].pop(field)
        result = self.provider.query_traces(query)
        self.assertEqual(result['data'][0]['trace_id'], self.detail['traceId'])
        self.assertEqual(result['data'][0]['usage']['total'], 12)
        self.assertEqual(self.client.get.call_args.kwargs['params']['metadata_only'], 'true')
        self.assertTrue(result['data'][0]['ioPreview']['complete'])

    def test_content_predicates_keep_full_evidence_for_local_revalidation(self):
        window = NativeTraceWindow([self.detail], project_id='space', prices=[], include_previews=True)
        payload = deepcopy(self.payload)
        payload['data'][0].update(window.rows[0])
        payload['data'][0]['attributes.gen_ai.input.messages'] = 'needle input'
        payload['data'][0]['attributes.gen_ai.output.messages'] = 'needle output'
        def storage(_path, *, params):
            result = deepcopy(payload)
            if params.get('metadata_only') == 'true':
                for key in ('attributes.gen_ai.input.messages', 'attributes.gen_ai.output.messages'):
                    result['data'][0][key] = None
            return result
        self.client.get.side_effect = storage
        for predicate in ({'keyword': 'needle', 'searchType': 'input'},
                          {'keyword': 'needle', 'search_type': 'output'}, {'input_keyword': 'needle'},
                          {'filters': [{'field': 'attributes.gen_ai.input.messages', 'op': 'LIKE', 'value': '%needle%'}]}):
            query = TraceListQuery(self.space, None, {**self.query.query_params, 'fields': ['trace_id', 'usage'], **predicate})
            with self.subTest(predicate=predicate):
                result, _ = query_read_model(self.provider, query)
                self.assertEqual(result['data'][0]['trace_id'], self.detail['traceId'])
                self.assertNotEqual(self.client.get.call_args.kwargs['params'].get('metadata_only'), 'true')

    def test_bounded_previews_are_standard(self):
        result = self.provider.query_traces(self.query)
        self.assertTrue(result['data'][0]['ioPreview']['complete'])
        self.assertTrue(result['meta']['ioPreviewComplete'])

    def test_keyword_normalization_is_python_literal_not_sql_wildcards(self):
        query = TraceListQuery(self.space, None, {**self.query.query_params, 'searchType': 'input', 'keyword': 'İ_%\\'})
        self.client.get.return_value = {'supported': False, 'reason': 'test'}
        query_read_model(self.provider, query)
        self.assertEqual(self.client.get.call_args.kwargs['params']['keyword'], 'İ_%\\'.lower())

    @override_settings(AIVISION_QUERY_MODE='auto')
    def test_conflicting_trace_aliases_keep_conjunction_in_prepared_query(self):
        query = TraceListQuery(self.space, None, {**self.query.query_params,
            'trace_id': self.detail['traceId'], 'traceId': 'another-trace'})
        expected = NativeTraceWindow([self.detail], project_id='space', prices=[], include_previews=True).list(query.query_params)
        with patch.object(self.provider, '_query_traces_legacy') as legacy, \
             patch('apps.core.trace_query.signoz.list_preparation.query_prepared_list', return_value=expected) as prepared:
            result = self.provider.query_traces(query)
        self.assertEqual(result['meta']['totalItems'], 0)
        self.assertEqual(result['meta']['readModel']['reason'], 'unsupported_query')
        legacy.assert_not_called()
        prepared.assert_called_once_with(self.provider, query)
        self.client.get.assert_not_called()

    def test_only_exact_authorized_agent_equality_is_removed_for_old_page_clients(self):
        from apps.core.trace_query.signoz.read_model import _prepared_params
        duplicate = {'field': 'resource.attributes.aivision.agent.id', 'op': '=', 'value': 'agent-a'}
        query = TraceListQuery(self.space, None, {**self.query.query_params, 'filters': [duplicate]})
        prepared = _prepared_params(query)
        self.assertIsNotNone(prepared)
        self.assertEqual(prepared['filters'], [])
        for predicate in ({**duplicate, 'value': 'agent-b'}, {**duplicate, 'op': '!='},
                          {**duplicate, 'op': 'in', 'value': ['agent-a']}):
            params = {**self.query.query_params, 'filters': [predicate]}
            self.assertIsNone(_prepared_params(TraceListQuery(self.space, None, params)))

    def test_dynamic_fields_any_observation_filters_and_wide_integer_keep_fallback(self):
        for extra in ({'fields': ['attributes.custom']}, {'filters': [{'field': 'resource.attributes.aivision.agent.id', 'value': 'agent-b'}]},
                      {'filters': [{'field': 'span_count', 'op': '<=', 'value': 2**63}]}):
            result, diagnostic = query_read_model(self.provider, TraceListQuery(self.space, None, {**self.query.query_params, **extra}))
            self.assertIsNone(result)
            self.assertEqual(diagnostic['state'], 'fallback')
        self.client.get.assert_not_called()

    def test_scene_equality_uses_all_projected_observations_and_preserves_filter_echo(self):
        from apps.core.views.trace_handlers import merge_trace_list_params
        field = 'resource.attributes.ant.agent.scene'
        row = self.payload['data'][0]
        row.update({field: 'root', '_sceneValues': ['root', 'child'], 'span_count': 2})
        for extra in ({'filters': [{'field': field, 'operator': 'eq', 'value': 'child'}]},
                      merge_trace_list_params({'scene': 'child'}, {})):
            query = TraceListQuery(self.space, None, {**self.query.query_params, **extra})
            result, _ = query_read_model(self.provider, query, bounded_summary=True)
            self.assertIsNotNone(result)
            self.assertEqual(result['meta']['filters'], extra['filters'])
            self.assertEqual(self.client.get.call_args.kwargs['params']['scene'], 'child')

    def test_scene_conjunctions_and_inequalities_keep_complete_observation_semantics(self):
        field = 'resource.attributes.ant.agent.scene'
        for op, value in [('=', 'other'), ('=', ''), ('=', None), ('in', ['other']), ('!=', 'child')]:
            query = TraceListQuery(self.space, None, {**self.query.query_params, 'scene': 'root',
                'filters': [{'field': field, 'op': op, 'value': value}]})
            self.assertIsNone(query_read_model(self.provider, query, bounded_summary=True)[0])
        self.client.get.assert_not_called()

    def test_structured_scene_requires_raw_observation_values(self):
        from apps.core.trace_query.signoz.list_preparation import _normalized_params
        from apps.core.trace_query.signoz.snapshot_window import needs_raw_observations
        field = 'resource.attributes.ant.agent.scene'
        child = deepcopy(self.detail['spans'][0])
        child.update(span_id='child', parent_span_id=self.detail['spans'][0]['span_id'])
        child['resource_attributes']['ant.agent.scene'] = ['child', 'other']
        self.detail['spans'].append(child)
        window = NativeTraceWindow([self.detail], project_id='space', prices=[])
        for value, count in [('["child", "other"]', 1), ("['child', 'other']", 0)]:
            for extra in ({'scene': value}, {'filters': [{'field': field, 'value': value}]}):
                params = {**self.query.query_params, **extra}
                self.assertIsNone(query_read_model(self.provider, TraceListQuery(self.space, None, params))[0])
                normalized = _normalized_params(params)
                self.assertTrue(needs_raw_observations(normalized))
                self.assertEqual(len(window._filtered(normalized)), count)
        self.client.get.assert_not_called()

    def test_projected_scope_uses_the_same_stamps_as_the_provider(self):
        for extra in ({'resource.attributes.aivision.agent.id': 'foreign',
                       'resource.attributes.aivision.space.id': 'other'},
                      {'resource_attributes': {'aivision.agent.id': 'foreign'}},
                      {'resource': {'attributes': {'aivision.agent.id': 'foreign'}}}):
            with self.subTest(extra=extra):
                snapshot = self.snapshot()
                span = snapshot['spans'][0]
                span['payload'] = {**extra, 'resource.attributes.custom': 'retained'}
                row = build_projection(snapshot, space_id='space', prices=[], include_topics=True)['row']
                self.assertEqual(row['resource.attributes.aivision.agent.id'], 'agent-a')
                self.assertEqual(row['resource.attributes.aivision.space.id'], 'space')
                self.assertEqual(row['resource.attributes.custom'], 'retained')

    def test_missing_and_empty_name_filters_need_the_canonical_value(self):
        self.payload['data'][0]['name'] = None
        for op, value in [
            ('IS_NULL', None), ('IS_NOT_NULL', None), ('=', ''), ('!=', ''), ('=', None), ('!=', None),
            ('in', ['']), ('not_in', ['']), ('IN', [None, 'a']), ('NOT_IN', [None, 'a']),
            ('LIKE', '%'), ('<', 'b'), ('<=', 'b'), ('>', 'b'), ('>=', 'b'),
        ]:
            with self.subTest(op=op, value=value):
                params = {**self.query.query_params, 'filters': [{'field': 'name', 'op': op, 'value': value}]}
                result, diag = query_read_model(self.provider, TraceListQuery(self.space, None, params),
                                                bounded_summary=True)
                self.assertIsNone(result)
                self.assertEqual(diag['state'], 'fallback')
        self.client.get.assert_not_called()

    def test_nonempty_name_equality_and_inequality_keep_direct_pages(self):
        for op, name in [('eq', 'call'), ('neq', None)]:
            with self.subTest(op=op):
                self.payload['data'][0]['name'] = name
                params = {**self.query.query_params, 'fields': ['name'],
                          'filters': [{'field': 'name', 'operator': op, 'value': 'call'}]}
                page, diag = query_read_model(self.provider, TraceListQuery(self.space, None, params),
                                              bounded_summary=True)
                self.assertEqual(diag['state'], 'ready')
                self.assertEqual([row['name'] for row in page['data']], [name])
        self.assertEqual(self.client.get.call_count, 2)
        self.client.post.assert_not_called()

    def test_projector_reuses_canonical_identity_usage_and_full_search(self):
        snapshot = self.snapshot()
        snapshot['spans'][0]['attributes'].update({'langfuse.trace.input': '中' * 2048 + 'END', 'gen_ai.user.id': None})
        payload = build_projection(snapshot, space_id='space', prices=[])
        self.assertEqual(payload['username'], None)
        self.assertEqual(payload['user_id'], 'collector-subject')
        self.assertEqual(payload['input_text'], ('中' * 2048 + 'END').lower())
        self.assertLessEqual(len(payload['preview']['input']), 1024)
        self.assertEqual(payload['row']['coverage'], NativeTraceWindow([{'traceId': snapshot['trace_id'], 'spans': snapshot['spans']}], project_id='space').rows[0]['coverage'])
        self.assertEqual(payload['source_revision'], 3)

    def test_model_operation_usage_is_filterable_in_raw_and_projected_traces(self):
        for operation, kind, has_usage, expected in (
            ('chat', None, True, 150),
            ('generate_content', None, True, 150),
            ('realtime_inference', None, True, 150),
            ('generate_content', 'CHAIN', True, 150),
            ('realtime_inference', 'LLM', True, 150),
            ('generate_content', None, False, None),
            ('realtime_inference', 'LLM', False, None),
            ('execute_tool', None, True, None),
            ('custom_operation', None, True, None),
        ):
            with self.subTest(operation=operation, kind=kind, has_usage=has_usage):
                snapshot = self.snapshot()
                attributes = {'gen_ai.operation.name': operation}
                if has_usage:
                    attributes.update({'gen_ai.usage.input_tokens': 120, 'gen_ai.usage.output_tokens': 30})
                if kind:
                    attributes['gen_ai.span.kind'] = kind
                snapshot['spans'][0]['attributes'] = attributes
                raw = NativeTraceWindow([{'traceId': snapshot['trace_id'], 'spans': snapshot['spans']}], project_id='space')
                summary = build_projection(snapshot, space_id='space', prices=[])['row']
                for window in (raw, NativeTraceWindow.from_summary_rows([summary])):
                    for field in ('total_tokens', 'attributes.gen_ai.usage.total_tokens'):
                        self.assertEqual(window.list({'fields': [field]})['data'], [{field: expected}])
                        result = window.list({'filters': [{'field': field, 'op': '>=', 'value': 100}]})
                        self.assertEqual(result['meta']['totalItems'], int(expected == 150))

    def test_operation_only_usage_does_not_make_legacy_cost_attributable(self):
        for operation in ('generate_content', 'realtime_inference'):
            for kind, mode, expected_cost in (
                (None, None, None), ('CHAIN', None, None), ('LLM', None, '0.125'),
                (None, 'pay_as_you_go', '0.125'), (None, 'subscription', None),
            ):
                with self.subTest(operation=operation, kind=kind, mode=mode):
                    snapshot = self.snapshot()
                    attrs = {'gen_ai.operation.name': operation, 'gen_ai.usage.input_tokens': 120,
                             'gen_ai.usage.output_tokens': 30, 'gen_ai.usage.total_cost': '0.125'}
                    if kind:
                        attrs['gen_ai.span.kind'] = kind
                    if mode:
                        attrs['aivision.billing.mode'] = mode
                    snapshot['spans'][0]['attributes'] = attrs
                    row = build_projection(snapshot, space_id='space', prices=[])['row']
                    self.assertEqual(row['usage']['total'], 150)
                    self.assertEqual(row['usage']['cost']['total'], expected_cost)
                    self.assertEqual(row['usage']['costCoverage']['knownSubtotal'], expected_cost)
                    detail = {'traceId': snapshot['trace_id'], 'spans': snapshot['spans']}
                    full = project_trace(detail, project_id='space', prices=[])
                    snapshot['spans'][0]['outline_pricing_evidence'] = 'complete'
                    outline = project_trace({**detail, 'view': 'outline'}, project_id='space', prices=[])
                    self.assertEqual(outline['usage'], full['usage'])
                    if expected_cost is None:
                        cost = full['observations'][0]['usage']['cost']
                        self.assertEqual(cost['reportedCost']['total'], '0.125')

    def test_mixed_reported_cost_matches_raw_and_persisted_pricing(self):
        snapshot = self.snapshot()
        snapshot["spans"][0]["attributes"].update({
            "langfuse.observation.cost_details": {"input": "0.01"},
            "gen_ai.usage.output_cost": "0.03",
        })
        detail = {"traceId": snapshot["trace_id"], "spans": snapshot["spans"]}
        raw = NativeTraceWindow([detail], project_id="space", prices=[])
        row = build_projection(snapshot, space_id="space", prices=[])["row"]
        persisted = NativeTraceWindow.from_summary_rows([row], include_metrics=True)
        for window in (raw, persisted):
            usage = window.rows[0]["usage"]
            self.assertEqual(usage["cost"]["total"], "0.04")
            self.assertEqual(usage["costCoverage"]["knownSubtotal"], "0.04")
            self.assertEqual(window.metrics({})["costCoverage"]["knownSubtotal"], "0.04")
        self.assertEqual(row["_pricingInventoryV1"][0]["values"]["knownSubtotal"], "40000000000")

    def test_projection_context_rejects_summaries_with_old_usage_or_media_visibility(self):
        for context in (
            b'{"prices":[],"semantics":"native-trace-summary-v22-otel-skill-load-tags"}',
            b'{"prices":[],"semantics":"native-trace-summary-v23-model-operation-usage"}',
            b'{"prices":[],"semantics":"native-trace-summary-v24-mixed-reported-cost"}',
            b'{"prices":[],"semantics":"native-trace-summary-v25-content-visibility"}',
            b'{"prices":[],"semantics":"native-trace-summary-v26-root-evidence"}',
            b'{"prices":[],"semantics":"native-trace-summary-v26-primary-agent-io"}',
            b'{"prices":[],"semantics":"native-trace-summary-v27-primary-agent-io"}',
            b'{"prices":[],"semantics":"native-trace-summary-v28-codex-preview"}',
            b'{"prices":[],"semantics":"native-trace-summary-v28-responses-final-output"}',
            b'{"prices":[],"semantics":"native-trace-summary-v29-pilot-semantics"}',
            b'{"prices":[],"semantics":"native-trace-summary-v30-responses-custom-tool-call"}',
        ):
            with self.subTest(context=context):
                self.payload["meta"]["projection_context"] = hashlib.sha256(context).hexdigest()
                with self.assertRaises(TraceQueryServiceError) as error:
                    query_read_model(self.provider, self.query)
                self.assertEqual(error.exception.code, 3035)

    def test_projection_carries_root_evidence_and_validates_persisted_rows(self):
        snapshot = self.snapshot()
        snapshot["spans"][0]["status"] = {"code": "0"}
        payload = build_projection(snapshot, space_id="space", prices=[])
        row = payload["row"]
        self.assertEqual(row["root_status"], "unset")
        self.assertEqual(row["root_end_time_unix_nano"], "1790989323100000000")
        self.assertIs(row["root_error_marked"], False)

        legacy = deepcopy(self.payload)
        for field in ("root_status", "root_end_time_unix_nano", "root_error_marked"):
            legacy["data"][0].pop(field)
        self.client.get.return_value = legacy
        result = query_read_model(self.provider, self.query)
        self.assertIsNotNone(result[0])
        self.assertNotIn("root_status", result[0]["data"][0])

        mutations = (
            lambda item: item.pop("root_status"),
            lambda item: item.update(root_status="future"),
            lambda item: item.update(root_status="unset"),
            lambda item: item.update(root_end_time_unix_nano=1790989323100000000),
            lambda item: item.update(root_end_time_unix_nano="not-a-time"),
            lambda item: item.update(root_end_time_unix_nano="١٢٣"),
            lambda item: item.update(root_end_time_unix_nano="0" * 21),
            lambda item: item.update(root_end_time_unix_nano=str(2**64)),
            lambda item: item.update(root_end_time_unix_nano="1790989322900000000"),
            lambda item: item.update(root_end_time_unix_nano="1790989323200000000"),
            lambda item: item.update(root_error_marked="false"),
        )
        for mutate in mutations:
            with self.subTest(mutate=mutate):
                candidate = deepcopy(self.payload)
                mutate(candidate["data"][0])
                self.client.get.return_value = candidate
                with self.assertRaises(TraceQueryServiceError) as error:
                    query_read_model(self.provider, self.query)
                self.assertEqual(error.exception.code, 3035)

        candidate = deepcopy(self.payload)
        candidate["data"][0].update(status_code=2, root_status="error", root_error_marked=False)
        self.client.get.return_value = candidate
        with self.assertRaises(TraceQueryServiceError) as error:
            query_read_model(self.provider, self.query)
        self.assertEqual(error.exception.code, 3035)

    def test_previously_billable_native_model_decisions_keep_pricing(self):
        for kind, has_usage, expected_cost in (
            (None, True, '0.125'), ('DECISION', True, '0.125'),
            ('CHAIN', True, None), ('DECISION', False, None),
        ):
            with self.subTest(kind=kind, has_usage=has_usage):
                snapshot = self.snapshot()
                attrs = {'gen_ai.operation.name': 'generate_content', 'gen_ai.request.model': 'fixture',
                         'agentic.decision.type': 'model_routing', 'gen_ai.usage.total_cost': '0.125'}
                if kind:
                    attrs['gen_ai.span.kind'] = kind
                if has_usage:
                    attrs.update({'gen_ai.usage.input_tokens': 120, 'gen_ai.usage.output_tokens': 30})
                snapshot['spans'][0]['attributes'] = attrs
                row = build_projection(snapshot, space_id='space', prices=[])['row']
                self.assertEqual(row['usage']['cost']['total'], expected_cost)

    def test_large_root_content_keeps_metadata_and_preview_without_claiming_full_content(self):
        snapshot = self.snapshot()
        snapshot['spans'][0]['attributes']['langfuse.trace.input'] = 'x' * (17 << 20) + 'END'
        payload = build_projection(snapshot, space_id='space', prices=[])
        self.assertFalse(payload['row']['_contentComplete'])
        self.assertIsNone(payload['row']['attributes.gen_ai.input.messages'])
        self.assertLessEqual(len(payload['input_text']), 1024)
        self.assertTrue(payload['preview']['inputTruncated'])
        self.assertEqual(payload['node_count'], 1)
        self.assertIn('_metrics', payload['row'])
        self.assertIn('_operation_previews', payload['row'])

    def test_giant_custom_attribute_cannot_block_metadata_projection(self):
        snapshot = self.snapshot()
        snapshot['spans'][0]['attributes']['large.custom'] = 'x' * (17 << 20)
        payload = build_projection(snapshot, space_id='space', prices=[])
        self.assertEqual(payload['node_count'], 1)
        self.assertFalse(payload['row']['_contentComplete'])
        self.assertIsNone(payload['row']['attributes.large.custom'])
        self.assertIn('_statistics', payload['row'])

    def test_many_operation_previews_cannot_block_complete_numeric_projection(self):
        snapshot = self.snapshot()
        root = snapshot['spans'][0]
        spans = []
        for index in range(7500):
            span = deepcopy(root)
            span['span_id'] = f'operation-{index:05}'
            if index:
                span['parent_span_id'] = 'operation-00000'
            start = 1790989323000000000 + index * 1000000
            span.update(start_time_unix_nano=str(start), end_time_unix_nano=str(start + 100000000))
            span['attributes'].update({'gen_ai.input.messages': 'x' * 1024,
                                       'gen_ai.output.messages': 'y' * 1024})
            spans.append(span)
        snapshot.update(spans=spans, span_count=len(spans))
        payload = build_projection(snapshot, space_id='space', prices=[])
        previews = payload['row']['_operation_previews']
        self.assertEqual(set(previews), {f'operation-{index:05}' for index in range(7300, 7500)})
        self.assertEqual(len(payload['row']['_metrics']['observations']), 7500)
        self.assertEqual(len(payload['row']['_statistics']['calls']), 7500)
        self.assertEqual(payload['node_count'], 7500)

    def test_long_child_name_cannot_make_optional_preview_reject_metadata_publication(self):
        snapshot = self.snapshot()
        child = deepcopy(snapshot['spans'][0])
        child.update(span_id='long-child', parent_span_id=snapshot['spans'][0]['span_id'], name='x' * 513)
        snapshot['spans'].append(child)
        snapshot['span_count'] = 2
        payload = build_projection(snapshot, space_id='space', prices=[])
        self.assertNotIn('long-child', payload['row']['_operation_previews'])
        self.assertEqual(payload['name'], 'call')
        self.assertEqual(len(payload['row']['_statistics']['calls']), 2)

    def test_multibyte_child_name_within_preview_character_limit_stays_available(self):
        snapshot = self.snapshot()
        child = deepcopy(snapshot['spans'][0])
        child.update(span_id='unicode-child', parent_span_id=snapshot['spans'][0]['span_id'], name='模型' * 200)
        snapshot['spans'].append(child)
        snapshot['span_count'] = 2
        payload = build_projection(snapshot, space_id='space', prices=[])
        self.assertEqual(payload['row']['_operation_previews']['unicode-child']['name'], child['name'])

    def test_old_storage_cannot_publish_partial_content_without_capability_proof(self):
        client = Mock()
        client._projection_batch_sources = False
        snapshot = self.snapshot()
        snapshot['spans'][0]['attributes']['langfuse.trace.input'] = 'x' * (3 << 20)
        client.get.side_effect = [{'supported': True, 'data': [{'trace_id': snapshot['trace_id']}]},
                                  snapshot, TraceQueryServiceError('old endpoint', 3019)]
        result = project_batch(client, space_id='space', prices=[], limit=10)
        self.assertEqual(result['published'], 0)
        self.assertEqual(result['deferred'], 1)
        client.post.assert_not_called()

    def test_oversized_requested_metadata_is_deferred_instead_of_published_as_null(self):
        snapshot = self.snapshot()
        snapshot['spans'][0]['attributes']['gen_ai.tool.call.name'] = 'x' * (2 << 20)
        with self.assertRaises(ProjectionDeferred):
            build_projection(snapshot, space_id='space', prices=[])

    def test_snapshot_size_decline_retries_paged_source_before_deferring(self):
        from apps.core.trace_query.signoz.read_model_projection import _snapshot_chunk
        client = Mock()
        client.get.return_value = {'supported': True, 'contract': 'native-trace-source-batch-v1',
                                  'data': [{'trace_id': 'abc', 'supported': False, 'reason': 'source_snapshot_payload_limit'}]}
        with patch('apps.core.trace_query.signoz.source_pages.read_source_pages', return_value=self.snapshot()) as pages:
            self.assertEqual(_snapshot_chunk(client, 'space', ['abc']), [self.snapshot()])
        pages.assert_called_once_with(client, space_id='space', trace_id='abc')

    def test_projector_refuses_partial_and_mixed_sources_without_false_ready(self):
        snapshot = self.snapshot()
        for key, value in (('complete', False), ('scope_valid', False)):
            bad = deepcopy(snapshot)
            bad[key] = value
            with self.assertRaises(ProjectionDeferred):
                build_projection(bad, space_id='space', prices=[])
        bad = deepcopy(snapshot)
        child = deepcopy(bad['spans'][0])
        child['span_id'] = 'other'
        child['resource_attributes']['aivision.agent.id'] = 'other-agent'
        bad['spans'].append(child)
        bad['span_count'] = 2
        with self.assertRaises(ProjectionDeferred):
            build_projection(bad, space_id='space', prices=[])
        snapshot['span_count'] = 2
        with self.assertRaises(TraceQueryServiceError):
            build_projection(snapshot, space_id='space', prices=[])

    def test_publication_conflict_keeps_dirty_and_advances_batch(self):
        snapshot = self.snapshot()
        client = Mock()
        client._projection_batch_sources = False
        client._projection_batch_publish = False
        client.get.side_effect = [{'supported': True, 'data': [{'trace_id': snapshot['trace_id'], 'source_revision': 3}]}, snapshot]
        client.post.return_value = {'supported': False, 'reason': 'source_revision_changed'}
        result = project_batch(client, space_id='space', prices=[], limit=1)
        self.assertEqual(result['conflicts'], 1)
        self.assertEqual(result['published'], 0)
        self.assertEqual(result['afterTraceId'], snapshot['trace_id'])

    def test_old_v9_caption_previews_cannot_be_accepted_as_current(self):
        import hashlib
        old_context = hashlib.sha256(
            b'{"prices":[],"semantics":"native-trace-summary-pricing-v9-publisher-price-supplements"}'
        ).hexdigest()
        self.payload['meta']['projection_context'] = old_context
        with self.assertRaises(TraceQueryServiceError) as error:
            query_read_model(self.provider, self.query)
        self.assertEqual(error.exception.code, 3035)

    def test_caption_upgrade_enrolls_old_context_for_bounded_reprojection(self):
        import hashlib
        old_context = hashlib.sha256(
            b'{"prices":[],"semantics":"native-trace-summary-pricing-v9-publisher-price-supplements"}'
        ).hexdigest()
        client = Mock()
        client.get.return_value = {'supported': True, 'data': []}
        project_batch(client, space_id='space', prices=[], limit=7)
        sent = client.get.call_args.kwargs['params']
        self.assertNotEqual(sent['projection_context'], old_context)
        self.assertEqual(sent['limit'], 7)
        self.assertEqual(sent['projection_context'], projection_context([]))

    def test_skill_evidence_upgrade_rejects_and_reprojects_old_tags(self):
        import hashlib
        import json
        old_context = hashlib.sha256(
            b'{"prices":[],"semantics":"native-trace-summary-v19-final-and-wrapped-skill-read-tags"}'
        ).hexdigest()
        self.payload['meta']['projection_context'] = old_context
        with self.assertRaises(TraceQueryServiceError) as error:
            query_read_model(self.provider, self.query)
        self.assertEqual(error.exception.code, 3035)

        snapshot = self.snapshot()
        root = snapshot['spans'][0]
        child = {**root, 'span_id': 'entry', 'parent_span_id': root['span_id'],
                 'status': {'code': 'OK'}, 'attributes': {
                     'gen_ai.span.kind': 'TOOL', 'gen_ai.tool.call.name': 'bash',
                     'gen_ai.tool.call.arguments': json.dumps({
                         'command': "set -e; sh -c 'set -e; cat skills/deploy/SKILL.md'",
                     }),
                     'gen_ai.tool.call.result': '[REDACTED]',
                 }}
        snapshot.update(spans=[root, child], span_count=2)
        client = Mock()
        client.get.return_value = {'supported': True, 'data': []}
        project_batch(client, space_id='space', prices=[])
        updated = build_projection(snapshot, space_id='space', prices=[])
        self.assertNotEqual(updated['projection_context'], old_context)
        self.assertEqual(client.get.call_args.kwargs['params']['projection_context'], updated['projection_context'])
        self.assertEqual(updated['tags'], [])
        child['attributes']['gen_ai.tool.call.result'] = '{"exit_code":0}'
        self.assertEqual(build_projection(snapshot, space_id='space', prices=[])['tags'], ['skill:deploy'])

    def test_caption_projection_preserves_original_io_and_full_search_body(self):
        import json
        snapshot = self.snapshot()
        value = [{'role': 'user', 'content': [
            {'type': 'image_url', 'image_url': 'https://private.invalid/image'},
            {'type': 'text', 'text': 'caption before'},
            {'type': 'aivision_attachment', 'id': 'private-media-reference'},
            {'type': 'output_text', 'text': 'caption after needle-at-end'},
        ]}]
        raw = json.dumps(value, ensure_ascii=False)
        snapshot['spans'][0]['attributes']['langfuse.trace.input'] = raw
        before = deepcopy(snapshot)
        payload = build_projection(snapshot, space_id='space', prices=[])
        self.assertEqual(json.loads(payload['preview']['input'])['content'], 'caption before\ncaption after needle-at-end')
        self.assertEqual(payload['row']['attributes.gen_ai.input.messages'], raw)
        self.assertEqual(payload['input_text'], raw.lower())
        self.assertEqual(snapshot, before)

    def test_projection_filters_direct_media_in_trace_and_operation_previews_only(self):
        import json
        from apps.core.trace_query.media_visibility import redact_trace_media
        url = "https://media.invalid/private.png?signature=fixture-secret"
        attachment_id = "a" * 64
        value = [{"type": "image_url", "image_url": {"url": url}},
                 {"type": "aivision_attachment", "id": attachment_id, "mimeType": "image/png"},
                 {"type": "text", "text": "caption before " * 1024}]
        raw = json.dumps(value)
        snapshot = self.snapshot()
        snapshot["spans"][0]["attributes"].update({
            "langfuse.trace.input": raw, "langfuse.trace.output": raw,
            "langfuse.observation.input": raw, "langfuse.observation.output": raw,
        })
        before = deepcopy(snapshot)
        payload = build_projection(snapshot, space_id="space", prices=[])
        previews = [payload["preview"], *payload["row"]["_operation_previews"].values()]
        self.assertEqual(len(previews), 2)
        for preview in previews:
            for field in ("input", "output"):
                self.assertLessEqual(len(preview[field]), 1024)
                self.assertNotIn(url, preview[field])
                self.assertNotIn(attachment_id, preview[field])
            self.assertNotIn(url, json.dumps(redact_trace_media(preview)))
        for field in ("input", "output"):
            self.assertEqual(payload["row"][f"attributes.gen_ai.{field}.messages"], raw)
            self.assertEqual(payload[field + "_text"], raw.lower())
        self.assertEqual(snapshot, before)

    def test_v10_media_previews_are_rejected_and_enrolled_for_reprojection(self):
        import hashlib
        old_context = hashlib.sha256(
            b'{"prices":[],"semantics":"native-trace-summary-pricing-v10-multimodal-preview-captions"}'
        ).hexdigest()
        self.payload["meta"]["projection_context"] = old_context
        with self.assertRaises(TraceQueryServiceError) as error:
            query_read_model(self.provider, self.query)
        self.assertEqual(error.exception.code, 3035)
        client = Mock()
        client.get.return_value = {"supported": True, "data": []}
        project_batch(client, space_id="space", prices=[], limit=7)
        sent = client.get.call_args.kwargs["params"]
        self.assertNotEqual(sent["projection_context"], old_context)
        self.assertEqual(sent["projection_context"], projection_context([]))
        self.assertEqual(sent["limit"], 7)

    def test_previous_primary_agent_io_summaries_are_rejected_and_reprojected(self):
        for semantics in (
            "native-trace-summary-v27-primary-agent-io",
            "native-trace-summary-v28-responses-final-output",
            "native-trace-summary-v29-pilot-semantics",
            "native-trace-summary-v30-responses-custom-tool-call",
        ):
            with self.subTest(semantics=semantics):
                old_context = hashlib.sha256(
                    f'{{"prices":[],"semantics":"{semantics}"}}'.encode()
                ).hexdigest()
                self.payload["meta"]["projection_context"] = old_context
                with self.assertRaises(TraceQueryServiceError) as error:
                    query_read_model(self.provider, self.query)
                self.assertEqual(error.exception.code, 3035)
                client = Mock()
                client.get.return_value = {"supported": True, "data": []}
                project_batch(client, space_id="space", prices=[], limit=7)
                sent = client.get.call_args.kwargs["params"]
                self.assertNotEqual(sent["projection_context"], old_context)
                self.assertEqual(sent["projection_context"], projection_context([]))
                self.assertEqual(sent["limit"], 7)

    def test_arbitrary_json_part_type_cannot_strand_projection(self):
        import json
        for kind in ([], {"const": "object"}):
            snapshot = self.snapshot()
            value = {"role": "tool", "content": [{"type": kind, "value": 0}]}
            snapshot['spans'][0]['attributes']['langfuse.trace.output'] = json.dumps(value)
            with self.subTest(kind=kind):
                payload = build_projection(snapshot, space_id='space', prices=[])
                self.assertEqual(payload['row']['attributes.gen_ai.output.messages'], json.dumps(value))
                self.assertIn('value', payload['preview']['output'])

    def test_projection_context_changes_with_price_catalog(self):
        self.assertEqual(projection_context([]), projection_context([]))
        self.assertNotEqual(projection_context([]), projection_context([{'model': 'fixture', 'input': 1}]))

    def test_old_subscription_projection_cannot_hide_equivalent_failure_reasons(self):
        import hashlib
        # The old projection could not carry separate equivalent failure
        # evidence; a page published under that context must be rejected.
        old_context = hashlib.sha256(
            b'{"prices":[],"semantics":"native-trace-summary-pricing-v3-subscription"}'
        ).hexdigest()
        self.payload['meta']['projection_context'] = old_context
        with self.assertRaises(TraceQueryServiceError) as error:
            query_read_model(self.provider, self.query)
        self.assertEqual(error.exception.code, 3035)

    def test_old_projection_cannot_hide_successful_equivalent_price_sources(self):
        import hashlib
        old_context = hashlib.sha256(
            b'{"prices":[],"semantics":"native-trace-summary-pricing-v4-subscription-equivalent-reasons"}'
        ).hexdigest()
        self.payload['meta']['projection_context'] = old_context
        with self.assertRaises(TraceQueryServiceError) as error:
            query_read_model(self.provider, self.query)
        self.assertEqual(error.exception.code, 3035)

    def test_status_aliases_are_normalized_before_storage_validation(self):
        for value in ('OK', 'ERROR', 'UNSET'):
            self.client.get.return_value = {'supported': False, 'reason': 'test'}
            query_read_model(self.provider, TraceListQuery(self.space, None, {**self.query.query_params,
                'filters': [{'field': 'status_code', 'op': 'eq', 'value': value}]}))
            import json
            self.assertEqual(json.loads(self.client.get.call_args.kwargs['params']['filters'])[0]['value'],
                             {'OK': 1, 'ERROR': 2, 'UNSET': 0}[value])

    def test_dynamic_order_keeps_the_complete_window_path(self):
        result, diagnostic = query_read_model(self.provider, TraceListQuery(self.space, None,
            {**self.query.query_params, 'orderBy': 'attributes.custom_priority.desc'}))
        self.assertIsNone(result)
        self.assertEqual(diagnostic['state'], 'fallback')
        self.client.get.assert_not_called()

    def test_token_order_requests_nulls_last_and_preserves_older_server_fallback(self):
        self.client.get.return_value = {'supported': False, 'reason': 'unsupported_order'}
        minimum = {'field': 'total_tokens', 'op': '>=', 'value': 100}
        params = {**self.query.query_params, 'filters': [minimum]}
        query_read_model(self.provider, TraceListQuery(self.space, None, {**params, 'orderBy': 'duration_ms.desc'}))
        self.client.get.assert_called_once()
        self.assertEqual(self.client.get.call_args.kwargs['params']['orderBy'], 'duration_ms.desc')
        self.assertNotIn('token_nulls_last', self.client.get.call_args.kwargs['params'])
        for field in ('total_tokens', 'attributes.gen_ai.usage.total_tokens'):
            for direction in ('asc', 'desc'):
                with self.subTest(field=field, direction=direction):
                    order = f'{field}.{direction}'
                    self.client.reset_mock()
                    result, diagnostic = query_read_model(self.provider, TraceListQuery(
                        self.space, None, {**params, 'order_by': order},
                    ))
                    self.assertIsNone(result)
                    self.assertEqual(diagnostic, {'state': 'fallback', 'reason': 'unsupported_order'})
                    self.client.get.assert_called_once()
                    sent = self.client.get.call_args.kwargs['params']
                    self.assertEqual(sent['orderBy'], order)
                    self.assertEqual(sent['token_nulls_last'], 'true')
        query_read_model(self.provider, TraceListQuery(self.space, None, {**params, 'orderBy': '-total_tokens.asc'}))
        self.assertEqual(self.client.get.call_args.kwargs['params']['orderBy'], 'total_tokens.desc')

    def test_token_order_accepts_verified_storage_page_and_requires_null_order_receipt(self):
        details = [trace(1, usage=False), trace(2), trace(3)]
        details[1]['spans'][0]['attributes'].update({
            'gen_ai.usage.input_tokens': 0, 'gen_ai.usage.output_tokens': 0, 'gen_ai.usage.total_tokens': 0,
        })
        for detail in details:
            detail['spans'][0]['resource_attributes'] = {'aivision.space.id': 'space', 'aivision.agent.id': 'agent-a'}
        window = NativeTraceWindow(details, project_id='space', prices=[], include_previews=True)
        rows = {row['trace_id']: {**row, '_traceTags': [], '_sceneValues': [], 'sourceRevision': 1}
                for row in window.rows}
        self.assertEqual([row['usage']['total'] for row in rows.values()], [None, 0, 12])

        for direction, expected in (
            ('asc', ['trace-0002', 'trace-0003', 'trace-0001']),
            ('desc', ['trace-0003', 'trace-0002', 'trace-0001']),
        ):
            with self.subTest(direction=direction):
                query = TraceListQuery(self.space, None, {**self.query.query_params,
                    'orderBy': f'total_tokens.{direction}'})
                payload = deepcopy(self.payload)
                payload.update(data=[rows[identifier] for identifier in expected], facets=window.facets({}))
                payload['meta'].update(totalItems=3, tokenNullsLast=True)
                self.client.get.return_value = payload
                result, diagnostic = query_read_model(self.provider, query)
                self.assertEqual(diagnostic['state'], 'ready')
                self.assertEqual([row['trace_id'] for row in result['data']], expected)
                for receipt in (None, False, 'true'):
                    payload['meta']['tokenNullsLast'] = receipt
                    with self.assertRaises(TraceQueryServiceError) as error:
                        query_read_model(self.provider, query)
                    self.assertEqual(error.exception.code, 3035)

    def test_unprojectable_resource_scope_does_not_starve_later_dirty_traces(self):
        first, second = self.snapshot(), self.snapshot()
        first["trace_id"] = "01"
        first["spans"][0]["trace_id"] = "01"
        first["spans"][0]["resource_attributes"]["aivision.space.id"] = "other"
        second["trace_id"] = "02"
        second["spans"][0]["trace_id"] = "02"
        client = Mock()
        client._projection_batch_sources = False
        client._projection_batch_publish = False
        client.get.side_effect = [{"supported": True, "data": [{"trace_id": "01"}, {"trace_id": "02"}]}, first, second]
        client.post.return_value = {"supported": True, "published": True, "source_revision": 3}
        result = project_batch(client, space_id="space", prices=[], limit=10)
        self.assertEqual(result["deferred"], 1)
        self.assertEqual(result["published"], 1)
        self.assertEqual(client.get.call_count, 3)

    def test_oversized_sdk_dimension_is_deferred_and_later_trace_publishes(self):
        first, second = self.snapshot(), self.snapshot()
        for value, identifier in ((first, '01'), (second, '02')):
            value['trace_id'] = value['spans'][0]['trace_id'] = identifier
        first['spans'][0]['attributes']['gen_ai.user.id'] = 'long-user-' * 100
        client = Mock()
        client._projection_batch_sources = False
        client._projection_batch_publish = False
        client.get.side_effect = [{'supported': True, 'data': [{'trace_id': '01'}, {'trace_id': '02'}]}, first, second]
        client.post.return_value = {'supported': True, 'published': True, 'source_revision': 3}
        result = project_batch(client, space_id='space', prices=[], limit=10)
        self.assertEqual(result['deferred'], 1)
        self.assertEqual(result['published'], 1)
        self.assertEqual(client.post.call_count, 1)

    @override_settings(AIVISION_QUERY_MODE='auto')
    def test_facet_fallback_uses_one_summary_witness_without_legacy_reads(self):
        self.client.get.return_value = {'supported': False, 'reason': 'read_model_disabled'}
        prepared_page = {'data': [{'trace_id': self.detail['traceId']}],
            'facets': self.payload['facets'], 'meta': {'queryMode': 'prepared_summary',
                'page': 1, 'limit': 1, 'totalItems': 1, 'totalPages': 1, 'windowTotalItems': 7}}
        with patch.object(self.provider, '_query_traces_legacy') as listing, \
             patch.object(self.provider, '_list_facets_legacy') as facets, \
             patch('apps.core.trace_query.signoz.list_preparation.query_prepared_list',
                   return_value=prepared_page) as prepared:
            result = self.provider.list_facets(self.query)
        listing.assert_not_called()
        facets.assert_not_called()
        prepared.assert_called_once_with(self.provider, TraceListQuery(self.space, None,
            {**self.query.query_params, 'page': 1, 'limit': 1, 'fields': ['trace_id']}))
        self.assertEqual(result['data'], self.payload['facets'])
        self.assertEqual(result['meta']['totalItems'], 7)
        self.assertEqual(result['meta']['queryMode'], 'prepared_summary')
        self.assertEqual(result['meta']['readModel']['reason'], 'read_model_disabled')
        for key in ('page', 'limit', 'totalPages', 'ioPreviewComplete'):
            self.assertNotIn(key, result['meta'])

    @override_settings(AIVISION_QUERY_MODE='auto')
    def test_facet_metadata_keeps_window_count_without_witness_pagination(self):
        self.payload['meta']['windowTotalItems'] = 7
        self.payload['meta']['limit'] = 1
        result = self.provider.list_facets(self.query)
        self.assertEqual(result['meta']['totalItems'], 7)
        for key in ('page', 'limit', 'totalPages', 'ioPreviewComplete'):
            self.assertNotIn(key, result['meta'])
        self.assertEqual(result['data'], self.payload['facets'])
