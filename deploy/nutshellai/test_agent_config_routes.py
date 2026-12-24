import tempfile
import tomllib
import unittest
from pathlib import Path
from uuid import uuid4

from fastapi import FastAPI, Header, HTTPException
from fastapi.testclient import TestClient

from deploy.nutshellai.agent_config_grants import AgentConfigGrants
from deploy.nutshellai.agent_config_routes import build_router


class AgentConfigRouteTest(unittest.TestCase):
    def test_configuration_requires_grant_and_supported_harness_before_issuing(self):
        subject = uuid4()
        issued = []

        async def partner(authorization: str = Header('')):
            if authorization not in ('Bearer primary', 'Bearer secondary'):
                raise HTTPException(401)
            return authorization.split()[1]

        async def catalog():
            return {('test-model', 'codex'), ('test-model', 'claude-code')}

        async def issue_key(owner, model, harness):
            issued.append((owner, model, harness))
            return 'sk-fixture_only_1234567890'

        with tempfile.TemporaryDirectory() as directory:
            grants = AgentConfigGrants(Path(directory) / 'auth.sqlite')
            grants.initialize()
            grant = grants.issue('primary', str(subject))
            app = FastAPI()
            app.include_router(build_router(grants=grants, require_partner=partner, catalog=catalog,
                                            issue_key=issue_key, model_origin='https://example.test'))
            with TestClient(app) as client:
                primary = {'Authorization': 'Bearer primary'}
                payload = {'grant': grant, 'subject': str(subject), 'model': 'test-model', 'harness': 'codex'}
                route = '/agent-config/get-config'
                self.assertEqual(client.get('/agent-config/get-models').status_code, 401)
                self.assertEqual(len(client.get('/agent-config/get-models', headers=primary).json()), 2)
                self.assertEqual(client.post(route, json=payload).status_code, 401)
                self.assertEqual(client.post(route, headers={'Authorization': 'Bearer secondary'}, json=payload).status_code, 403)
                self.assertEqual(client.post(route, headers=primary, json={**payload, 'subject': str(uuid4())}).status_code, 403)
                self.assertEqual(client.post(route, headers=primary, json={**payload, 'model': 'missing'}).status_code, 422)
                self.assertEqual(issued, [])
                codex = client.post(route, headers=primary, json=payload)
                self.assertEqual(codex.status_code, 200)
                self.assertEqual(codex.headers['cache-control'], 'private, no-store')
                self.assertEqual(tomllib.loads(codex.text)['model_providers']['nutshellai']['wire_api'], 'responses')
                claude = client.post(route, headers=primary, json={**payload, 'harness': 'claude-code'})
                self.assertEqual(claude.status_code, 200)
                self.assertEqual(claude.json()['env']['ANTHROPIC_BASE_URL'], 'https://example.test')
                self.assertEqual(issued, [(subject, 'test-model', 'codex'), (subject, 'test-model', 'claude-code')])
