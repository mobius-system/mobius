import { createHash, createHmac } from 'node:crypto';
import { db } from '../../db';
import { JWT_SECRET } from '../config';
import type { UpstreamInfo } from './encoding';

export const MANAGED_GRANT_PREFIX = 'mpg1.';
const TTL_MS = 60 * 60 * 1000;

function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function ensureTable() {
  db.exec(`CREATE TABLE IF NOT EXISTS managed_model_grants (
    digest TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, upstream TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS managed_model_grants_expiry ON managed_model_grants(expires_at)`);
}

export function issueManagedGrant(upstream: UpstreamInfo, subject: string, now = Date.now()): string {
  ensureTable();
  if (!subject || !upstream.sessionId) throw new Error('A managed model grant requires a billing subject and session');
  const token = MANAGED_GRANT_PREFIX + createHmac('sha256', JWT_SECRET)
    .update(JSON.stringify(['managed-model-v1', subject, upstream.sessionId, upstream.wire, upstream.model]))
    .digest('base64url');
  db.transaction(() => {
    db.prepare('DELETE FROM managed_model_grants WHERE expires_at <= ?').run(now);
    db.prepare(`INSERT INTO managed_model_grants VALUES (?, ?, ?)
      ON CONFLICT(digest) DO UPDATE SET expires_at = excluded.expires_at, upstream = excluded.upstream`)
      .run(digest(token), now + TTL_MS, JSON.stringify(upstream));
  })();
  return token;
}

export function resolveManagedGrant(token: string, requestPath: string, now = Date.now()): UpstreamInfo | null {
  if (!/^mpg1\.[A-Za-z0-9_-]{43}$/.test(token)) return null;
  ensureTable();
  const row = db.prepare('SELECT upstream FROM managed_model_grants WHERE digest = ? AND expires_at > ?')
    .get(digest(token), now) as { upstream: string } | undefined;
  if (!row) return null;
  const upstream = JSON.parse(row.upstream) as UpstreamInfo;
  const allowed = upstream.wire === 'openai'
    ? requestPath === '/responses'
    : requestPath === '/v1/messages' || requestPath === '/v1/messages/count_tokens';
  return allowed ? upstream : null;
}

export function managedModelBody(body: unknown, model: string): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !('model' in body) || body.model !== model) return null;
  return JSON.stringify(body);
}
