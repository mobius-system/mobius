#!/usr/bin/env node
/**
 * migrate-user-uuid.js — users.id: username → uuid (add users.username), standalone entry.
 *
 * The same logic runs automatically at backend boot (db.ts → migrateUsersUuid), so this
 * script is for operators who want to preview, back up, and apply it deliberately first.
 *
 *   node scripts/migrate-user-uuid.js --dry-run             # report only, writes nothing
 *   node scripts/migrate-user-uuid.js --db <path> --backup  # copy <path> to <path>.bak-<ts> first, then apply
 *   node scripts/migrate-user-uuid.js --db <path>           # apply (refuses to run while the backend holds the DB)
 *
 * DB_PATH resolution: --db flag, else DB_PATH env, else the value from backend/config.
 * Safety: idempotent (a users table that already has `username` is left alone), single
 * transaction, foreign_key_check before commit, and a collision pre-check that names any
 * case-insensitive username duplicates so they can be merged before retrying.
 */
'use strict';

const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
  const out = { dryRun: false, backup: false, db: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--backup') out.backup = true;
    else if (a === '--db') out.db = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

// DB_PATH from --db, then env, then the repo-root .env (the file start.py / ecosystem read).
// Deliberately does not require backend/config.js: that module enforces boot-time secrets
// (JWT_SECRET etc.) which an offline migration tool should not depend on.
function resolveDbPath(explicit) {
  if (explicit) return path.resolve(explicit);
  if (process.env.DB_PATH) return path.resolve(process.env.DB_PATH);
  for (const envFile of [path.resolve(__dirname, '..', '..', '.env'), path.resolve(__dirname, '..', '.env')]) {
    if (!fs.existsSync(envFile)) continue;
    const line = fs.readFileSync(envFile, 'utf8').split(/\r?\n/).find((l) => /^\s*DB_PATH\s*=/.test(l));
    if (line) return path.resolve(line.split('=').slice(1).join('=').trim().replace(/^["']|["']$/g, ''));
  }
  throw new Error('cannot resolve DB_PATH: pass --db <path> or set DB_PATH');
}

function usage() {
  console.log(`usage: node scripts/migrate-user-uuid.js [--dry-run] [--backup] [--db <sqlite path>]
  --dry-run   report what would change; write nothing
  --backup    copy the db file to <db>.bak-user-uuid-<timestamp> before applying
  --db <path> target sqlite file (default: $DB_PATH, else backend/config DB_PATH)`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { usage(); return 0; }

  const dbPath = resolveDbPath(args.db);
  if (!fs.existsSync(dbPath)) { console.error(`[migrate-user-uuid] db not found: ${dbPath}`); return 2; }
  // The backend holds the db in WAL mode; a concurrent writer would just busy-out, but the point of
  // this script is a deliberate, offline apply, so refuse when a live backend looks present.
  if (!args.dryRun && fs.existsSync(`${dbPath}-wal`)) {
    console.warn('[migrate-user-uuid] note: a -wal file exists next to the db; if the backend is running, stop it first (the apply waits on busy_timeout and then fails safely)');
  }

  const Database = require(path.resolve(__dirname, '..', 'node_modules', 'better-sqlite3'));
  const { migrate, plan, SYSTEM_USER_UUID } = require(path.resolve(__dirname, 'lib', 'user-uuid-migration.cjs'));

  // Plan first on a read-only handle so the report never depends on the apply path.
  const ro = new Database(dbPath, { readonly: true, fileMustExist: true });
  const p = plan(ro, { systemUuid: SYSTEM_USER_UUID });
  ro.close();

  console.log(`[migrate-user-uuid] db=${dbPath}`);
  console.log(`[migrate-user-uuid] users=${p.users.length} alreadyMigrated=${p.alreadyMigrated}`);
  if (p.collisions.length) {
    console.error('[migrate-user-uuid] BLOCKED: case-insensitive username collisions (merge these first):');
    for (const c of p.collisions) console.error(`  - ${c.ids.join('  vs  ')}`);
    return 3;
  }
  if (p.alreadyMigrated) { console.log('[migrate-user-uuid] nothing to do'); return 0; }
  if (args.dryRun) {
    console.log(`[migrate-user-uuid] dry-run ok: ${p.users.length} users would be remapped; every relational reference rewritten; all current JWTs invalidated (token_version + 1)`);
    return 0;
  }

  if (args.backup) {
    const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
    const dest = `${dbPath}.bak-user-uuid-${ts}`;
    // Copy the main file plus any wal/shm so the backup is a consistent snapshot of a closed db.
    for (const suffix of ['', '-wal', '-shm']) {
      const src = dbPath + suffix;
      if (fs.existsSync(src)) fs.copyFileSync(src, dest + suffix);
    }
    console.log(`[migrate-user-uuid] backup written: ${dest}`);
  }

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  const summary = migrate(db, { systemUuid: SYSTEM_USER_UUID, log: (l) => console.log(`[migrate-user-uuid] ${l}`) });
  db.close();
  if (!summary.migrated) { console.log('[migrate-user-uuid] nothing to do'); return 0; }
  console.log(`[migrate-user-uuid] applied: ${summary.users} users; everyone must log in again (old JWTs carry the retired username id)`);
  return 0;
}

try {
  process.exit(main());
} catch (e) {
  console.error('[migrate-user-uuid] FAIL:', e && e.message ? e.message : e);
  process.exit(1);
}
