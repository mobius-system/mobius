/*
 * guest-runtime.ts — per-guest runtime setup inside the shared guest container.
 *
 * One container per extension virtual user (virtual-user-<projectId>), started as a
 * root manager. Every guest gets its own Linux UID/GID inside that container and runs
 * as `docker exec -u <uid>:<gid>` with its own HOME / TMPDIR / tmux socket.
 * Guest directories live at guests/<guestUUID>/... owned by guestUID:hostGID (2770).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { ExtensionGuestRepo } from '../../repositories/extension-guest';
import {
  ensureGuestDirectories, guestPathsForSession,
} from '../extension-guest-config';
import { containerNameFilter, SBX_GATEWAY_IP, isDockerIsolation } from '../user-isolation/config';
import { nonAdminModelProvider } from '../non-admin-model-provider';
import { ensureGuestContainer, guestContainerNameFor } from './container';

const HOME = os.homedir();
const HOST_GID = process.getgid?.() ?? 1000;

export interface GuestExecTarget {
  umask: number;
  container: string;
  uid: number;
  gid: number;
  home: string;
  tmpDir: string;
  codexHome: string;
  tmuxSocket: string;
  guestUuid: string;
  projectId: string;
  virtualUserId?: string;
  sessionId?: string;
}

/* Run a docker CLI command synchronously with a timeout. */
function dockerSync(args: string[], timeoutMs = 60000) {
  return spawnSync('docker', args, { encoding: 'utf8', timeout: timeoutMs });
}

/* POSIX single-quote escape a shell argument. */
function shellQuote(value: unknown): string {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`;
}

/* Stable short Linux username for a guest UUID inside the container. */
function guestShortName(guestUuid: string): string {
  return `guest_${String(guestUuid).replace(/[^a-z0-9]/gi, '').slice(0, 12)}`;
}

/* Per-guest tmux socket name so guests never share a tmux server. */
function guestTmuxSocket(guestUuid: string): string {
  return `mobius-guest-${String(guestUuid).replace(/[^a-z0-9]/gi, '').slice(0, 12)}`;
}

/* Build a GuestExecTarget from resolved guest paths and identity fields. */
function targetFromPaths(args: {
  container: string; uid: number; gid: number; guestUuid: string; projectId: string; virtualUserId?: string;
  paths: { homeDir: string; tmpDir: string };
  sessionId?: string;
}): GuestExecTarget {
  return {
    umask: 0o007,
    container: args.container,
    uid: args.uid,
    gid: args.gid,
    home: args.paths.homeDir,
    tmpDir: args.paths.tmpDir,
    codexHome: path.join(args.paths.homeDir, '.codex'),
    tmuxSocket: guestTmuxSocket(args.guestUuid),
    guestUuid: args.guestUuid,
    projectId: args.projectId,
    virtualUserId: args.virtualUserId,
    sessionId: args.sessionId,
  };
}

/* Resolve the exec target (container/uid/home/socket) for a guest session id. */
export function guestTargetForSession(sessionId: string | null | undefined): GuestExecTarget | null {
  if (!sessionId || !isDockerIsolation()) return null;
  const ctx = guestPathsForSession(String(sessionId));
  if (!ctx) return null;
  const uid = Number(ctx.profile.container_uid || 0);
  if (!uid) return null;
  return targetFromPaths({
    container: guestContainerNameFor(String(ctx.project.extension_name)),
    uid,
    gid: uid,
    guestUuid: ctx.agent.guest_uuid,
    projectId: ctx.agent.project_id,
    virtualUserId: ctx.agent.virtual_user_id,
    paths: ctx.paths,
    sessionId: String(sessionId),
  });
}

/* List exec targets for all currently active guest agents. */
export function listActiveGuestTargets(): GuestExecTarget[] {
  const out: GuestExecTarget[] = [];
  for (const agent of ExtensionGuestRepo.listActiveAgents()) {
    const target = guestTargetForSession(agent.session_id);
    if (target) out.push(target);
  }
  return out;
}

/* Write Claude settings into the guest's own bind-mounted configuration directory. */
export function materializeGuestSettings(configRoot: string, sessionId: string, settingsPath: string): string {
  const dest = path.join(configRoot, sessionId, path.basename(settingsPath));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, fs.readFileSync(settingsPath, 'utf8').replace(/127\.0\.0\.1/g, SBX_GATEWAY_IP));
  return dest;
}

/*
 * Seed the guest HOME with CLI proxy files. Credential-bearing files are only copied when a
 * guest can actually launch on a host-local model.
 *
 * mobiusdefault.settings.json carries the host's upstream ANTHROPIC_AUTH_TOKEN and
 * ~/.codex/*.toml carry the host's codex channel keys. Under NON_ADMIN_USER_MODEL_PROVIDER=nutshellai
 * a guest can only ever run a managed NutshellAI model (verifiedNutshellAISubject rejects everyone
 * else), and managed launches carry their own per-session settings / config written by
 * prepareManagedModelLaunch, so the seeded copies are pure liability: a prompt-injected guest
 * agent could read its own HOME and exfiltrate the deployer's upstream key. Skip them there.
 * In share mode a guest may still run a host-local model whose settings come from these files,
 * so the copies stay.
 */
function seedGuestHome(homeDir: string): void {
  try {
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    // 读不到 provider 模式时按"仍会复制"处理, 免得一个非法 env 静默把代理配置也一起丢掉.
    // On an unreadable provider mode keep copying, so an invalid env cannot silently drop the proxy files too.
    let managedGuestsOnly = false;
    try { managedGuestsOnly = nonAdminModelProvider() === 'nutshellai'; } catch { /* 保持保守默认 */ }
    if (!managedGuestsOnly) {
      const srcSettings = path.join(HOME, '.claude', 'mobiusdefault.settings.json');
      const dstSettings = path.join(homeDir, '.claude', 'mobiusdefault.settings.json');
      if (fs.existsSync(srcSettings) && !fs.existsSync(dstSettings)) {
        const text = fs.readFileSync(srcSettings, 'utf-8').replace(/127\.0\.0\.1/g, SBX_GATEWAY_IP);
        fs.writeFileSync(dstSettings, text);
      }
      const codexHome = process.env.CODEX_HOME || path.join(HOME, '.codex');
      for (const name of fs.existsSync(codexHome) ? fs.readdirSync(codexHome).filter((n) => n.endsWith('.toml')) : []) {
        const dst = path.join(homeDir, '.codex', name);
        if (!fs.existsSync(dst)) fs.copyFileSync(path.join(codexHome, name), dst);
      }
    }
    for (const name of ['proxy_envs.conf', 'proxy_envs.bash', 'proxychains_config_for_llm_models.conf']) {
      const src = path.join(HOME, name);
      const dst = path.join(homeDir, name);
      if (fs.existsSync(src) && !fs.existsSync(dst)) fs.copyFileSync(src, dst);
    }
  } catch (e) {
    console.warn('[guest-runtime] seed guest home failed:', (e as Error).message);
  }
}

/* Ensure the guest's dedicated Linux user/group exists inside the container. */
function ensureGuestLinuxUser(target: GuestExecTarget, guestUuid: string): void {
  const name = guestShortName(guestUuid);
  const cmd = `id -u ${name} >/dev/null 2>&1 || { (getent group ${target.gid} >/dev/null 2>&1 || groupadd -g ${target.gid} ${name}) && useradd -M -u ${target.uid} -g ${target.gid} -d ${shellQuote(target.home)} -s /bin/bash ${name}; }`;
  const r = dockerSync(['exec', '-u', '0', target.container, 'bash', '-lc', cmd], 30000);
  if (r.status !== 0) {
    throw Object.assign(
      new Error(`guest 容器内创建 Linux 用户失败 (需要镜像包含 useradd/groupadd): ${(r.stderr || r.error?.message || '').trim().slice(0, 300)}`),
      { status: 503, code: 'GUEST_IMAGE_USERADD_MISSING' },
    );
  }
}

/* Chown the guest tree to guestUID:hostGID and apply 2770/660 permissions. */
function fixGuestPermissions(target: GuestExecTarget, guestRoot: string, guestsRoot: string): void {
  try { fs.chmodSync(guestsRoot, 0o711); } catch { /* best-effort */ }
  const chown = `chown -R ${target.uid}:${HOST_GID} ${shellQuote(guestRoot)} && find ${shellQuote(guestRoot)} -type d -exec chmod 2770 {} + && find ${shellQuote(guestRoot)} -type f -exec chmod 660 {} +`;
  const r = dockerSync(['exec', '-u', '0', target.container, 'bash', '-lc', chown], 30000);
  if (r.status !== 0) {
    throw new Error(`guest 目录权限修正失败: ${(r.stderr || r.error?.message || '').trim().slice(0, 300)}`);
  }
}

/* Hand freshly written backend-owned guest paths to the guest's own uid (root inside the container). */
export function adoptGuestPaths(projectId: string, uid: number, targets: string[]): boolean {
  if (!uid || !targets.length) return false;
  const listed = dockerSync([
    'ps', '--filter', 'label=mobius.sandbox.kind=extension-guest',
    '--filter', `label=mobius.sandbox.project=${projectId}`, '--filter', `name=${containerNameFilter('ext-')}`, '--format', '{{.Names}}',
  ], 15000);
  if (listed.status !== 0) return false;
  const container = String(listed.stdout || '').trim().split('\n').map((line) => line.trim()).filter(Boolean)[0];
  if (!container) return false;
  // 与 fixGuestPermissions 同一套口径: 属主给访客 uid, 组留给后端用户, 其他访客一律无权限
  // Same shape as fixGuestPermissions: owner = guest uid, group = backend user, no access for other guests
  const quoted = targets.map(shellQuote).join(' ');
  const cmd = `chown -R ${uid}:${HOST_GID} ${quoted} && find ${quoted} -type d -exec chmod 2770 {} + && find ${quoted} -type f -exec chmod 660 {} +`;
  return dockerSync(['exec', '-u', '0', container, 'bash', '-lc', cmd], 30000).status === 0;
}

/* Start the per-guest tmux server and agent hub sessions under its UID. */
function ensureGuestTmux(target: GuestExecTarget): void {
  const envArgs = ['-u', `${target.uid}:${target.gid}`,
    '-e', `HOME=${target.home}`, '-e', `TMPDIR=${target.tmpDir}`,
    '-e', `CODEX_HOME=${target.codexHome}`,
    '-e', `MOBIUS_GUEST_UUID=${target.guestUuid}`, '-e', `MOBIUS_GUEST_UID=${target.uid}`,
  ];
  const start = dockerSync(['exec', ...envArgs, target.container, 'tmux', '-L', target.tmuxSocket,
    'start-server', ';', 'set-option', '-g', 'exit-empty', 'off', ';',
    'set-option', '-g', 'history-limit', '100000', ';',
    'set-option', '-g', 'default-terminal', 'tmux-256color'], 30000);
  if (start.status !== 0) {
    console.warn(`[guest-runtime] tmux start-server failed for ${target.guestUuid}: ${(start.stderr || '').trim()}`);
  }
  for (const hub of ['imac_claude_code_agent_hub', 'imac_codex_agent_hub']) {
    dockerSync(['exec', ...envArgs, target.container, 'tmux', '-L', target.tmuxSocket,
      'new-session', '-d', '-s', hub, '-n', '_root'], 15000);
  }
}

/* Prepare container/linux-user/dirs/tmux for a guest session and return its exec target. */
export function ensureGuestRuntimeForSession(sessionId: string): GuestExecTarget {
  if (!isDockerIsolation()) {
    throw Object.assign(new Error('guest agent 仅支持 docker 隔离模式'), { status: 503, code: 'DOCKER_MODE_REQUIRED' });
  }
  const ctx = guestPathsForSession(sessionId);
  if (!ctx) throw new Error('guest session not found');
  const { agent, paths } = ctx;
  ensureGuestDirectories(paths);
  const uid = ExtensionGuestRepo.allocateUid(agent.project_id, agent.guest_uuid);
  // ✨ 核心：确保扩展访客共享容器存在并运行（同一拓展所有访客共用，容器内按 Linux UID/GID 隔离）
  // ✨ Core: ensure the extension guest shared container is running; guests are isolated by Linux UID/GID inside
  const extensionName = String(ctx.project.extension_name);
  ensureGuestContainer(agent.virtual_user_id, agent.project_id, paths, extensionName);
  const container = guestContainerNameFor(extensionName);
  const target = targetFromPaths({
    container, uid, gid: uid, guestUuid: agent.guest_uuid, projectId: agent.project_id,
    virtualUserId: agent.virtual_user_id, paths, sessionId: String(sessionId),
  });
  ensureGuestLinuxUser(target, agent.guest_uuid);
  seedGuestHome(paths.homeDir);
  fixGuestPermissions(target, paths.guestRoot, paths.guestsRoot);
  ensureGuestTmux(target);
  return target;
}

/* Prepare an extension guest target without involving the ordinary sandbox lifecycle. */
export function prepareGuestSpawn(sessionId: string): GuestExecTarget | null {
  return ExtensionGuestRepo.findAgentBySessionId(sessionId) ? ensureGuestRuntimeForSession(sessionId) : null;
}

/* Grant the backend group read access to a transcript already created by Claude. */
export function makeGuestTranscriptReadable(sessionId: string, transcript: string): boolean {
  const target = guestTargetForSession(sessionId);
  if (!target || !path.resolve(transcript).startsWith(path.join(target.home, '.claude', 'projects') + path.sep)) return false;
  const result = dockerSync(['exec', '-u', `${target.uid}:${target.gid}`, target.container,
    'chmod', 'g+r', '--', transcript], 5000);
  return result.status === 0;
}

export { targetFromPaths, guestTmuxSocket, HOST_GID };
