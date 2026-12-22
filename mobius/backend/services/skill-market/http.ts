/** 带 OAuth 的请求封装: 401 清令牌重试一次; JSON 错误统一转 MarketError. */
import { getMarketConfig } from './config';
import { clearAccessToken, getAccessToken } from './auth';
import { MarketError } from './errors';

/**
 * downloadPath 形如 /open/v1/skills/... (相对 API origin);
 * 其它内部调用用 /skills?... 这类相对 API base 的路径.
 */
export function resolveMarketUrl(target: string): string {
  if (/^https?:\/\//i.test(target)) return target;
  const base = getMarketConfig().apiBase;
  if (target.startsWith('/open/v1/')) return new URL(base).origin + target;
  return `${base}${target.startsWith('/') ? '' : '/'}${target}`;
}

export async function marketFetch(
  target: string,
  init: RequestInit = {},
  retryOnUnauthorized = true,
): Promise<Response> {
  const token = await getAccessToken();
  let response: Response;
  try {
    response = await fetch(resolveMarketUrl(target), {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init.headers || {}),
        Authorization: `Bearer ${token}`,
      },
    });
  } catch (error: any) {
    throw new MarketError(502, 'market_unreachable', `无法连接技能市场: ${error?.message || error}`);
  }
  if (response.status === 401 && retryOnUnauthorized) {
    clearAccessToken();
    return marketFetch(target, init, false);
  }
  return response;
}

export async function marketJson(target: string, init: RequestInit = {}): Promise<any> {
  const response = await marketFetch(target, init);
  const text = await response.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* 非 JSON 响应 */ }
  if (!response.ok) {
    const code = data?.error?.code || data?.error || `http_${response.status}`;
    const message = data?.error?.message || data?.error_description || text.slice(0, 300) || '技能市场请求失败';
    throw new MarketError(response.status, String(code), String(message));
  }
  return data;
}
