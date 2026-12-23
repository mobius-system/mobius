import { db } from '../../db';
import { AUTH } from '../config';

export const cloudSubjectPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const cloudWhitelistEnabled = String(AUTH.impl || 'local') !== 'local' && AUTH.mode === 'whitelist';

/*
 * 登记一次外部账号访问请求；whitelist 模式下只有管理员批准或 provider 预放行的手机号才放行。
 * Record an external-access request; in whitelist mode only admin approval or a provider
 * pre-approved phone lets the account through.
 */
export function requestCloudUserAccess(subject: string, verifiedPhone?: string, autoApprove = false): boolean {
  if (!cloudWhitelistEnabled) return true;
  const initial = autoApprove === true && typeof verifiedPhone === 'string' && verifiedPhone.length > 0;
  db.prepare(`INSERT INTO cloud_user_access (subject, phone_suffix, approved_at, approved_by)
    VALUES (?, ?, CASE WHEN ? THEN CURRENT_TIMESTAMP END, CASE WHEN ? THEN 'initial-phone' END)
    ON CONFLICT(subject) DO UPDATE SET phone_suffix = COALESCE(excluded.phone_suffix, phone_suffix),
      approved_at = COALESCE(approved_at, excluded.approved_at), approved_by = COALESCE(approved_by, excluded.approved_by)`)
    .run(subject, verifiedPhone?.slice(-4) ?? null, +initial, +initial);
  return !!db.prepare('SELECT 1 FROM cloud_user_access WHERE subject = ? AND approved_at IS NOT NULL').get(subject);
}

export function pendingCloudUserAccess() {
  return db.prepare(`SELECT subject, phone_suffix, requested_at FROM cloud_user_access
    WHERE approved_at IS NULL ORDER BY requested_at DESC, subject LIMIT 200`).all();
}

export function approveCloudUserAccess(subject: string, adminId: string): boolean {
  return db.prepare(`UPDATE cloud_user_access SET approved_at = CURRENT_TIMESTAMP, approved_by = ?
    WHERE subject = ? AND approved_at IS NULL`).run(adminId, subject).changes > 0;
}
