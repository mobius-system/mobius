const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-model-switch-'));
Object.assign(process.env, {
  HOME: root, CODEX_HOME: root, DB_PATH: path.join(root, 'main.db'), MOBIUS_DATA_PATH: root, CORE_DATA_PATH: root,
  MOBIUS_AGENT_HISTORY_STORE_PATH: path.join(root, 'history.db'), MODEL_ACCESS_PATH: path.join(root, 'models.json'),
  WORKSPACE_ROOT: root, JWT_SECRET: 'model-switch-test-secret', NON_ADMIN_USER_MODEL_PROVIDER: 'share',
  AGENT_TMUX_SOCKET: `model-switch-test-${process.pid}`,
});
fs.mkdirSync(path.join(root, '.claude'));
fs.writeFileSync(path.join(root, '.claude', 'mobiusdefault.settings.json'), '{}');
fs.writeFileSync(path.join(root, 'mobiusdefault.config.toml'), '');
const transcript = path.join(root, 'source.jsonl');
fs.writeFileSync(transcript, JSON.stringify({ type: 'user', timestamp: '2026-01-01T00:00:00Z', message: { content: 'previous turn' } }) + '\n');

const express = require('express');
const jwt = require('jsonwebtoken');
const { db } = require('../db');
const registry = require('../backend/services/model-registry').default;
const { Sessions } = require('../backend/repositories/sessions');
const { beginSessionDispatch } = require('../backend/services/session-model-switch');
const { pendingTransferPaths } = require('../backend/services/session-transfer');

let working = true;
let alive = true;
let stopFails = false;
let stops = 0;
const fakeClaude = {
  name: 'tmux-claude-code', isWorking: () => working, isAliveNow: () => alive,
  resolveJsonlPath: id => id === 'empty' ? null : transcript,
  pauseCurrentAndTerminateSession: async () => { stops++; if (stopFails) throw new Error('stop failed'); alive = false; },
};
const fakeCodex = {
  ...fakeClaude, name: 'tmux-codex', isWorking: () => false, isAliveNow: () => false,
  listSessions: () => [],
  noPauseCurrentAndQueueQueryAtSession: async options => {
    assert.equal(options.agentSessionId, undefined);
    const prompt = JSON.stringify(options);
    assert.match(prompt, /旧会话转接/);
    assert.match(prompt, /full\.md/);
  },
};
const getAgent = name => {
  if (name === fakeClaude.name) return fakeClaude;
  if (name === fakeCodex.name) return fakeCodex;
  throw new Error(`Unexpected backend ${name}`);
};
const agentsPath = require.resolve('../backend/agents');
require.cache[agentsPath] = { id: agentsPath, filename: agentsPath, loaded: true, exports: { get: getAgent, default: { get: getAgent }, __esModule: true } };
const { router } = require('../backend/routes/sessions');

db.prepare(`INSERT INTO users (id,username,display_name,password_hash,role,work_dir,group_id)
  VALUES ('owner','owner','owner','hash','admin',?,'default')`).run(root);
db.prepare("INSERT INTO projects (id,name,created_by,bind_path,research_enabled) VALUES ('p','p','owner',?,1)").run(root);
db.prepare("INSERT INTO issues (id,project_id,title,created_by) VALUES ('i','p','issue','owner')").run();
db.prepare("INSERT INTO researches (id,project_id,title,description,created_by,status,visibility) VALUES ('r','p','research','','owner','active','private')").run();
function source(id, model, research = false) {
  Sessions.insert({ session_id: id, user_id: 'owner', project_id: 'p', issue_id: 'i', name: id,
    session_key: `web:owner:${id}`, model, ...(research ? { scope_type: 'research', research_id: 'r', research_role: 'chief_researcher' } : {}) });
  db.prepare('UPDATE sessions_v2 SET agent_session_id = ? WHERE session_id = ?').run(`native-${id}`, id);
}
source('issue', 'opus-4.8');
source('research', 'opus-4.8', true);
source('legacy', 'claude-removed');
source('unknown', 'unrecognizable-model');
source('empty', 'opus-4.8');
source('reverse', 'gpt-5.5');
const app = express();
app.use(express.json());
app.use('/api/sessions', router);

async function main() {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const token = jwt.sign({ id: 'owner' }, process.env.JWT_SECRET);
  const request = async (id, method, endpoint, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/sessions/${id}/${endpoint}`, {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
    return { status: response.status, ...(await response.json()) };
  };
  const pick = (id, model) => request(id, 'PATCH', 'model', { model });
  const confirm = (id, details, requestId) => request(id, 'POST', 'model/continue', { ...details, request_id: requestId });
  try {
    assert.equal(registry.backendNameForSessionModel('unrecognizable-model'), registry.backendNameForSessionModel(null));
    for (const id of ['issue', 'research']) {
      const plan = await pick(id, 'codex');
      assert.equal(plan.status, 409);
      assert.equal(plan.code, 'MODEL_SWITCH_REQUIRES_CONTINUATION');
      assert.equal(plan.from_backend, fakeClaude.name);
      assert.equal(plan.to_backend, fakeCodex.name);
      assert.equal(stops, 0);
      assert.equal(Sessions.findById(id).model, 'opus-4.8');
      const [created, replay] = await Promise.all([confirm(id, plan, 'same-request'), confirm(id, plan, 'same-request')]);
      assert.ok(created.session_id, JSON.stringify(created));
      assert.equal(created.session_id, replay.session_id);
      assert.equal(created.continue_from_session_id, id);
      assert.equal(created.agent_session_id, null);
      assert.equal(created.turn_count, 0);
      assert.equal(created.model, 'gpt-5.5');
      assert.equal(Sessions.findById(id).agent_session_id, `native-${id}`);
      assert.equal(created.research_role, id === 'research' ? 'research_assistant' : null);
      const files = pendingTransferPaths(created.session_id);
      assert.match(fs.readFileSync(files.full, 'utf8'), /previous turn/);
      if (id === 'issue') {
        assert.equal((await request(created.session_id, 'POST', 'messages', { content: 'continue' })).status, 200);
        fs.unlinkSync(files.full);
        const blocked = await request(created.session_id, 'POST', 'messages', { content: 'continue again' });
        assert.equal(blocked.category, 'session_transfer_unavailable');
      }
    }
    assert.equal((await pick('unknown', 'codex')).from_backend, null);
    assert.equal((await pick('reverse', 'opus')).to_backend, fakeClaude.name);
    assert.equal((await confirm('empty', await pick('empty', 'codex'), 'empty-request')).status, 409);
    assert.equal((await pick('issue', 'opus')).status, 200);
    assert.equal(stops, 0);
    assert.equal((await pick('legacy', 'opus')).code, 'MODEL_SWITCH_BUSY');
    const release = beginSessionDispatch('legacy');
    working = false;
    assert.equal((await pick('legacy', 'opus')).code, 'MODEL_SWITCH_BUSY');
    release();
    stopFails = true;
    assert.equal((await pick('legacy', 'opus')).status, 500);
    assert.equal(Sessions.findById('legacy').model, 'claude-removed');
    stopFails = false;
    assert.equal((await pick('legacy', 'opus')).model, 'opus-4.8');
    assert.equal(Sessions.findById('legacy').agent_session_id, 'native-legacy');
    console.log('session model switch routes: ok');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
