export type NonAdminModelProvider = 'share' | 'nutshellai';
export type ManagedHarness = 'codex' | 'claude-code';

export function nonAdminModelProvider(): NonAdminModelProvider {
  const mode = process.env.NON_ADMIN_USER_MODEL_PROVIDER?.trim() || 'share';
  if (mode === 'share' || mode === 'nutshellai') return mode;
  throw new Error('Invalid NON_ADMIN_USER_MODEL_PROVIDER: expected share or nutshellai');
}

export interface NutshellAIModel {
  id: string;
  harness: ManagedHarness;
}

export function parseNutshellAIModelKey(key: unknown): NutshellAIModel | null {
  if (typeof key !== 'string') return null;
  const match = /^nutshellai:(codex|claude-code):(.+)$/.exec(key);
  if (!match || match[2].trim() !== match[2] || !match[2]) return null;
  return { harness: match[1] as ManagedHarness, id: match[2] };
}

export function readNutshellAIUpstream(config: string, model: NutshellAIModel, origin: string) {
  const invalid = () => new Error('NutshellAI returned invalid upstream settings');
  if (Buffer.byteLength(config) > 64 * 1024) throw invalid();
  let baseUrl: unknown;
  let credential: unknown;
  let selectedModel: unknown;
  if (model.harness === 'claude-code') {
    let settings;
    try { settings = JSON.parse(config); } catch { throw invalid(); }
    baseUrl = settings?.env?.ANTHROPIC_BASE_URL;
    credential = settings?.env?.ANTHROPIC_AUTH_TOKEN;
    selectedModel = settings?.model;
  } else {
    const provider = /^model_provider\s*=\s*"([a-zA-Z0-9_]+)"\s*$/m.exec(config)?.[1];
    if (!provider) throw invalid();
    const fields = config.split(/^\s*\[model_providers\.[a-zA-Z0-9_]+\]\s*$/m);
    if (fields.length !== 2 || !new RegExp(`^\\[model_providers\\.${provider}\\]$`, 'm').test(config)) throw invalid();
    const read = (section: string, key: string) => {
      const matches = [...section.matchAll(new RegExp(`^${key}\\s*=\\s*"([^"\\r\\n]*)"[ \\t]*$`, 'gm'))];
      return matches.length === 1 ? matches[0][1] : undefined;
    };
    if (read(fields[1], 'wire_api') !== 'responses') throw invalid();
    selectedModel = read(fields[0], 'model');
    baseUrl = read(fields[1], 'base_url');
    credential = read(fields[1], 'api_key');
  }
  if (selectedModel !== model.id || typeof baseUrl !== 'string' || typeof credential !== 'string' ||
      !/^sk-[a-zA-Z0-9_-]{16,256}$/.test(credential)) throw invalid();
  let endpoint: URL;
  try { endpoint = new URL(baseUrl); } catch { throw invalid(); }
  const pathname = endpoint.pathname.replace(/\/$/, '');
  if (endpoint.protocol !== 'https:' || endpoint.origin !== new URL(origin).origin || endpoint.username ||
      endpoint.password || endpoint.search || endpoint.hash ||
      (model.harness === 'codex' ? pathname !== '/v1' : !['', '/anthropic'].includes(pathname))) throw invalid();
  return { baseUrl: `${endpoint.origin}${pathname}`, credential };
}

export function nutshellAIModelOption(model: NutshellAIModel) {
  const key = `nutshellai:${model.harness}:${model.id}`;
  return {
    key,
    value: key,
    model: model.id,
    label: model.id,
    title: model.id,
    sub: model.harness === 'codex' ? 'Codex' : 'Claude Code',
    backend: model.harness === 'codex' ? 'tmux-codex' : 'tmux-claude-code',
    provider: 'nutshellai',
  };
}

export function configuredNutshellAIAgentConfig(): NutshellAIAgentConfig {
  return new NutshellAIAgentConfig(
    nutshellAIOrigin(),
    process.env.USE_CLOUD_USER_DATABASE_NUTSHELL_AI_PARTNER_KEY?.trim() || '',
  );
}

export function nutshellAIOrigin(): string {
  return process.env.USE_CLOUD_USER_DATABASE_NUTSHELL_AI_URL || 'https://live.nutshellai.cn';
}

export async function resolveNutshellAIModelSelection(selection: unknown, client = configuredNutshellAIAgentConfig()) {
  const options = (await client.getModels()).map(nutshellAIModelOption);
  const selected = typeof selection === 'string' ? selection.trim() : '';
  const option = options.find(item => item.key === selected);
  return option ? { ...option, sessionModelValue: option.key } : null;
}

interface BillingActor {
  id?: string;
  role?: string;
  auth_subject?: string;
  login_provider?: string;
}

const SUBJECT_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const GRANT_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const configGrants = new WeakMap<object, string>();

export function bindNutshellAIConfigGrant(actor: object, grant: unknown): void {
  if (typeof grant === 'string' && GRANT_PATTERN.test(grant)) configGrants.set(actor, grant);
}

export function requireNutshellAIConfigGrant(actor: object): string {
  const grant = configGrants.get(actor);
  if (!grant) throw Object.assign(new Error('请重新通过 NutshellAI 短信登录，授权模型计费'), { status: 401, code: 'NUTSHELLAI_LOGIN_REQUIRED' });
  return grant;
}

export function verifiedNutshellAISubject(actor: BillingActor | null | undefined): string | null {
  if (nonAdminModelProvider() === 'share' || actor?.role === 'admin') return null;
  if (!actor?.id || actor.login_provider !== 'nutshellai' || actor.auth_subject !== actor.id || !SUBJECT_PATTERN.test(actor.id)) {
    throw Object.assign(new Error('请通过 NutshellAI 短信登录后使用模型'), { status: 401, code: 'NUTSHELLAI_LOGIN_REQUIRED' });
  }
  return actor.id;
}

export class NutshellAIAgentConfig {
  private readonly baseUrl: URL;

  constructor(baseUrl: string, private readonly partnerKey: string, private readonly request: typeof fetch = fetch) {
    this.baseUrl = new URL(baseUrl);
    if (this.baseUrl.protocol !== 'https:' || this.baseUrl.username || this.baseUrl.password || !partnerKey.trim()) {
      throw new Error('NutshellAI agent configuration requires an HTTPS endpoint and partner credentials');
    }
  }

  private async call(endpoint: 'get-models' | 'get-config', body?: Record<string, string>): Promise<Response> {
    let response: Response;
    try {
      response = await this.request(new URL(`/agent-config/${endpoint}`, this.baseUrl), {
        method: body ? 'POST' : 'GET',
        headers: {
          authorization: `Bearer ${this.partnerKey}`,
          accept: body ? 'text/plain' : 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error('NutshellAI agent configuration service is unavailable');
    }
    if (endpoint === 'get-config' && response.status === 403) {
      const error = await response.json().catch(() => null) as { code?: unknown; detail?: { code?: unknown } } | null;
      if (error?.code === 'billing_grant_invalid' || error?.detail?.code === 'billing_grant_invalid') {
        throw Object.assign(new Error('计费授权已失效，请重新通过 NutshellAI 短信登录'), { code: 'NUTSHELLAI_LOGIN_REQUIRED' });
      }
    }
    if (!response.ok) throw new Error(`NutshellAI agent configuration request failed (${response.status})`);
    return response;
  }

  async getModels(): Promise<NutshellAIModel[]> {
    const response = await this.call('get-models');
    if (response.headers.get('content-type')?.split(';')[0] !== 'application/json') {
      throw new Error('NutshellAI returned an invalid model catalog');
    }
    const models: unknown = await response.json().catch(() => null);
    if (!Array.isArray(models) || !models.every((model): model is NutshellAIModel =>
      model && typeof model.id === 'string' && model.id.trim() &&
      (model.harness === 'codex' || model.harness === 'claude-code'))) {
      throw new Error('NutshellAI returned an invalid model catalog');
    }
    return models.map(({ id, harness }) => ({ id, harness }));
  }

  async getConfig(verifiedSubject: string, model: NutshellAIModel, grant: string): Promise<string> {
    if (!SUBJECT_PATTERN.test(verifiedSubject)) {
      throw new Error('NutshellAI model configuration requires a verified account');
    }
    if (!model.id.trim() || (model.harness !== 'codex' && model.harness !== 'claude-code')) {
      throw new Error('NutshellAI model configuration requires a supported model and harness');
    }
    if (!GRANT_PATTERN.test(grant)) throw new Error('NutshellAI model configuration requires a billing grant');
    const response = await this.call('get-config', { subject: verifiedSubject, model: model.id, harness: model.harness, grant });
    if (response.headers.get('content-type')?.split(';')[0] !== 'text/plain') {
      throw new Error('NutshellAI returned an invalid configuration file');
    }
    const config = await response.text();
    if (!config.trim()) throw new Error('NutshellAI returned an empty configuration file');
    return config;
  }
}
