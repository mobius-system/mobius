import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { JWT_SECRET } from '../config';
import { Users } from '../repositories/users';
import { isReservedAccount } from '../services/reserved-accounts';
import { bindNutshellAIConfigGrant } from '../services/non-admin-model-provider';
import { loadNutshellAILoginGrant } from '../repositories/nutshellai-login-grants';

interface AuthPayload {
  id: string;
  /** token_version: 改密时递增, 与库里不一致的令牌视为已失效 */
  tv?: number;
  [key: string]: unknown;
}

/**
 * 令牌被拒的具体原因. 以前这几种情况都塌缩成同一句 "Invalid token",
 * 于是"密钥不一致"和"令牌过期/版本过期"在上游看起来完全一样, 无法定位.
 * Concrete rejection reasons. All of these used to collapse into one opaque
 * "Invalid token" body, so a secret mismatch looked identical to an expiry.
 */
type RejectionReason =
  | 'bad_signature'
  | 'expired'
  | 'missing_id'
  | 'reserved_account'
  | 'user_missing'
  | 'token_version_mismatch';

interface Acceptance { ok: true; user: any }
interface Rejection {
  ok: false;
  reason: RejectionReason;
  id?: string;
  tv?: number;
  db_tv?: number;
}

// 当前生效密钥的指纹: 只用于让人肉眼比对"签名用的密钥是不是同一枚", 不可反推密钥.
// Fingerprint of the live secret so an operator can tell two secrets apart at a
// glance; it is a truncated SHA-256 of a 256-bit random value, not invertible.
const SECRET_FINGERPRINT = crypto.createHash('sha256').update(String(JWT_SECRET)).digest('hex').slice(0, 12);

// 401 日志节流: 同一 (原因, 来源 IP, 令牌指纹) 60s 内只记一条, 防公网扫描刷爆日志
// Throttle: one line per (reason, ip, token fingerprint) per minute against scanners
const LOG_THROTTLE_MS = 60_000;
const lastLoggedAt = new Map<string, number>();

function tokenFingerprint(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 12);
}

function logRejection(req: Request, token: string, rejection: Rejection): void {
  const fingerprint = tokenFingerprint(token);
  const key = `${rejection.reason}|${req.ip || '-'}|${fingerprint}`;
  const now = Date.now();
  const last = lastLoggedAt.get(key);
  if (last !== undefined && now - last < LOG_THROTTLE_MS) return;
  lastLoggedAt.set(key, now);
  if (lastLoggedAt.size > 1000) {
    for (const [entryKey, timestamp] of lastLoggedAt) {
      if (now - timestamp >= LOG_THROTTLE_MS) lastLoggedAt.delete(entryKey);
    }
  }
  const fields = Object.entries({ id: rejection.id, tv: rejection.tv, db_tv: rejection.db_tv })
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${name}=${String(value)}`)
    .join(' ');
  // 签名不符时附带当前密钥指纹: 与"这枚令牌是用哪套 JWT_SECRET 签的"直接对比即可定位
  // On signature failure also print the live secret fingerprint: comparing it with
  // the value each deployment runs under pinpoints the mismatched secret
  const secret = rejection.reason === 'bad_signature' ? ` secret=${SECRET_FINGERPRINT}` : '';
  const path = String(req.originalUrl || req.url || '').split('?')[0];
  console.warn(
    `[auth] reject reason=${rejection.reason} ${req.method} ${path} ip=${req.ip || '-'} tok=${fingerprint}${secret}` +
    (fields ? ` ${fields}` : ''),
  );
}

function inspectToken(token: string): Acceptance | Rejection {
  let payload: AuthPayload | string;
  try {
    payload = jwt.verify(token, JWT_SECRET) as AuthPayload | string;
  } catch (error: any) {
    // TokenExpiredError = 7 天到期; 其余 (含 invalid signature) 视为签名不符
    return { ok: false, reason: error?.name === 'TokenExpiredError' ? 'expired' : 'bad_signature' };
  }
  const id = typeof payload === 'string' ? payload : payload.id;
  const tv = typeof payload === 'string' ? 0 : Number(payload.tv ?? 0);
  // 保留账号 (system) 只做命名空间占位, 任何形式的令牌都不认.
  if (!id || isReservedAccount(id)) {
    return { ok: false, reason: !id ? 'missing_id' : 'reserved_account', id: id || undefined, tv };
  }
  const dbUser = Users.findAuthById(id) as { token_version?: number; auth_subject?: string } | undefined;
  if (!dbUser) return { ok: false, reason: 'user_missing', id, tv };
  if (isReservedAccount(dbUser)) return { ok: false, reason: 'reserved_account', id, tv };
  // 旧令牌没有 tv 字段 → 按 0 处理 (与历史库默认值一致);
  // 改密后库里的 token_version 变成 1, 这些令牌立刻失效.
  const dbTv = Number(dbUser.token_version ?? 0);
  if (tv !== dbTv) return { ok: false, reason: 'token_version_mismatch', id, tv, db_tv: dbTv };
  const verifiedNutshellAI = typeof payload !== 'string' && payload.login_provider === 'nutshellai'
    && dbUser.auth_subject === id;
  const user = { ...dbUser, login_provider: verifiedNutshellAI ? 'nutshellai' : null };
  if (verifiedNutshellAI && typeof payload !== 'string') {
    bindNutshellAIConfigGrant(user, loadNutshellAILoginGrant(id, payload.agent_config_grant_id));
  }
  return { ok: true, user };
}

function authenticate(req: Request, token: string): Acceptance | Rejection {
  const result = inspectToken(token);
  if (!result.ok) logRejection(req, token, result);
  return result;
}

/**
 * 对外响应保持历史文案: 客户端与 CLI 依赖这两句, 具体原因只进日志.
 * Keep the public bodies byte-identical (clients and CLIs match on them);
 * the precise reason only goes to the log.
 */
function respondRejected(res: Response, result: Rejection): void {
  const error = result.reason === 'bad_signature' || result.reason === 'expired' ? 'Invalid token' : 'User not found';
  res.status(401).json({ error });
}

function extractToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  const fromHeader = header ? header.replace(/^Bearer\s+/i, '') : '';
  return fromHeader || undefined;
}

const AUTH_COOKIE_NAME = 'cc-token';
const AUTH_COOKIE_ATTRS = { httpOnly: true, sameSite: 'lax' as const, path: '/' };
const AUTH_COOKIE_OPTIONS = { ...AUTH_COOKIE_ATTRS, maxAge: 7 * 24 * 60 * 60 * 1000 };

function extractCookieToken(req: Request): string | undefined {
  const match = String(req.headers.cookie || '').match(/(?:^|;\s*)cc-token=([^;]+)/);
  if (!match) return undefined;
  try { return decodeURIComponent(match[1]); } catch { return undefined; }
}

function rememberAuthCookie(res: Response, token: string | undefined): void {
  if (!token) return;
  try { res.cookie(AUTH_COOKIE_NAME, token, AUTH_COOKIE_OPTIONS); } catch { /* cookie helper unavailable */ }
}

/* Expire the httpOnly auth cookie. Extension access (optionalAuthUser) falls back to this cookie, so an
 * extension page can only really sign out when the server clears it; dropping the local token is not enough.
 * maxAge must be omitted here: the serializer recomputes Expires from maxAge and would re-extend the cookie. */
export function clearAuthCookie(res: Response): void {
  try { res.clearCookie(AUTH_COOKIE_NAME, AUTH_COOKIE_ATTRS); } catch { /* cookie helper unavailable */ }
}

// docker 隔离的心跳: 任意带 JWT 的鉴权请求都会续命/创建该用户的沙箱容器 (方案 A, 2026-10-13).
function touchIsolationHeartbeat(dbUser: unknown): void {
  try {
    const ui = require('../services/user-isolation') as typeof import('../services/user-isolation');
    ui.onAuthedRequest?.(dbUser);
  } catch { /* 心跳失败不影响鉴权 */ }
}

function auth(req: Request, res: Response, next: NextFunction): void {
  const token = extractToken(req);
  if (!token) {
    res.status(401).json({ error: 'No token' });
    return;
  }
  const result = authenticate(req, token);
  if (!result.ok) {
    respondRejected(res, result);
    return;
  }
  (req as any).user = result.user;
  touchIsolationHeartbeat(result.user);
  rememberAuthCookie(res, token);
  next();
}

function adminAuth(req: Request, res: Response, next: NextFunction): void {
  auth(req, res, () => {
    const user = (req as any).user as { role?: string } | undefined;
    if (!user || user.role !== 'admin') {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    next();
  });
}

// Download 路由也接受 ?token= query
function downloadAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractToken(req) || (req.query.token as string | undefined);
  if (!token) {
    res.status(401).json({ error: 'No token' });
    return;
  }
  const result = authenticate(req, token);
  if (!result.ok) {
    respondRejected(res, result);
    return;
  }
  (req as any).user = result.user;
  touchIsolationHeartbeat(result.user);
  next();
}

function authOrQuery(req: Request, res: Response, next: NextFunction): void {
  const token = extractToken(req) || (req.query.token as string | undefined) || extractCookieToken(req);
  if (!token) {
    res.status(401).json({ error: 'No token' });
    return;
  }
  const result = authenticate(req, token);
  if (!result.ok) {
    respondRejected(res, result);
    return;
  }
  (req as any).user = result.user;
  touchIsolationHeartbeat(result.user);
  rememberAuthCookie(res, token);
  next();
}

function authenticatedUserForToken(token: string | null | undefined): any | null {
  if (!token) return null;
  const result = inspectToken(token);
  return result.ok ? result.user : null;
}

export { auth, adminAuth, downloadAuth, authOrQuery, authenticatedUserForToken, extractCookieToken };

// 触发 RequestHandler 类型推导 (供外部按需标注时取用)
export type { RequestHandler };
