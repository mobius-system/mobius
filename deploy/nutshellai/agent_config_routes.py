import asyncio
import json
import re
from collections.abc import Awaitable, Callable
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel, ConfigDict, Field

from .agent_config_grants import AgentConfigGrants

MODEL_PATTERN = r'^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'
Harness = Literal['codex', 'claude-code']


class ModelRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    subject: UUID
    model: str = Field(pattern=MODEL_PATTERN)
    harness: Harness


class ConfigRequest(ModelRequest):
    grant: str = Field(pattern=r'^[A-Za-z0-9_-]{43}$')


def build_router(
    *, grants: AgentConfigGrants, require_partner: Callable,
    catalog: Callable[[], Awaitable[set[tuple[str, str]]]],
    issue_key: Callable[[UUID, str, str], Awaitable[str]],
    model_origin: str,
) -> APIRouter:
    router = APIRouter(prefix='/agent-config')

    @router.get('/get-models')
    async def get_models(_partner: str = Depends(require_partner)):
        return [{'id': model, 'harness': harness} for model, harness in sorted(await catalog())]

    @router.post('/get-config', response_class=PlainTextResponse)
    async def get_config(body: ConfigRequest, partner: str = Depends(require_partner)):
        if not await asyncio.to_thread(grants.allows, body.grant, partner, str(body.subject)):
            raise HTTPException(403, detail={'code': 'billing_grant_invalid', 'message': 'Billing authorization expired or invalid'})
        if (body.model, body.harness) not in await catalog():
            raise HTTPException(422, detail='Model is unavailable for this harness')
        key = await issue_key(body.subject, body.model, body.harness)
        if not re.fullmatch(r'sk-[A-Za-z0-9_-]{16,256}', key):
            raise HTTPException(503, detail='Model credential unavailable')
        if body.harness == 'codex':
            config = '\n'.join([
                'model_provider = "nutshellai"', f'model = {json.dumps(body.model)}', '',
                '[model_providers.nutshellai]', 'name = "NutshellAI"',
                f'base_url = {json.dumps(model_origin + "/v1")}', 'wire_api = "responses"',
                f'api_key = {json.dumps(key)}', '',
            ])
        else:
            config = json.dumps({'model': body.model, 'env': {
                'ANTHROPIC_BASE_URL': model_origin, 'ANTHROPIC_AUTH_TOKEN': key,
            }})
        return PlainTextResponse(config, headers={'Cache-Control': 'private, no-store'})

    return router
