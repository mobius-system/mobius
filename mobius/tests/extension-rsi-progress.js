/*
 * Extension RSI progress graph: Research Graph YAML parsing, rsi.rsi_progress_yaml resolution /
 * confinement, and the GET /api/ext/get_self_improve_agent_progress route branches.
 * Run: node --require tsx/cjs tests/extension-rsi-progress.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-rsi-progress-'));
const extName = 'rsi-progress-demo';
const extensionRoot = path.join(root, 'extensions');
fs.mkdirSync(path.join(extensionRoot, extName), { recursive: true });
fs.writeFileSync(path.join(extensionRoot, extName, 'extension.json'), JSON.stringify({
  name: extName,
  display_name: 'RSI Progress Demo',
  rsi: { enable: true },
}));
Object.assign(process.env, {
  MOBIUS_EXTENSION_ROOT: extensionRoot,
  MOBIUS_DATA_PATH: root,
  CORE_DATA_PATH: root,
  DB_PATH: path.join(root, 'test.db'),
  JWT_SECRET: 'rsi-progress-test-secret',
});

// ---- Stubs so the route module loads without agent backends / database ----
// user=null 模拟匿名访客 (有合法 guest token 但未登录); 主流程里再切到登录用户
// user=null simulates an anonymous visitor holding a valid guest token; the main flow switches to a logged-in user
const access = { user: null, project: { id: 'p1', extension_name: extName, kind: 'extension' } };
const routeStubs = {
  '../services/extension-guest-agent': {
    requireExtensionAccess: (req, name) => {
      assert.equal(String(name), extName, 'route passes extension_name through');
      if (!access.project) throw Object.assign(new Error('未找到该拓展项目'), { status: 404 });
      return access;
    },
    assertGuestAgentAvailable: () => {},
  },
  '../services/extension-guest-config': { getGuestConfig: () => ({}) },
  '../services/extension-guest-billing': { getResourceUsage: async () => ({}) },
  '../services/session-message-runner': { runSessionMessage: async () => ({}) },
  '../services/mobius-kinds': { MOBIUS_KIND: { extension: 'extension' } },
  '../services/non-admin-model-provider': { bindNutshellAIConfigGrant: () => {} },
  '../repositories/nutshellai-login-grants': { loadLatestNutshellAILoginGrant: () => null },
  '../repositories/sessions': { Sessions: { findById: () => null } },
  '../repositories/users': { Users: {} },
  './token-stream-proxy': { proxyTokenStream: () => {} },
  '../repositories/extension-rsi-feedback-usage': {
    releaseRsiFeedbackSlot: () => {},
    reserveRsiFeedbackSlot: () => ({ allowed: true, limit: 5, remaining: 4 }),
    rsiFeedbackDayKey: () => '2026-12-25',
  },
};
const rsiConfigStubs = {
  '../repositories/issues': { Issues: { findById: () => null } },
  '../repositories/sessions': { Sessions: { findById: () => null } },
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const parentFile = String(parent?.filename || '');
  if (parentFile.endsWith('/backend/routes/extension-guest.ts') && request in routeStubs) return routeStubs[request];
  if (parentFile.endsWith('/backend/services/extension-rsi-config.ts') && request in rsiConfigStubs) return rsiConfigStubs[request];
  return originalLoad.call(this, request, parent, isMain);
};

const format = require('../backend/services/research-graph-format');
const manifest = require('../backend/services/extension-manifest');
const { normalizeRsiConfig, getRsiConfig, DEFAULT_RSI_PROGRESS_YAML } = require('../backend/services/extension-rsi-config');
const { readRsiProgress, resolveRsiProgressPath } = require('../backend/services/extension-rsi-progress');

const SAMPLE_YAML = [
  'nodes:',
  '  - id: 1',
  '    main_content: "收到反馈：导出按钮无效"',
  '    owner: admin',
  '    visual_effects: [completed, bogus_effect]',
  '  - id: 2',
  '    parent_nodes: [1, 1, 99]',
  '    main_content: "- 复现问题\\n- 定位到 click handler"',
  '    visual_effects: [in_progress]',
  '  - id: 3',
  '    parent_nodes: [1]',
  '    main_content: "等待授权"',
  '  - id: 4',
  '    parent_nodes: 1',
  '    main_content: "scalar parent_nodes is ignored (not an array)"',
  '  - id: "bad"',
  '    main_content: "dropped: id must be a positive integer"',
  '  - id: 2',
  '    main_content: "later duplicate wins"',
  '    parent_nodes: [1]',
].join('\n');

function statusOf(fn) {
  try { fn(); return null; } catch (e) { return e; }
}

async function main() {
  // ---- parseGraphYaml: the Research Graph rules ----
  const parsed = format.parseGraphYaml(SAMPLE_YAML, 'Progress.yaml');
  assert.ok(!('error' in parsed), 'sample yaml parses');
  assert.deepEqual(parsed.nodes.map((n) => n.id), [1, 2, 3, 4], 'sorted by id, invalid id dropped');
  assert.equal(parsed.nodes[1].main_content, 'later duplicate wins', 'later duplicate id wins');
  assert.deepEqual(parsed.nodes[1].parent_nodes, [1], 'duplicate parents deduplicated');
  assert.deepEqual(parsed.nodes[0].visual_effects, ['completed'], 'unknown visual effects filtered');
  assert.deepEqual(parsed.edges.map((e) => `${e.source}->${e.target}`), ['1->2', '1->3'], 'edges from parent_nodes; dangling parent 99 and scalar parent_nodes 1 ignored');
  assert.deepEqual(format.parseGraphYaml('- id: 1\n').edges, [], 'bare array root accepted');
  assert.deepEqual(format.parseGraphYaml('nodes:\n  - id: 7\n').nodes.map((n) => n.id), [7], '{nodes} root accepted');
  assert.deepEqual(format.parseGraphYaml('just a string').nodes, [], 'non-node yaml → empty graph');
  assert.deepEqual(format.parseGraphYaml('title: x\n').nodes, [], 'object without nodes → empty graph');
  const bad = format.parseGraphYaml('nodes: [unclosed', 'Progress.yaml');
  assert.ok(bad && 'error' in bad && /^解析 Progress\.yaml 失败/.test(bad.error), 'yaml syntax error carries the file label');

  // ---- rsi config defaults ----
  assert.equal(DEFAULT_RSI_PROGRESS_YAML, '{{extensionDataRoot}}/Guests/{{extensionName}}/Progress.yaml');
  assert.equal(manifest.defaultRsiConfig().rsi_progress_yaml, DEFAULT_RSI_PROGRESS_YAML, 'default manifest carries the progress path');
  assert.equal(normalizeRsiConfig({}).rsi_progress_yaml, DEFAULT_RSI_PROGRESS_YAML, 'missing → default');
  assert.equal(normalizeRsiConfig({ rsi_progress_yaml: '   ' }).rsi_progress_yaml, DEFAULT_RSI_PROGRESS_YAML, 'blank → default');
  assert.equal(normalizeRsiConfig({ rsi_progress_yaml: '{{extensionDataRoot}}/p.yaml' }).rsi_progress_yaml, '{{extensionDataRoot}}/p.yaml');
  assert.ok(statusOf(() => normalizeRsiConfig({ rsi_progress_yaml: 42 })).message.includes('必须是字符串'), 'non-string rejected');
  assert.equal(getRsiConfig(access.project).rsi_progress_yaml, DEFAULT_RSI_PROGRESS_YAML, 'manifest without the field gets the default');

  // ---- path resolution + confinement ----
  const extDataDir = manifest.extensionDataDirFor(extName);
  assert.equal(resolveRsiProgressPath(extName, DEFAULT_RSI_PROGRESS_YAML), path.join(extDataDir, 'Guests', extName, 'Progress.yaml'), 'template expands tokens');
  assert.equal(resolveRsiProgressPath(extName, 'Progress.yaml'), path.join(extDataDir, 'Progress.yaml'), 'relative → inside data dir');
  assert.equal(resolveRsiProgressPath(extName, '/etc/passwd'), '/etc/passwd', 'absolute kept (rejected below)');

  let snapshot = readRsiProgress(extName, DEFAULT_RSI_PROGRESS_YAML);
  assert.deepEqual(snapshot, { exists: false, nodes: [], edges: [], updated_at: null }, 'missing file → exists:false, no throw');

  const progressFile = resolveRsiProgressPath(extName, DEFAULT_RSI_PROGRESS_YAML);
  fs.mkdirSync(path.dirname(progressFile), { recursive: true });
  fs.writeFileSync(progressFile, SAMPLE_YAML);
  snapshot = readRsiProgress(extName, DEFAULT_RSI_PROGRESS_YAML);
  assert.equal(snapshot.exists, true);
  assert.deepEqual(snapshot.nodes.map((n) => n.id), [1, 2, 3, 4], 'file parsed with the shared research-graph rules');
  assert.equal(snapshot.edges.length, 2);
  assert.ok(!Number.isNaN(Date.parse(snapshot.updated_at)), 'updated_at is an ISO timestamp from mtime');

  const outside = statusOf(() => readRsiProgress(extName, '/etc/passwd'));
  assert.equal(outside && outside.status, 400, 'path outside the extension dirs → 400');
  assert.match(outside.message, /必须位于拓展数据目录或拓展目录内/);

  const outsideFile = path.join(root, 'outside.yaml');
  fs.writeFileSync(outsideFile, SAMPLE_YAML);
  const link = path.join(extDataDir, 'linked.yaml');
  fs.symlinkSync(outsideFile, link);
  const escaped = statusOf(() => readRsiProgress(extName, 'linked.yaml'));
  assert.equal(escaped && escaped.status, 400, 'symlink escaping the data dir → 400');
  assert.match(escaped.message, /越界/);

  fs.writeFileSync(path.join(extDataDir, 'broken.yaml'), 'nodes: [unclosed');
  const broken = statusOf(() => readRsiProgress(extName, 'broken.yaml'));
  assert.equal(broken && broken.status, 422, 'invalid yaml → 422');
  assert.match(broken.message, /解析 Progress\.yaml 失败/);

  fs.mkdirSync(path.join(extDataDir, 'dir.yaml'));
  const notFile = statusOf(() => readRsiProgress(extName, 'dir.yaml'));
  assert.equal(notFile && notFile.status, 400, 'directory → 400');

  // ---- route branches ----
  const express = require('express');
  const router = require('../backend/routes/extension-guest').default;
  const app = express();
  app.use('/api/ext', router);
  const server = await new Promise((resolve) => { const l = app.listen(0, '127.0.0.1', () => resolve(l)); });
  const base = `http://127.0.0.1:${server.address().port}/api/ext/get_self_improve_agent_progress?extension_name=${extName}`;
  const get = async () => { const r = await fetch(base); return { status: r.status, body: await r.json() }; };
  try {
    const anon = await get();
    assert.equal(anon.status, 401, 'anonymous visitor → 401');
    assert.equal(anon.body.code, 'LOGIN_REQUIRED', 'login required code');

    access.user = { id: 'u1', role: 'user' };
    const ok = await get();
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.exists, true);
    assert.deepEqual(ok.body.nodes.map((n) => n.id), [1, 2, 3, 4], 'route returns the parsed graph');
    assert.equal(ok.body.rsi_progress_yaml, DEFAULT_RSI_PROGRESS_YAML, 'route echoes the configured template');
    assert.ok(ok.body.updated_at, 'route exposes updated_at');

    fs.writeFileSync(path.join(extensionRoot, extName, 'extension.json'), JSON.stringify({ name: extName, rsi: { enable: false } }));
    const disabled = await get();
    assert.equal(disabled.status, 400);
    assert.equal(disabled.body.code, 'RSI_DISABLED', 'disabled RSI → RSI_DISABLED');

    fs.writeFileSync(path.join(extensionRoot, extName, 'extension.json'), JSON.stringify({ name: extName, rsi: { enable: true, rsi_progress_yaml: '/etc/passwd' } }));
    const misconfigured = await get();
    assert.equal(misconfigured.status, 400, 'misconfigured path → 400 (no file content leaked)');
    assert.equal(misconfigured.body.nodes, undefined);
  } finally {
    server.close();
  }

  console.log('✓ extension-rsi-progress: all assertions passed');
}

main().catch((e) => { console.error(e); process.exit(1); });
