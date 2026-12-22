import { db } from '../../db';
import { AUTH } from '../config';

export const cloudSubjectPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const cloudWhitelistEnabled = AUTH.provider === 'supabase' && AUTH.mode === 'whitelist';

export function requestCloudUserAccess(subject: string, verifiedPhone?: string): boolean {
  if (!cloudWhitelistEnabled) return true;
  const initialPhone = (process.env.MOBIUS_MEDBUDDY_INITIAL_PHONE || '').trim();
  const initial = /^\+86\d{11}$/.test(initialPhone) && verifiedPhone === initialPhone;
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
