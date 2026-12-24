import asyncio
from datetime import UTC, datetime
from uuid import UUID

from fastapi import HTTPException

from auth.key_service import CreateKeyBody, DangerVersionBody, KeyServiceError, create_key, delete_key, list_keys
from auth.session import _business_user_from_claims
from routing.route_policy import convert_model_name_to_standard_name
from utils.billing import is_model_priced
from utils.medbuddy_tiers import resolve_tier
from utils.public_catalog import build_mobius_catalog

from .agent_config_keys import ModelKeyLeases
from .agent_config_grants import AgentConfigGrants

ENDPOINTS = {'codex': '/v1/responses', 'claude-code': '/v1/messages'}
KEY_NAME = 'Mobius agent (managed lease)'


def _targets() -> dict[tuple[str, str], str]:
    targets = {}
    for model in build_mobius_catalog()['data']:
        for entry in model['mobius']['harnesses']:
            harness = entry['id']
            if harness not in ENDPOINTS or entry['endpoint_path'] != ENDPOINTS[harness]:
                continue
            try:
                target = convert_model_name_to_standard_name(resolve_tier(model['id'], ENDPOINTS[harness]))
            except HTTPException as error:
                if error.status_code != 404:
                    raise
                continue
            if is_model_priced(target):
                targets[(model['id'], harness)] = target
    return targets


async def catalog() -> set[tuple[str, str]]:
    return set(await asyncio.to_thread(_targets))


async def _provision(grants: AgentConfigGrants, subject: UUID, target: str, expires_at: datetime) -> str:
    try:
        now = datetime.now(UTC)
        owned = await asyncio.to_thread(grants.owned_keys, str(subject))
        for item in (await list_keys(subject))['items']:
            if item['id'] in owned and item['expires_at'] is not None and item['expires_at'] <= now:
                try:
                    await delete_key(subject, item['id'], DangerVersionBody(
                        settings_version=item['settings_version'], confirm_last_active=True,
                    ))
                except KeyServiceError as error:
                    if error.code == 'api_key_version_conflict':
                        continue
                    if error.code != 'api_key_not_found':
                        raise
                await asyncio.to_thread(grants.forget_key, str(subject), item['id'])
        # role='partner': account-only 模式只认 admin / 桌面设备 Key, 自助签发的 user Key
        # 不进鉴权快照 (api_key_invalid). 该角色只能经本内部网关签发, 明文只回给 Mobius 服务端.
        # role='partner': account-only mode only admits admin or desktop-device keys, so a
        # self-service user key never enters the auth snapshot. Only this internal gateway
        # issues the role, and the plaintext goes back to the Mobius server alone.
        result = await create_key(subject, CreateKeyBody(
            name=KEY_NAME, model_whitelist=[target], expires_at=expires_at,
        ), role='partner')
    except KeyServiceError as error:
        raise HTTPException(error.status_code, detail={'code': error.code, 'message': error.message}) from error
    await asyncio.to_thread(grants.remember_key, str(subject), result['api_key']['id'])
    return result['api_key_plaintext']


def key_issuer(grants: AgentConfigGrants, encryption_key: str):
    async def provision(subject: UUID, target: str, expires_at: datetime) -> str:
        return await _provision(grants, subject, target, expires_at)

    leases = ModelKeyLeases(provision, grants.db_path, encryption_key)

    async def issue(subject: UUID, model: str, harness: str) -> str:
        target = (await asyncio.to_thread(_targets)).get((model, harness))
        if target is None:
            raise HTTPException(422, detail='Model is no longer available')
        account = await _business_user_from_claims({'sub': str(subject)}, include_wallet=False)
        return await leases.issue(account['id'], target)

    return issue
