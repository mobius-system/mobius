import { randomUUID } from 'node:crypto';
import { db } from '../../db';

db.exec(`CREATE TABLE IF NOT EXISTS nutshellai_login_grants (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  grant TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_nutshellai_login_grant_expiry ON nutshellai_login_grants (expires_at);`);

const insert = db.prepare('INSERT INTO nutshellai_login_grants (id, subject, grant, expires_at) VALUES (?, ?, ?, ?)');
const select = db.prepare('SELECT grant FROM nutshellai_login_grants WHERE id = ? AND subject = ? AND expires_at > ?');
const selectLatest = db.prepare('SELECT grant FROM nutshellai_login_grants WHERE subject = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1');
const purge = db.prepare('DELETE FROM nutshellai_login_grants WHERE expires_at <= ?');

export function storeNutshellAILoginGrant(subject: string, grant: unknown): string | undefined {
  if (typeof grant !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(grant)) return undefined;
  const now = Date.now();
  const id = randomUUID();
  purge.run(now);
  insert.run(id, subject, grant, now + 7 * 24 * 60 * 60 * 1000);
  return id;
}

export function loadNutshellAILoginGrant(subject: string, id: unknown): string | undefined {
  return typeof id === 'string'
    ? (select.get(id, subject, Date.now()) as { grant: string } | undefined)?.grant
    : undefined;
}

export function loadLatestNutshellAILoginGrant(subject: string): string | undefined {
  return (selectLatest.get(subject, Date.now()) as { grant: string } | undefined)?.grant;
}
