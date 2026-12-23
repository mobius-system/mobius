/**
 * reserved-accounts.ts — accounts that exist only as internal namespaces and must never authenticate.
 *
 * `system` owns the extension project URL namespace (/u/system/p/<id>) and is created with an
 * empty password_hash. That empty hash used to be the only reason it could not log in; nothing
 * stopped an administrator (or a forged JWT) from giving it a real password and using it as a
 * second, less noticeable admin identity. The rule "reserved accounts cannot authenticate" is
 * kept here so every auth surface (HTTP middleware, web terminal, code-server, bridge) agrees.
 *
 * users.id is a uuid and users.username is the login name; callers pass either (JWT id, login
 * input, URL segment), so both spellings are recognised here.
 */
import { EXTENSION_SYSTEM_USER_ID, EXTENSION_SYSTEM_USER_UUID } from '../config';

export const RESERVED_AUTH_USER_IDS: readonly string[] = [String(EXTENSION_SYSTEM_USER_ID)];

const RESERVED_LOWER = new Set(
  [EXTENSION_SYSTEM_USER_ID, EXTENSION_SYSTEM_USER_UUID].map((id) => String(id).toLowerCase()),
);

/* True for the reserved username or its fixed uuid (case-insensitive, because login lookup is NOCASE). */
export function isReservedAccount(id: unknown): boolean {
  if (id && typeof id === 'object') {
    const account = id as { id?: unknown; username?: unknown };
    return isReservedIdentifier(account.id) || isReservedIdentifier(account.username);
  }
  return isReservedIdentifier(id);
}

export const VIRTUAL_USERNAME_PREFIX = 'virtual-user-';

/* Match the namespace reserved for extension guest identities. */
export function isVirtualUsername(value: unknown): boolean {
  return String(value ?? '').trim().toLowerCase().startsWith(VIRTUAL_USERNAME_PREFIX);
}

function isReservedIdentifier(id: unknown): boolean {
  const value = String(id ?? '').trim().toLowerCase();
  // virtual-user-* 是拓展访客虚拟账号: 不可登录、不出现在员工列表
  // virtual-user-* are extension guest virtual accounts: never loginable and never listed as staff
  return RESERVED_LOWER.has(value) || isVirtualUsername(value);
}
