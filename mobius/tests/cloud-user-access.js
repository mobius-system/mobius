const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-cloud-access-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
for (const key of ['MOBIUS_DATA_PATH', 'CORE_DATA_PATH', 'WORKSPACE_ROOT']) process.env[key] = root;
process.env.DB_PATH = path.join(root, 'test.db');
process.env.USE_CLOUD_USER_DATABASE_ENABLE = process.env.USE_CLOUD_USER_DATABASE_ENABLE || 'true';
process.env.USE_CLOUD_USER_DATABASE_IMPL = process.env.USE_CLOUD_USER_DATABASE_IMPL || 'external-test';
const { AUTH } = require('../backend/config');
const { db } = require('../db');
const { findOrProvisionFromIdentity } = require('../backend/auth/identity-store');
const { approveCloudUserAccess, pendingCloudUserAccess } = require('../backend/repositories/cloud-user-access');
const { Users } = require('../backend/repositories/users');
const { UserBans } = require('../backend/repositories/user-bans');

const subject = 'de4217c4-00c5-4d19-9ddb-5f59fafdafcc';
const identity = { subject, identifier: 'cloud-example' };
if (AUTH.mode === 'whitelist') {
  const insertUser = db.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, work_dir) VALUES (?, ?, ?, '', ?, ?)`);
  insertUser.run('admin-example', 'admin-example', 'Admin', 'admin', path.join(root, 'admin-example'));
  assert.ok(Users.findAuthById('admin-example'));
  insertUser.run(subject, 'cloud-example', 'Cloud', 'user', path.join(root, 'cloud-example'));
  assert.equal(findOrProvisionFromIdentity(identity).blocked, 'not_allowed');
  assert.equal(Users.findAuthById(subject), undefined);
  assert.deepEqual(pendingCloudUserAccess().map(row => row.subject), [subject]);
  assert.equal(approveCloudUserAccess(subject, 'admin-example'), true);
  assert.equal(findOrProvisionFromIdentity(identity).user.id, subject);
  const oldWorkDir = Users.findAuthById(subject).work_dir;
  assert.throws(() => findOrProvisionFromIdentity({ ...identity, claimedUsername: 'admin-example' }), /已存在/);
  assert.equal(findOrProvisionFromIdentity({ ...identity, claimedUsername: 'short_name' }).user.username, 'short_name');
  assert.equal(Users.findAuthById(subject).work_dir, oldWorkDir);
  assert.equal(Users.canonicalUsernameForAlias('CLOUD-EXAMPLE'), 'short_name');
  db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(`external-${subject}`, subject);
} else {
  assert.equal(findOrProvisionFromIdentity({ ...identity, claimedUsername: 'short_name', displayName: `external-${subject}` }).created, true);
  assert.equal(Users.findAuthById(subject).display_name, 'short_name');
  assert.deepEqual(pendingCloudUserAccess(), []);
}
const login = findOrProvisionFromIdentity({ ...identity, claimedUsername: 'short_name', displayName: `external-${subject}` });
assert.equal(login.user.display_name, 'short_name');
assert.equal(Users.findAuthById(subject).display_name, 'short_name');
assert.equal(Users.findAuthById(subject).id, subject);
assert.equal(Users.canonicalUsernameForRoute(subject), 'short_name');
assert.equal(Users.canonicalUsernameForRoute('SHORT_NAME'), 'short_name');
assert.equal(Users.canonicalUsernameForRoute('missing-account'), undefined);
UserBans.banUser(subject, 'admin-example', 'test');
assert.equal(findOrProvisionFromIdentity(identity).blocked, 'banned');
assert.equal(Users.findAuthById(subject), undefined);
UserBans.unbanUser(subject, 'admin-example');
Users.softDelete(subject);
assert.equal(Users.canonicalUsernameForRoute(subject), undefined);
assert.equal(findOrProvisionFromIdentity(identity).blocked, 'deleted');
console.log(`Cloud user access (${AUTH.mode}) passed`);
