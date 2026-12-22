/**
 * subject ↔ 本地 users 行。只做"查找"和"首次建行"，不碰密码、不碰外部账号。
 * subject ↔ local users row. Lookup and first-sight creation only; never touches passwords or
 * external accounts.
 *
 * 硬约束：Mobius 的 users.id 必须等于 Supabase 的 auth.users.id。所以首次建行时 id 直接用
 * subject，不用随机值；老账号靠 scripts/align-user-uuid-to-supabase.js 对齐。
 * Hard constraint: Mobius users.id must equal Supabase auth.users.id. A row created on first
 * sight therefore uses the subject as its id (never a random uuid); existing rows are aligned by
 * scripts/align-user-uuid-to-supabase.js.
 *
 * 管理员永远不经过这里：他们的行没有 auth_subject，也永远不会被外部账号解析到。
 * Admins never pass through here: their rows carry no auth_subject and can never be resolved
 * from an external account.
 */
import { db } from '../../db';
import { workDirFor } from '../config';
import { Users } from '../repositories/users';
import { isReservedAccount } from '../services/reserved-accounts';
import { UserBans } from '../repositories/user-bans';
import { requestCloudUserAccess } from '../repositories/cloud-user-access';

const ACTIVE = "(deleted_at IS NULL OR deleted_at = '')";

/* 用户名在 Mobius 里已被占用（或撞了保留名），从外部建新用户时直接抛出，不自动改名。 */
export class UsernameConflictError extends Error {
  readonly username: string;
  constructor(username: string) {
    super(`用户名 "${username}" 在 Mobius 中已存在，无法从外部账号自动创建；请管理员处理后重试`);
    this.name = 'UsernameConflictError';
    this.username = username;
  }
}

export const cloudUsernamePattern = /^[a-z0-9_-]{8,24}$/;

export function cloudUsernameAvailable(subject: string, username: string): boolean {
  return cloudUsernamePattern.test(username) && !isReservedAccount(username) &&
    !db.prepare(`SELECT 1 FROM users WHERE username = ? COLLATE NOCASE AND id <> ?
      UNION ALL SELECT 1 FROM user_username_aliases WHERE username = ? AND user_id <> ?`).get(username, subject, username, subject);
}

/*
 * 把外部资料里的用户名变成合法的 Mobius 用户名（只留 [A-Za-z0-9._@-]），然后检查它必须是空闲的：
 * 已被任何本地行占用、或是保留名（system），就抛 UsernameConflictError。不自动加后缀。
 * Turn the external username into a legal Mobius username ([A-Za-z0-9._@-] only) and require it
 * to be free: taken by any local row, or reserved (system), raises UsernameConflictError.
 * No automatic suffixing.
 */
export function requireAvailableUsername(identity: { username?: string; identifier: string; email?: string; subject: string }): string {
  const raw = String(identity.username || (identity.email?.includes('@') ? identity.email.split('@')[0] : '') || identity.identifier || 'user');
  let name = raw.normalize('NFC').replace(/[^A-Za-z0-9._@-]/g, '_').replace(/^[._@-]+|[._@-]+$/g, '').slice(0, 64) || 'user';
  if (name === '.' || name === '..') name = 'user';
  if (isReservedAccount(name)) throw new UsernameConflictError(name);
  const clash = db.prepare(`SELECT username, deleted_at FROM users WHERE lower(username) = lower(?)`).get(name) as { username: string; deleted_at?: string | null } | undefined;
  if (clash) throw new UsernameConflictError(clash.username);
  if (db.prepare('SELECT 1 FROM user_username_aliases WHERE username = ? AND user_id <> ?').get(name, identity.subject)) throw new UsernameConflictError(name);
  return name;
}

/* 本地行记下的外部登录名；密码授权时第一个试。The external login recorded on the row; tried first. */
export function authEmailForUsername(username: string): string | undefined {
  const row = db.prepare(`SELECT auth_email FROM users WHERE lower(username) = lower(?) AND auth_email IS NOT NULL AND auth_email != ''`).get(String(username ?? '').trim()) as { auth_email?: string } | undefined;
  return row?.auth_email || undefined;
}

/* 给已有本地行记下外部账号绑定（id 相同是前提，这里只补 auth_email）。Bind an existing row (same id assumed). */
export function linkAuthSubject(userId: string, subject: string, email?: string): void {
  if (String(userId) !== String(subject)) throw new Error(`linkAuthSubject: users.id ${userId} != subject ${subject} (must be equal)`);
  db.prepare(`UPDATE users SET auth_subject = ?, auth_email = COALESCE(?, auth_email) WHERE id = ?`).run(subject, email || null, userId);
}

/*
 * 登录时把验证过的身份落到本地行：
 *   有活跃行 → 用它；软删行 → 返回 blocked='deleted'（不复活）；没有 → 建一个 role='user' 的普通用户。
 * Resolve a verified identity to a local row: active row → use it; soft-deleted → return
 * blocked='deleted' (never resurrected here); none → create a plain role='user' account.
 * 用户名撞了抛 UsernameConflictError，由登录路由回 409。A username collision raises
 * UsernameConflictError, which the login route answers with 409.
 * 新建的行 id = subject（两边 uuid 一致），工作目录按用户名派生。New rows take id = subject
 * (same uuid on both sides) and a work dir derived from the username.
 */
export function findOrProvisionFromIdentity(identity: { subject: string; identifier: string; username?: string; email?: string; displayName?: string; verifiedPhone?: string; claimedUsername?: string }): { user: any; created: boolean; blocked?: 'deleted' | 'banned' | 'not_allowed' } {
  if (!identity?.subject) throw new Error('identity.subject is required');
  /* 封禁按 uuid 查, 建行之前就拦: 预封禁的人不会在本地留下任何行。
   * Bans are checked by uuid before any row is created, so a pre-banned person leaves no row behind. */
  if (UserBans.isBanned(identity.subject)) return { user: null, created: false, blocked: 'banned' };
  const existing = db.prepare('SELECT * FROM users WHERE id = ? OR auth_subject = ? ORDER BY (id = ?) DESC LIMIT 1').get(identity.subject, identity.subject, identity.subject) as any;
  if (existing && existing.role === 'admin') return { user: existing, created: false };
  /* 管理员软删的行不在外部登录时复活：要恢复去管理中心显式操作。
   * A row soft-deleted by an admin is not resurrected by an external login; restore it explicitly. */
  if (existing && existing.deleted_at) return { user: existing, created: false, blocked: 'deleted' };
  if (!requestCloudUserAccess(identity.subject, identity.verifiedPhone)) return { user: null, created: false, blocked: 'not_allowed' };
  if (identity.claimedUsername && !cloudUsernameAvailable(identity.subject, identity.claimedUsername)) throw new UsernameConflictError(identity.claimedUsername);
  if (existing) {
    if (identity.claimedUsername && (existing.username !== identity.claimedUsername || existing.display_name !== identity.claimedUsername)) {
      db.transaction(() => {
        if (existing.username !== identity.claimedUsername) {
          db.prepare('INSERT OR IGNORE INTO user_username_aliases (username, user_id) VALUES (?, ?)').run(existing.username, existing.id);
        }
        db.prepare('UPDATE users SET username = ?, display_name = ? WHERE id = ?').run(identity.claimedUsername, identity.claimedUsername, existing.id);
      })();
      existing.username = identity.claimedUsername;
      existing.display_name = identity.claimedUsername;
    }
    if (!existing.auth_subject || !existing.auth_email) {
      db.prepare(`UPDATE users SET auth_subject = ?, auth_email = COALESCE(auth_email, ?) WHERE id = ?`)
        .run(identity.subject, identity.email || null, existing.id);
    }
    return { user: Users.ensureUsableWorkDir({ ...existing, auth_subject: identity.subject }), created: false };
  }
  const username = identity.claimedUsername ?? requireAvailableUsername(identity);
  db.transaction(() => {
    db.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, work_dir, group_id, auth_subject, auth_email)
                VALUES (?, ?, ?, '', 'user', ?, 'default', ?, ?)`)
      .run(identity.subject, username, identity.claimedUsername || identity.displayName || identity.username || username, workDirFor(username), identity.subject, identity.email || null);
    db.prepare(`INSERT OR IGNORE INTO user_preferences (user_id, response_style, language, tone, personal_prompt) VALUES (?, 'detailed', 'auto', 'professional', '')`).run(identity.subject);
  })();
  console.log(`[auth] first login from external subject ${identity.subject}: provisioned local user "${username}"`);
  return { user: Users.findById(identity.subject)!, created: true };
}
