const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-math-student-'));
const owner = randomUUID();
const projectId = randomUUID();
const hub = 'imac_claude_code_agent_hub';
const extensionRoot = path.join(root, 'extensions');
fs.mkdirSync(path.join(extensionRoot, 'math-student'), { recursive: true });
fs.writeFileSync(path.join(extensionRoot, 'math-student', 'extension.json'), JSON.stringify({
  name: 'math-student', display_name: '高中教学辅助', guest: { enabled: true, open: 'developers' },
}));
Object.assign(process.env, {
  MOBIUS_EXTENSION_ROOT: extensionRoot,
  USER_ISOLATION_METHOD: 'docker',
  USER_ISOLATION_DOCKER_IMAGE: process.env.USER_ISOLATION_DOCKER_IMAGE || 'mobius-system-sbx:latest',
  USER_ISOLATION_REGISTRY_DIR: path.join(root, 'registry'),
  MOBIUS_DATA_PATH: root,
  CORE_DATA_PATH: root,
  DB_PATH: path.join(root, 'test.db'),
  MOBIUS_AGENT_TMUX_SOCKET: `math-student-test-${process.pid}`,
  JWT_SECRET: `${randomUUID()}${randomUUID()}`,
});

const { db } = require('../db');
const { ExtensionGuestRepo: guests } = require('../backend/repositories/extension-guest');
const guestConfig = require('../backend/services/extension-guest-config');
const routing = require('../backend/services/user-isolation-for-ext/tmux');
const normal = require('../backend/services/user-isolation/docker-sandbox');
const registry = require('../backend/services/user-isolation/registry');
const { tmux } = require('../backend/agents/tmux-operation-log');
const { containerNameFor, SBX_GATEWAY_IP } = require('../backend/services/user-isolation/config');
const { sessionSettingsPath, sessionShellEnvironment, prepareSessionWindow } = require('../backend/services/session-execution');
const { resolveTmuxCommand, tmuxContainerForWindow } = require('../backend/services/tmux-routing');
const { buildSessionContext, guestContextItems } = require('../backend/services/session-context');
const { normalizeAgentMentions } = require('../backend/services/mention-context');
const { isReservedAccount } = require('../backend/services/reserved-accounts');
const { Memories } = require('../backend/repositories/memories');
const { recordAgentTokenUsage, getGateDecision, getResourceUsage } = require('../backend/services/extension-guest-billing');
const { createServer } = require('node:http');
const jwt = require('jsonwebtoken');
const { authenticatedUserForToken } = require('../backend/middleware/auth');
const { issueManagedGrant, resolveManagedGrant, managedModelBody } = require('../backend/token-proxy/managed-grants');
const { prepareManagedModelLaunch } = require('../backend/services/managed-model-launch');
const { loadNutshellAILoginGrant, storeNutshellAILoginGrant } = require('../backend/repositories/nutshellai-login-grants');
const { isExtensionGuestRequest, requireExtensionAccess } = require('../backend/services/extension-guest-agent');
const container = containerNameFor(owner);

function docker(args) {
  return spawnSync('docker', args, { encoding: 'utf8', timeout: 30_000 });
}

function checked(result) {
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout.trim();
}

async function verifyManagedLaunch(userId) {
  const origin = 'https://nutshell.example.test';
  const credential = 'sk-test_fixture_1234567890';
  const model = 'math-test';
  const grant = 'x'.repeat(43);
  const grantId = storeNutshellAILoginGrant(userId, grant);
  assert.ok(grantId);
  assert.notEqual(grantId, grant);
  assert.equal(loadNutshellAILoginGrant(userId, grantId), grant);
  assert.equal(loadNutshellAILoginGrant('different-user', grantId), undefined);
  assert.equal(loadNutshellAILoginGrant(userId, grant), undefined);
  const originalFetch = global.fetch;
  const environment = {
    USE_CLOUD_USER_DATABASE_NUTSHELL_AI_URL: origin,
    USE_CLOUD_USER_DATABASE_NUTSHELL_AI_PARTNER_KEY: 'test-partner-key',
  };
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  const launches = [];
  try {
    global.fetch = async (url, options) => {
      assert.equal(url.origin, origin);
      if (url.pathname === '/agent-config/get-models') {
        return Response.json([{ id: model, harness: 'codex' }, { id: model, harness: 'claude-code' }]);
      }
      assert.equal(url.pathname, '/agent-config/get-config');
      const request = JSON.parse(options.body);
      assert.equal(request.subject, userId);
      assert.equal(request.grant, grant);
      assert.equal(request.model, model);
      return new Response(request.harness === 'codex'
        ? `model_provider = "nutshellai"\nmodel = "${model}"\n[model_providers.nutshellai]\nbase_url = "${origin}/v1"\nwire_api = "responses"\napi_key = "${credential}"\n`
        : JSON.stringify({ model, env: { ANTHROPIC_BASE_URL: origin, ANTHROPIC_AUTH_TOKEN: credential } }));
    };
    for (const harness of ['codex', 'claude-code']) {
      const sessionId = `test-managed-${harness}`;
      const launch = await prepareManagedModelLaunch({ selection: `nutshellai:${harness}:${model}`, subject: userId, grant, userId, sessionId, guest: harness === 'claude-code' });
      assert.ok(launch);
      launches.push(launch);
      const config = fs.readFileSync(launch.settingsPath || launch.codexConfigPath, 'utf8');
      assert.ok(!config.includes(credential));
      const ticket = harness === 'codex' ? launch.codexSecretValue : JSON.parse(config).env.ANTHROPIC_AUTH_TOKEN;
      const upstream = resolveManagedGrant(ticket, harness === 'codex' ? '/responses' : '/v1/messages');
      assert.equal(upstream.authToken, credential);
      assert.equal(upstream.model, model);
      assert.equal(upstream.sessionId, sessionId);
    }
  } finally {
    for (const launch of launches) launch.cleanup?.();
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function main() {
  const now = Date.now();
  const upstream = { wire: 'anthropic', baseUrl: 'https://example.test', authToken: 'test-fixture', model: 'math-test', sessionId: 'math-test-session' };
  const firstGrant = issueManagedGrant(upstream, 'first-test-subject', now);
  const secondGrant = issueManagedGrant({ ...upstream, authToken: 'second-test-fixture' }, 'second-test-subject', now);
  assert.notEqual(firstGrant, secondGrant);
  assert.deepEqual(resolveManagedGrant(firstGrant, '/v1/messages', now), upstream);
  assert.equal(resolveManagedGrant(secondGrant, '/v1/messages', now).authToken, 'second-test-fixture');
  assert.equal(resolveManagedGrant(firstGrant, '/responses', now), null);
  assert.equal(resolveManagedGrant(firstGrant, '/v1/messages', now + 3_600_000), null);
  assert.equal(issueManagedGrant(upstream, 'first-test-subject', now + 100), firstGrant);
  assert.deepEqual(resolveManagedGrant(firstGrant, '/v1/messages/count_tokens', now + 3_600_000), upstream);
  assert.equal(managedModelBody({ model: 'different-model' }, upstream.model), null);
  assert.equal(managedModelBody({ model: upstream.model }, upstream.model), '{"model":"math-test"}');
  db.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, work_dir)
    VALUES (?, ?, ?, '', 'user', ?)`).run(owner, `virtual-user-${projectId}`, '数学访客账号', root);
  db.prepare(`INSERT INTO projects (id, name, created_by, kind, extension_name)
    VALUES (?, ?, ?, 'extension', 'math-student')`).run(projectId, '高中教学辅助', owner);
  const member = randomUUID();
  db.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, work_dir)
    VALUES (?, ?, ?, '', 'user', ?)`).run(member, member, 'Extension test member', root);
  await verifyManagedLaunch(member);
  const token = jwt.sign({ id: member, tv: 0 }, process.env.JWT_SECRET);
  const externalToken = jwt.sign({ id: member, tv: 0, login_provider: 'nutshellai' }, process.env.JWT_SECRET);
  assert.equal(authenticatedUserForToken(externalToken).login_provider, null);
  db.prepare('UPDATE users SET auth_subject = ? WHERE id = ?').run(member, member);
  assert.equal(authenticatedUserForToken(token).login_provider, null);
  assert.equal(authenticatedUserForToken(externalToken).login_provider, 'nutshellai');
  const request = { headers: { authorization: `Bearer ${token}` }, url: '/api/projects' };
  assert.equal(isExtensionGuestRequest(request), false);
  assert.throws(() => requireExtensionAccess(request, 'math-student'), { status: 403 });
  db.prepare("INSERT INTO project_memberships (project_id, user_id, role) VALUES (?, ?, 'none')").run(projectId, member);
  const access = requireExtensionAccess(request, 'math-student');
  assert.equal(access.project.id, projectId);
  assert.equal(access.user.id, member);
  assert.equal(access.config.open, 'developers');
  assert.equal(isExtensionGuestRequest(request), false);
  assert.equal(isExtensionGuestRequest({ headers: {}, url: `/api/projects?token=${token}` }), false);
  assert.equal(isExtensionGuestRequest({ headers: { cookie: `cc-token=${token}` } }), false);
  db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(member);
  assert.equal(isExtensionGuestRequest(request), false);
  const project = guestConfig.getExtensionProject(projectId);
  const selectedMemory = Memories.create({ userId: owner, projectId, name: '数学答题约定', body: '先说明定义域' }).memory;
  const otherMemory = Memories.create({ userId: owner, projectId, name: '不能下发的记忆', body: 'internal-only' }).memory;
  const personalMemory = Memories.create({ userId: owner, name: '个人记忆', body: 'personal-only' }).memory;
  const { Skills } = require('../backend/repositories/skills');
  const { importFromLocalPath } = require('../backend/services/skills-fs');
  const skillSource = path.join(root, 'vertex-skill');
  fs.mkdirSync(skillSource);
  fs.writeFileSync(path.join(skillSource, 'SKILL.md'), '---\nname: vertex-skill\ndescription: 二次函数顶点\n---\n用配方法求顶点。\n');
  const imported = importFromLocalPath({ userId: owner, projectId, sourcePath: skillSource });
  assert.equal(imported.ok, true, imported.error);
  const [skill] = Skills.listForProject(projectId);
  assert.equal(importFromLocalPath({ userId: owner, sourcePath: skillSource }).ok, true);
  const [personalSkill] = Skills.listForUser(owner);
  const options = guestContextItems(projectId);
  const builtinSkill = options.skills.find(item => item.id === 'builtin:mobius-extension');
  const builtinMemory = options.memories.find(item => item.id === 'builtin:display-files');
  assert.ok(builtinSkill?.description && builtinMemory?.description);
  assert.ok(options.skills.some(item => item.id === skill.id && item.scope === 'project' && item.description === '二次函数顶点'));
  assert.ok(options.memories.some(item => item.id === selectedMemory.id && item.scope === 'project'));
  assert.ok(!options.skills.some(item => item.id === personalSkill.id));
  assert.ok(!options.memories.some(item => item.id === personalMemory.id));
  const config = guestConfig.saveGuestConfig(project, { model: 'claude-example', skill_ids: [skill.id], memory_ids: [selectedMemory.id] }, owner);
  assert.equal(guestConfig.getGuestConfig(project).model, config.model);
  const settings = path.join(root, 'claude-settings.json');
  fs.writeFileSync(settings, '{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:45630"}}');

  function createGuest() {
    return guests.createProfile({ project_id: projectId, token_hash: 'test-only' });
  }
  function start(guest, sessionId) {
    guests.createAgent({ guest_uuid: guest.guest_uuid, project_id: projectId, virtual_user_id: owner,
      issue_id: randomUUID(), session_id: sessionId, status: 'running' });
    const { paths } = guestConfig.guestPathsForSession(sessionId);
    const settingsCopy = sessionSettingsPath(owner, sessionId, settings);
    assert.ok(settingsCopy.startsWith(paths.sessionConfigRoot + path.sep));
    const { container: target, launchCmd } = prepareSessionWindow(owner, sessionId, null, 'printf "二次函数顶点：(2, 1)\\n" > out/answer.txt; exec sleep 120');
    assert.deepEqual(sessionShellEnvironment(owner, sessionId), { isolated: true, tmpDir: paths.tmpDir });
    assert.match(checked(docker(['exec', '-u', `${target.uid}:${target.gid}`, target.container, 'cat', settingsCopy])), new RegExp(SBX_GATEWAY_IP));
    checked(tmux(['new-window', '-d', '-t', hub, '-n', sessionId, '-c', paths.mountDir, 'sh', '-c', launchCmd], { container: target }));
    return { target, paths };
  }

  const guestA = createGuest();
  const guestB = createGuest();
  const first = start(guestA, 'math-a1');
  const second = start(guestA, 'math-a2');
  const third = start(guestB, 'math-b1');
  assert.notEqual(first.target.container, third.target.container);
  assert.equal(first.target.tmuxSocket, second.target.tmuxSocket);
  assert.notEqual(first.target.tmuxSocket, third.target.tmuxSocket);
  assert.notEqual(first.target.uid, third.target.uid);
  assert.equal(checked(docker(['exec', '-u', `${third.target.uid}:${third.target.gid}`, third.target.container, 'id', '-u'])), String(third.target.uid));
  assert.notEqual(docker(['exec', '-u', `${third.target.uid}:${third.target.gid}`, third.target.container, 'test', '-r',
    path.join(first.paths.workOut, 'answer.txt')]).status, 0);
  assert.equal(routing.guestWindowExists('math-a1', hub), true);
  assert.equal(routing.guestWindowExists('math-a2', hub), true);
  assert.equal(routing.guestWindowExists('math-b1', hub), true);
  checked(tmux(['capture-pane', '-pt', `${hub}:math-b1`]));
  const guestContext = buildSessionContext({ id: owner }, 'math-a1');
  assert.deepEqual(guestContext.sources.skills.map(item => item.id), [skill.id]);
  assert.deepEqual(guestContext.sources.memories.map(item => item.id), [selectedMemory.id]);
  assert.match(guestContext.body, /先说明定义域/);
  assert.doesNotMatch(guestContext.body, /internal-only|高中教学辅助/);
  guestConfig.saveGuestConfig(project, {
    ...config,
    skill_ids: [builtinSkill.id, personalSkill.id],
    memory_ids: [builtinMemory.id, personalMemory.id],
  }, owner);
  const builtinContext = buildSessionContext({ id: owner }, 'math-a1');
  assert.deepEqual(builtinContext.sources.skills.map(item => item.id), [builtinSkill.id]);
  assert.deepEqual(builtinContext.sources.memories.map(item => item.id), [builtinMemory.id]);
  assert.match(builtinContext.body, /display_files/);
  assert.doesNotMatch(builtinContext.body, /personal-only|先说明定义域/);
  guestConfig.saveGuestConfig(project, config, owner);
  assert.notEqual(otherMemory.id, selectedMemory.id);
  const mention = sessionId => ({ kind: 'agent', session_id: sessionId, mode: 'bidirectional' });
  assert.deepEqual(normalizeAgentMentions([mention('normal-1')], '', 'math-a1'), []);
  assert.deepEqual(normalizeAgentMentions([mention('math-a1')], 'session=math-b1', 'normal-1'), []);
  assert.equal(normalizeAgentMentions([mention('normal-1')], '', 'normal-2').length, 1);
  assert.equal(isReservedAccount({ id: owner, username: guestConfig.virtualUsernameFor(projectId) }), true);
  assert.equal(isReservedAccount({ id: owner, username: 'teacher' }), false);
  const capture = ['capture-pane', '-pt', `${hub}:math-b1`];
  assert.deepEqual(resolveTmuxCommand(capture, 'explicit-sandbox').args.slice(0, 4), ['exec', '-i', 'explicit-sandbox', 'tmux']);
  assert.equal(resolveTmuxCommand(capture).tmuxArgs[1], third.target.tmuxSocket);
  assert.equal(resolveTmuxCommand(['list-sessions']).executable, 'tmux');
  const ordinaryId = randomUUID();
  db.prepare("INSERT INTO users (id, username, display_name, role, password_hash, work_dir) VALUES (?, ?, ?, 'user', '', ?)")
    .run(ordinaryId, 'math-teacher', '数学老师', root);
  require('../backend/services/user-isolation/exec-router').setWindowOwner('normal-1', ordinaryId);
  assert.equal(resolveTmuxCommand(['capture-pane', '-pt', `${hub}:normal-1`]).args[2], containerNameFor(ordinaryId));
  checked(tmux(['load-buffer', '-b', 'math-input', '-'], { container: tmuxContainerForWindow('math-b1'), input: '顶点公式' }));
  assert.equal(checked(tmux(['show-buffer', '-b', 'math-input'], { container: third.target })), '顶点公式');

  const reports = [];
  const gate = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks));
    reports.push(request);
    res.end(JSON.stringify(request.action === 'get' ? { consumed: 7, remaining: 13, allowed_to_use: false } : {}));
  });
  await new Promise(resolve => gate.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${gate.address().port}`;
    const billing = { type: 'remote', get_fn: url, report_consume_fn: url };
    guestConfig.saveGuestConfig(project, { ...config, resource_consume_gate: billing }, owner);
    const billingContext = { projectId, guestUuid: guestA.guest_uuid };
    const remoteConfig = { ...config, resource_consume_gate: billing, custom_resource_gate: billing };
    assert.equal((await getGateDecision(remoteConfig, billingContext)).allowed_to_use, false);
    const customUsage = await getResourceUsage(remoteConfig, billingContext, 'custom_resource_1');
    assert.equal(customUsage.mock, false);
    assert.equal(customUsage.consumed, 7);
    assert.equal(customUsage.remaining, 13);
    assert.ok(reports.some(report => report.action === 'get' && report.resource === 'custom_resource_1'));
    await recordAgentTokenUsage({ sessionId: 'math-a1', inputTokens: 8, outputTokens: 3 });
    assert.equal(guests.findAgentBySessionId('math-a1').token_in, 8);
    assert.equal(reports.find(report => report.action === 'report')?.total_tokens, 11);
    const dummyUsage = await getResourceUsage({ ...config, resource_consume_gate: { type: 'remote', get_fn: 'dummy' }, mock_token_balance: 100 }, billingContext, 'guest_agent_tokens');
    assert.equal(dummyUsage.mock, true);
    assert.equal(dummyUsage.consumed, 11);
    assert.equal(dummyUsage.remaining, 89);
  } finally {
    await new Promise(resolve => gate.close(resolve));
  }

  let names = [];
  for (let attempt = 0; attempt < 50 && !names.includes('math-b1'); attempt++) {
    names = routing.guestWindowRowsForStatus(hub).map(([name]) => name).filter((name) => name !== '_root').sort();
    if (!names.includes('math-b1')) await sleep(100);
  }
  assert.deepEqual(names, ['math-a1', 'math-a2', 'math-b1']);
  assert.match(fs.readFileSync(path.join(first.paths.workOut, 'answer.txt'), 'utf8'), /二次函数顶点/);
  assert.equal(fs.statSync(path.join(third.paths.workOut, 'answer.txt')).mode & 0o777, 0o660);

  assert.equal(normal.isolationActiveFor(owner), false);
  assert.equal(registry.getEntry(owner), undefined);
  normal.destroySandbox(owner);
  assert.equal(routing.guestWindowExists('math-b1', hub), true);
  checked(tmux(['kill-window', '-t', `${hub}:math-a2`]));
  assert.equal(routing.guestWindowExists('math-a2', hub), false);
  assert.equal(routing.guestWindowExists('math-a1', hub), true);
  console.log('math-student Docker isolation test passed');
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
  const listed = docker(['ps', '-a', '--filter', 'label=mobius.sandbox.kind=extension-guest', '--filter', `label=mobius.sandbox.project=${projectId}`, '--format', '{{.ID}}']);
  for (const id of listed.stdout.trim().split('\n').filter(Boolean)) docker(['rm', '-f', id]);
  spawnSync('tmux', ['-L', process.env.MOBIUS_AGENT_TMUX_SOCKET, 'kill-server']);
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});
