import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { codexHomeFor } from './user-isolation/exec-router';
import { isolationActiveFor } from './user-isolation/docker-sandbox';
import { SBX_GATEWAY_IP } from './user-isolation/config';
import { issueManagedGrant } from '../token-proxy/managed-grants';
import {
  configuredNutshellAIAgentConfig, nutshellAIOrigin, parseNutshellAIModelKey,
  readNutshellAIUpstream, resolveNutshellAIModelSelection,
} from './non-admin-model-provider';

function writePrivateFile(dir: string, name: string, content: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = fs.mkdtempSync(path.join(dir, '.managed-'));
  const target = path.join(dir, name);
  try {
    const staged = path.join(temp, name);
    fs.writeFileSync(staged, content, { mode: 0o600, flag: 'wx' });
    fs.renameSync(staged, target);
    return target;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

const claudeConfigDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-managed-settings-'));

export async function prepareManagedModelLaunch(input: {
  selection: unknown; subject: string; grant: string; userId: string; sessionId: string; guest: boolean;
}) {
  const model = parseNutshellAIModelKey(input.selection);
  if (!model || (input.guest && model.harness !== 'claude-code')) return null;
  const client = configuredNutshellAIAgentConfig();
  const selected = await resolveNutshellAIModelSelection(input.selection, client);
  if (!selected) return null;
  if (!input.guest && !isolationActiveFor(input.userId)) throw new Error('Managed model launch requires Docker user isolation');
  const remote = readNutshellAIUpstream(await client.getConfig(input.subject, model, input.grant), model, nutshellAIOrigin());
  const ticket = issueManagedGrant({
    wire: model.harness === 'codex' ? 'openai' : 'anthropic', baseUrl: remote.baseUrl,
    authToken: remote.credential, model: model.id, sessionId: input.sessionId,
  }, input.subject);
  const baseUrl = `http://${SBX_GATEWAY_IP}:${Number(process.env.MOBIUS_TOKEN_PROXY_PORT || 45630)}`;
  const common = { backend: selected.backend, model: model.id, proxyMode: 'direct', useProxy: false, captureStream: false };
  if (model.harness === 'claude-code') {
    const dir = claudeConfigDir();
    const settingsPath = writePrivateFile(dir, 'mobius-managed.settings.json', JSON.stringify({
      model: model.id,
      env: {
        ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: ticket, ANTHROPIC_MODEL: model.id,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model.id, ANTHROPIC_DEFAULT_OPUS_MODEL: model.id,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model.id, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
    }));
    return { ...common, settingsPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
  }
  const profile = 'mobiusmanaged' + createHash('sha256').update(input.sessionId).digest('hex')
    .slice(0, 32).replace(/[0-9a-f]/g, character => String.fromCharCode(97 + Number.parseInt(character, 16)));
  const codexSecretEnvKey = 'MOBIUS_MANAGED_MODEL_TOKEN';
  const codexConfigPath = writePrivateFile(codexHomeFor(input.userId), `${profile}.config.toml`, [
    `model_provider = "${profile}"`, `model = ${JSON.stringify(model.id)}`, '',
    `[model_providers.${profile}]`, 'name = "NutshellAI"',
    `base_url = "${baseUrl}"`, 'wire_api = "responses"', `env_key = "${codexSecretEnvKey}"`, '',
  ].join('\n'));
  return { ...common, codexChannel: profile, codexConfigPath, codexSecretEnvKey, codexSecretValue: ticket, cleanup: undefined };
}
