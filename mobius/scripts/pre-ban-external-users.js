#!/usr/bin/env node
/**
 * pre-ban-external-users.js — 预封禁：把 Supabase Auth 里所有"不是 Mobius 成员"的账号写进本地
 * user_bans，让他们在第一次登录、本地行还没建之前就被拦下（登录 403，不建行）。
 *
 * pre-ban-external-users.js — pre-emptively ban every Supabase Auth account that is not a Mobius
 * member by inserting it into the local user_bans table, so it is refused (403, no row created)
 * before its first login ever provisions anything.
 *
 *   node scripts/pre-ban-external-users.js --dry-run
 *   node scripts/pre-ban-external-users.js                 [--db <sqlite>] [--reason "..."]
 *
 * 谁算 Mobius 成员（不封）：映射文件里本地 role != admin 的用户（10 个普通用户）。管理员走本地鉴权，
 * 他们的 Supabase 账号对外部登录没有意义，一并封掉无副作用。
 * Who is NOT banned: mapped users whose local role is not admin (the 10 ordinary users). Admins
 * authenticate locally, so banning their Supabase accounts has no effect.
 *
 * 幂等：已封的跳过。不碰 Supabase，只读它的用户列表。
 * Idempotent: already-banned subjects are skipped. Reads the Supabase user list, writes nothing there.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

function parseArgs(argv) {
  const out = { dryRun: false, db: null, map: null, reason: '非 Mobius 成员的外部账号（预封禁）' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--db') out.db = argv[++i];
    else if (a === '--map') out.map = argv[++i];
    else if (a === '--reason') out.reason = argv[++i];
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

function readEnv() {
  const env = {};
  for (const envFile of [path.resolve(__dirname, '..', '..', '.env'), path.resolve(__dirname, '..', '.env')]) {
    if (!fs.existsSync(envFile)) continue;
    for (const l of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) { const m = l.match(/^([A-Z0-9_]+)=(.*)$/); if (m && !(m[1] in env)) env[m[1]] = m[2]; }
  }
  return env;
}

async function listSupabaseUsers(env) {
  const url = env.USE_CLOUD_USER_DATABASE_SUPABASE_URL, key = env.USE_CLOUD_USER_DATABASE_SUPABASE_SERVICE_KEY;
  if (!url || !key) throw new Error('USE_CLOUD_USER_DATABASE_SUPABASE_URL / _SERVICE_KEY missing in .env');
  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  const out = []; let page = 1;
  for (;;) {
    const r = await fetch(`${url.replace(/\/+$/, '')}/auth/v1/admin/users?page=${page}&per_page=200`, { headers });
    if (r.status !== 200) throw new Error(`admin users HTTP ${r.status}: ${(await r.text()).slice(0, 160)}`);
    const j = await r.json(); const users = j.users || [];
    out.push(...users.map((u) => ({ id: u.id, email: u.email || '', username: u.user_metadata?.username || '' })));
    if (users.length < 200) break;
    page++; if (page > 100) break;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const env = readEnv();
  const mapPath = args.map || path.join(os.homedir(), 'mobius-supabase-users-20261221.json');
  if (!fs.existsSync(mapPath)) throw new Error(`mapping file not found: ${mapPath} (pass --map)`);
  const mapping = JSON.parse(fs.readFileSync(mapPath, 'utf8')).users || [];

  const dbPath = resolveDbPath(args.db);
  const Database = require(path.resolve(__dirname, '..', 'node_modules', 'better-sqlite3'));
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE IF NOT EXISTS user_bans (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', banned_by TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), revoked_at TEXT, revoked_by TEXT)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_user_bans_user_active ON user_bans(user_id, revoked_at)');

  // Mobius members = mapped users whose local row is a non-admin (or has no local row yet but is in the map as a provisioned user).
  const members = new Set();
  for (const m of mapping) {
    const row = db.prepare('SELECT role FROM users WHERE lower(username) = lower(?)').get(String(m.username || ''));
    if (row && row.role === 'admin') continue;
    if (m.subject && m.action && m.action !== 'conflict-unverified' && m.action !== 'conflict-missing' && m.action !== 'error') members.add(m.subject);
  }
  const supa = await listSupabaseUsers(env);
  const isBanned = db.prepare('SELECT 1 FROM user_bans WHERE user_id = ? AND revoked_at IS NULL LIMIT 1');
  const targets = supa.filter((u) => !members.has(u.id));
  const already = targets.filter((u) => isBanned.get(u.id)).length;
  const toBan = targets.filter((u) => !isBanned.get(u.id));
  console.log(`db=${dbPath}`);
  console.log(`Supabase 账号 ${supa.length} | Mobius 成员(不封) ${members.size} | 应封 ${targets.length} | 已封 ${already} | 待封 ${toBan.length}`);
  for (const u of toBan.slice(0, 8)) console.log(`  e.g. ${u.email}${u.username && u.username !== u.email.split('@')[0] ? ` (${u.username})` : ''}`);
  if (toBan.length > 8) console.log(`  … ${toBan.length - 8} more`);
  if (args.dryRun) { console.log('dry-run: nothing written'); db.close(); return 0; }
  const ins = db.prepare('INSERT INTO user_bans (user_id, reason, banned_by) VALUES (?, ?, ?)');
  const tx = db.transaction(() => { for (const u of toBan) ins.run(u.id, args.reason, 'system:pre-ban'); });
  tx();
  const total = db.prepare('SELECT COUNT(*) c FROM user_bans WHERE revoked_at IS NULL').get().c;
  db.close();
  console.log(`✓ banned ${toBan.length}; active bans now ${total}`);
  return 0;
}

(async () => { process.exit(await main()); })().catch((e) => { console.error('FAIL:', e && e.message ? e.message : e); process.exit(1); });
