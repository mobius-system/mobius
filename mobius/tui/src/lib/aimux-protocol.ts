/*
 * Shared AIMUX command and privilege policy for the terminal and desktop clients.
 */
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

export const AIMUX_TARGET_VERSION = '0.3.100'
export type GuiMode = 'off' | 'no-elevate' | 'elevate'

function versionParts(value: string | null | undefined): number[] | null {
  const text = typeof value === 'string' ? value.trim().replace(/^v/i, '') : ''
  if (!/^\d+(\.\d+)*$/.test(text)) return null
  return text.split('.').map(part => Number(part))
}

/** Numeric compare of dotted versions; null when either side is unparsable. */
export function compareVersionStrings(a: string | null | undefined, b: string | null | undefined): number | null {
  const left = versionParts(a)
  const right = versionParts(b)
  if (!left || !right) return null
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i += 1) {
    const x = left[i] ?? 0
    const y = right[i] ?? 0
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

/** Highest parsable version; unparsable entries are ignored. */
export function maxVersion(...values: Array<string | null | undefined>): string | null {
  let best: string | null = null
  for (const raw of values) {
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (!value || compareVersionStrings(value, value) === null) continue
    if (best === null) { best = value; continue }
    const cmp = compareVersionStrings(value, best)
    if (cmp !== null && cmp > 0) best = value
  }
  return best
}

/**
 * Match the broker version, falling back to the bundled pin when unavailable.
 *
 * AIMUX only ever moves forward: the target is the highest of the server
 * version, the pin, and the version already installed. A broker rollback must
 * never drag a newer local client back down.
 */
export function alignTarget(
  serverVersion: string | null | undefined,
  pin = AIMUX_TARGET_VERSION,
  installed: string | null | undefined = null,
): string {
  const server = typeof serverVersion === 'string' ? serverVersion.trim() : ''
  return maxVersion(server, pin, installed) ?? pin
}

/*
 * Use the effective OS user rather than inherited shell identity.
 */
export function currentUsername(): string {
  try { return os.userInfo().username } catch { return process.env.USER || process.env.USERNAME || 'user' }
}

/*
 * Hash the full user and workspace identity to avoid prefix collisions.
 */
export function aimuxWorkspaceHash(username = currentUsername(), cwd = process.cwd()): string {
  return createHash('sha256').update(`${username}:${path.resolve(cwd)}`).digest('hex').slice(0, 10)
}

/*
 * Treat EPERM as alive: insufficient permission does not mean a missing process.
 */
export function pidAlive(
  pid: number,
  probe: (pid: number, signal: number) => void = (p, s) => process.kill(p, s),
): boolean {
  try { probe(pid, 0); return true } catch (e: any) { return e?.code === 'EPERM' }
}

/** A daemon that has not written its heartbeat for this long is gone. */
export const DAEMON_HEARTBEAT_STALE_MS = 30_000

/*
 * Whether the recorded daemon is still the process this owner started.
 *
 * A live PID is not proof: the OS recycles PIDs (so an unrelated process can
 * inherit the number), and a defunct/zombie process still answers kill(pid, 0).
 * The daemon writes `daemon_heartbeat_at` every 5s and nobody else writes it,
 * so a fresh value is the only trustworthy "alive" signal. Older daemons do
 * not write the field; for them fall back to the PID check.
 */
export function daemonAlive(
  runtime: { pid?: number; daemon_heartbeat_at?: number } | null | undefined,
  now = Date.now(),
  probe: (pid: number) => boolean = pidAlive,
): boolean {
  const beat = runtime?.daemon_heartbeat_at
  if (typeof beat === 'number' && beat > 0) {
    return now - beat <= DAEMON_HEARTBEAT_STALE_MS
  }
  const pid = runtime?.pid
  return typeof pid === 'number' && Number.isFinite(pid) && pid > 0 && probe(pid)
}

/*
 * Build the reverse connection arguments shared by both clients.
 */
export function reverseConnectArgs(
  server: string,
  identifier: string,
  token: string,
  platform: NodeJS.Platform = process.platform,
  silentFlag: string | null = null,
  runtimeFile: string | null = null,
  enableGui = false,
  guiNoElevate = false,
): string[] {
  return [
    'reverse', 'connect', `${server.replace(/\/$/, '')}/aimux_bridge`,
    '--identifier', identifier,
    '--token', token,
    '--replace',
    ...(runtimeFile ? ['--runtime', runtimeFile, '--watchdog', runtimeFile] : []),
    ...(platform === 'win32' && silentFlag ? [silentFlag] : []),
    ...(enableGui ? ['--enable-gui'] : []),
    // 只有启用 GUI 时才需要禁止提权。
    // Suppress elevation only when GUI access is enabled.
    ...(enableGui && guiNoElevate ? ['--gui-no-elevate'] : []),
  ]
}

/*
 * Choose only a Windows console flag advertised by the installed runtime.
 */
export function pickSilentFlag(helpText: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== 'win32') return null
  if (/--silent-v2\b/.test(helpText)) return '--silent-v2'
  if (/--slient-v2\b/.test(helpText)) return '--slient-v2'
  if (/--silent-shell\b/.test(helpText)) return '--silent-shell'
  return null
}

/*
 * Detect explicit GUI support before sending the corresponding flag.
 */
export function pickEnableGuiFlag(helpText: string): boolean {
  return /--enable-gui\b/.test(helpText)
}

/*
 * Detect support for GUI access without requesting elevation.
 */
export function pickGuiNoElevateFlag(helpText: string): boolean {
  return /--gui-no-elevate\b/.test(helpText)
}

/*
 * Never request rights absent from the parent process; disable unsupported GUI access.
 */
export function pickGuiArgs(
  mode: GuiMode,
  elevated: boolean,
  supports: { enable: boolean; noElevate: boolean },
  platform: NodeJS.Platform = process.platform,
): { enableGui: boolean; guiNoElevate: boolean } {
  if (mode === 'off' || !supports.enable) return { enableGui: false, guiNoElevate: false }
  if (platform !== 'win32') return { enableGui: true, guiNoElevate: mode === 'no-elevate' && supports.noElevate }
  if (elevated) return { enableGui: true, guiNoElevate: false }
  return supports.noElevate ? { enableGui: true, guiNoElevate: true } : { enableGui: false, guiNoElevate: false }
}
