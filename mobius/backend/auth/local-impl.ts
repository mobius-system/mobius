/**
 * LocalLoginProvider — local users.password_hash bcrypt authentication.
 *
 * Admins always use this implementation. When USE_CLOUD_USER_DATABASE_IMPL=local everyone uses
 * this implementation. It reads no external meta table and writes none.
 */
import type { AuthenticateResult, ExternalMeta, LoginProvider, UserPrivilege } from './login-provider';
import { db } from '../../db';
import { Users } from '../repositories/users';

export class LocalLoginProvider implements LoginProvider {
  readonly kind = 'local' as const;
  readonly isLocal = true;
  readonly interactiveLogin = false;
  readonly supportsPasswordReauth = true;
  readonly externalLoginProvider = null;
  readonly externalLoginLabel = null;
  readonly callbackCodeKey = null;
  readonly passwordLoginDisabledMessage = null;
  readonly externalPasswordMessage = null;
  readonly usernameRequiredMessage = null;

  async health(): Promise<{ ok: true; detail: string } | { ok: false; reason: string }> {
    const cols = db.prepare('PRAGMA table_info(users)').all().map((c: any) => c.name);
    return cols.includes('password_hash')
      ? { ok: true, detail: '本地 bcrypt 校验 users.password_hash' }
      : { ok: false, reason: 'users.password_hash 列不存在' };
  }

  /* 用户名不分大小写；空哈希视为不可登录；密码错返回 invalid，不抛异常。 */
  async authenticate(username: string, password: string): Promise<AuthenticateResult> {
    const user = Users.findByLoginId(String(username ?? '').trim()) as any;
    if (!user) return { ok: false, reason: 'invalid' };
    const bcrypt = require('bcryptjs');
    let ok = false;
    try { ok = !!user.password_hash && bcrypt.compareSync(String(password ?? ''), String(user.password_hash)); } catch { ok = false; }
    return ok ? { ok: true, user, created: false } : { ok: false, reason: 'invalid' };
  }

  async getUserReadOnlyExternalMeta(): Promise<ExternalMeta | null> { return null; }
  async getUserReadWriteExternalMeta(): Promise<ExternalMeta | null> { return null; }
  /* 没有外部表可写。There is no external table to write. */
  async setUserReadWriteExternalMeta(): Promise<ExternalMeta> {
    throw new Error('setUserReadWriteExternalMeta is not available with the local login provider');
  }
  /* 本地模式下权限不在外部资料里；返回空能力、默认来源。Privileges do not live externally here. */
  async getUserPrivilege(subject: string): Promise<UserPrivilege> {
    return { subject, capabilities: {}, source: 'default', resolvedAt: new Date().toISOString() };
  }
}

export function createLoginProvider(): LoginProvider {
  return new LocalLoginProvider();
}
