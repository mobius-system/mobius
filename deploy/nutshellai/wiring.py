import os
from pathlib import Path
from urllib.parse import urlsplit

from .agent_config_grants import AgentConfigGrants


def enabled() -> bool:
    return os.environ.get('MOBIUS_AGENT_CONFIG_ENABLED') == '1'


def _settings():
    database = Path(os.environ['MOBIUS_AGENT_CONFIG_DB'])
    if not database.is_absolute():
        raise ValueError('MOBIUS_AGENT_CONFIG_DB must be absolute')
    secret = os.environ['MOBIUS_AGENT_CONFIG_INTERNAL_SECRET']
    if len(secret) < 32:
        raise ValueError('An internal gateway secret is required')
    grants = AgentConfigGrants(database)
    grants.initialize()
    return grants, secret


def mount_gateway(app):
    if not enabled():
        return
    from .internal_gateway import build_internal_router
    from .medbuddy_adapter import catalog, key_issuer

    grants, secret = _settings()
    issue_key = key_issuer(grants, os.environ['MOBIUS_AGENT_CONFIG_LEASE_KEY'])
    app.include_router(build_internal_router(secret=secret, catalog=catalog, issue_key=issue_key))


def mount_nutshellai(app, require_partner):
    if not enabled():
        return None
    from .agent_config_routes import build_router
    from .gateway_client import GatewayClient

    model_origin = os.environ.get('MOBIUS_AGENT_CONFIG_MODEL_ORIGIN', 'https://live.nutshellai.cn').rstrip('/')
    origin = urlsplit(model_origin)
    if (origin.scheme != 'https' or not origin.hostname or origin.username is not None or
            origin.path or origin.query or origin.fragment):
        raise ValueError('MOBIUS_AGENT_CONFIG_MODEL_ORIGIN must be an HTTPS origin')
    grants, secret = _settings()
    gateway = GatewayClient(7591, secret)
    app.include_router(build_router(grants=grants, require_partner=require_partner, catalog=gateway.catalog,
                                    issue_key=gateway.issue_key, model_origin=model_origin))
    return grants
