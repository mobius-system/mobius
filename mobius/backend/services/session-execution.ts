import path from 'node:path';
import { ExtensionGuestRepo } from '../repositories/extension-guest';
import { assertUserIsolationAvailable } from './user-isolation';
import { assertGuestContainerAvailable } from './user-isolation-for-ext/container';
import { sandboxCommand } from './agent-sandbox';
import { guestPathsForSession } from './extension-guest-config';
import { ensureTempRoot } from './file-access';
import { claudeHomeFor, materializeSettingsForSbx, prepareSpawn } from './user-isolation/exec-router';
import { isolationActiveFor } from './user-isolation/docker-sandbox';
import { materializeGuestSettings, prepareGuestSpawn } from './user-isolation-for-ext/guest-runtime';
export { makeGuestTranscriptReadable as recoverSessionTranscriptAccess } from './user-isolation-for-ext/guest-runtime';

/* Check availability for the session's actual isolation provider. */
export function assertSessionExecutionAvailable(user: any, sessionId: string): void {
  if (ExtensionGuestRepo.findAgentBySessionId(sessionId)) assertGuestContainerAvailable();
  else assertUserIsolationAvailable(user);
}

/* Return the effective settings path for this session's execution environment. */
export function sessionSettingsPath(userId: string | null | undefined, sessionId: string, settingsPath: string | null) {
  if (!settingsPath) return null;
  const guest = guestPathsForSession(sessionId);
  if (guest) return materializeGuestSettings(guest.paths.sessionConfigRoot, sessionId, settingsPath);
  return materializeSettingsForSbx(userId, sessionId, settingsPath) ?? settingsPath;
}

/* Resolve the shell environment shared by the session CLI and the launch command. */
export function sessionShellEnvironment(userId: string | null | undefined, sessionId: string) {
  const guest = guestPathsForSession(sessionId);
  return guest
    ? { isolated: true, tmpDir: guest.paths.tmpDir }
    : { isolated: isolationActiveFor(userId), tmpDir: ensureTempRoot(userId) };
}

/* Resolve the home used by the Claude transcript, including before guest startup. */
export function sessionClaudeHome(userId?: string | null, sessionId?: string | null) {
  return (sessionId && guestPathsForSession(sessionId)?.paths.homeDir) || claudeHomeFor(userId);
}

/* Return the writable trust config, or leave trust handling to the ready poll. */
export function sessionClaudeTrustConfig(defaultPath: string, userId?: string | null, sessionId?: string | null) {
  if (sessionId && guestPathsForSession(sessionId)) return null;
  return userId ? path.join(claudeHomeFor(userId), '.claude.json') : defaultPath;
}

/* Prepare the window target and wrap the command with its execution policy. */
export function prepareSessionWindow(userId: string | null | undefined, sessionId: string, policy: string | null, command: string) {
  const guest = prepareGuestSpawn(sessionId);
  return {
    container: guest ?? prepareSpawn(userId, sessionId),
    launchCmd: sandboxCommand(policy, command, guest?.umask),
  };
}
