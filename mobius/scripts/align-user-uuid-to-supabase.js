#!/usr/bin/env node
/**
 * align-user-uuid-to-supabase.js — make local users.id equal the Supabase auth uuid for users that
 * were written to Supabase Auth (step 1), and record their external login on the row.
 *
 *   node scripts/align-user-uuid-to-supabase.js --map /home/tianyi/mobius-supabase-users-20261221.json --dry-run
 *   node scripts/align-user-uuid-to-supabase.js --map <json> --backup            # copy db, then apply
 *
 * Hard rules it enforces:
 *   - users.id := Supabase auth.users.id for every mapped non-admin user (Mobius and Supabase uuids
 *     must be identical). Admins are never touched: they never authenticate externally.
 *   - every relational reference to the old id is rewritten (same column lists as the uuid migration)
 *   - auth_subject / auth_email are set on the row; token_version + 1 so old JWTs die
 *   - single transaction, foreign keys off, foreign_key_check before commit, idempotent
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { FK_USER_COLUMNS, PLAIN_USER_COLUMNS, JSON_USER_COLUMNS, tableExists, hasColumn } = require(path.resolve(__dirname, 'lib', 'user-uuid-migration.cjs'));

function parseArgs(argv) {
  const out = { dryRun: false, backup: false, map: null, db: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--backup') out.backup = true;
    else if (a === '--map') out.map = argv[++i];
    else if (a === '--db') out.db = argv[++i];
  }
  return out;
}

function resolveDbPath(explicit) {
  if (explicit) return path.resolve(explicit);
  if (process.env.DB_PATH) return path.resolve(process.env.DB_PATH);
  for (const envFile of [path.resolve(__dirname, '..', '..', '.env'), path.resolve(__dirname, '..', '.env')]) {
    if (!fs.existsSync(envFile)) continue;
    const line = fs.readFileSync(envFile, 'utf8').split(/\r?\n/).find((l) => /^\s*DB_PATH\s*=/.test(l));
    if (line) return path.resolve(line.split('=').slice(1).join('=').trim().replace(/^["']|["']$/g, ''));
  }
  throw new Error('cannot resolve DB_PATH: pass --db <path>');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.map || !fs.existsSync(args.map)) { console.error('usage: --map <mapping.json> [--db <sqlite>] [--dry-run] [--backup]'); return 2; }
  const dbPath = resolveDbPath(args.db);
  const mapping = JSON.parse(fs.readFileSync(args.map, 'utf8')).users || [];
  const Database = require(path.resolve(__dirname, '..', 'node_modules', 'better-sqlite3'));
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  // 登录层用的四列可能还没加 (db.ts 启动时才加): 这里先补上, 和 db.ts 的迁移完全一致.
  // The four login-layer columns may not exist yet (db.ts adds them at boot): add them here, same DDL.
  for (const [name, ddl] of [['auth_subject', 'TEXT'], ['auth_email', 'TEXT'], ['externally_banned_at', 'TEXT'], ['externally_banned_reason', 'TEXT']]) {
    if (!db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${ddl}`);
  }

  // Build the plan: mapped username → local row → target uuid.
  const plan = [];
  for (const m of mapping) {
    if (!m.subject || !UUID.test(m.subject)) { console.log(`  skip ${m.username}: subject missing/invalid`); continue; }
    const row = db.prepare('SELECT id, role, deleted_at FROM users WHERE lower(username) = lower(?)').get(String(m.username || ''));
    if (!row) { console.log(`  skip ${m.username}: no local row`); continue; }
    if (row.role === 'admin') { console.log(`  skip ${m.username}: admin (never external)`); continue; }
    if (row.deleted_at) { console.log(`  skip ${m.username}: soft-deleted locally`); continue; }
    if (row.id === m.subject) { plan.push({ username: m.username, oldId: row.id, newId: m.subject, email: m.email, noop: true }); continue; }
    const taken = db.prepare('SELECT username FROM users WHERE id = ?').get(m.subject);
    if (taken) { console.error(`  BLOCK ${m.username}: target uuid ${m.subject} already used by "${taken.username}"`); db.close(); return 3; }
    plan.push({ username: m.username, oldId: row.id, newId: m.subject, email: m.email, noop: false });
  }
  console.log(`db=${dbPath}`);
  for (const p of plan) console.log(`  ${p.noop ? 'already' : 'align '} ${p.username.padEnd(16)} ${p.oldId} → ${p.newId}  ${p.email || ''}`);
  const toMove = plan.filter((p) => !p.noop);
  if (!toMove.length) { console.log('nothing to do'); db.close(); return 0; }
  if (args.dryRun) { console.log(`dry-run: ${toMove.length} users would be aligned`); db.close(); return 0; }

  if (args.backup) {
    const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
    const dest = `${dbPath}.bak-align-supabase-${ts}`;
    for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + suffix)) fs.copyFileSync(dbPath + suffix, dest + suffix);
    console.log(`backup written: ${dest}`);
  }

  db.pragma('foreign_keys = OFF');
  try {
    const tx = db.transaction(() => {
      // ✨ rebuild users with the Supabase uuid as id; keep every other column
      db.exec(`
        CREATE TABLE users__align (
          id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, display_name TEXT NOT NULL,
          password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('admin','user')),
          work_dir TEXT NOT NULL, group_id TEXT DEFAULT 'default', deleted_at TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), token_version INTEGER NOT NULL DEFAULT 0,
          auth_subject TEXT, auth_email TEXT, externally_banned_at TEXT, externally_banned_reason TEXT,
          FOREIGN KEY (group_id) REFERENCES user_groups(id) ON DELETE SET NULL
        )`);
      const map = new Map(toMove.map((p) => [p.oldId, p]));
      const alignStmt = db.prepare(`INSERT INTO users__align
        (id, username, display_name, password_hash, role, work_dir, group_id, deleted_at, created_at, token_version, auth_subject, auth_email, externally_banned_at, externally_banned_reason)
        VALUES (@id, @username, @display_name, @password_hash, @role, @work_dir, @group_id, @deleted_at, @created_at, @token_version, @auth_subject, @auth_email, @externally_banned_at, @externally_banned_reason)`);
      for (const u of db.prepare('SELECT * FROM users').all()) {
        const p = map.get(u.id);
        alignStmt.run(p
          ? { ...u, id: p.newId, token_version: (u.token_version || 0) + 1, auth_subject: p.newId, auth_email: p.email || null }
          : { ...u, auth_subject: u.auth_subject ?? null, auth_email: u.auth_email ?? null, externally_banned_at: u.externally_banned_at ?? null, externally_banned_reason: u.externally_banned_reason ?? null });
      }
      db.exec('DROP TABLE users');
      db.exec('ALTER TABLE users__align RENAME TO users');
      db.exec('CREATE INDEX IF NOT EXISTS idx_users_deleted_at ON users(deleted_at)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_users_group_id ON users(group_id)');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_auth_subject ON users(auth_subject) WHERE auth_subject IS NOT NULL');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_auth_email ON users(auth_email) WHERE auth_email IS NOT NULL');

      // ✨ rewrite every reference through the old→new map
      db.prepare('CREATE TEMP TABLE _align_map (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL)').run();
      const ins = db.prepare('INSERT INTO _align_map VALUES (?, ?)');
      for (const p of toMove) ins.run(p.oldId, p.newId);
      const rewrite = (table, column, where) => {
        if (!tableExists(db, table) || !hasColumn(db, table, column)) return;
        const info = db.prepare(`UPDATE "${table}" SET "${column}" = (SELECT new_id FROM _align_map WHERE old_id = "${table}"."${column}")
          WHERE EXISTS (SELECT 1 FROM _align_map WHERE old_id = "${table}"."${column}") ${where ? `AND ${where}` : ''}`).run();
        if (info.changes) console.log(`    ${table}.${column}: ${info.changes}`);
      };
      for (const [t, c] of FK_USER_COLUMNS) rewrite(t, c, null);
      for (const [t, c, w] of PLAIN_USER_COLUMNS) rewrite(t, c, w);
      const lookup = new Map(toMove.map((p) => [p.oldId, p.newId]));
      for (const [t, c] of JSON_USER_COLUMNS) {
        if (!tableExists(db, t) || !hasColumn(db, t, c)) continue;
        for (const r of db.prepare(`SELECT rowid rid, "${c}" v FROM "${t}" WHERE "${c}" IS NOT NULL AND "${c}" != ''`).all()) {
          let arr; try { arr = JSON.parse(r.v); } catch { continue; }
          if (!Array.isArray(arr)) continue;
          const next = arr.map((x) => (typeof x === 'string' && lookup.has(x) ? lookup.get(x) : x));
          const out = JSON.stringify(next);
          if (out !== r.v) db.prepare(`UPDATE "${t}" SET "${c}" = ? WHERE rowid = ?`).run(out, r.rid);
        }
      }
      db.exec('DROP TABLE _align_map');

      const violations = db.pragma('foreign_key_check');
      if (violations.length) throw new Error(`foreign_key_check: ${violations.length} violations: ${JSON.stringify(violations.slice(0, 3))}`);
    });
    tx.immediate();
  } finally {
    db.pragma('foreign_keys = ON');
  }
  // Verify: every mapped user now has id == subject.
  let bad = 0;
  for (const p of plan) { const r = db.prepare('SELECT id, auth_subject FROM users WHERE lower(username) = lower(?)').get(p.username); if (!r || r.id !== p.newId || r.auth_subject !== p.newId) { bad++; console.error(`  ✗ ${p.username}`); } }
  db.close();
  console.log(bad ? `✗ ${bad} users not aligned` : `✓ ${plan.length} users aligned (users.id == Supabase uuid); everyone must log in again`);
  return bad ? 1 : 0;
}

try { process.exit(main()); } catch (e) { console.error('FAIL:', e && e.message ? e.message : e); process.exit(1); }
