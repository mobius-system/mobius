import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

from cryptography.fernet import Fernet

from deploy.nutshellai.agent_config_grants import AgentConfigGrants


class MedBuddyAdapterTest(unittest.IsolatedAsyncioTestCase):
    async def test_resolves_billing_owner_and_limits_key_to_harness_target(self):
        subject, account = uuid4(), uuid4()
        create_key = AsyncMock(return_value={'api_key': {'id': 47}, 'api_key_plaintext': 'fixture'})
        lookup_account = AsyncMock(return_value={'id': account})
        endpoints = {'/v1/responses': 'codex-target', '/v1/messages': 'claude-target'}
        dependencies = {
            'auth.key_service': SimpleNamespace(
                CreateKeyBody=SimpleNamespace, DangerVersionBody=SimpleNamespace,
                KeyServiceError=RuntimeError, create_key=create_key, delete_key=AsyncMock(),
                list_keys=AsyncMock(return_value={'items': []}),
            ),
            'auth.session': SimpleNamespace(_business_user_from_claims=lookup_account),
            'routing.route_policy': SimpleNamespace(convert_model_name_to_standard_name=lambda name: name),
            'utils.billing': SimpleNamespace(is_model_priced=Mock(return_value=True)),
            'utils.medbuddy_tiers': SimpleNamespace(resolve_tier=lambda _alias, path: endpoints[path]),
            'utils.public_catalog': SimpleNamespace(build_mobius_catalog=lambda: {'data': [{
                'id': 'public-model', 'mobius': {'harnesses': [
                    {'id': 'codex', 'endpoint_path': '/v1/responses'},
                    {'id': 'claude-code', 'endpoint_path': '/v1/messages'},
                ]},
            }]}),
        }
        spec = importlib.util.spec_from_file_location(
            'deploy.nutshellai._test_adapter', Path(__file__).with_name('medbuddy_adapter.py'),
        )
        adapter = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, dependencies):
            spec.loader.exec_module(adapter)
        with tempfile.TemporaryDirectory() as directory:
            grants = AgentConfigGrants(Path(directory) / 'config.sqlite')
            grants.initialize()
            issue = adapter.key_issuer(grants, Fernet.generate_key().decode('ascii'))
            self.assertEqual(await issue(subject, 'public-model', 'claude-code'), 'fixture')
            lookup_account.assert_awaited_once_with({'sub': str(subject)}, include_wallet=False)
            owner, body = create_key.await_args.args
            self.assertEqual(owner, account)
            self.assertEqual(create_key.await_args.kwargs, {'role': 'partner'})
            self.assertEqual(body.model_whitelist, ['claude-target'])
            self.assertEqual(grants.owned_keys(str(subject)), set())
            self.assertEqual(grants.owned_keys(str(account)), {47})
