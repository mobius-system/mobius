/**
 * reserved-accounts.ts — accounts that exist only as internal namespaces and must never authenticate.
 *
 * `system` owns the extension project URL namespace (/u/system/p/<id>) and is created with an
 * empty password_hash. That empty hash used to be the only reason it could not log in; nothing
 * stopped an administrator (or a forged JWT) from giving it a real password and using it as a
 * second, less noticeable admin identity. The rule "reserved accounts cannot authenticate" is
 * kept here so every auth surface (HTTP middleware, web terminal, code-server, bridge) agrees.
 */
import { EXTENSION_SYSTEM_USER_ID } from '../config';

export const RESERVED_AUTH_USER_IDS: readonly string[] = [String(EXTENSION_SYSTEM_USER_ID)];

const RESERVED_LOWER = new Set(RESERVED_AUTH_USER_IDS.map((id) => id.toLowerCase()));

/** True for reserved ids (case-insensitive, because login lookup uses COLLATE NOCASE). */
export function isReservedAccount(id: unknown): boolean {
  return RESERVED_LOWER.has(String(id ?? '').trim().toLowerCase());
}
