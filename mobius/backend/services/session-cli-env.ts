/**
 * session-cli-env.ts — the environment every agent session gets so the Mobius
 * CLIs behave identically on the host and inside a Docker sandbox.
 *
 * Two decisions live here and nowhere else:
 *   - where the CLI scripts are (the same absolute path is bind-mounted into
 *     sandboxes, so one PATH string works in both places)
 *   - how a CLI reaches the backend (loopback on the host, the docker bridge
 *     gateway inside a sandbox) and what token it presents
 *
 * Every CLI authenticates with the same MOBIUS_CLI_JWT: a per-session JWT that
 * carries the owner's user id plus the session id and expires with the backend's
 * usual 7 day window. The existing auth middleware accepts it unchanged.
 *
 * Keeping it in one function means no CLI needs an "am I in docker?" branch:
 * identity comes from the token, the address comes from the environment.
 */

import * as path from 'path'
import jwt from 'jsonwebtoken'

import { db } from '../../db'
import { APP_DIR, JWT_SECRET, PORT } from '../config'
import { ExtensionGuestRepo } from '../repositories/extension-guest'
import { reminderHookBaseUrl } from './session-reminder-hook'

/**
 * True when this session belongs to an extension guest agent.
 *
 * Guest agents must never receive a Mobius API token: the virtual-user account is
 * reserved and every CLI call would be rejected anyway, so handing the token to a
 * prompt-injectable agent only creates a latent privilege-escalation primitive.
 * Lookup failures fail closed (treated as guest).
 */
function isGuestSession(sessionId: string): boolean {
  try {
    return !!ExtensionGuestRepo.findAgentBySessionId(sessionId)
  } catch {
    return true
  }
}

/**
 * Current token_version for a user (0 when the row is gone).
 * The CLI token must carry it, otherwise an account whose password was just changed
 * would keep a token the middleware already considers stale.
 */
function tokenVersionFor(userId: string): number {
  try {
    const row = db.prepare(
      `SELECT token_version FROM users WHERE id = ? AND (deleted_at IS NULL OR deleted_at = '')`,
    ).get(userId) as { token_version?: number } | undefined
    return Number(row?.token_version ?? 0)
  } catch {
    return 0
  }
}

export interface SessionCliEnvInput {
  userId: string
  sessionId: string
  /** True when the session runs inside a Docker sandbox container. */
  isolated: boolean
}

export interface SessionCliEnv {
  /** Directory holding every Mobius CLI script. */
  cliDir: string
  /** Variables exported into the session shell before the agent starts. */
  vars: Record<string, string>
  /** True for extension guest sessions: no token and no CLI dir are exported. */
  guest: boolean
}

/**
 * Build the CLI environment for one session.
 *
 * The JWT is minted here so sandbox sessions never need JWT_SECRET. Its claims
 * are the user id (the field auth middleware reads) and the session id (for
 * auditing / log correlation). 7 day lifetime: a long-lived session that
 * outlives it must be respawned to get a fresh one.
 *
 * Guest sessions get an empty environment: they must not carry a Mobius token.
 */
export function buildSessionCliEnv(input: SessionCliEnvInput): SessionCliEnv {
  const userId = String(input.userId || '').trim()
  const sessionId = String(input.sessionId || '').trim()
  if (!userId) throw new Error('buildSessionCliEnv: userId is required')
  if (!sessionId) throw new Error('buildSessionCliEnv: sessionId is required')

  // 访客会话不签发令牌, 也不暴露 CLI 目录
  // Guest sessions get no token and no CLI directory
  if (isGuestSession(sessionId)) {
    return { cliDir: path.join(APP_DIR, 'mobius', 'scripts', 'cli'), vars: {}, guest: true }
  }

  return {
    cliDir: path.join(APP_DIR, 'mobius', 'scripts', 'cli'),
    guest: false,
    vars: {
      MOBIUS_BASE: reminderHookBaseUrl({ isolated: !!input.isolated, backendPort: PORT }),
      // 所有 CLI 共用一枚令牌: 中间件只读 id 和 tv, session_id 仅用于审计与日志关联
      // One token for every CLI: the middleware reads id and tv; session_id is for audit
      MOBIUS_CLI_JWT: jwt.sign(
        { id: userId, session_id: sessionId, tv: tokenVersionFor(userId) },
        JWT_SECRET,
        { expiresIn: '7d' },
      ),
    },
  }
}

/**
 * Render the environment as `export` fragments for a bash -lc chain.
 *
 * PATH is prepended rather than replaced so the session keeps the toolchain it
 * already had. Values are single-quoted; the callers pass the result through
 * their own shellQuote for the surrounding command. Guest sessions export nothing.
 */
export function sessionCliEnvExports(env: SessionCliEnv): string[] {
  if (env.guest) return []
  const lines = [`export PATH=${shellQuote(env.cliDir)}:"$PATH"`]
  for (const [key, value] of Object.entries(env.vars)) {
    lines.push(`export ${key}=${shellQuote(value)}`)
  }
  return lines
}

function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}
