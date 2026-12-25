/**
 * only-guest-mode.ts — 全局普通用户访问门禁 (USE_CLOUD_USER_DATABASE_USER_MODE=only-guest).
 *
 * 开启后，所有 role=user 的登录账号只能访问拓展相关路由：
 *   - /api/ext/* 与 /api/ext
 *   - GET/HEAD /extension/* (含 /extension/_sdk/* 与 /extension/_ext/*)
 *   - 拓展页面上传/资产/构建状态依赖的 /api/extensions/<name>/ 子路由
 * 其它请求一律返回 403 EXTENSION_GUEST_ONLY。管理员不受限；无有效用户 token 的请求
 * 交回各路由原有鉴权处理（登录入口、健康检查、服务端 partner 回调等不经过本门禁）。
 *
 * When enabled, every ordinary logged-in user is restricted to extension routes. Admins are
 * unaffected; requests without a valid user JWT fall through to the existing route auth.
 */
import path from 'path';
import { authenticatedUserForToken } from '../middleware/auth';

export const ONLY_GUEST_MODE = 'only-guest';
const EXTENSION_NAME_SEGMENT = /^[a-z][a-z0-9-]{0,31}$/;

/* 当前进程是否开启 only-guest 模式。Whether only-guest mode is enabled for this process. */
export function onlyGuestModeEnabled(): boolean {
  return String(process.env.USE_CLOUD_USER_DATABASE_USER_MODE || '').trim().toLowerCase() === ONLY_GUEST_MODE;
}

/* 可能承载用户 token 的 cookie 名。Cookie names that may carry a user token. */
const TOKEN_COOKIE_NAMES = ['cc-token', 'cc_cs_jwt'];

/*
 * 从 Cookie 头里宽松地取出所有可能的 token 值。
 *
 * 门禁必须比任何下游解析器都更"多疑"：下游对同一个 Cookie 头的解析口径并不统一
 * （middleware/auth.ts 与 web-terminal.ts 用手写正则，code-server-proxy.ts 用
 * cookie.parse —— 后者会 trim 键值两侧空白并剥掉包裹的双引号）。若门禁只认
 * 严格写法，`Cookie: cc_cs_jwt="<jwt>"` 就会让门禁"看不见" token 而下游照常放行。
 * 因此这里对每个名字做不锚定、允许引号与空格的匹配，并把原值与解码值都当候选。
 *
 * Permissively collect every plausible token value from the Cookie header. The gate must be
 * more suspicious than any downstream parser: the same header is read by hand-written regexes
 * (auth.ts, web-terminal.ts) and by cookie.parse (code-server-proxy.ts, which trims whitespace
 * and strips wrapping double quotes). A strict gate would be blind to `cc_cs_jwt="<jwt>"` while
 * the downstream still authenticates it. Hence the unanchored, quote/space tolerant scan that
 * adds both the raw and the percent-decoded form as candidates.
 */
function cookieTokenCandidates(cookieHeader: string): string[] {
  const out: string[] = [];
  if (!cookieHeader) return out;
  for (const name of TOKEN_COOKIE_NAMES) {
    const pattern = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|([^;]*))`, 'g');
    for (const match of cookieHeader.matchAll(pattern)) {
      const raw = (match[1] !== undefined ? match[1] : match[2] || '').trim();
      if (!raw) continue;
      out.push(raw);
      try {
        const decoded = decodeURIComponent(raw);
        if (decoded && decoded !== raw) out.push(decoded);
      } catch { /* 非百分号编码, 原值已入列 */ }
    }
  }
  return out;
}

/* 解析请求携带的候选用户 token：Authorization / query token / _jwt / cookie.
 * Collect every token carrier a Mobius route might authenticate from. */
function candidateTokens(req: any): string[] {
  const out: string[] = [];
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    const token = value.trim();
    if (token && !out.includes(token)) out.push(token);
  };
  const header = req?.headers?.authorization;
  if (typeof header === 'string') add(header.replace(/^Bearer\s+/i, ''));
  try {
    const url = new URL(String(req?.originalUrl || req?.url || '/'), 'http://localhost');
    for (const key of ['token', '_jwt']) {
      for (const value of url.searchParams.getAll(key)) add(value);
    }
  } catch { /* malformed URL */ }
  for (const value of cookieTokenCandidates(String(req?.headers?.cookie || ''))) add(value);
  return out;
}

/* 解析当前请求的有效登录用户；无有效用户 token 时返回 null.
 * Resolve the valid logged-in user for a request, or null when it carries none. */
export function onlyGuestRequestUser(req: any): any | null {
  for (const token of candidateTokens(req)) {
    const user = authenticatedUserForToken(token);
    if (user?.id && user.role) return user;
  }
  return null;
}

/* 规范化路径用于白名单匹配：URL 解码一次、折叠 ..、转小写（Express 路由默认大小写不敏感）.
 * Normalize a request path for allowlist matching (decode, collapse dot segments, lowercase). */
export function normalizeGatePath(req: any): string {
  const raw = String(req?.originalUrl || req?.url || '/');
  let pathname: string;
  try {
    pathname = new URL(raw, 'http://localhost').pathname;
  } catch {
    return '';
  }
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    return '';
  }
  if (!pathname || pathname.includes('\0') || pathname.includes('\\')) return '';
  const normalized = path.posix.normalize(pathname);
  if (!normalized.startsWith('/')) return '';
  return normalized.toLowerCase();
}

/* 普通用户在该模式下允许访问的路径。Return whether an ordinary user may access this path. */
export function isOnlyGuestPathAllowed(req: any): boolean {
  const method = String(req?.method || 'GET').toUpperCase();
  if (method === 'OPTIONS') return true;
  const p = normalizeGatePath(req);
  if (!p) return false;

  // 拓展统一调用入口与拓展专用桥接 API
  if (p === '/api/ext' || p.startsWith('/api/ext/')) return true;

  // 拓展静态页面、SDK 与扩展模块
  if ((method === 'GET' || method === 'HEAD') && p.startsWith('/extension/')) return true;

  // 拓展页复用的主站公共静态资源: 自托管字体 (/fonts/*.woff2) 与站点图标。
  // 这些文件本就对未登录访客公开 (express.static), 拦住已登录用户只是让拓展页字体回退, 没有任何隔离收益。
  // Public static assets extension pages share with the main SPA: self-hosted fonts and the
  // favicon. express.static already serves them to anonymous visitors, so blocking them for
  // logged-in users only degrades extension typography and isolates nothing.
  if ((method === 'GET' || method === 'HEAD') && (p.startsWith('/fonts/') || p === '/favicon.ico')) return true;

  // 拓展页面自身仍依赖的老路径：加载页 build-status、上传、用户/共享资产
  const match = /^\/api\/extensions\/([a-z][a-z0-9-]{0,31})\/(build-status|upload|user-asset\/.+|shared-asset\/.+)$/.exec(p);
  if (match) {
    const kind = match[2];
    if (kind === 'upload') return method === 'POST';
    if (kind === 'build-status' || kind.startsWith('user-asset/') || kind.startsWith('shared-asset/')) {
      return method === 'GET' || method === 'HEAD';
    }
  }
  return false;
}

/* 是否应拒绝该 HTTP 请求。Whether this HTTP request must be rejected by the gate. */
export function isOnlyGuestRequestBlocked(req: any): boolean {
  if (!onlyGuestModeEnabled()) return false;
  if (String(req?.method || 'GET').toUpperCase() === 'OPTIONS') return false;
  if (isOnlyGuestPathAllowed(req)) return false;
  const user = onlyGuestRequestUser(req);
  return !!user && user.role !== 'admin';
}

/* 是否应拒绝该 WebSocket upgrade 请求。Whether this WS upgrade must be rejected. */
export function isOnlyGuestUpgradeBlocked(req: any): boolean {
  if (!onlyGuestModeEnabled()) return false;
  if (isOnlyGuestPathAllowed(req)) return false;
  const user = onlyGuestRequestUser(req);
  return !!user && user.role !== 'admin';
}

export { EXTENSION_NAME_SEGMENT };
