/*
 * Extension RSI config: leading-prompt defaulting, partial-PATCH merge semantics,
 * write-time progress-path confinement, and unknown-key preservation.
 * Run: node --require tsx/cjs tests/extension-rsi-config.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-rsi-config-'));
const extName = 'rsi-config-demo';
const extensionRoot = path.join(root, 'extensions');
const manifestFile = path.join(extensionRoot, extName, 'extension.json');
fs.mkdirSync(path.join(extensionRoot, extName), { recursive: true });
Object.assign(process.env, {
  MOBIUS_EXTENSION_ROOT: extensionRoot,
  MOBIUS_DATA_PATH: root,
  CORE_DATA_PATH: root,
  DB_PATH: path.join(root, 'test.db'),
  JWT_SECRET: 'rsi-config-test-secret',
});

const project = { id: 'p1', extension_name: extName, kind: 'extension' };

// ---- Stubs: validateRsiConfig looks issues/sessions up by id ----
const knownIssues = new Map([['issue-1', { id: 'issue-1', project_id: 'p1' }]]);
const knownSessions = new Map([['sess-1', { session_id: 'sess-1', project_id: 'p1', issue_id: 'issue-1' }]]);
const rsiConfigStubs = {
  '../repositories/issues': { Issues: { findById: (id) => knownIssues.get(id) || null } },
  '../repositories/sessions': { Sessions: { findById: (id) => knownSessions.get(id) || null } },
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const parentFile = String(parent?.filename || '');
  if (parentFile.endsWith('/backend/services/extension-rsi-config.ts') && request in rsiConfigStubs) {
    return rsiConfigStubs[request];
  }
  return originalLoad.call(this, request, parent, isMain);
};

const manifest = require('../backend/services/extension-manifest');
const {
  normalizeRsiConfig,
  getRsiConfig,
  saveRsiConfig,
  DEFAULT_RSI_PROGRESS_YAML,
} = require('../backend/services/extension-rsi-config');
const { DEFAULT_RSI_LEADING_PROMPT } = manifest;

function statusOf(fn) {
  try { fn(); return null; } catch (e) { return e; }
}

function writeManifest(rsi) {
  fs.writeFileSync(manifestFile, JSON.stringify({ name: extName, display_name: 'RSI Config Demo', rsi }, null, 2));
}

function main() {
  // ---- leading_prompt: blank/missing falls back to the default guard ----
  assert.equal(normalizeRsiConfig({}).leading_prompt, DEFAULT_RSI_LEADING_PROMPT, 'missing → default prompt');
  assert.equal(normalizeRsiConfig({ leading_prompt: '' }).leading_prompt, DEFAULT_RSI_LEADING_PROMPT, 'blank → default prompt');
  assert.equal(normalizeRsiConfig({ leading_prompt: '   ' }).leading_prompt, DEFAULT_RSI_LEADING_PROMPT, 'whitespace → default prompt');
  assert.equal(normalizeRsiConfig({ leading_prompt: '自定义提示词' }).leading_prompt, '自定义提示词', 'explicit prompt preserved');
  assert.ok(statusOf(() => normalizeRsiConfig({ leading_prompt: 42 })).message.includes('必须是字符串'), 'non-string rejected');

  // a manifest that shipped a blank prompt still reads back with the guard in place
  writeManifest({ enable: true, leading_prompt: '' });
  assert.equal(getRsiConfig(project).leading_prompt, DEFAULT_RSI_LEADING_PROMPT, 'blank on disk → default at read time');

  // ---- partial PATCH keeps the fields it does not mention ----
  writeManifest({
    enable: true,
    rsi_issue: 'issue-1',
    rsi_session: 'sess-1',
    leading_prompt: '管理员手写的引导提示词',
    max_feedback_a_guest_per_day: 9,
    rsi_progress_yaml: '{{extensionDataRoot}}/Guests/{{extensionName}}/Progress.yaml',
  });

  let saved = saveRsiConfig(project, { max_feedback_a_guest_per_day: 2 });
  assert.equal(saved.max_feedback_a_guest_per_day, 2, 'the patched field is applied');
  assert.equal(saved.enable, true, 'enable survives a partial patch');
  assert.equal(saved.rsi_issue, 'issue-1', 'rsi_issue survives a partial patch');
  assert.equal(saved.rsi_session, 'sess-1', 'rsi_session survives a partial patch');
  assert.equal(saved.leading_prompt, '管理员手写的引导提示词', 'the hand-written prompt survives a partial patch');
  assert.equal(getRsiConfig(project).max_feedback_a_guest_per_day, 2, 'the change is persisted');

  // an empty body must not reset anything
  saved = saveRsiConfig(project, {});
  assert.equal(saved.rsi_issue, 'issue-1', 'empty body does not clear rsi_issue');
  assert.equal(saved.leading_prompt, '管理员手写的引导提示词', 'empty body does not clear leading_prompt');
  assert.equal(saved.max_feedback_a_guest_per_day, 2, 'empty body does not reset the quota');

  // an explicit blank still clears — the merge must not make fields un-clearable
  saved = saveRsiConfig(project, { rsi_issue: '', rsi_session: '' });
  assert.equal(saved.rsi_issue, '', 'explicit blank clears rsi_issue');
  assert.equal(saved.rsi_session, '', 'explicit blank clears rsi_session');
  assert.equal(saved.enable, true, 'clearing the issue leaves the rest alone');

  // ---- non-object bodies are rejected instead of wiping the section ----
  for (const bad of [[], 'x', 42, true]) {
    const err = statusOf(() => saveRsiConfig(project, bad));
    assert.equal(err && err.status, 400, `${JSON.stringify(bad)} → 400`);
    assert.match(err.message, /RSI 配置必须是对象/);
  }
  assert.equal(getRsiConfig(project).enable, true, 'a rejected body left the config untouched');

  // ---- progress path is confined at write time, not just at read time ----
  const escaped = statusOf(() => saveRsiConfig(project, { rsi_progress_yaml: '/etc/passwd' }));
  assert.equal(escaped && escaped.status, 400, 'path outside the extension dirs → 400');
  assert.match(escaped.message, /必须位于拓展数据目录或拓展目录内/);
  assert.equal(getRsiConfig(project).rsi_progress_yaml, DEFAULT_RSI_PROGRESS_YAML, 'the rejected path was not persisted');

  const traversal = statusOf(() => saveRsiConfig(project, { rsi_progress_yaml: '../../../../etc/passwd' }));
  assert.equal(traversal && traversal.status, 400, 'relative traversal → 400');

  saved = saveRsiConfig(project, { rsi_progress_yaml: '{{extensionDataRoot}}/Guests/{{extensionName}}/Progress.yaml' });
  assert.equal(saved.rsi_progress_yaml, '{{extensionDataRoot}}/Guests/{{extensionName}}/Progress.yaml', 'a confined path is accepted');

  // ---- unknown keys under rsi are preserved (manifest rule 5) ----
  writeManifest({ enable: true, future_field: 'from a newer version' });
  saveRsiConfig(project, { max_feedback_a_guest_per_day: 3 });
  const onDisk = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  assert.equal(onDisk.rsi.future_field, 'from a newer version', 'unknown rsi key survives a save');
  assert.equal(onDisk.rsi.max_feedback_a_guest_per_day, 3);

  // ---- a dangling reference is reported, not silently dropped ----
  writeManifest({ enable: true, rsi_issue: 'issue-gone' });
  const dangling = statusOf(() => saveRsiConfig(project, { max_feedback_a_guest_per_day: 4 }));
  assert.equal(dangling && dangling.status, 400, 'unresolvable saved reference → 400');
  assert.match(dangling.message, /rsi_issue/);

  console.log('✓ extension-rsi-config: all assertions passed');
}

main();
