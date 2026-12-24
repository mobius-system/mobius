import unittest
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from deploy.nutshellai.internal_gateway import PREFIX, build_internal_router


class InternalGatewayTest(unittest.TestCase):
    def test_only_authenticated_loopback_can_issue_key(self):
        calls = []
        subject = uuid4()
        secret = 'fixture-' * 6

        async def catalog():
            return {('test-model', 'codex')}

        async def issue(owner, model, harness):
            calls.append((owner, model, harness))
            return 'sk-fixture_only_1234567890'

        app = FastAPI()
        app.include_router(build_internal_router(secret=secret, catalog=catalog, issue_key=issue))
        payload = {'subject': str(subject), 'model': 'test-model', 'harness': 'codex'}
        headers = {'Authorization': f'Bearer {secret}', 'Host': 'localhost'}
        with TestClient(app, client=('198.51.100.10', 20000)) as client:
            self.assertEqual(client.post(PREFIX + '/key', headers=headers, json=payload).status_code, 401)
        with TestClient(app, client=('127.0.0.1', 20000)) as client:
            self.assertFalse(any(path.startswith(PREFIX) for path in client.get('/openapi.json').json()['paths']))
            self.assertEqual(client.post(PREFIX + '/key', json=payload).status_code, 401)
            self.assertEqual(client.post(PREFIX + '/key', headers={**headers, 'Host': 'example.com'}, json=payload).status_code, 401)
            self.assertEqual(client.post(PREFIX + '/key', headers=headers, json={**payload, 'harness': 'other'}).status_code, 422)
            self.assertEqual(calls, [])
            self.assertEqual(client.get(PREFIX + '/models', headers=headers).json(), [['test-model', 'codex']])
            response = client.post(PREFIX + '/key', headers=headers, json=payload)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers['cache-control'], 'private, no-store')
        self.assertEqual(calls, [(subject, 'test-model', 'codex')])
