from hmac import compare_digest

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import JSONResponse

from .agent_config_routes import ModelRequest

PREFIX = '/internal/mobius-agent-config'
PRIVATE_HEADERS = {'Cache-Control': 'private, no-store'}


def build_internal_router(*, secret, catalog, issue_key):
    if len(secret) < 32:
        raise ValueError('An internal gateway secret is required')
    expected = f'Bearer {secret}'.encode()

    async def authenticate(request: Request, authorization: str = Header('')):
        if (request.client is None or request.client.host not in ('127.0.0.1', '::1')
                or request.headers.get('host') != 'localhost'
                or not compare_digest(authorization.encode(), expected)):
            raise HTTPException(401, detail='Internal gateway authentication required', headers=PRIVATE_HEADERS)

    router = APIRouter(prefix=PREFIX, dependencies=[Depends(authenticate)], include_in_schema=False)

    @router.get('/models')
    async def models():
        return JSONResponse(sorted(await catalog()), headers=PRIVATE_HEADERS)

    @router.post('/key')
    async def key(body: ModelRequest):
        credential = await issue_key(body.subject, body.model, body.harness)
        return JSONResponse({'credential': credential}, headers=PRIVATE_HEADERS)

    return router
