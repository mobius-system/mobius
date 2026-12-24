import asyncio
import importlib
import pkgutil
from functools import lru_cache
from uuid import UUID

from fastapi import HTTPException

from auth.session import _business_user_from_claims
from auth.weekly_key import issue_weekly_key
from routing.route_policy import convert_model_name_to_standard_name
from utils.billing import is_model_priced
from utils.public_catalog import build_mobius_catalog


@lru_cache(maxsize=1)
def tier_resolver():
    # Discover the gateway's product-tier resolver module by its stable role instead of a vendor name.
    import utils
    for item in pkgutil.iter_modules(utils.__path__):
        if not item.name.endswith('_tiers'):
            continue
        resolver = getattr(importlib.import_module(f'utils.{item.name}'), 'resolve_tier', None)
        if callable(resolver):
            return resolver
    raise RuntimeError('Gateway tier resolver is unavailable')

ENDPOINTS = {'codex': '/v1/responses', 'claude-code': '/v1/messages'}


def _targets() -> dict[tuple[str, str], str]:
    targets = {}
    for model in build_mobius_catalog()['data']:
        for entry in model['mobius']['harnesses']:
            harness = entry['id']
            if harness not in ENDPOINTS or entry['endpoint_path'] != ENDPOINTS[harness]:
                continue
            try:
                target = convert_model_name_to_standard_name(tier_resolver()(model['id'], ENDPOINTS[harness]))
            except HTTPException as error:
                if error.status_code != 404:
                    raise
                continue
            if is_model_priced(target):
                targets[(model['id'], harness)] = target
    return targets


async def catalog() -> set[tuple[str, str]]:
    return set(await asyncio.to_thread(_targets))


def key_issuer():
    # 每个用户在 NutshellAI 有一把持久的 weekly-avail-key (sk-nutshellai-*), 由
    # auth/weekly_key.py 按需创建并每 7 天轮换. get-config 直接返回这把明文, 不再签发
    # 短期租约 Key; 用量照常记在该用户账上, 鉴权快照显式放行该角色.
    # Every user has one persistent weekly-avail-key (sk-nutshellai-*) in NutshellAI, created on
    # demand and rotated weekly by auth/weekly_key.py. get-config returns that plaintext directly
    # instead of minting short-lived lease keys; usage still bills the user, and the account-only
    # auth snapshot admits the role explicitly.
    async def issue(subject: UUID, model: str, harness: str) -> str:
        target = (await asyncio.to_thread(_targets)).get((model, harness))
        if target is None:
            raise HTTPException(422, detail='Model is no longer available')
        account = await _business_user_from_claims({'sub': str(subject)}, include_wallet=False)
        return await issue_weekly_key(account['id'])

    return issue
