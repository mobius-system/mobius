/**
 * skill-market/auth.ts — OAuth 2.0 Client Credentials 令牌管理.
 *
 * 生产令牌有效期 3600s; 提前 120s 刷新, 并发请求共用同一个 Promise,
 * 避免每个目录请求都打一次令牌端点.
 */
import { getMarketConfig } from './config';
import { MarketError } from './errors';

const TOKEN_SCOPE = 'catalog:read package:download submission:write submission:read';
const REFRESH_AHEAD_MS = 120_000;

type TokenCache = { token: string; expiresAt: number; scope: string };

let tokenCache: TokenCache | null = null;
let inflight: Promise<string> | null = null;

async function requestToken(): Promise<string> {
  const cfg = getMarketConfig();
  if (!cfg.configured) {
    throw new MarketError(503, 'market_not_configured', '技能市场未配置应用密钥');
  }
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    scope: TOKEN_SCOPE,
  });
  const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`, 'utf8').toString('base64');
  let response: Response;
  try {
    response = await fetch(`${cfg.apiBase}/oauth/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body,
    });
  } catch (error: any) {
    throw new MarketError(502, 'market_unreachable', `无法连接技能市场: ${error?.message || error}`);
  }
  const text = await response.text();
  let data: any = null;
  try { data = JSON.parse(text); } catch { /* 非 JSON 错误体 */ }
  if (!response.ok || !data?.access_token) {
    const code = data?.error || `token_http_${response.status}`;
    throw new MarketError(
      response.status === 401 || response.status === 400 ? 502 : response.status,
      String(code),
      data?.error_description || data?.message || '技能市场令牌获取失败',
    );
  }
  tokenCache = {
    token: String(data.access_token),
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
    scope: String(data.scope || TOKEN_SCOPE),
  };
  return tokenCache.token;
}

export async function getAccessToken(force = false): Promise<string> {
  if (!force && tokenCache && tokenCache.expiresAt - REFRESH_AHEAD_MS > Date.now()) {
    return tokenCache.token;
  }
  if (inflight) return inflight;
  inflight = requestToken().finally(() => { inflight = null; });
  return inflight;
}

export function clearAccessToken(): void {
  tokenCache = null;
}

/** 测试/排障用: 不返回令牌本身. */
export function tokenStatus() {
  return tokenCache
    ? { cached: true, expires_at: new Date(tokenCache.expiresAt).toISOString(), scope: tokenCache.scope }
    : { cached: false };
}
