/**
 * SupabaseLoginProvider —— 把登录层接口落到 Supabase Auth（GoTrue）上。
 * SupabaseLoginProvider — the login-layer interface backed by Supabase Auth (GoTrue).
 *
 * 只做三件事：校验密码、读两张 meta 表、写自己的那张 meta 表。不建号、不改密、不封禁。
 * Does three things only: verify passwords, read the two meta tables, write its own meta table.
 * Never creates accounts, changes passwords or bans anyone.
 *
 * GoTrue 对"密码错"和"邮箱不存在"都回同一句 400 invalid_grant，所以 authenticate 分不出来，
 * 统一返回 invalid——正好是 routes/auth.ts 一直以来的响应。
 * GoTrue answers 400 invalid_grant for both a wrong password and an unknown email, so authenticate
 * cannot tell them apart and returns invalid for both — exactly what routes/auth.ts always did.
 *
 * 密码授权换回来的 access_token 只在本进程内存里活到这个方法返回，不落库、不打日志、不回客户端。
 * The access_token obtained by the password grant lives in process memory until this method
 * returns; it is never stored, logged or sent to a client.
 */
import type { AuthenticateResult, ExternalMeta, LoginProvider, UserPrivilege } from '../login-provider';
import { findOrProvisionFromIdentity, authEmailForUsername } from '../identity-store';
import { AUTH } from '../../config';
import { noteExternalStatus } from '../ban-cache';

type Http = { status: number; json: any; text: string };

/* 两张 meta 表的主键列名（PK 都是 user uuid）。Column name of the primary key in both meta tables. */
const META_PK = 'user_uuid';
const READONLY_TABLE = 'mobius_readonly_external_meta_in_supabase';
const READWRITE_TABLE = 'mobius_readwrite_external_meta_in_supabase';
/* meta 行里不算"能力"的列。Columns of a meta row that are not capabilities. */
const META_NON_CAPABILITY = new Set([META_PK, 'created_at', 'updated_at']);

export class SupabaseLoginProvider implements LoginProvider {
  readonly kind = 'supabase' as const;
  private readonly url: string;
  private readonly key: string;
  private readonly domains: string[];

  constructor(url: string, serviceKey: string, usernameDomains: string[]) {
    if (!url) throw new Error('[auth] USE_CLOUD_USER_DATABASE_SUPABASE_URL 未设置');
    if (!serviceKey) throw new Error('[auth] USE_CLOUD_USER_DATABASE_SUPABASE_SERVICE_KEY 未设置');
    this.url = url.replace(/\/+$/, '');
    this.key = serviceKey;
    this.domains = usernameDomains.length ? usernameDomains : ['mobius.local'];
  }

  /* ───────────────────────── HTTP ───────────────────────── */

  private async http(path: string, init: { method?: string; body?: any; timeoutMs?: number; prefer?: string } = {}): Promise<Http> {
    const headers: Record<string, string> = {
      apikey: this.key,
      Authorization: `Bearer ${this.key}`,
      'Content-Type': 'application/json',
    };
    if (init.prefer) headers.Prefer = init.prefer;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), init.timeoutMs ?? 10_000);
    try {
      const res = await fetch(`${this.url}${path}`, { method: init.method || 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body), signal: ctl.signal });
      const text = await res.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON */ /* non-JSON */ }
      return { status: res.status, json, text };
    } finally {
      clearTimeout(timer);
    }
  }

  /* ───────────────────────── health ───────────────────────── */

  async health(): Promise<{ ok: true; detail: string } | { ok: false; reason: string }> {
    if (!/^https?:\/\//.test(this.url)) return { ok: false, reason: `USE_CLOUD_USER_DATABASE_SUPABASE_URL 不是合法 URL: ${this.url}` };
    try {
      const h = await this.http('/auth/v1/health');
      if (h.status !== 200) return { ok: false, reason: `GoTrue /health 返回 HTTP ${h.status}` };
      const a = await this.http('/auth/v1/admin/users?page=1&per_page=1');
      if (a.status === 401 || a.status === 403) return { ok: false, reason: 'service_key 被 GoTrue 管理 API 拒绝（需要 service_role）' };
      if (a.status !== 200) return { ok: false, reason: `GoTrue 管理 API 返回 HTTP ${a.status}` };
      return { ok: true, detail: `GoTrue ${h.json?.version || ''} 可达，service_key 有效`.trim() };
    } catch (e: any) {
      return { ok: false, reason: `GoTrue 不可达: ${e?.name === 'AbortError' ? 'timeout' : (e?.message || 'network error')}` };
    }
  }

  /* ───────────────────────── authenticate ───────────────────────── */

  /*
   * 用户可能输的是邮箱、手机号或用户名。本地行记了 auth_email 的先用它；否则按形态拼：
   * 邮箱原样；纯数字当手机号拼第一个域名；其它依次拼每个域名。
   * The user may type an email, a phone or a username. Try the row's recorded auth_email first;
   * otherwise build candidates: email as-is, digits as phone + first domain, else each domain.
   */
  resolveEmails(identifier: string): string[] {
    const id = String(identifier ?? '').trim();
    const out: string[] = [];
    const push = (e: string) => { const v = e.toLowerCase(); if (v && !out.includes(v)) out.push(v); };
    const known = authEmailForUsername(id);
    if (known) push(known);
    if (id.includes('@')) push(id);
    else if (/^\+?\d{8,15}$/.test(id)) { if (this.domains[0]) push(`${id}@${this.domains[0]}`); }
    else for (const d of this.domains) push(`${id}@${d}`);
    return out;
  }

  async authenticate(username: string, password: string): Promise<AuthenticateResult> {
    if (!password) return { ok: false, reason: 'invalid' };
    for (const email of this.resolveEmails(username)) {
      let r: Http;
      try {
        r = await this.http('/auth/v1/token?grant_type=password', { method: 'POST', body: { email, password }, timeoutMs: AUTH.externalRefreshTimeoutMs });
      } catch {
        return { ok: false, reason: 'unavailable' };
      }
      if (r.status === 200 && r.json?.user) {
        const u = r.json.user;
        if (u.deleted_at || u.banned_until) { noteExternalStatus(u.id, true, u.deleted_at ? 'deleted' : 'banned'); return { ok: false, reason: 'banned' }; }
        const resolved = findOrProvisionFromIdentity({
          subject: u.id,
          identifier: username,
          username: u.user_metadata?.username,
          email: u.email || email,
          displayName: u.user_metadata?.display_name,
        });
        /* 管理员软删的本地行：不放行，也不复活。Locally soft-deleted row: refuse, do not resurrect. */
        if (resolved.blocked === 'deleted') return { ok: false, reason: 'invalid' };
        /* 外部账号绑到了管理员行：配置错误，不放行。External account linked to an admin row: refuse. */
        if (resolved.user.role === 'admin') {
          console.error(`[auth] external subject ${u.id} resolves to admin row "${resolved.user.username}"; refusing (admins never authenticate externally)`);
          return { ok: false, reason: 'invalid' };
        }
        noteExternalStatus(u.id, false);
        return { ok: true, user: resolved.user, created: resolved.created };
      }
      if (r.status === 403 || r.json?.error === 'user_banned') return { ok: false, reason: 'banned' };
      if (r.status === 429 || r.status >= 500) return { ok: false, reason: 'unavailable' };
      /* 400 invalid_grant：密码错或邮箱不存在，换下一个候选。Wrong password or unknown email: next candidate. */
    }
    return { ok: false, reason: 'invalid' };
  }

  /* ───────────────────────── meta tables ───────────────────────── */

  private rowToMeta(row: any): ExternalMeta {
    const { [META_PK]: _pk, created_at, updated_at, ...rest } = row || {};
    return { subject: String(row?.[META_PK] ?? ''), data: rest, createdAt: created_at || undefined, updatedAt: updated_at || undefined };
  }

  private async readMeta(table: string, subject: string): Promise<ExternalMeta | null> {
    const r = await this.http(`/rest/v1/${table}?select=*&${META_PK}=eq.${encodeURIComponent(subject)}&limit=1`);
    if (r.status === 404 || r.status === 401 || r.status === 403) {
      console.warn(`[auth] meta table ${table} unreadable (HTTP ${r.status}); treating as empty`);
      return null;
    }
    if (r.status !== 200) { console.warn(`[auth] meta table ${table} HTTP ${r.status}; treating as empty`); return null; }
    const row = Array.isArray(r.json) ? r.json[0] : null;
    return row ? this.rowToMeta(row) : null;
  }

  async getUserReadOnlyExternalMeta(subject: string): Promise<ExternalMeta | null> {
    return this.readMeta(READONLY_TABLE, subject);
  }

  async getUserReadWriteExternalMeta(subject: string): Promise<ExternalMeta | null> {
    return this.readMeta(READWRITE_TABLE, subject);
  }

  /* 按 PK 更新或插入；PostgREST 的 merge-duplicates 走 upsert。Upsert on the PK via PostgREST. */
  async setUserReadWriteExternalMeta(subject: string, data: Record<string, unknown>): Promise<ExternalMeta> {
    const body = { [META_PK]: subject, ...data };
    const r = await this.http(`/rest/v1/${READWRITE_TABLE}?select=*`, { method: 'POST', body, prefer: 'resolution=merge-duplicates,return=representation' });
    if (r.status !== 200 && r.status !== 201) throw new Error(r.json?.message || `写入 ${READWRITE_TABLE} 失败 (HTTP ${r.status})`);
    const row = Array.isArray(r.json) ? r.json[0] : r.json;
    return this.rowToMeta(row);
  }

  /*
   * 权限只从只读 meta 来：除主键和时间戳外的列原样当 capabilities。读不到就给默认（空）。
   * 永远不含 role——外部用户的 role 固定 'user'，这里只决定普通用户能做什么。
   * Privileges come from the read-only meta only: every column except the PK and timestamps is a
   * capability. Unreadable meta yields the (empty) default. Never includes role — external users
   * are always 'user'; this only decides what an ordinary user may do.
   */
  async getUserPrivilege(subject: string): Promise<UserPrivilege> {
    const meta = await this.getUserReadOnlyExternalMeta(subject);
    if (!meta) return { subject, capabilities: {}, source: 'default', resolvedAt: new Date().toISOString() };
    const capabilities: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(meta.data)) if (!META_NON_CAPABILITY.has(k)) capabilities[k] = v;
    return { subject, capabilities, source: 'external-readonly', resolvedAt: new Date().toISOString() };
  }

  /* ───────────────────────── 封禁缓存用（不在接口里） ───────────────────────── */

  /*
   * 供 ban-cache 后台刷新用：提供方是否说这个账号被封 / 已删。管理 API 读一次用户。
   * For ban-cache's background refresh: does the provider report this account banned or gone?
   * One admin-API read.
   */
  async getIdentityBanned(subject: string): Promise<boolean> {
    const r = await this.http(`/auth/v1/admin/users/${encodeURIComponent(subject)}`);
    if (r.status === 404) return true; /* 账号在外部已删除 = 视为封禁。Deleted on the external side counts as banned. */
    if (r.status !== 200) throw new Error(`getIdentityBanned HTTP ${r.status}`);
    const u = r.json || {};
    if (u.deleted_at) return true;
    if (!u.banned_until) return false;
    const t = Date.parse(u.banned_until);
    return Number.isFinite(t) && t > Date.now();
  }
}
