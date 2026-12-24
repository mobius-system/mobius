import asyncio
import fcntl
import hashlib
import os
import sqlite3
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager, closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import UUID

from cryptography.fernet import Fernet, InvalidToken
from fastapi import HTTPException


class ModelKeyLeases:
    def __init__(self, provision: Callable[[UUID, str, datetime], Awaitable[str]], database: Path, encryption_key: str):
        self.provision = provision
        self.database = database.resolve()
        self.cipher = Fernet(encryption_key.encode('ascii'))
        self.lock_dir = self.database.with_name(self.database.name + '.lease-locks')
        self.lock_dir.mkdir(mode=0o700, exist_ok=True)
        if self.lock_dir.stat().st_mode & 0o077:
            raise ValueError('Model key lease lock directory must be private')
        with closing(sqlite3.connect(self.database)) as conn, conn:
            conn.execute('''CREATE TABLE IF NOT EXISTS agent_config_key_leases (
                subject TEXT NOT NULL, model TEXT NOT NULL, credential BLOB NOT NULL,
                expires_at INTEGER NOT NULL, PRIMARY KEY (subject, model)
            )''')

    @asynccontextmanager
    async def _account_lock(self, subject: UUID):
        shard = hashlib.sha256(subject.bytes).digest()[0]
        handle = os.open(self.lock_dir / f'{shard:02x}', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            try:
                async with asyncio.timeout(5):
                    while True:
                        try:
                            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                            break
                        except BlockingIOError:
                            await asyncio.sleep(0.05)
            except TimeoutError:
                raise HTTPException(503, detail='Model key provisioning is busy') from None
            yield
        finally:
            os.close(handle)

    def _read(self, subject: UUID, model: str, fresh_after: datetime) -> str | None:
        with closing(sqlite3.connect(self.database)) as conn:
            row = conn.execute('''SELECT credential FROM agent_config_key_leases
                WHERE subject = ? AND model = ? AND expires_at > ?''',
                               (str(subject), model, int(fresh_after.timestamp()))).fetchone()
        if row is None:
            return None
        try:
            return self.cipher.decrypt(row[0]).decode('utf-8')
        except InvalidToken:
            raise HTTPException(503, detail='Stored model key lease is unavailable') from None

    def _store(self, subject: UUID, model: str, credential: str, expires_at: datetime):
        with closing(sqlite3.connect(self.database)) as conn, conn:
            conn.execute('DELETE FROM agent_config_key_leases WHERE expires_at <= ?',
                         (int(datetime.now(UTC).timestamp()),))
            conn.execute('INSERT OR REPLACE INTO agent_config_key_leases VALUES (?, ?, ?, ?)',
                         (str(subject), model, self.cipher.encrypt(credential.encode('utf-8')),
                          int(expires_at.timestamp())))

    async def issue(self, subject: UUID, model: str) -> str:
        async with self._account_lock(subject):
            now = datetime.now(UTC)
            lease = await asyncio.to_thread(self._read, subject, model, now + timedelta(hours=1))
            if lease is not None:
                return lease
            expires_at = now + timedelta(hours=2)
            credential = await self.provision(subject, model, expires_at)
            self._store(subject, model, credential, expires_at)
            return credential
