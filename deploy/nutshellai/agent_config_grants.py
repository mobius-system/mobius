import hashlib
import re
import secrets
import sqlite3
import time
from contextlib import closing
from pathlib import Path


class AgentConfigGrants:
    def __init__(self, db_path: Path, *, ttl_seconds: int = 7 * 86400):
        self.db_path = db_path
        self.ttl_seconds = ttl_seconds

    def _connect(self):
        return closing(sqlite3.connect(self.db_path, timeout=5))

    def initialize(self):
        with self._connect() as conn, conn:
            conn.execute('''CREATE TABLE IF NOT EXISTS agent_config_grants (
                digest TEXT PRIMARY KEY,
                partner TEXT NOT NULL,
                subject TEXT NOT NULL,
                expires_at INTEGER NOT NULL
            )''')
            conn.execute('CREATE INDEX IF NOT EXISTS agent_config_grant_expiry ON agent_config_grants(expires_at)')
            conn.execute('''CREATE TABLE IF NOT EXISTS agent_config_issued_keys (
                subject TEXT NOT NULL,
                key_id INTEGER NOT NULL,
                PRIMARY KEY (subject, key_id)
            )''')

    def remember_key(self, subject: str, key_id: int):
        with self._connect() as conn, conn:
            conn.execute('INSERT OR IGNORE INTO agent_config_issued_keys VALUES (?, ?)', (subject, key_id))

    def owned_keys(self, subject: str) -> set[int]:
        with self._connect() as conn:
            return {row[0] for row in conn.execute('SELECT key_id FROM agent_config_issued_keys WHERE subject = ?', (subject,))}

    def forget_key(self, subject: str, key_id: int):
        with self._connect() as conn, conn:
            conn.execute('DELETE FROM agent_config_issued_keys WHERE subject = ? AND key_id = ?', (subject, key_id))

    def issue(self, partner: str, subject: str) -> str:
        grant = secrets.token_urlsafe(32)
        digest = hashlib.sha256(grant.encode('ascii')).hexdigest()
        now = int(time.time())
        with self._connect() as conn, conn:
            conn.execute('DELETE FROM agent_config_grants WHERE expires_at <= ?', (now,))
            conn.execute('INSERT INTO agent_config_grants VALUES (?, ?, ?, ?)',
                         (digest, partner, subject, now + self.ttl_seconds))
        return grant

    def allows(self, grant: str, partner: str, subject: str) -> bool:
        if not re.fullmatch(r'[A-Za-z0-9_-]{43}', grant):
            return False
        digest = hashlib.sha256(grant.encode('ascii')).hexdigest()
        with self._connect() as conn:
            return conn.execute('''SELECT 1 FROM agent_config_grants
                WHERE digest = ? AND partner = ? AND subject = ? AND expires_at > ?''',
                                (digest, partner, subject, int(time.time()))).fetchone() is not None
