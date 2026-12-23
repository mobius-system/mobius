import { AGENT_TMUX_SOCKET } from '../config';
import { isDockerIsolation } from './user-isolation/config';
import type { GuestExecTarget } from './user-isolation-for-ext/guest-runtime';

export type TmuxContainer = string | GuestExecTarget;

const ordinary = () => require('./user-isolation/exec-router') as typeof import('./user-isolation/exec-router');
const guests = () => require('./user-isolation-for-ext/tmux') as typeof import('./user-isolation-for-ext/tmux');

/* Resolve the container for operations that do not carry a tmux window argument. */
export function tmuxContainerForWindow(sessionId: string): TmuxContainer | undefined {
  if (!isDockerIsolation()) return undefined;
  return guests().guestWindowTarget(['-t', sessionId]) ?? ordinary().containerForWindow(sessionId) ?? undefined;
}

/* Probe only the owning container when known; otherwise recover ordinary window ownership. */
export function sandboxWindowExists(name: string, hub: string): boolean {
  if (!isDockerIsolation()) return false;
  return guests().guestWindowExists(name, hub) ?? ordinary().containerWindowExists(name, hub)
    ?? ordinary().listWindowsRowsFromSandboxes(hub).some(([window]) => window === name);
}

/* Combine the asynchronous status snapshots of both types of sandbox. */
export function sandboxWindowStatusRows(hub: string): string[][] {
  if (!isDockerIsolation()) return [];
  return [...ordinary().listWindowsRowsForStatus(hub), ...guests().guestWindowRowsForStatus(hub)];
}

/* Resolve the command, giving an explicit execution target precedence over lookup. */
export function resolveTmuxCommand(args: string[], container?: TmuxContainer) {
  const target = container || (isDockerIsolation() ? guests().guestWindowTarget(args) : null);
  if (target && typeof target !== 'string') {
    if (!isDockerIsolation()) throw new Error('Guest tmux requires Docker isolation');
    return guests().guestTmuxCommand(target, args);
  }

  const tmuxArgs = ['-L', AGENT_TMUX_SOCKET, ...args];
  const sandbox = target || (isDockerIsolation() ? ordinary().resolveWindowContainer(args) : null);
  return sandbox
    ? { executable: 'docker', args: ['exec', '-i', sandbox, 'tmux', ...tmuxArgs], tmuxArgs }
    : { executable: 'tmux', args: tmuxArgs, tmuxArgs };
}
