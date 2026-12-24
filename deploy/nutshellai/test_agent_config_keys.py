import asyncio
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from uuid import uuid4

from cryptography.fernet import Fernet

from deploy.nutshellai.agent_config_keys import ModelKeyLeases


class ModelKeyLeasesTest(unittest.IsolatedAsyncioTestCase):
    async def test_concurrent_reuse_is_scoped_and_near_expiry_refreshes(self):
        calls = []

        async def provision(subject, model, expires_at):
            calls.append((subject, model, expires_at))
            await asyncio.sleep(0)
            return f'fixture-key-{len(calls)}-{subject}-{model}'

        owner = uuid4()
        other = uuid4()
        with tempfile.TemporaryDirectory() as directory:
            database = Path(directory) / 'leases.sqlite'
            encryption_key = Fernet.generate_key().decode('ascii')
            store = ModelKeyLeases(provision, database, encryption_key)
            successor = ModelKeyLeases(provision, database, encryption_key)
            first, second = await asyncio.gather(store.issue(owner, 'model-a'), successor.issue(owner, 'model-a'))
            self.assertEqual(first, second)
            self.assertEqual(len(calls), 1)
            self.assertNotIn(first.encode('utf-8'), database.read_bytes())
            self.assertNotEqual(await successor.issue(other, 'model-a'), first)
            self.assertNotEqual(await successor.issue(owner, 'model-b'), first)
            with closing(sqlite3.connect(database)) as conn, conn:
                conn.execute('UPDATE agent_config_key_leases SET expires_at = 0 WHERE subject = ? AND model = ?',
                             (str(owner), 'model-a'))
            self.assertNotEqual(await successor.issue(owner, 'model-a'), first)
            self.assertEqual(len(calls), 4)
