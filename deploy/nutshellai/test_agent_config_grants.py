import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from agent_config_grants import AgentConfigGrants


class AgentConfigGrantTest(unittest.TestCase):
    def test_grant_is_bound_to_partner_and_subject_and_expires(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'auth.sqlite'
            store = AgentConfigGrants(path)
            store.initialize()
            first = store.issue('instance-a', 'account-a')
            second = store.issue('instance-a', 'account-a')
            self.assertNotEqual(first, second)
            self.assertTrue(store.allows(first, 'instance-a', 'account-a'))
            self.assertFalse(store.allows(first, 'instance-b', 'account-a'))
            self.assertFalse(store.allows(first, 'instance-a', 'account-b'))
            self.assertFalse(store.allows('account-a', 'instance-a', 'account-a'))
            with closing(sqlite3.connect(path)) as conn, conn:
                entries = list(conn.execute('SELECT digest FROM agent_config_grants'))
                self.assertNotIn((first,), entries)
                conn.execute('UPDATE agent_config_grants SET expires_at = 0')
            self.assertFalse(store.allows(first, 'instance-a', 'account-a'))

    def test_key_ownership_is_bound_to_account(self):
        with tempfile.TemporaryDirectory() as directory:
            store = AgentConfigGrants(Path(directory) / 'auth.sqlite')
            store.initialize()
            store.remember_key('account-a', 12)
            self.assertEqual(store.owned_keys('account-a'), {12})
            self.assertEqual(store.owned_keys('account-b'), set())
            store.forget_key('account-b', 12)
            self.assertEqual(store.owned_keys('account-a'), {12})
            store.forget_key('account-a', 12)
            self.assertEqual(store.owned_keys('account-a'), set())
