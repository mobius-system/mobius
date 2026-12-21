/**
 * user-uuid-migration.cjs — users.id: username → uuid, add users.username.
 *
 * Shared by db.ts (runs automatically at boot for existing databases) and by
 * scripts/migrate-user-uuid.js (manual dry-run / backup / apply). Pure CommonJS
 * on purpose: both callers load it with require().
 *
 * Invariants it preserves:
 *   - usernames keep their exact value and case; they move from users.id to users.username
 *   - usernames stay unique case-insensitively (UNIQUE COLLATE NOCASE), like the old login lookup
 *   - every relational reference (FK columns, audit actor ids, membership created_by, ACL
 *     subjects, JSON allow/deny lists) is rewritten to the new uuid
 *   - nothing that is a path or an id string moves: skill/memory ids ("user:<username>:..."),
 *     static_share/<username>/, skills/user=<username>/, work dirs, URLs — all keep the username
 *   - token_version is bumped for every user so tokens minted before the switch die at once
 *   - the reserved account "system" gets a fixed uuid so every deployment agrees on it
 */
'use strict';

const { randomUUID } = require('crypto');

// Reserved account "system" keeps this fixed uuid on every deployment (its username stays 'system').
// backend/config.js re-exports this value so there is exactly one place that defines it.
const SYSTEM_USER_UUID = '00000000-0000-4000-8000-000000000000';

// Columns that hold a user id with a FOREIGN KEY to users(id).
const FK_USER_COLUMNS = [
  ['projects', 'created_by'],
  ['sessions', 'user_id'],
  ['user_preferences', 'user_id'],
  ['researches', 'created_by'],
  ['project_user_context_whitelists', 'user_id'],
  ['project_user_stars', 'user_id'],
  ['project_user_hidden', 'user_id'],
  ['user_resource_hides', 'user_id'],
  ['project_todos', 'updated_by'],
  ['project_todos', 'created_by'],
  ['issue_user_stars', 'user_id'],
  ['sessions_v2', 'user_id'],
  ['user_group_memberships', 'user_id'],
  ['multiagent_links', 'owner_user_id'],
  ['session_user_stars', 'user_id'],
  ['scheduled_wakeups', 'user_id'],
  ['project_memberships', 'user_id'],
  ['remote_device_names', 'user_id'],
  ['static_share_files', 'owner_id'],
];

// Columns that hold a user id without a foreign key. Optional WHERE limits the
// rewrite to rows whose value really is a user id (agent rows share the column).
const PLAIN_USER_COLUMNS = [
  ['issues', 'created_by', null],
  ['integration_audit_logs', 'actor_id', null],
  ['skills', 'owner_id', null],
  ['skills', 'created_by', null],
  ['resource_policies', 'created_by', null],
  ['user_view_prefs', 'user_id', null],
  ['user_muted_projects', 'user_id', null],
  ['admin_audit_log', 'admin_id', null],
  ['conversations', 'owner_id', null],
  ['conversation_members', 'member_id', "member_type = 'user'"],
  ['conversation_members', 'agent_owner_id', null],
  ['conversation_messages', 'sender_id', "sender_type = 'user'"],
  ['user_group_memberships', 'created_by', null],
  ['project_deletion_audit_log', 'actor_id', null],
  ['project_memberships', 'created_by', null],
  ['resource_acl_entries', 'subject_id', "subject_type = 'user'"],
];

// JSON array columns listing user ids.
const JSON_USER_COLUMNS = [
  ['project_issue_create_policies', 'allow_user_ids'],
  ['project_issue_create_policies', 'deny_user_ids'],
];

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info("${table}")`).all().some((c) => c.name === column);
}

function usersColumns(db) {
  return db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
}

/*
 * Collect what the migration would do without touching anything. Returns the
 * username collisions (case-insensitive duplicates that would violate the new
 * UNIQUE constraint) so an operator can merge them before applying.
 */
function plan(db, { systemUuid }) {
  const rows = db.prepare('SELECT id, display_name, role, deleted_at FROM users ORDER BY created_at, id').all();
  const byLower = new Map();
  for (const r of rows) {
    const k = String(r.id).toLowerCase();
    if (!byLower.has(k)) byLower.set(k, []);
    byLower.get(k).push(r.id);
  }
  const collisions = [...byLower.entries()].filter(([, ids]) => ids.length > 1).map(([lower, ids]) => ({ lower, ids }));
  const alreadyMigrated = hasColumn(db, 'users', 'username');
  return { alreadyMigrated, users: rows, collisions, systemUuid };
}

/**
 * Apply the migration. Idempotent: a users table that already has a username
 * column is left alone. Runs inside one transaction with foreign keys off,
 * verifies foreign_key_check before committing, and throws on any violation.
 * @param {import('better-sqlite3').Database} db
 * @param {{ systemUuid: string, log?: (line: string) => void, dryRun?: boolean }} options
 */
function migrate(db, { systemUuid, log = () => {}, dryRun = false }) {
  const started = Date.now();
  const p = plan(db, { systemUuid });
  if (p.alreadyMigrated) return { migrated: false, reason: 'users.username already present', users: p.users.length };
  if (p.collisions.length) {
    const detail = p.collisions.map((c) => c.ids.join(' / ')).join(', ');
    throw new Error(`username collisions (case-insensitive) must be merged before migration: ${detail}`);
  }
  const cols = usersColumns(db);
  const has = (c) => cols.includes(c);
  const mapRows = p.users.map((u) => ({
    old_id: u.id,
    new_id: String(u.id).toLowerCase() === 'system' ? systemUuid : randomUUID(),
  }));
  if (dryRun) {
    log(`[user-uuid-migration] dry-run: ${mapRows.length} users would be remapped; ${FK_USER_COLUMNS.length + PLAIN_USER_COLUMNS.length} columns rewritten`);
    return { migrated: false, reason: 'dry-run', users: mapRows.length, map: mapRows };
  }

  db.pragma('foreign_keys = OFF');
  const summary = { migrated: true, users: mapRows.length, columns: [], json: [], durationMs: 0 };
  try {
    const tx = db.transaction(() => {
      // ✨ old→new id map; drives every UPDATE below and is dropped at the end
      db.prepare('CREATE TEMP TABLE _user_uuid_map (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL)').run();
      const insMap = db.prepare('INSERT INTO _user_uuid_map (old_id, new_id) VALUES (?, ?)');
      for (const m of mapRows) insMap.run(m.old_id, m.new_id);

      // ✨ rebuild users: uuid id, username = old id, everything else copied, token_version + 1
      const deletedAt = has('deleted_at') ? 'u.deleted_at' : 'NULL';
      const tokenVersion = has('token_version') ? 'u.token_version + 1' : '1';
      const groupId = has('group_id') ? 'u.group_id' : `'default'`;
      db.exec(`
        CREATE TABLE users__uuid_migration (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL UNIQUE COLLATE NOCASE,
          display_name TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('admin','user')),
          work_dir TEXT NOT NULL,
          group_id TEXT DEFAULT 'default',
          deleted_at TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          token_version INTEGER NOT NULL DEFAULT 0,
          FOREIGN KEY (group_id) REFERENCES user_groups(id) ON DELETE SET NULL
        )
      `);
      db.exec(`
        INSERT INTO users__uuid_migration (id, username, display_name, password_hash, role, work_dir, group_id, deleted_at, created_at, token_version)
        SELECT m.new_id, u.id, u.display_name, u.password_hash, u.role, u.work_dir, ${groupId}, ${deletedAt}, u.created_at, ${tokenVersion}
        FROM users u JOIN _user_uuid_map m ON m.old_id = u.id
      `);
      db.exec('DROP TABLE users');
      db.exec('ALTER TABLE users__uuid_migration RENAME TO users');
      db.exec('CREATE INDEX IF NOT EXISTS idx_users_deleted_at ON users(deleted_at)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_users_group_id ON users(group_id)');

      // ✨ rewrite every relational reference through the map
      const rewrite = (table, column, where) => {
        if (!tableExists(db, table) || !hasColumn(db, table, column)) return;
        const sql = `
          UPDATE "${table}" SET "${column}" = (SELECT new_id FROM _user_uuid_map WHERE old_id = "${table}"."${column}")
          WHERE EXISTS (SELECT 1 FROM _user_uuid_map WHERE old_id = "${table}"."${column}")
          ${where ? `AND ${where}` : ''}
        `;
        const info = db.prepare(sql).run();
        if (info.changes > 0) summary.columns.push({ table, column, updated: info.changes });
      };
      for (const [t, c] of FK_USER_COLUMNS) rewrite(t, c, null);
      for (const [t, c, w] of PLAIN_USER_COLUMNS) rewrite(t, c, w);

      // ✨ JSON arrays of user ids: parse, map, stringify
      const lookup = new Map(mapRows.map((m) => [m.old_id, m.new_id]));
      for (const [t, c] of JSON_USER_COLUMNS) {
        if (!tableExists(db, t) || !hasColumn(db, t, c)) continue;
        const rows = db.prepare(`SELECT rowid AS rid, "${c}" AS v FROM "${t}" WHERE "${c}" IS NOT NULL AND "${c}" != ''`).all();
        const upd = db.prepare(`UPDATE "${t}" SET "${c}" = ? WHERE rowid = ?`);
        let changed = 0;
        for (const r of rows) {
          let arr;
          try { arr = JSON.parse(r.v); } catch { continue; }
          if (!Array.isArray(arr)) continue;
          const next = arr.map((x) => (typeof x === 'string' && lookup.has(x) ? lookup.get(x) : x));
          const out = JSON.stringify(next);
          if (out !== r.v) { upd.run(out, r.rid); changed++; }
        }
        if (changed) summary.json.push({ table: t, column: c, updated: changed });
      }

      db.exec('DROP TABLE _user_uuid_map');

      // ✨ refuse to commit if any FK now dangles
      const violations = db.pragma('foreign_key_check');
      if (violations.length) {
        throw new Error(`foreign_key_check reported ${violations.length} violations after migration: ${JSON.stringify(violations.slice(0, 5))}`);
      }
    });
    tx.immediate ? tx.immediate() : tx();
  } finally {
    db.pragma('foreign_keys = ON');
  }
  summary.durationMs = Date.now() - started;
  log(`[user-uuid-migration] done: ${summary.users} users, ${summary.columns.reduce((a, c) => a + c.updated, 0)} reference values in ${summary.columns.length} columns, ${summary.json.length} json columns, ${summary.durationMs}ms`);
  for (const c of summary.columns) log(`[user-uuid-migration]   ${c.table}.${c.column}: ${c.updated}`);
  return summary;
}

module.exports = { migrate, plan, FK_USER_COLUMNS, PLAIN_USER_COLUMNS, JSON_USER_COLUMNS, hasColumn, tableExists, SYSTEM_USER_UUID };
