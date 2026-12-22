/**
 * 登录层的入口：选实现、启动自检、以及两条规则的落地函数。
 * Entry point of the login layer: pick the implementation, run the boot check, and implement the rules.
 *
 *   getLoginProvider()            按 USE_CLOUD_USER_DATABASE_ENABLE 选 local / supabase，进程内单例
 *   bootstrapAuth()               server.js 启动时调一次；启用了外部提供方但不可用就退出
 *   shouldAuthenticateLocally()   管理员永远本地鉴权
 *   canCreateLocalAccount()       启用外部登录后管理中心只能建管理员
 *   封禁不经这里：外部没有封禁逻辑，封禁在本地表 user_bans（repositories/user-bans.ts）
 */
import fs from 'fs';
import path from 'path';
import { AUTH, BACKEND_WORKER_LOG_DIR } from '../config';
import { db } from '../../db';
import type { LoginProvider } from './login-provider';
import { LocalLoginProvider } from './local-impl';
import { SupabaseLoginProvider } from './external/supabase-impl';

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

/* 失败路径里只为拿到 kind 打日志, 不再构造。Kind for the failure log; never constructs. */
function getLoginProviderSilently(): LoginProvider {
  return provider || ({ kind: AUTH.provider } as LoginProvider);
}

/*
 * server.js 启动时调一次。启用了外部提供方但它不可用，进程直接退出，不降级。
 * Called once from server.js at startup. If an external provider is enabled but unusable, the
 * process exits instead of falling back.
 */
export async function bootstrapAuth(): Promise<void> {
  /* 构造也可能抛 (配置缺失), 统一走同一条失败路径, 绝不让异常逃出去把进程留在"在线但不监听"的状态.
   * Construction can throw too (missing config): funnel every failure through the same path so an
   * escaped exception can never leave the process "online but never listening". */
  let p: LoginProvider;
  let h: { ok: true; detail: string } | { ok: false; reason: string };
  try {
    p = getLoginProvider();
    h = await p.health();
  } catch (e: any) {
    p = getLoginProviderSilently();
    h = { ok: false, reason: e?.message || String(e) };
  }
  if (!h.ok) {
    /* 故意不降级：启用了外部登录而它不可用，进程就不该服务。失败原因要让人一眼看懂、知道怎么办，
       所以同时写三处：stderr（pm2 错误日志）、后端 worker 日志文件、退出码。
       Deliberately no fallback: with external login enabled and unusable, the process must not
       serve. Make the failure impossible to miss or misread — written to stderr (pm2 error log),
       to a worker log file, and reflected in the exit code. */
    const lines = [
      '',
      '==================== [auth] 启动失败：登录提供方不可用 ====================',
      `时间        : ${new Date().toISOString()}`,
      `提供方      : ${p.kind}`,
      `Supabase URL: ${AUTH.supabaseUrl || '(未设置)'}`,
      `失败原因    : ${h.reason}`,
      '',
      '含义: USE_CLOUD_USER_DATABASE_ENABLE=true 要求 Supabase Auth 在启动时可达且 service_key 有效；',
      '      按设计 Mobius 不降级到本地 bcrypt，本次启动已中止，pm2 会按策略重启并反复打印本消息。',
      '',
      '处理: 1) 若 Supabase 正在宕机/维护 → 恢复后 pm2 会自动拉起，无需操作；',
      '      2) 若是配置问题 → 检查 .env 的 USE_CLOUD_USER_DATABASE_SUPABASE_URL / _SERVICE_KEY（须为 service_role），',
      '         改完 `pm2 startOrReload ecosystem.config.js --update-env`；',
      '      3) 若要临时回到本地登录 → .env 设 USE_CLOUD_USER_DATABASE_ENABLE=false 后重启。',
      '========================================================================',
      '',
    ];
    const text = lines.join('\n');
    console.error(text);
    try {
      fs.mkdirSync(BACKEND_WORKER_LOG_DIR, { recursive: true });
      fs.appendFileSync(path.join(BACKEND_WORKER_LOG_DIR, 'auth-boot-failure.log'), text);
    } catch { /* 日志目录不可写也不能吞掉失败 */ }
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
