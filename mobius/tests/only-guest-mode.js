const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-only-guest-'));
process.env.MOBIUS_DATA_PATH = root;
process.env.CORE_DATA_PATH = root;
process.env.DB_PATH = path.join(root, 'test.db');
process.env.JWT_SECRET = `${randomUUID()}${randomUUID()}`;
process.env.USE_CLOUD_USER_DATABASE_ENABLE = 'false';
process.env.USE_CLOUD_USER_DATABASE_IMPL = 'local';
process.env.USE_CLOUD_USER_DATABASE_USER_MODE = 'only-guest';
process.env.USE_CLOUD_USER_DATABASE_NUTSHELL_AI_URL = 'https://live.nutshellai.cn';
process.env.USE_CLOUD_USER_DATABASE_REDIRECT_ORIGIN = 'https://mobius.example.test';
process.env.USE_CLOUD_USER_DATABASE_NUTSHELL_AI_PARTNER_KEY = 'x'.repeat(32);
process.env.USER_ISOLATION_METHOD = 'docker';

const jwt = require('jsonwebtoken');
const { db } = require('../db');
const gate = require('../backend/services/only-guest-mode');
const { NutshellAiLoginProvider } = require('../backend/auth/external/nutshellai-impl');

const userId = randomUUID();
const adminId = randomUUID();
db.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, work_dir)
  VALUES (?, ?, ?, '', 'user', ?)`).run(userId, 'ordinary-user', 'Ordinary User', root);
db.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, work_dir)
  VALUES (?, ?, ?, '', 'admin', ?)`).run(adminId, 'admin-user', 'Admin User', root);

const userToken = jwt.sign({ id: userId, tv: 0 }, process.env.JWT_SECRET);
const adminToken = jwt.sign({ id: adminId, tv: 0 }, process.env.JWT_SECRET);

function req(method, url, headers = {}) {
  return { method, originalUrl: url, url, headers };
}

// --- path allowlist ---
const allowed = [
  ['GET', '/api/ext/action'],
  ['POST', '/api/ext/action'],
  ['GET', '/api/ext/auth/config'],
  ['POST', '/api/ext/auth/external/exchange'],
  ['GET', '/extension/demo/index.html'],
  ['GET', '/extension/demo'],
  ['GET', '/extension/_sdk/ext.js'],
  ['GET', '/extension/_ext/login-widget.js'],
  ['GET', '/api/extensions/demo/build-status'],
  ['POST', '/api/extensions/demo/upload'],
  ['GET', '/api/extensions/demo/user-asset/uploads/a.png'],
  ['GET', '/api/extensions/demo/shared-asset/a.png'],
  ['GET', '/fonts/inter-400.woff2'],
  ['HEAD', '/fonts/noto-sans-sc-700.woff2'],
  ['GET', '/favicon.ico'],
];
for (const [method, url] of allowed) {
  assert.equal(gate.isOnlyGuestRequestBlocked(req(method, url, { authorization: `Bearer ${userToken}` })), false, `${method} ${url} should be allowed`);
}

const blocked = [
  ['GET', '/api/projects'],
  ['POST', '/api/projects'],
  ['POST', '/api/projects/p1/issues'],
  ['POST', '/api/issues/i1/sessions'],
  ['POST', '/api/researches'],
  ['GET', '/api/sessions/s1/events'],
  ['GET', '/api/sessions/s1/status'],
  ['POST', '/api/assistant/chat'],
  ['GET', '/api/auth/me'],
  ['GET', '/api/token_stream'],
  ['GET', '/api/download'],
  ['GET', '/api/extensions'],
  ['GET', '/api/extensions/demo'],
  ['GET', '/api/ext/../projects'],
  ['GET', '/api/ext/%2e%2e/projects'],
  ['GET', '/API/PROJECTS'],
  ['GET', '/extension-guest/config'],
  ['GET', '/api/extensions/demo/upload'],
  ['POST', '/fonts/inter-400.woff2'],
  ['GET', '/fonts/../../.env'],
  ['GET', '/assets/index.js'],
];
for (const [method, url] of blocked) {
  assert.equal(gate.isOnlyGuestRequestBlocked(req(method, url, { authorization: `Bearer ${userToken}` })), true, `${method} ${url} should be blocked`);
}

// --- token carriers ---
assert.equal(gate.isOnlyGuestRequestBlocked(req('GET', '/api/projects', { authorization: `Bearer ${userToken}` })), true);
assert.equal(gate.isOnlyGuestRequestBlocked(req('GET', `/api/projects?token=${userToken}`)), true);
assert.equal(gate.isOnlyGuestRequestBlocked(req('GET', '/api/projects', { cookie: `cc-token=${userToken}` })), true);
assert.equal(gate.isOnlyGuestRequestBlocked(req('GET', '/code-server/u__p/', { cookie: `cc_cs_jwt=${userToken}` })), true);
assert.equal(gate.isOnlyGuestRequestBlocked(req('GET', `/code-server/u__p/?_jwt=${userToken}`)), true);
// Cookie 写法必须与下游解析器同口径: code-server-proxy 用 cookie.parse (trim 空白 + 剥双引号),
// web-terminal 用手写正则. 门禁若只认严格写法, 带引号/带空格的 cookie 会让门禁放行而下游照常鉴权.
// Cookie spellings must match the downstream parsers: code-server-proxy uses cookie.parse (trims
// whitespace, strips double quotes) and web-terminal uses a hand-written regex. A strict gate would
// let a quoted/padded cookie through while the downstream still authenticates it.
for (const cookie of [
  `cc_cs_jwt="${userToken}"`,
  `cc_cs_jwt = ${userToken}`,
  `cc-token="${userToken}"`,
  `cc-token = ${userToken}`,
  `other=1; cc_cs_jwt="${userToken}"`,
  `xcc-token=${userToken}`,
  `cc_cs_jwt=${encodeURIComponent(userToken)}`,
]) {
  assert.equal(gate.isOnlyGuestRequestBlocked(req('GET', '/code-server/u__p/', { cookie })), true, `cookie should be seen by the gate: ${cookie.slice(0, 24)}`);
  assert.equal(gate.isOnlyGuestRequestBlocked(req('GET', '/api/projects', { cookie })), true, `cookie should be seen by the gate: ${cookie.slice(0, 24)}`);
}
assert.equal(gate.isOnlyGuestRequestBlocked(req('GET', '/api/projects')), false);
assert.equal(gate.isOnlyGuestRequestBlocked(req('GET', '/api/projects', { authorization: `Bearer ${adminToken}` })), false);
assert.equal(gate.isOnlyGuestRequestBlocked(req('GET', '/api/projects', { cookie: `cc-token=${adminToken}` })), false);
assert.equal(gate.isOnlyGuestRequestBlocked(req('OPTIONS', '/api/projects', { authorization: `Bearer ${userToken}` })), false);
assert.equal(gate.isOnlyGuestUpgradeBlocked({ url: `/api/terminal/ws?sid=s&token=${userToken}`, headers: {} }), true);
assert.equal(gate.isOnlyGuestUpgradeBlocked({ url: `/api/terminal/ws?sid=s&token=${adminToken}`, headers: {} }), false);

// --- external login migration ---
const provider = new NutshellAiLoginProvider();
const state = 'a'.repeat(32);
const challenge = 'b'.repeat(43);
const code = 'c'.repeat(43);
const start = provider.startExternalLogin({
  client: 'extension', state, code_challenge: challenge, next: '/extension/demo/?tab=1',
});
assert.match(start.redirect, /^https:\/\/live\.nutshellai\.cn\/login\?/);
const startUrl = new URL(start.redirect);
assert.equal(startUrl.searchParams.get('redirect_uri'), 'https://mobius.example.test/api/ext/auth/external/callback');
assert.match(start.headers['Set-Cookie'], /^mobius_ext_login_next=%2Fextension%2Fdemo%2F%3Ftab%3D1;/);
assert.match(start.headers['Set-Cookie'], /Path=\/api\/ext\/auth;/);
const callback = provider.completeExternalCallback({ code, state, next: '/extension/demo/?tab=1' });
assert.equal(callback.redirect, `https://mobius.example.test/extension/demo/?tab=1#nutshellai_code=${code}&state=${state}`);
assert.match(callback.headers['Set-Cookie'], /^mobius_ext_login_next=; .*Max-Age=0/);
const badStart = provider.startExternalLogin({
  client: 'extension', state, code_challenge: challenge, next: 'https://evil.example/extension/demo/',
});
assert.equal(badStart.headers, undefined);
const badCallback = provider.completeExternalCallback({ code, state, next: '/api/projects' });
assert.equal(badCallback.redirect, `https://mobius.example.test/#nutshellai_code=${code}&state=${state}`);
const webStart = provider.startExternalLogin({ client: 'web', state, code_challenge: challenge });
assert.equal(new URL(webStart.redirect).searchParams.get('redirect_uri'), 'https://mobius.example.test/api/auth/external/callback');

// --- only-guest never provisions the user's own mobius-sbx-<id> container ---
const { ensureSandbox, onlyGuestBlocksUserSandbox } = require('../backend/services/user-isolation/docker-sandbox');
assert.equal(onlyGuestBlocksUserSandbox(userId), true);
assert.equal(onlyGuestBlocksUserSandbox(adminId), false);
assert.throws(() => ensureSandbox(userId), (e) => e && e.code === 'ONLY_GUEST_NO_SANDBOX' && e.status === 403);
process.env.USE_CLOUD_USER_DATABASE_USER_MODE = 'normal';
assert.equal(onlyGuestBlocksUserSandbox(userId), false);
process.env.USE_CLOUD_USER_DATABASE_USER_MODE = 'only-guest';

console.log('only-guest-mode tests passed');
