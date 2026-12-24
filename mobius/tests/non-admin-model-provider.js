const assert = require('node:assert/strict');
const { test } = require('node:test');
const { nonAdminModelProvider, nutshellAIModelOption, parseNutshellAIModelKey, resolveNutshellAIModelSelection, verifiedNutshellAISubject, NutshellAIAgentConfig } = require('../backend/services/non-admin-model-provider');

const subject = 'de4217c4-00c5-4d19-9ddb-5f59fafdafcc';
const grant = 'x'.repeat(43);
const model = { id: 'test-model', harness: 'codex' };

test('remote settings are reduced to the selected model and the expected gateway', () => {
  const { readNutshellAIUpstream } = require('../backend/services/non-admin-model-provider');
  const origin = 'https://example.test';
  const credential = 'sk-test_fixture_1234567890';
  const toml = `model_provider = "nutshellai"\nmodel = "test-model"\n\n[model_providers.nutshellai]\nbase_url = "${origin}/v1"\nwire_api = "responses"\napi_key = "${credential}"\n`;
  assert.deepEqual(readNutshellAIUpstream(toml, model, origin), { baseUrl: `${origin}/v1`, credential });
  assert.throws(() => readNutshellAIUpstream(toml.replace('/v1', '/other'), model, origin), /invalid upstream settings/);
  assert.throws(() => readNutshellAIUpstream(toml.replace('test-model', 'wrong-model'), model, origin), /invalid upstream settings/);
  const claude = { ...model, harness: 'claude-code' };
  const settings = JSON.stringify({ model: model.id, env: { ANTHROPIC_BASE_URL: origin, ANTHROPIC_AUTH_TOKEN: credential }, hooks: {} });
  assert.deepEqual(readNutshellAIUpstream(settings, claude, origin), { baseUrl: origin, credential });
  assert.throws(() => readNutshellAIUpstream(settings, claude, 'https://other.test'), /invalid upstream settings/);
});

test('remote model options are distinct across harnesses and from local model keys', () => {
  const claude = nutshellAIModelOption({ ...model, harness: 'claude-code' });
  const codex = nutshellAIModelOption(model);
  assert.equal(codex.key, 'nutshellai:codex:test-model');
  assert.equal(claude.key, 'nutshellai:claude-code:test-model');
  assert.equal(codex.backend, 'tmux-codex');
  assert.equal(claude.backend, 'tmux-claude-code');
  assert.deepEqual(parseNutshellAIModelKey(codex.key), model);
  assert.deepEqual(parseNutshellAIModelKey(claude.key), { ...model, harness: 'claude-code' });
  assert.equal(parseNutshellAIModelKey('codex:test-model'), null);
  assert.equal(parseNutshellAIModelKey('nutshellai:other:test-model'), null);
});

test('remote model selection never substitutes a local or mismatched harness model', async () => {
  const client = { getModels: async () => [model] };
  assert.equal((await resolveNutshellAIModelSelection('nutshellai:codex:test-model', client)).sessionModelValue, 'nutshellai:codex:test-model');
  assert.equal(await resolveNutshellAIModelSelection('nutshellai:claude-code:test-model', client), null);
  assert.equal(await resolveNutshellAIModelSelection('codex', client), null);
  assert.equal(await resolveNutshellAIModelSelection(undefined, client), null);
});

test('provider defaults to share and rejects invalid configuration', () => {
  const previous = process.env.NON_ADMIN_USER_MODEL_PROVIDER;
  try {
    delete process.env.NON_ADMIN_USER_MODEL_PROVIDER;
    assert.equal(nonAdminModelProvider(), 'share');
    process.env.NON_ADMIN_USER_MODEL_PROVIDER = 'nutshellai';
    assert.equal(nonAdminModelProvider(), 'nutshellai');
    assert.equal(verifiedNutshellAISubject({ role: 'admin' }), null);
    assert.throws(() => verifiedNutshellAISubject(null), { code: 'NUTSHELLAI_LOGIN_REQUIRED' });
    assert.throws(() => verifiedNutshellAISubject({ id: subject, auth_subject: subject }), { code: 'NUTSHELLAI_LOGIN_REQUIRED' });
    assert.throws(() => verifiedNutshellAISubject({ id: subject, auth_subject: 'other', login_provider: 'nutshellai' }), { code: 'NUTSHELLAI_LOGIN_REQUIRED' });
    assert.equal(verifiedNutshellAISubject({ id: subject, auth_subject: subject, login_provider: 'nutshellai' }), subject);
    process.env.NON_ADMIN_USER_MODEL_PROVIDER = 'invalid';
    assert.throws(nonAdminModelProvider, /expected share or nutshellai/);
  } finally {
    if (previous === undefined) delete process.env.NON_ADMIN_USER_MODEL_PROVIDER;
    else process.env.NON_ADMIN_USER_MODEL_PROVIDER = previous;
  }
});

test('configuration request binds a subject and model on the service side', async () => {
  const client = new NutshellAIAgentConfig('https://example.test', 'test-partner-key', async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (url.pathname === '/agent-config/get-models') return Response.json([model]);
    assert.equal(url.pathname, '/agent-config/get-config');
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body), { subject, model: model.id, harness: model.harness, grant });
    return new Response('model = "test-model"');
  });
  assert.deepEqual(await client.getModels(), [model]);
  assert.equal(await client.getConfig(subject, model, grant), 'model = "test-model"');
  await assert.rejects(client.getConfig('local-user', model, grant), /verified account/);
  await assert.rejects(client.getConfig(subject, model), /billing grant/);
});

test('billing grants are not exposed through the authenticated user object', () => {
  const { bindNutshellAIConfigGrant, requireNutshellAIConfigGrant } = require('../backend/services/non-admin-model-provider');
  const actor = { id: subject };
  bindNutshellAIConfigGrant(actor, grant);
  assert.equal(requireNutshellAIConfigGrant(actor), grant);
  assert.deepEqual(JSON.parse(JSON.stringify(actor)), { id: subject });
  assert.throws(() => requireNutshellAIConfigGrant({ ...actor }), { code: 'NUTSHELLAI_LOGIN_REQUIRED' });
});

test('SPA fallback is not accepted as a model catalog or configuration', async () => {
  const client = new NutshellAIAgentConfig('https://example.test', 'test-partner-key', async () =>
    new Response('<html>', { headers: { 'content-type': 'text/html' } }));
  await assert.rejects(client.getModels(), /invalid model catalog/);
  await assert.rejects(client.getConfig(subject, model, grant), /invalid configuration/);
});

test('only a rejected billing grant asks the user to log in again', async () => {
  const client = new NutshellAIAgentConfig('https://example.test', 'test-partner-key', async () =>
    Response.json({ code: 'billing_grant_invalid' }, { status: 403 }));
  await assert.rejects(client.getConfig(subject, model, grant), { code: 'NUTSHELLAI_LOGIN_REQUIRED' });
  await assert.rejects(client.getModels(), /request failed \(403\)/);
});
