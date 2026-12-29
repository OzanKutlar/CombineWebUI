import asyncio
import importlib.util
import unittest
from unittest import mock

from src import endpoints
from src.config import state

HAS_FASTAPI = importlib.util.find_spec('fastapi') is not None


def endpoint(name, url='http://localhost:9000/v1', **extra):
    ep = {'name': name, 'url': url, 'api_key': 'sk-test', 'logo': '', 'models': []}
    ep.update(extra)
    return ep


SETTINGS = {'custom_endpoints': [
    endpoint('Default'),
    endpoint('On', enabled=True),
    endpoint('Off', enabled=False),
    endpoint('NoUrl', url=''),
]}


class ConfiguredEndpointTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(endpoints, 'load_settings', return_value=SETTINGS)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_inactive_endpoints_are_dropped(self):
        names = [ep['name'] for ep in endpoints._configured_endpoints()]
        self.assertEqual(names, ['Default', 'On'])

    def test_missing_flag_means_active(self):
        self.assertTrue(endpoints.is_endpoint_enabled({}))
        self.assertTrue(endpoints.is_endpoint_enabled({'enabled': True}))
        self.assertFalse(endpoints.is_endpoint_enabled({'enabled': False}))
        self.assertFalse(endpoints.is_endpoint_enabled(None))

    def test_cache_models_never_contacts_an_inactive_endpoint(self):
        contacted = []

        async def fake_fetch(ep):
            contacted.append(ep['name'])
            return [{'id': ep['name'] + '-model', '_endpoint_name': ep['name']}]

        previous = state.models
        self.addCleanup(setattr, state, 'models', previous)
        with mock.patch.object(endpoints, 'fetch_endpoint_models', new=fake_fetch):
            models = asyncio.run(endpoints.cache_models())
        self.assertEqual(sorted(contacted), ['Default', 'On'])
        self.assertEqual(sorted(m['id'] for m in models), ['Default-model', 'On-model'])


class GenerationSettingsTests(unittest.TestCase):
    def test_default_ui_preferences_include_generation_prefs(self):
        from src.config import _default_ui_preferences
        prefs = _default_ui_preferences()
        self.assertEqual(prefs['generation_prefs'], {
            'maxOutputTokens': 16384,
            'maxThinkingTokens': None,
            'reasoningEffort': ''
        })

    def test_create_chat_completions_forwards_output_and_thinking_fields(self):
        captured = {}
        fake_model = {
            'id': 'claude-opus (Copilot)',
            '_raw_model_id': 'claude-opus',
            '_custom_endpoint': endpoint('Copilot'),
            '_endpoint_name': 'Copilot'
        }

        async def fake_resolve(_model_id):
            return fake_model

        async def fake_complete(url, headers, body, endpoint_name):
            captured.update({'url': url, 'body': body, 'endpoint_name': endpoint_name})
            return {'choices': []}

        payload = {
            'model': 'claude-opus (Copilot)',
            'messages': [{'role': 'user', 'content': 'Hi'}],
            'stream': False,
            'max_tokens': 32768,
            'thinking': {'type': 'enabled', 'budget_tokens': 16000},
            'reasoning_effort': 'high'
        }
        with mock.patch.object(endpoints, '_resolve_model', new=fake_resolve), \
                mock.patch.object(endpoints, '_complete_once', new=fake_complete):
            asyncio.run(endpoints.create_chat_completions(payload, stream=False))

        self.assertEqual(captured['body']['model'], 'claude-opus')
        self.assertEqual(captured['body']['max_tokens'], 32768)
        self.assertEqual(captured['body']['thinking'], {'type': 'enabled', 'budget_tokens': 16000})
        self.assertEqual(captured['body']['reasoning_effort'], 'high')


class ConcurrentStreamingTests(unittest.TestCase):
    def test_two_streams_interleave_without_cross_talk(self):
        import json

        first_sent = asyncio.Event()
        second_sent = asyncio.Event()

        class FakeEvent:
            def __init__(self, data):
                self.data = data

        class FakeResponse:
            def __init__(self, tag, send_evt, wait_evt):
                self.status_code = 200
                self.tag = tag
                self.send_evt = send_evt
                self.wait_evt = wait_evt
                self.closed = False

            async def aclose(self):
                self.closed = True

        class FakeClient:
            def __init__(self):
                self.closed = False

            def build_request(self, method, url, headers=None, json=None):
                return {'method': method, 'url': url, 'headers': headers, 'json': json}

            async def send(self, request, stream=False):
                model = request['json']['model']
                if model == 'model-a':
                    return FakeResponse('a', first_sent, second_sent)
                return FakeResponse('b', second_sent, first_sent)

            async def aclose(self):
                self.closed = True

        class FakeEventSource:
            def __init__(self, resp):
                self.resp = resp

            async def aiter_sse(self):
                tag = self.resp.tag
                yield FakeEvent(json.dumps({'choices': [{'delta': {'content': f'{tag}-1'}}]}))
                self.resp.send_evt.set()
                await asyncio.wait_for(self.resp.wait_evt.wait(), timeout=2.0)
                yield FakeEvent(json.dumps({'choices': [{'delta': {'content': f'{tag}-2'}}]}))
                yield FakeEvent('[DONE]')

        fake_models = {
            'model-a': {
                'id': 'model-a',
                '_raw_model_id': 'model-a',
                '_custom_endpoint': endpoint('A'),
                '_endpoint_name': 'A'
            },
            'model-b': {
                'id': 'model-b',
                '_raw_model_id': 'model-b',
                '_custom_endpoint': endpoint('B'),
                '_endpoint_name': 'B'
            }
        }
        clients = []

        def make_client(_timeout):
            client = FakeClient()
            clients.append(client)
            return client

        async def fake_resolve(model_id):
            return fake_models[model_id]

        async def drain(model_id):
            gen = await endpoints.create_chat_completions(
                {'model': model_id, 'messages': [{'role': 'user', 'content': model_id}], 'stream': True},
                stream=True
            )
            chunks = []
            async for chunk in gen:
                chunks.append(chunk)
            return chunks

        async def run():
            return await asyncio.gather(drain('model-a'), drain('model-b'))

        with mock.patch.object(endpoints, '_resolve_model', new=fake_resolve), \
                mock.patch.object(endpoints, '_client', side_effect=make_client), \
                mock.patch.object(endpoints.httpx_sse, 'EventSource', FakeEventSource):
            stream_a, stream_b = asyncio.run(run())

        self.assertEqual(stream_a[-1], 'data: [DONE]\n\n')
        self.assertEqual(stream_b[-1], 'data: [DONE]\n\n')
        self.assertIn('a-1', stream_a[0])
        self.assertIn('a-2', stream_a[1])
        self.assertIn('b-1', stream_b[0])
        self.assertIn('b-2', stream_b[1])
        self.assertTrue(all(c.closed for c in clients))


@unittest.skipUnless(HAS_FASTAPI, 'FastAPI is not installed')
class ProviderGroupTests(unittest.TestCase):
    def test_inactive_endpoint_adds_no_group(self):
        from src.server import _merged_providers
        settings = {'providers': [], 'custom_endpoints': [endpoint('On'), endpoint('Off', enabled=False)]}
        self.assertEqual([p['id'] for p in _merged_providers(settings)], ['On'])


if __name__ == '__main__':
    unittest.main()
