#!/usr/bin/env node
/*
 * Move legacy math-student extension state into each visitor's configured
 * guest_storage_dir (Guests/math-student/<guest_uuid>/profile).
 *
 * Older builds wrote questions.json/artifacts/uploads under
 * Guests/math-student/<username>/profile, Guests/math-student/<user_id>/profile or
 * Guests/math-student/guest-<uuid>/profile.
 * The handler now only reads/writes Guests/math-student/<guest_uuid>/profile, so merge
 * those legacy directories into the matching visitor profile before deploying.
 *
 * Usage:
 *   node scripts/migrate-math-student-guest-storage.js --db <path> --guests <Guests dir> [--apply]
 * Defaults: DB_PATH env / .deploy_data/data/test-gateway.db; EXTENSION_DATA_ROOT env /
 *           .deploy_data/protected_data/extension/math-student/Guests/math-student
 */
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const Database = require('better-sqlite3');

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}
const APPLY = process.argv.includes('--apply');
const repoRoot = path.resolve(__dirname, '..', '..');
const DB_PATH = arg('--db', process.env.DB_PATH || path.join(repoRoot, '.deploy_data', 'data', 'test-gateway.db'));
const GUESTS_ROOT = path.resolve(arg('--guests', process.env.EXTENSION_DATA_ROOT
  ? path.join(process.env.EXTENSION_DATA_ROOT, 'math-student', 'Guests', 'math-student')
  : path.join(repoRoot, '.deploy_data', 'protected_data', 'extension', 'math-student', 'Guests', 'math-student')));
const PROJECT_NAME = 'math-student';

function log(...args) { console.log(...args); }
function readJson(file) {
  try { const value = JSON.parse(fs.readFileSync(file, 'utf8')); return value && typeof value === 'object' ? value : null; } catch { return null; }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2));
  fs.renameSync(temp, file);
}
function questionRank(question) {
  return (question.guest_agent_id ? 1 : 0) * 1e15 + (Date.parse(question.updated_at || question.created_at || '') || 0);
}
function mergeQuestions(targetFile, sourceFile) {
  const target = readJson(targetFile);
  const source = readJson(sourceFile);
  if (!source || !Array.isArray(source.questions)) return { moved: 0, total: target?.questions?.length || 0 };
  const map = new Map();
  for (const item of [...(target?.questions || []), ...source.questions]) {
    if (!item || !item.question_id) continue;
    const prev = map.get(item.question_id);
    if (!prev || questionRank(item) > questionRank(prev)) map.set(item.question_id, item);
  }
  const questions = [...map.values()].sort((a, b) => (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0)).slice(0, 200);
  const merged = { ...(target || {}), ...(source || {}), questions };
  if (APPLY) writeJson(targetFile, merged);
  return { moved: source.questions.length, total: questions.length };
}
function movePathMissing(source, target, stats) {
  let stat;
  try { stat = fs.lstatSync(source); } catch { return; }
  if (!fs.existsSync(target)) {
    if (APPLY) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(source, target);
    }
    stats.moved += 1;
    return;
  }
  if (stat.isDirectory()) {
    if (APPLY) fs.mkdirSync(target, { recursive: true });
    for (const name of fs.readdirSync(source)) movePathMissing(path.join(source, name), path.join(target, name), stats);
    if (APPLY) { try { if (!fs.readdirSync(source).length) fs.rmdirSync(source); } catch { /* noop */ } }
    return;
  }
  // Both files exist: keep the target unless contents differ; archive source beside it.
  const same = stat.size === fs.statSync(target).size
    && fs.readFileSync(source).equals(fs.readFileSync(target));
  if (same) {
    if (APPLY) { try { fs.unlinkSync(source); } catch { /* noop */ } }
    stats.deduped += 1;
    return;
  }
  const conflict = `${target}.legacy-${Date.now()}`;
  if (APPLY) fs.renameSync(source, conflict);
  stats.conflicts.push(`${source} -> ${conflict}`);
}
function migrateSource(sourceProfile, targetProfile) {
  if (path.resolve(sourceProfile) === path.resolve(targetProfile)) return;
  if (!fs.existsSync(sourceProfile)) return;
  const hasLegacyData = ['questions.json', 'artifacts', 'uploads'].some((name) => fs.existsSync(path.join(sourceProfile, name)));
  if (!hasLegacyData) return;
  const sourceFile = path.join(sourceProfile, 'questions.json');
  const targetFile = path.join(targetProfile, 'questions.json');
  const stats = { moved: 0, deduped: 0, conflicts: [] };
  const qStats = mergeQuestions(targetFile, sourceFile);
  if (APPLY && fs.existsSync(sourceFile)) fs.unlinkSync(sourceFile);
  movePathMissing(path.join(sourceProfile, 'artifacts'), path.join(targetProfile, 'artifacts'), stats);
  movePathMissing(path.join(sourceProfile, 'uploads'), path.join(targetProfile, 'uploads'), stats);
  log(`${APPLY ? '[apply]' : '[dry-run]'} ${sourceProfile} -> ${targetProfile} (questions ${qStats.moved}/${qStats.total}, files ${stats.moved}, deduped ${stats.deduped})`);
  for (const item of stats.conflicts) log(`  conflict: ${item}`);
}

function main() {
  if (!fs.existsSync(GUESTS_ROOT)) throw new Error(`Guests root not found: ${GUESTS_ROOT}`);
  if (!fs.existsSync(DB_PATH)) throw new Error(`DB not found: ${DB_PATH}`);
  const db = new Database(DB_PATH, { readonly: !APPLY });
  const project = db.prepare('SELECT id FROM projects WHERE extension_name = ?').get(PROJECT_NAME);
  if (!project) throw new Error(`project ${PROJECT_NAME} not found`);
  const profiles = db.prepare('SELECT guest_uuid, user_id, status, created_at FROM extension_guest_profiles WHERE project_id = ? ORDER BY created_at ASC').all(project.id);
  const profileByUser = new Map();
  for (const row of profiles) {
    if (!row.user_id) continue;
    profileByUser.set(row.user_id, row); // later rows are newer; prefer active
  }
  const users = db.prepare('SELECT id, username FROM users').all();
  const userById = new Map(users.map((u) => [u.id, u]));
  const userByName = new Map(users.map((u) => [u.username, u]));
  const profileByGuest = new Map(profiles.map((p) => [p.guest_uuid, p]));

  // Register legacy username-named directories under a stable guest profile for that user.
  for (const entry of fs.readdirSync(GUESTS_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'Public' || entry.name === '_system') continue;
    if (entry.name.startsWith('guest-')) continue;
    if (profileByGuest.has(entry.name)) continue;
    if (profileByUser.has(entry.name)) continue;
    const legacyDir = path.join(GUESTS_ROOT, entry.name, 'profile');
    if (!fs.existsSync(legacyDir)) continue;
    const user = userById.get(entry.name) || userByName.get(entry.name);
    if (!user) continue;
    let profile = profileByUser.get(user.id);
    if (!profile) {
      profile = { guest_uuid: randomUUID(), user_id: user.id, created_at: new Date().toISOString(), status: 'active' };
      log(`${APPLY ? '[apply]' : '[dry-run]'} create guest profile ${profile.guest_uuid} for legacy user ${user.username} (${user.id})`);
      if (APPLY) {
        db.prepare(`INSERT INTO extension_guest_profiles (guest_uuid, project_id, user_id, token_hash, display_name, status)
          VALUES (?, ?, ?, '', ?, 'active')`).run(profile.guest_uuid, project.id, user.id, user.username);
      }
      profileByUser.set(user.id, profile);
      profileByGuest.set(profile.guest_uuid, profile);
    }
  }

  // 1) Logged-in users: Guests/math-student/<user_id>/profile and Guests/math-student/<username>/profile -> Guests/math-student/<guest_uuid>/profile
  for (const [userId, profile] of profileByUser) {
    const target = path.join(GUESTS_ROOT, profile.guest_uuid, 'profile');
    migrateSource(path.join(GUESTS_ROOT, userId, 'profile'), target);
    const user = userById.get(userId);
    if (user?.username && user.username !== userId) migrateSource(path.join(GUESTS_ROOT, user.username, 'profile'), target);
  }
  // 2) Anonymous guests: Guests/math-student/guest-<uuid>/profile -> Guests/math-student/<uuid>/profile
  for (const entry of fs.readdirSync(GUESTS_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('guest-')) continue;
    const guestUuid = entry.name.slice('guest-'.length);
    if (!profileByGuest.has(guestUuid)) {
      log(`[skip] anonymous legacy dir ${entry.name}: no guest profile ${guestUuid}`);
      continue;
    }
    migrateSource(path.join(GUESTS_ROOT, entry.name, 'profile'), path.join(GUESTS_ROOT, guestUuid, 'profile'));
  }
  db.close();
  log(APPLY ? 'Migration applied.' : 'Dry run only; re-run with --apply to write changes.');
}

main();
