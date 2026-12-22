/**
 * user-bans.ts — 本地封禁表。封禁完全由 Mobius 自己管理，外部登录层没有任何封禁逻辑。
 * user-bans.ts — the local ban table. Bans are managed entirely inside Mobius; the external
 * login layer has no ban logic of its own.
 *
 * 封禁 = 往表里写一行；解封 = 把那行的 revoked_at 填上（保留历史）。生效方式：findAuthById 把有
 * 未撤销封禁的用户当作不存在，封禁那一刻 token_version + 1，他手里所有 JWT 立刻作废。
 * A ban is one row; an unban fills revoked_at on that row (history kept). findAuthById treats a
 * user with an unrevoked ban as missing, and the ban bumps token_version so every outstanding
 * JWT dies at once.
 *
 * 与软删的区别：软删把人从员工列表里拿走；封禁只是不让他登录，人和数据都原地留着。
 * Difference from soft-delete: soft-delete removes the person from the employee list; a ban
 * only blocks login and leaves the person and data in place.
 *
 * user_id 不做外键：封禁可以早于本地行存在。外部登录层里 user_id 就是外部账号的 uuid，
 * 所以能在一个人第一次登录、本地行还没建之前就把他拦下（预封禁）。
 * user_id carries no foreign key: a ban may exist before the local row does. In external mode
 * user_id is the external account's uuid, so someone can be blocked before the first login ever
 * creates a row (pre-emptive ban).
 */
import { db } from '../../db';

export interface UserBanRow {
  id: number;
  user_id: string;
  reason: string;
  banned_by: string | null;
  created_at: string;
  revoked_at: string | null;
  revoked_by: string | null;
}

/* 建表幂等；db.ts 启动时也会调。Idempotent; db.ts also calls this at boot. */
export function ensureUserBansTable(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_bans (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id     TEXT NOT NULL,
      reason      TEXT NOT NULL DEFAULT '',
      banned_by   TEXT,
      created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      revoked_at  TEXT,
      revoked_by  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_user_bans_user_active ON user_bans(user_id, revoked_at);
  `);
}

/* 只认未撤销的封禁。Only unrevoked bans count. */
export function isBanned(userId: string): boolean {
  return !!db.prepare('SELECT 1 FROM user_bans WHERE user_id = ? AND revoked_at IS NULL LIMIT 1').get(userId);
}

export function activeBan(userId: string): UserBanRow | undefined {
  return db.prepare('SELECT * FROM user_bans WHERE user_id = ? AND revoked_at IS NULL ORDER BY id DESC LIMIT 1').get(userId) as UserBanRow | undefined;
}

/*
 * 封禁：写一行 + token_version + 1。已经封着就不重复写，但照样 +1（幂等无害）。
 * Ban: insert a row and bump token_version. Already banned → no second row, still bumps (harmless).
 */
export function banUser(userId: string, bannedBy: string | null, reason: string): { already: boolean } {
  ensureUserBansTable();
  const existing = isBanned(userId);
  const tx = db.transaction(() => {
    if (!existing) db.prepare('INSERT INTO user_bans (user_id, reason, banned_by) VALUES (?, ?, ?)').run(userId, String(reason || '').trim(), bannedBy);
    db.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').run(userId);
  });
  tx();
  return { already: existing };
}

/* 解封：撤销所有未撤销的封禁。token_version 不回退，用户重新登录即可。 */
export function unbanUser(userId: string, revokedBy: string | null): number {
  ensureUserBansTable();
  const info = db.prepare(`
    UPDATE user_bans SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), revoked_by = ?
    WHERE user_id = ? AND revoked_at IS NULL
  `).run(revokedBy, userId);
  return info.changes;
}

export function listBans(userId: string): UserBanRow[] {
  ensureUserBansTable();
  return db.prepare('SELECT * FROM user_bans WHERE user_id = ? ORDER BY id DESC').all(userId) as UserBanRow[];
}

export const UserBans = { ensureUserBansTable, isBanned, activeBan, banUser, unbanUser, listBans };
