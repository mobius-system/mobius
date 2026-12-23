import { execFile, spawnSync } from 'child_process';
import { isDockerIsolation } from '../user-isolation/config';
import { guestTargetForSession, listActiveGuestTargets, type GuestExecTarget } from './guest-runtime';

const format = '#{window_name}|#{pane_pid}|#{window_index}|#{window_activity}|#{pane_dead}|#{pane_current_command}';
const snapshots = new Map<string, { at: number; rows: string[][]; pending: boolean }>();

/* Build the Docker exec prefix for one non-root guest. */
function guestExecArgs(target: GuestExecTarget, interactive: boolean): string[] {
  return ['exec', ...(interactive ? ['-i'] : []), '-u', `${target.uid}:${target.gid}`,
    '-e', `HOME=${target.home}`, '-e', `TMPDIR=${target.tmpDir}`, '-e', `CODEX_HOME=${target.codexHome}`,
    '-e', `MOBIUS_GUEST_UUID=${target.guestUuid}`, '-e', `MOBIUS_GUEST_UID=${target.uid}`,
    target.container, 'tmux'];
}

/* Build the tmux client command for one non-root guest. */
export function guestTmuxArgs(target: GuestExecTarget, args: string[], interactive = false): string[] {
  return [...guestExecArgs(target, interactive), '-L', target.tmuxSocket, ...args];
}

/* Resolve an interactive guest command and the exact tmux arguments to log. */
export function guestTmuxCommand(target: GuestExecTarget, args: string[]) {
  const tmuxArgs = ['-L', target.tmuxSocket, ...args];
  return { executable: 'docker', args: [...guestExecArgs(target, true), ...tmuxArgs], tmuxArgs };
}

export function guestWindowTarget(args: string[]): GuestExecTarget | null {
  if (!isDockerIsolation()) return null;
  const index = args.findIndex((arg) => arg === '-t' || arg === '-pt');
  const window = index < 0 ? '' : (args[index + 1] || '').split(':').at(-1);
  return window && window !== '_root' ? guestTargetForSession(window) : null;
}

export function guestWindowExists(sessionId: string, hub: string): boolean | null {
  if (!isDockerIsolation()) return null;
  const target = guestTargetForSession(sessionId);
  if (!target) return null;
  const result = spawnSync('docker', guestTmuxArgs(target, ['list-windows', '-t', hub, '-F', '#{window_name}']),
    { encoding: 'utf8', timeout: 15_000 });
  return result.status === 0 && result.stdout.split('\n').includes(sessionId);
}

/* Refresh status rows asynchronously, querying each guest socket only once per hub. */
export function guestWindowRowsForStatus(hub: string): string[][] {
  if (!isDockerIsolation()) return [];
  const snapshot = snapshots.get(hub) || { at: 0, rows: [], pending: false };
  snapshots.set(hub, snapshot);
  if (!snapshot.pending && Date.now() - snapshot.at >= 5_000) {
    snapshot.pending = true;
    void Promise.resolve().then(async () => {
      const targets = new Map<string, GuestExecTarget>();
      for (const target of listActiveGuestTargets()) {
        targets.set(JSON.stringify([target.container, target.uid, target.tmuxSocket]), target);
      }
      const rows = await Promise.all(Array.from(targets.values(), (target) => new Promise<string[][]>((resolve) => {
        execFile('docker', guestTmuxArgs(target, ['list-windows', '-t', hub, '-F', format]),
          { timeout: 15_000 }, (error, stdout) => resolve(error ? [] : stdout.trim().split('\n').filter(Boolean).map((line) => line.split('|'))));
      })));
      snapshot.rows = rows.flat();
    }).catch((error) => console.warn('[user-isolation-for-ext] window snapshot:', error)).finally(() => {
      snapshot.pending = false;
      snapshot.at = Date.now();
    });
  }
  return snapshot.rows;
}
