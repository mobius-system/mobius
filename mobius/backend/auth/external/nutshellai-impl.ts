/**
 * NutshellAiLoginProvider — interactive external login through the NutshellAI Auth site.
 *
 * Mobius does not verify phone or SMS codes itself: the browser is redirected to the external
 * login page with a PKCE challenge, comes back with a one-time code, and Mobius exchanges that
 * code server-to-server using the partner key. The result is only an identity summary; Mobius
 * still signs its own JWT and keeps its own local users row.
 *
 * All provider-specific environment variables, URLs, labels and error messages live in this
 * module so the rest of the auth layer stays provider-agnostic.
 */
import { timingSafeEqual } from 'node:crypto';
import type {
  AuthenticateResult,
  ExternalCallbackParams,
  ExternalExchangeParams,
  ExternalExchangeResult,
  ExternalHttpResult,
  ExternalMeta,
  ExternalStartParams,
  LoginProvider,
  UserPrivilege,
} from '../login-provider';
import { cloudSubjectPattern } from '../../repositories/cloud-user-access';

const STATE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const PHONE_PATTERN = /^\+86\d{11}$/;
const SERVER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const LOOPBACK_REDIRECT_PATTERN = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/callback$/;
const EXTENSION_NEXT_PATH_PATTERN = /^\/extension\/[a-z][a-z0-9-]{0,31}(?:\/|$)/;

/*
 * 扩展登录只允许回跳到拓展页面路径，防开放重定向。
 * Extension login may only redirect back to an /extension/ path (no open redirect).
 */
function safeExtensionNext(raw: unknown, origin: string): string {
  if (typeof raw !== 'string' || !raw || raw.length > 2048) return '';
  try {
    const url = new URL(raw, origin);
    if (url.origin !== origin) return '';
    if (url.hash || !EXTENSION_NEXT_PATH_PATTERN.test(url.pathname)) return '';
    return `${url.pathname}${url.search}`;
  } catch {
    return '';
  }
}

/* 扩展登录回跳目标 cookie：Path 限定在 /api/ext/auth，回调时由路由读取。 */
/* Cookie carrying the extension return path, scoped to /api/ext/auth and consumed by the callback route. */
function extensionNextCookie(next: string, origin: string, clear = false): string {
  const secure = origin.startsWith('https://') ? '; Secure' : '';
  const value = clear ? '' : encodeURIComponent(next);
  const maxAge = clear ? 0 : 600;
  return `mobius_ext_login_next=${value}; Path=/api/ext/auth; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
}

export class NutshellAiLoginProvider implements LoginProvider {
  readonly kind = 'nutshellai' as const;
  readonly isLocal = false;
  readonly interactiveLogin = true;
  readonly supportsPasswordReauth = false;
  readonly externalLoginProvider = 'nutshellai';
  readonly externalLoginLabel = '使用 NutshellAI 登录或者注册';
  readonly callbackCodeKey = 'nutshellai_code';
  readonly passwordLoginDisabledMessage = '请使用 NutshellAI 登录';
  readonly externalPasswordMessage = '外部登录账号请在 NutshellAI 认证页管理账号，Mobius 不保存密码';
  readonly usernameRequiredMessage = '请返回 NutshellAI 认证页设置用户名';

  private readonly url: string;
  private readonly partnerKey: string;
  private readonly origin: string;

  constructor() {
    this.url = (process.env.USE_CLOUD_USER_DATABASE_NUTSHELL_AI_URL || 'https://live.nutshellai.cn').replace(/\/+$/, '');
    this.partnerKey = (process.env.USE_CLOUD_USER_DATABASE_NUTSHELL_AI_PARTNER_KEY || '').trim();
    // ✨ 重定向 origin 不内置默认值，必须由 USE_CLOUD_USER_DATABASE_REDIRECT_ORIGIN 显式配置：仓库里不写生产网关地址。
    // ✨ The redirect origin has no built-in default; set USE_CLOUD_USER_DATABASE_REDIRECT_ORIGIN explicitly because the repository must not carry a production host.
    this.origin = (process.env.USE_CLOUD_USER_DATABASE_REDIRECT_ORIGIN || '').replace(/\/+$/, '');
  }

  /* 启动自检：确认外部认证站配置完整且健康检查可达。Startup check: config complete and site reachable. */
  async health(): Promise<{ ok: true; detail: string } | { ok: false; reason: string }> {
    if (!/^https?:\/\//.test(this.url)) return { ok: false, reason: `USE_CLOUD_USER_DATABASE_NUTSHELL_AI_URL 不是合法 URL: ${this.url}` };
    if (!/^https?:\/\//.test(this.origin)) return { ok: false, reason: `USE_CLOUD_USER_DATABASE_REDIRECT_ORIGIN 不是合法 URL: ${this.origin || '(未设置)'}` };
    if (this.partnerKey.length < 32) return { ok: false, reason: 'USE_CLOUD_USER_DATABASE_NUTSHELL_AI_PARTNER_KEY 未设置或长度不足' };
    try {
      const res = await fetch(`${this.url}/auth/v1/health`, { signal: AbortSignal.timeout(5_000) });
      if (res.status !== 200) return { ok: false, reason: `认证服务 health 返回 HTTP ${res.status}` };
      return { ok: true, detail: `外部认证服务可达: ${this.url}` };
    } catch (e: any) {
      return { ok: false, reason: `认证服务不可达: ${e?.name === 'AbortError' ? 'timeout' : (e?.message || 'network error')}` };
    }
  }

  /* 交互式外部登录不走密码校验；密码入口在路由层已被拦住。Interactive login never verifies passwords. */
  async authenticate(): Promise<AuthenticateResult> {
    return { ok: false, reason: 'invalid' };
  }

  async getUserReadOnlyExternalMeta(): Promise<ExternalMeta | null> { return null; }
  async getUserReadWriteExternalMeta(): Promise<ExternalMeta | null> { return null; }
  async setUserReadWriteExternalMeta(): Promise<ExternalMeta> {
    throw new Error('setUserReadWriteExternalMeta is not available with this login provider');
  }
  async getUserPrivilege(subject: string): Promise<UserPrivilege> {
    return { subject, capabilities: {}, source: 'default', resolvedAt: new Date().toISOString() };
  }

  /* 生成跳转到外部认证页的地址。Build the redirect URL for the external login page. */
  startExternalLogin(params: ExternalStartParams): ExternalHttpResult {
    const state = typeof params.state === 'string' ? params.state : '';
    const challenge = typeof params.code_challenge === 'string' ? params.code_challenge : '';
    if (!STATE_PATTERN.test(state) || !CODE_PATTERN.test(challenge)) {
      return { status: 400, json: { error: '无效的登录请求' } };
    }
    const client = typeof params.client === 'string' ? params.client : '';
    const redirect = typeof params.redirect_uri === 'string' ? params.redirect_uri : '';
    const mode = typeof params.mode === 'string' ? params.mode : '';
    const extensionNext = safeExtensionNext(params.next, this.origin);
    let callback: string;
    if (client === 'web' && !redirect && !mode) callback = `${this.origin}/api/auth/external/callback`;
    else if (client === 'extension' && !redirect && !mode) callback = `${this.origin}/api/ext/auth/external/callback`;
    else if (client === 'tui' && mode === 'manual' && !redirect) callback = '';
    else if (client === 'tui' && !mode && LOOPBACK_REDIRECT_PATTERN.test(redirect) && Number(redirect.split(':')[2].split('/')[0]) <= 65535) callback = redirect;
    else return { status: 400, json: { error: '无效的回调地址' } };

    const q = new URLSearchParams({ client_id: 'mobius', state, code_challenge: challenge });
    if (callback) q.set('redirect_uri', callback);
    else q.set('mode', 'manual');
    const result: ExternalHttpResult = { redirect: `${this.url}/login?${q}` };
    if (client === 'extension' && extensionNext) {
      result.headers = { 'Set-Cookie': extensionNextCookie(extensionNext, this.origin) };
    }
    return result;
  }

  /* 外部认证页回跳后，把一次性 code 放到前端 hash。Put the one-time code into the web hash. */
  completeExternalCallback(params: ExternalCallbackParams): ExternalHttpResult {
    const code = typeof params.code === 'string' ? params.code : '';
    const state = typeof params.state === 'string' ? params.state : '';
    if (!CODE_PATTERN.test(code) || !STATE_PATTERN.test(state)) return { status: 400 };
    const next = safeExtensionNext(params.next, this.origin);
    const hash = new URLSearchParams({ nutshellai_code: code, state }).toString();
    const redirect = next ? `${this.origin}${next}#${hash}` : `${this.origin}/#${hash}`;
    return {
      redirect,
      headers: { 'Set-Cookie': extensionNextCookie('', this.origin, true) },
    };
  }

  /* 用 code + PKCE verifier 向外部认证站换取身份摘要。Exchange code + verifier for identity. */
  async exchangeExternalLogin(params: ExternalExchangeParams): Promise<ExternalExchangeResult> {
    const code = typeof params.code === 'string' ? params.code : '';
    const verifier = typeof params.code_verifier === 'string' ? params.code_verifier : '';
    const state = typeof params.state === 'string' ? params.state : '';
    const serverIdPresent = params.server_id !== undefined;
    const serverId = typeof params.server_id === 'string' ? params.server_id : '';
    if (!CODE_PATTERN.test(code) || !VERIFIER_PATTERN.test(verifier) || !STATE_PATTERN.test(state)) return { ok: false, status: 400 };
    if (serverIdPresent && !SERVER_ID_PATTERN.test(serverId)) return { ok: false, status: 400 };

    const clientId = serverIdPresent ? `mobius-directory:${serverId}` : 'mobius';
    let identity: Record<string, unknown> | null;
    try {
      const upstream = await fetch(`${this.url}/auth/v1/token`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { authorization: `Bearer ${this.partnerKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ code, code_verifier: verifier, state, client_id: clientId }),
      });
      if (upstream.status === 400) {
        return { ok: false, status: 401, json: { error: '登录凭据已失效，请重新登录', code: 'EXTERNAL_CODE_INVALID' } };
      }
      if (!upstream.ok) throw new Error('Provider rejected the request');
      identity = await upstream.json() as Record<string, unknown> | null;
    } catch {
      return { ok: false, status: 503, json: { error: 'NutshellAI 登录暂不可用' } };
    }
    if (identity?.ok !== true || identity.client_id !== clientId || identity.state !== state ||
        (serverIdPresent && identity.mobius_server_origin !== this.origin) ||
        typeof identity.subject !== 'string' || !cloudSubjectPattern.test(identity.subject) ||
        typeof identity.phone !== 'string' || !PHONE_PATTERN.test(identity.phone)) {
      return { ok: false, status: 401 };
    }
    return {
      ok: true,
      identity: {
        subject: identity.subject,
        agentConfigGrant: typeof identity.agent_config_grant === 'string' ? identity.agent_config_grant : undefined,
        phone: identity.phone,
        username: typeof identity.mobius_username === 'string' ? identity.mobius_username : undefined,
        displayName: typeof identity.display_name === 'string' ? identity.display_name.slice(0, 100) : undefined,
      },
    };
  }

  /* 校验 partner 传入的 Bearer 密钥。Verify the partner Bearer credential. */
  verifyPartnerAuthorization(authorization: string | undefined): boolean {
    if (this.partnerKey.length < 32) return false;
    const key = Buffer.from(`Bearer ${this.partnerKey}`);
    const provided = Buffer.from(authorization || '');
    return provided.length === key.length && timingSafeEqual(provided, key);
  }
}

export function createLoginProvider(): LoginProvider {
  return new NutshellAiLoginProvider();
}
