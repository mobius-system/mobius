import importlib.util
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4


class MedBuddyAdapterTest(unittest.IsolatedAsyncioTestCase):
    async def load_adapter(self, *, issue_weekly_key, lookup_account):
        endpoints = {'/v1/responses': 'codex-target', '/v1/messages': 'claude-target'}
        dependencies = {
            'auth.session': SimpleNamespace(_business_user_from_claims=lookup_account),
            'auth.weekly_key': SimpleNamespace(issue_weekly_key=issue_weekly_key),
            'routing.route_policy': SimpleNamespace(convert_model_name_to_standard_name=lambda name: name),
            'utils.billing': SimpleNamespace(is_model_priced=Mock(return_value=True)),
            'utils.medbuddy_tiers': SimpleNamespace(resolve_tier=lambda _alias, path: endpoints[path]),
            'utils.public_catalog': SimpleNamespace(build_mobius_catalog=lambda: {'data': [{
                'id': 'public-model', 'mobius': {'harnesses': [
                    {'id': 'codex', 'endpoint_path': '/v1/responses'},
                    {'id': 'claude-code', 'endpoint_path': '/v1/messages'},
                    {'id': 'unsupported', 'endpoint_path': '/v1/other'},
                ]},
            }]}),
        }
        spec = importlib.util.spec_from_file_location(
            'deploy.nutshellai._test_adapter', Path(__file__).with_name('medbuddy_adapter.py'),
        )
        adapter = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, dependencies):
            spec.loader.exec_module(adapter)
        return adapter

    async def test_returns_the_accounts_persistent_weekly_key(self):
        subject, account = uuid4(), uuid4()
        lookup_account = AsyncMock(return_value={'id': account})
        issue_weekly_key = AsyncMock(return_value='sk-nutshellai-' + 'a' * 64)
        adapter = await self.load_adapter(issue_weekly_key=issue_weekly_key, lookup_account=lookup_account)
        self.assertEqual(await adapter.catalog(), {('public-model', 'codex'), ('public-model', 'claude-code')})
        issue = adapter.key_issuer()
        plaintext = await issue(subject, 'public-model', 'claude-code')
        self.assertEqual(plaintext, 'sk-nutshellai-' + 'a' * 64)
        lookup_account.assert_awaited_once_with({'sub': str(subject)}, include_wallet=False)
        issue_weekly_key.assert_awaited_once_with(account)

    async def test_rejects_models_outside_the_supported_catalog(self):
        lookup_account = AsyncMock(return_value={'id': uuid4()})
        issue_weekly_key = AsyncMock()
        adapter = await self.load_adapter(issue_weekly_key=issue_weekly_key, lookup_account=lookup_account)
        issue = adapter.key_issuer()
        for model, harness in (('unknown', 'claude-code'), ('public-model', 'unsupported')):
            with self.assertRaises(Exception) as error:
                await issue(uuid4(), model, harness)
            self.assertEqual(getattr(error.exception, 'status_code', None), 422)
        lookup_account.assert_not_awaited()
        issue_weekly_key.assert_not_awaited()
