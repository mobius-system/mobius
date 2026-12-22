/**
 * 登录层的入口：选实现、启动自检、以及两条规则的落地函数。
 * Entry point of the login layer: pick the implementation, run the boot check, and implement the rules.
 *
 *   getLoginProvider()            按 USE_CLOUD_USER_DATABASE_ENABLE 选 local / supabase，进程内单例
 *   bootstrapAuth()               server.js 启动时调一次；启用了外部提供方但不可用就退出
 *   shouldAuthenticateLocally()   管理员永远本地鉴权
 *   canCreateLocalAccount()       启用外部登录后管理中心只能建管理员
 *   checkExternalBan()            外部封禁同步（在 Users.findAuthById 里调）
 */
import { AUTH } from '../config';
import { db } from '../../db';
import type { LoginProvider } from './login-provider';
import { LocalLoginProvider } from './local-impl';
import { SupabaseLoginProvider } from './external/supabase-impl';
import { noteExternalStatus } from './ban-cache';

export { checkExternalBan, banCacheStats } from './ban-cache';
export type { AuthenticateResult, AuthenticateFailure, ExternalMeta, LoginProvider, UserPrivilege } from './login-provider';

let provider: LoginProvider | null = null;

/* 按配置选实现，整个进程共用一个。Pick the implementation from config; one per process. */
export function getLoginProvider(): LoginProvider {
  if (provider) return provider;
  provider = AUTH.provider === 'supabase'
    ? new SupabaseLoginProvider(AUTH.supabaseUrl, AUTH.supabaseServiceKey, AUTH.supabaseUsernameDomains)
    : new LocalLoginProvider();
  return provider;
}

/* 测试用：换配置后重建单例。Tests only: rebuild the singleton after changing config. */
export function _resetLoginProvider() { provider = null; }

/*
 * server.js 启动时调一次。启用了外部提供方但它不可用，进程直接退出，不降级。
 * Called once from server.js at startup. If an external provider is enabled but unusable, the
 * process exits instead of falling back.
 */
export async function bootstrapAuth(): Promise<void> {
  const p = getLoginProvider();
  const h = await p.health();
  if (!h.ok) {
    console.error(`[auth] 登录提供方 "${p.kind}" 不可用: ${h.reason} — 拒绝启动（修正配置，或把 USE_CLOUD_USER_DATABASE_ENABLE 设回 false）`);
    process.exit(1);
  }
  console.log(`[auth] 登录提供方 "${p.kind}" 就绪: ${h.detail}`);
}

/*
 * 这个用户名是不是必须本地校验？是管理员就是。local 模式下所有人都走本地实现，这里也返回 true
 * 让登录路由沿用原来的 bcrypt 分支，行为逐字不变。
 * Must this username be verified locally? Yes when it is an admin. In local mode everyone uses the
 * local implementation and this also returns true so the login route keeps its original bcrypt
 * branch unchanged.
 */
export async function shouldAuthenticateLocally(username: string): Promise<boolean> {
  if (AUTH.provider === 'local') return true;
  const row = db.prepare(`SELECT role FROM users WHERE lower(username) = lower(?) AND (deleted_at IS NULL OR deleted_at = '')`).get(String(username ?? '').trim()) as { role?: string } | undefined;
  return row?.role === 'admin';
}

/*
 * 管理中心现在能不能在本地建这个角色的账号？启用外部登录后 admin 可以、user 不可以。
 * 不可以时 message 是给管理员看的解释。
 * May the admin center create a local account with this role now? With external login enabled:
 * admin yes, user no. When not allowed, message is the explanation to show the admin.
 */
export function canCreateLocalAccount(role: 'admin' | 'user'): { allowed: boolean; message?: string } {
  if (AUTH.provider === 'local') return { allowed: true };
  if (role === 'admin') return { allowed: true };
  return {
    allowed: false,
    message: '已启用外部登录：普通用户不需要在 Mobius 里创建。请让对方在 Supabase 注册，注册完成后直接用那边的账号密码登录 Mobius 即可；这里只能创建管理员账号。',
  };
}

/* 登录成功后把外部状态记进缓存，让接下来的 5 分钟不用再问外部。Seed the ban cache after a successful login. */
export function noteLoginExternalStatus(subject: string | null | undefined, banned = false): void {
  if (subject) noteExternalStatus(subject, banned);
}
