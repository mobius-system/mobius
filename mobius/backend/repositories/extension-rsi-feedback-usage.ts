/*
 * extension-rsi-feedback-usage.ts — per-guest daily RSI feedback counters.
 *
 * State is persisted in SQLite so every pm2 cluster worker shares the same quota.
 * Primary key: (project_id, guest_key, day).
 */
import { db } from '../../db';

function ensureTable(): void {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS extension_rsi_feedback_usage (
        project_id TEXT NOT NULL,
        guest_key TEXT NOT NULL,
        day TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (project_id, guest_key, day)
      )
    `);
  } catch { /* db bootstrap already creates the table */ }
}

/* Return the Asia/Shanghai calendar day key (YYYY-MM-DD) used for daily quotas. */
export function rsiFeedbackDayKey(date: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/* Atomically reserve one feedback slot; returns allowed=false when the daily cap is reached. */
export function reserveRsiFeedbackSlot(input: {
  projectId: string;
  guestKey: string;
  day: string;
  limit: number;
}): { allowed: boolean; count: number; remaining: number; limit: number } {
  ensureTable();
  const { projectId, guestKey, day } = input;
  const limit = Math.max(0, Number.isSafeInteger(input.limit) ? input.limit : 0);
  return db.transaction(() => {
    const row = db.prepare(
      'SELECT count FROM extension_rsi_feedback_usage WHERE project_id = ? AND guest_key = ? AND day = ?'
    ).get(projectId, guestKey, day) as { count?: number } | undefined;
    const current = Number(row?.count || 0);
    if (current >= limit) {
      return { allowed: false, count: current, remaining: 0, limit };
    }
    if (row) {
      db.prepare(`UPDATE extension_rsi_feedback_usage
        SET count = count + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE project_id = ? AND guest_key = ? AND day = ?`).run(projectId, guestKey, day);
    } else {
      db.prepare(`INSERT INTO extension_rsi_feedback_usage (project_id, guest_key, day, count)
        VALUES (?, ?, ?, 1)`).run(projectId, guestKey, day);
    }
    const next = current + 1;
    return { allowed: true, count: next, remaining: Math.max(0, limit - next), limit };
  })();
}

/* Release a previously reserved slot when the feedback submission fails. */
export function releaseRsiFeedbackSlot(input: { projectId: string; guestKey: string; day: string }): void {
  ensureTable();
  const { projectId, guestKey, day } = input;
  db.transaction(() => {
    const row = db.prepare(
      'SELECT count FROM extension_rsi_feedback_usage WHERE project_id = ? AND guest_key = ? AND day = ?'
    ).get(projectId, guestKey, day) as { count?: number } | undefined;
    const current = Number(row?.count || 0);
    if (current <= 1) {
      db.prepare('DELETE FROM extension_rsi_feedback_usage WHERE project_id = ? AND guest_key = ? AND day = ?')
        .run(projectId, guestKey, day);
    } else {
      db.prepare(`UPDATE extension_rsi_feedback_usage
        SET count = count - 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE project_id = ? AND guest_key = ? AND day = ?`).run(projectId, guestKey, day);
    }
  })();
}
