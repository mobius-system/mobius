"""NutshellAI 周期密钥 (role=weekly-avail-key): 每个用户一把, 7 天自动轮换, 可在控制台手动刷新。

明文不落库: ``sk-nutshellai-<hex>`` = HMAC-SHA256(pepper, ``weekly-avail-key-v1:{user_id}:{generation}``)。
库里只存 hash 与 generation, 所以随时可以重新算出明文显示给用户; 刷新或到期 = 作废旧行并插入新行,
旧串立即失效。该角色只用于推理网关, account-only 的鉴权快照显式放行; 原有的 user / admin Key
逻辑一行不动。

NutshellAI weekly key (role=weekly-avail-key): one per user, rotated every 7 days and on demand.
The plaintext is never stored; the database keeps only its hash and the generation, so the console can
recompute and show it at any time. Rotation soft-deletes the old row and inserts a new one, which
invalidates the old string at once. The role is admitted explicitly by the account-only auth snapshot
and existing user / admin key logic is untouched.
"""
from __future__ import annotations

import hashlib
import hmac
import secrets
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Response

from auth.session import current_account
from utils.auth_cache import hash_api_key
from utils.storage import get_pg_backend

WEEKLY_KEY_ROLE = 'weekly-avail-key'
WEEKLY_KEY_NAME = 'NutshellAI 周期密钥'
WEEKLY_KEY_PREFIX = 'sk-nutshellai-'
WEEKLY_KEY_TTL = timedelta(days=7)
PRIVATE_HEADERS = {'Cache-Control': 'private, no-store', 'Pragma': 'no-cache'}

router = APIRouter(prefix='/api/self/weekly-avail-key', tags=['weekly-avail-key'])


def weekly_key_plaintext(pepper: str, user_id, generation: str) -> str:
    value = f'weekly-avail-key-v1:{user_id}:{generation}'
    return WEEKLY_KEY_PREFIX + hmac.new(pepper.encode(), value.encode(), hashlib.sha256).hexdigest()


async def _insert_key(conn, user_id, *, pepper: str, now: datetime):
    expires_at = now + WEEKLY_KEY_TTL
    generation = secrets.token_hex(32)
    plaintext = weekly_key_plaintext(pepper, user_id, generation)
    key_hash = hash_api_key(plaintext, pepper)
    key_id = await conn.fetchval('''
        insert into public.api_keys(user_id, key_hash, key_prefix, name, role, status, expires_at, generation)
        values($1,$2,$3,$4,$5,'active',$6,$7) returning id
    ''', user_id, key_hash, plaintext[:11], WEEKLY_KEY_NAME, WEEKLY_KEY_ROLE, expires_at, generation)
    return key_id, plaintext, expires_at, key_hash


async def ensure_weekly_key(conn, user_id, *, pepper: str, rotate: bool = False):
    """Return ``(key_id, plaintext, expires_at, changed, revoked)``. The caller owns the transaction.

    ``revoked`` is ``(old_key_id, old_key_hash)`` when a previous row was replaced, else ``None``.
    锁住账户行后按 (user_id, role) 查找; 不存在则创建, 已过期或 ``rotate`` 则作废旧行并换新 generation,
    否则用库里存的 generation 重算明文。
    Lock the owner row, then find the live key by (user_id, role): create it, replace it when expired
    or requested, or recompute the plaintext from the stored generation.
    """
    now = datetime.now(UTC)
    owner = await conn.fetchval(
        "select id from public.users where id=$1 and status='active' and deleted_at is null for update",
        user_id,
    )
    if owner is None:
        raise HTTPException(403, detail={'code': 'account_inactive', 'message': '账户状态异常'}, headers=PRIVATE_HEADERS)
    current = await conn.fetchrow('''
        select id, key_hash, generation, expires_at from public.api_keys
        where user_id=$1 and role=$2 and deleted_at is null
        order by id desc limit 1 for update
    ''', user_id, WEEKLY_KEY_ROLE)
    if (current is not None and not rotate and current['generation']
            and current['expires_at'] is not None and current['expires_at'] > now):
        plaintext = weekly_key_plaintext(pepper, user_id, current['generation'])
        return current['id'], plaintext, current['expires_at'], False, None

    backend = get_pg_backend()
    revoked = None
    if current is not None:
        # 旧行先软删除, 部分唯一索引要求同一用户只有一条未删除的周期密钥; 之后旧 hash 立即移出快照.
        # Soft-delete the old row first: the partial unique index allows one live weekly key per
        # user, then drop the old hash from the auth snapshot immediately.
        await conn.execute('''
            update public.api_keys
            set status='disabled', deleted_at=now(),
                settings_version=settings_version+1, updated_at=now()
            where id=$1 and user_id=$2 and deleted_at is null
        ''', current['id'], user_id)
        revoked = (current['id'], str(current['key_hash']))
        await backend.notify_key_auth_change(conn, current['id'], user_id, revoked[1])
    key_id, plaintext, expires_at, key_hash = await _insert_key(conn, user_id, pepper=pepper, now=now)
    await backend.notify_key_auth_change(conn, key_id, user_id, key_hash)
    return key_id, plaintext, expires_at, True, revoked


async def _publish(backend, key_id, user_id, key_hash: str, revoked, pool) -> None:
    if revoked is not None:
        await backend.refresh_key_snapshot_after_write(
            revoked[0], user_id, key_hash=revoked[1], pool=pool)
    await backend.refresh_key_snapshot_after_write(key_id, user_id, key_hash=key_hash, pool=pool)


async def issue_weekly_key(user_id) -> str:
    """Return the user's current weekly key plaintext for the server-side gateway adapter."""
    backend = get_pg_backend()
    pool = await backend._get_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            key_id, plaintext, expires_at, changed, revoked = await ensure_weekly_key(
                conn, user_id, pepper=backend._pepper, rotate=False)
    if changed:
        await _publish(backend, key_id, user_id, hash_api_key(plaintext, backend._pepper), revoked, pool)
    return plaintext


async def _serve(response: Response, user: dict, *, rotate: bool) -> dict:
    backend = get_pg_backend()
    pool = await backend._get_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            key_id, plaintext, expires_at, changed, revoked = await ensure_weekly_key(
                conn, user['id'], pepper=backend._pepper, rotate=rotate)
    if changed:
        await _publish(backend, key_id, user['id'], hash_api_key(plaintext, backend._pepper), revoked, pool)
    response.headers.update(PRIVATE_HEADERS)
    return {
        'api_key': plaintext,
        'role': WEEKLY_KEY_ROLE,
        'expires_at': expires_at.isoformat(),
        'rotated': changed,
    }


@router.get('')
async def get_weekly_key(response: Response, user: dict = Depends(current_account)):
    return await _serve(response, user, rotate=False)


@router.post('/rotate', status_code=201)
async def rotate_weekly_key(response: Response, user: dict = Depends(current_account)):
    return await _serve(response, user, rotate=True)
