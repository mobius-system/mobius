import jwt from 'jsonwebtoken';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { JWT_SECRET } from '../config';
import { Users } from '../repositories/users';
import { isReservedAccount } from '../services/reserved-accounts';

interface AuthPayload {
  id: string;
  /** token_version: 改密时递增, 与库里不一致的令牌视为已失效 */
  tv?: number;
  [key: string]: unknown;
}

function loadUser(token: string): unknown {
  const payload = jwt.verify(token, JWT_SECRET) as AuthPayload | string;
  const id = typeof payload === 'string' ? payload : payload.id;
  // 保留账号 (system) 只做命名空间占位, 任何形式的令牌都不认.
  if (!id || isReservedAccount(id)) return undefined;
  const dbUser = Users.findAuthById(id) as { token_version?: number } | undefined;
  if (!dbUser) return undefined;
  // 旧令牌没有 tv 字段 → 按 0 处理 (与历史库默认值一致);
  // 改密后库里的 token_version 变成 1, 这些令牌立刻失效.
  const tv = typeof payload === 'string' ? 0 : Number(payload.tv ?? 0);
  if (tv !== Number(dbUser.token_version ?? 0)) return undefined;
  return dbUser;
}

function extractToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  const fromHeader = header ? header.replace(/^Bearer\s+/i, '') : '';
  return fromHeader || undefined;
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
  try {
    const dbUser = loadUser(token);
    if (!dbUser) {
      res.status(401).json({ error: 'User not found' });
      return;
    }
    (req as any).user = dbUser;
    touchIsolationHeartbeat(dbUser);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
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
  try {
    const dbUser = loadUser(token);
    if (!dbUser) {
      res.status(401).json({ error: 'User not found' });
      return;
    }
    (req as any).user = dbUser;
    touchIsolationHeartbeat(dbUser);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

function authOrQuery(req: Request, res: Response, next: NextFunction): void {
  const token = extractToken(req) || (req.query.token as string | undefined);
  if (!token) {
    res.status(401).json({ error: 'No token' });
    return;
  }
  try {
    const dbUser = loadUser(token);
    if (!dbUser) {
      res.status(401).json({ error: 'User not found' });
      return;
    }
    (req as any).user = dbUser;
    touchIsolationHeartbeat(dbUser);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

export { auth, adminAuth, downloadAuth, authOrQuery };

// 触发 RequestHandler 类型推导 (供外部按需标注时取用)
export type { RequestHandler };
