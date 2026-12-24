const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 隔离数据目录: 不触碰生产 DB_PATH / admin-settings.
// Isolated data directories so the production DB_PATH and admin settings are never touched.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-managed-model-'));
Object.assign(process.env, {
  MOBIUS_DATA_PATH: root,
  CORE_DATA_PATH: root,
  DB_PATH: path.join(root, 'test.db'),
  JWT_SECRET: 'managed-model-registry-test-secret',
});

const providerEnv = 'NON_ADMIN_USER_MODEL_PROVIDER';
const previousProvider = process.env[providerEnv];
function withProvider(mode, run) {
  try {
    if (mode === undefined) delete process.env[providerEnv];
    else process.env[providerEnv] = mode;
    return run();
  } finally {
    if (previousProvider === undefined) delete process.env[providerEnv];
    else process.env[providerEnv] = previousProvider;
  }
}

const modelRegistry = require('../backend/services/model-registry');
const modelPromptLimits = require('../backend/services/model-prompt-limits');

const managedClaude = 'nutshellai:claude-code:medbuddy-mini';
const managedCodex = 'nutshellai:codex:medbuddy-mini';

test('managed model keys only resolve to session models in nutshellai mode', () => {
  withProvider(undefined, () => {
    assert.equal(modelRegistry.resolveSessionModel(managedClaude), null);
    assert.equal(modelRegistry.resolveSessionModelForCreate(managedClaude), null);
  });
  withProvider('nutshellai', () => {
    const claude = modelRegistry.resolveSessionModel(managedClaude);
    assert.equal(claude.key, managedClaude);
    assert.equal(claude.value, managedClaude);
    assert.equal(claude.model, 'medbuddy-mini');
    assert.equal(claude.backend, 'tmux-claude-code');
    assert.equal(claude.sessionModelValue, managedClaude);
    assert.equal(claude.imported, false);
    assert.equal(modelRegistry.resolveSessionModel(managedCodex).backend, 'tmux-codex');
    assert.equal(modelRegistry.resolveSessionModel('nutshellai:claude-code:unknown-id').key, 'nutshellai:claude-code:unknown-id');
    assert.equal(modelRegistry.resolveSessionModel('nutshellai:other:medbuddy-mini'), null);
    assert.equal(modelRegistry.resolveSessionModelForCreate(managedClaude).key, managedClaude);
    assert.equal(modelRegistry.backendNameForSessionModel(managedClaude), 'tmux-claude-code');
    assert.equal(modelRegistry.labelForSessionModel(managedClaude), 'medbuddy-mini');
  });
});

test('prompt-limit checks accept managed model keys instead of crashing', () => {
  withProvider('nutshellai', () => {
    const allowed = modelPromptLimits.checkCreateAllowed('user-fixture', managedClaude);
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.usage.key, managedClaude);
    assert.equal(allowed.usage.backend, 'tmux-claude-code');
    assert.equal(allowed.usage.model, 'medbuddy-mini');
    assert.equal(allowed.usage.blocked, false);
  });
});
