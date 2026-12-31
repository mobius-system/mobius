import type { ChildProcess } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { daemonAlive, pidAlive } from './aimux-protocol.js'

export const CONTROL_CENTER_REGULATION = '--accept-control-center-regulation'

/*
 * Both Mobius clients use the same lease, regardless of workspace or server.
 * AIMUX itself serializes concurrent launches with the operations directory lock.
 */
export class ControlCenterWatchdog {
  private spawnedAt = -Infinity
  private attempts = 0

  constructor(
    private readonly launch: (args: string[]) => ChildProcess,
    private readonly log: (message: string) => void,
    private readonly file = path.join(os.homedir(), '.aimux', 'control-center-runtime.json'),
  ) {}

  renew(now = Date.now()): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      let state: { pid?: number; daemon_heartbeat_at?: number; last_feed_watchdog?: number } = {}
      try { state = JSON.parse(readFileSync(this.file, 'utf8')) ?? {} } catch { /* first launch */ }
      const tmp = `${this.file}.tmp-${process.pid}`
      state.last_feed_watchdog = now
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
      renameSync(tmp, this.file)
      if (state.pid && daemonAlive(state, now) && pidAlive(state.pid)) {
        this.spawnedAt = -Infinity
        this.attempts = 0
        return
      }
      if (now - this.spawnedAt < 90_000 || this.attempts >= 3) return
      this.spawnedAt = now
      this.attempts += 1
      // ✨ 状态与喂狗共用一个 JSON，最后一个宿主退出后停止续租。
      // ✨ Use one JSON for state and feed; the lease ends when the last owner exits.
      const child = this.launch(['control-center', '--runtime', this.file, '--watchdog', this.file])
      child.on('error', error => this.log(`control center spawn failed: ${error.message}`))
      child.unref()
    } catch (error) {
      this.log(`control center watchdog failed: ${(error as Error).message}`)
    }
  }
}
