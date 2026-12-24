from uuid import UUID

import httpx
from fastapi import HTTPException

from .internal_gateway import PREFIX


class GatewayClient:
    def __init__(self, port: int, secret: str):
        if not 1 <= port <= 65535 or len(secret) < 32:
            raise ValueError('Invalid internal gateway configuration')
        self.origin = f'http://127.0.0.1:{port}'
        self.authorization = f'Bearer {secret}'

    async def _request(self, path: str, payload: dict | None = None):
        try:
            async with httpx.AsyncClient(base_url=self.origin, timeout=8, trust_env=False) as client:
                response = await client.request(
                    'GET' if payload is None else 'POST', PREFIX + path, json=payload,
                    headers={'Authorization': self.authorization},
                )
            if response.status_code in (402, 409, 422):
                raise HTTPException(response.status_code, detail='Model or billing account unavailable')
            response.raise_for_status()
            return response.json()
        except (httpx.HTTPError, ValueError):
            raise HTTPException(503, detail='Model configuration gateway unavailable') from None

    async def catalog(self) -> set[tuple[str, str]]:
        rows = await self._request('/models')
        if not isinstance(rows, list) or not all(
            isinstance(row, list) and len(row) == 2 and all(isinstance(value, str) for value in row)
            for row in rows
        ):
            raise HTTPException(503, detail='Invalid model configuration catalog')
        return {(model, harness) for model, harness in rows}

    async def issue_key(self, subject: UUID, model: str, harness: str) -> str:
        data = await self._request('/key', {'subject': str(subject), 'model': model, 'harness': harness})
        credential = data.get('credential') if isinstance(data, dict) else None
        if not isinstance(credential, str):
            raise HTTPException(503, detail='Model credential unavailable')
        return credential
