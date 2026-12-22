/**
 * 外部封禁的按用户缓存，TTL 5 分钟。
 * Per-user cache of external ban status, TTL 5 minutes.
 *
 * 为什么要缓存：每请求鉴权必须只读本地（0ms），但外部封禁又要几分钟内生效，不能等 7 天 JWT 过期。
 * 所以每个用户的外部状态缓存 5 分钟；缓存过期后的第一个请求在后台刷新一次（不阻塞）；
 * 刷新说"被封"就 token_version + 1 并写 externally_banned_at，他所有 JWT 立刻作废。
 * Why a cache: per-request auth must stay local (0ms), yet an external ban has to land within
 * minutes rather than when the 7-day JWT expires. Each user's external status is cached for 5
 * minutes; the first request after that triggers one background refresh (non-blocking). If the
 * refresh says banned, token_version is bumped and externally_banned_at set, killing every JWT.
 *
 * 入口只有一个：Users.findAuthById 调 checkExternalBan。所有鉴权面都经过那个函数，所以
 * 中间件、代理、调度器一行都不用改。
 * One entry point: Users.findAuthById calls checkExternalBan. Every auth surface goes through
 * that function, so middlewares, proxies and schedulers need no change.
 *
 * 刷新失败沿用上一次的结论（fail-open）：外部挂了谁也登不进来，不该把在线用户踢掉。
 * A failed refresh keeps the previous verdict (fail-open): if the external side is down nobody
 * can log in anyway, and online users should not be logged out.
 */
import { db } from '../../db';
import { AUTH } from '../config';

interface Entry {
  banned: boolean;
  reason?: string;
  checkedAt: number;     /* 0 = 从未成功刷新过。Never successfully refreshed. */
  lastErrorAt?: number;
  inflight?: Promise<void>;
}

const cache = new Map<string, Entry>();
const MAX_ENTRIES = 10_000;

/* 登录刚和外部通过话，这就是最新的结论。Login just talked to the provider: as fresh as it gets. */
export function noteExternalStatus(subject: string, banned: boolean, reason?: string): void {
  cache.set(subject, { banned, reason, checkedAt: Date.now() });
}

/* 执行封禁：作废所有令牌 + 写标记。Apply a ban: revoke every token and mark the row. */
function applyBan(userId: string, subject: string, reason: string): void {
  db.prepare(`UPDATE users SET token_version = token_version + 1,
    externally_banned_at = COALESCE(externally_banned_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    externally_banned_reason = ? WHERE id = ?`).run(reason, userId);
  cache.set(subject, { banned: true, reason, checkedAt: Date.now() });
  console.warn(`[auth] external ban applied to ${userId} (${reason}); token_version bumped`);
}

/* 解封：只清标记，token_version 不回退，用户重新登录一次。Unban: clear the marker only. */
function clearBan(userId: string): void {
  db.prepare('UPDATE users SET externally_banned_at = NULL, externally_banned_reason = NULL WHERE id = ?').run(userId);
}

function refresh(subject: string): Promise<void> {
  const prev = cache.get(subject);
  if (prev?.inflight) return prev.inflight;
  /* 延迟 require 打断 index ↔ ban-cache 的循环引用。Lazy require breaks the index ↔ ban-cache cycle. */
  const provider: any = require('./index').getLoginProvider();
  const p = (async () => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const banned = await Promise.race([
        Promise.resolve(provider.getIdentityBanned ? provider.getIdentityBanned(subject) : false),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), AUTH.externalRefreshTimeoutMs); }),
      ]);
      cache.set(subject, { banned: !!banned, reason: banned ? 'banned' : undefined, checkedAt: Date.now() });
      if (!banned) clearBan(subject);
    } catch {
      cache.set(subject, { banned: prev?.banned ?? false, reason: prev?.reason, checkedAt: prev?.checkedAt ?? 0, lastErrorAt: Date.now() });
    } finally {
      if (timer) clearTimeout(timer);
      const cur = cache.get(subject);
      if (cur) delete cur.inflight;
    }
  })();
  if (prev) prev.inflight = p; else cache.set(subject, { banned: false, checkedAt: 0, inflight: p });
  if (cache.size > MAX_ENTRIES) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].checkedAt - b[1].checkedAt).slice(0, cache.size - MAX_ENTRIES);
    for (const [k] of oldest) cache.delete(k);
  }
  return p;
}

/*
 * 同步。返回 true = 这个用户要被当作不存在。
 * 返回 true 之前 token_version 已经 +1，所以他手里的 JWT 也全废了。
 * Synchronous. true = treat this user as missing. token_version has already been bumped, so the
 * user's outstanding JWTs are dead as well.
 */
export function checkExternalBan(user: { id: string; auth_subject?: string | null; externally_banned_at?: string | null } | null | undefined): boolean {
  if (AUTH.provider === 'local' || !user?.auth_subject) return false;
  if (user.externally_banned_at) return true;
  const subject = user.auth_subject;
  const e = cache.get(subject);
  const now = Date.now();
  const stale = !e || now - e.checkedAt >= AUTH.externalCacheTtlMs;
  const cooling = !!e?.lastErrorAt && now - e.lastErrorAt < AUTH.externalNegativeCacheMs;
  if (stale && !e?.inflight && !cooling) void refresh(subject);
  if (e?.banned) { applyBan(user.id, subject, e.reason || 'banned'); return true; }
  return false;
}

export function banCacheStats() {
  const now = Date.now();
  let fresh = 0, banned = 0;
  for (const e of cache.values()) { if (now - e.checkedAt < AUTH.externalCacheTtlMs) fresh++; if (e.banned) banned++; }
  return { ttlMs: AUTH.externalCacheTtlMs, entries: cache.size, fresh, banned };
}

/* 仅测试用。Tests only. */
export function _resetBanCache() { cache.clear(); }
