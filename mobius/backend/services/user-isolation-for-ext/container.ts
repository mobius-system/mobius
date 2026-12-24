import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { ExtensionGuestRepo } from '../../repositories/extension-guest';
import { db } from '../../../db';
import type { GuestPathSet } from '../extension-guest-config';
import {
  containerNameFor, dockerSandboxAvailable, isDockerIsolation, sandboxImageRef,
  SBX_CPUS, SBX_IDLE_DESTROY_MS, SBX_MEMORY, SBX_PIDS_LIMIT,
} from '../user-isolation/config';
import { sandboxEndpoint, startWithSandboxAddress, withSandboxAddress } from '../user-isolation/network';

const kind = 'mobius.sandbox.kind=extension-guest';
const lastActive = new Map<string, number>();
let capabilityImage = '';
let reaper: NodeJS.Timeout | undefined;

function docker(args: string[], timeout = 15_000) {
  return spawnSync('docker', args, { encoding: 'utf8', timeout });
}

/* Check only the capabilities required to run extension guests. */
export function assertGuestContainerAvailable(): void {
  if (!isDockerIsolation() || !dockerSandboxAvailable()) {
    throw Object.assign(new Error('访客 Agent 需要可用的 Docker 沙箱'), { status: 503, code: 'DOCKER_MODE_REQUIRED' });
  }
  const image = sandboxImageRef();
  if (capabilityImage === image) return;
  const probe = docker(['run', '--rm', '--network', 'none', '--user', '0:0', '--entrypoint', 'sh', image, '-c',
    'command -v useradd && command -v groupadd && command -v tmux'], 20_000);
  if (probe.status !== 0) {
    throw Object.assign(new Error('无法验证访客沙箱镜像的 useradd、groupadd 和 tmux 能力'), { status: 503, code: 'GUEST_IMAGE_UNAVAILABLE' });
  }
  capabilityImage = image;
}

function inspect(name: string) {
  const result = docker(['container', 'inspect', name, '--format', '{{json .}}']);
  if (result.status === 0) return JSON.parse(result.stdout);
  if (/no such (container|object)/i.test(result.stderr || '')) return null;
  throw new Error(`无法检查访客沙箱: ${result.stderr || result.error?.message}`);
}

/* Container name unique to one guest inside an extension virtual user. */
export function guestContainerNameFor(userId: string, guestUuid: string): string {
  return containerNameFor(`${userId}-guest-${guestUuid}`);
}

/* Resolve the expected bind mounts to this guest's own mount_dir, guest_storage_dir and public storage. */
function mountsFor(paths: GuestPathSet) {
  const mountDir = fs.realpathSync(paths.mountDir);
  const storageDir = fs.realpathSync(paths.storageDir);
  const publicDir = fs.realpathSync(paths.publicDir);
  for (const privateDir of [mountDir, storageDir]) {
    if (publicDir === privateDir || publicDir.startsWith(privateDir + path.sep) ||
        privateDir === publicDir || privateDir.startsWith(publicDir + path.sep)) {
      throw new Error('访客公共目录不能与访客私有目录重叠');
    }
  }
  return [[mountDir, 'rw'], [storageDir, 'rw'], [publicDir, 'ro']] as Array<[string, 'rw' | 'ro']>;
}

/* Start or adopt a guest-scoped container without registering it as a normal user sandbox. */
export function ensureGuestContainer(userId: string, projectId: string, paths: GuestPathSet, guestUuid: string): string {
  assertGuestContainerAvailable();
  const name = guestContainerNameFor(userId, guestUuid);
  const mounts = mountsFor(paths);
  let current = inspect(name);
  if (current) {
    const labels = current.Config?.Labels;
    if (labels?.['mobius.sandbox.kind'] !== 'extension-guest' || labels['mobius.sandbox.project'] !== projectId
        || labels['mobius.sandbox.user'] !== userId || labels['mobius.sandbox.guest'] !== guestUuid) {
      throw new Error('访客沙箱容器标签不匹配');
    }
    const actual = new Set((current.Mounts || []).map((mount: any) => `${mount.Source}:${mount.Destination}:${mount.RW ? 'rw' : 'ro'}`));
    if (actual.size !== mounts.length || mounts.some(([source, mode]) => !actual.has(`${source}:${source}:${mode}`))) {
      const removed = docker(['rm', '-f', current.Id]);
      if (removed.status !== 0) throw new Error(`无法重建访客沙箱: ${removed.stderr}`);
      current = null;
    }
  }
  if (!current) {
    const args = ['--name', name, '--memory', SBX_MEMORY, '--cpus', SBX_CPUS, '--pids-limit', String(SBX_PIDS_LIMIT),
      '--init', '--stop-timeout', '30', '--label', kind, '--label', `mobius.sandbox.project=${projectId}`,
      '--label', `mobius.sandbox.user=${userId}`, '--label', `mobius.sandbox.guest=${guestUuid}`,
      '-u', '0:0', '-e', `HOME=${paths.homeDir}`, '-e', 'IS_SANDBOX=1', '-w', paths.homeDir];
    for (const [source, mode] of mounts) args.push('-v', `${source}:${source}:${mode}`);
    // ✨ Guest 容器由独立生命周期创建，不写入普通沙箱登记表
    // ✨ Provision guest containers without writing to the ordinary sandbox registry
    const created = withSandboxAddress(docker, (network) => docker(['create', '--network', network, ...args, sandboxImageRef(), 'sleep', 'infinity'], 120_000));
    if (created.status !== 0) throw new Error(`无法创建访客沙箱: ${created.stderr || created.error?.message}`);
    current = inspect(name);
  }
  if (!current) throw new Error('未找到访客沙箱');
  if (!current.State?.Running) {
    const started = startWithSandboxAddress(docker, current.Id, current.NetworkSettings?.Networks);
    if (started.status !== 0) throw new Error(`无法启动访客沙箱: ${started.stderr || started.error?.message}`);
    current = inspect(name);
  }
  if (!current?.State?.Running || !sandboxEndpoint(current.NetworkSettings?.Networks)) throw new Error('访客沙箱未取得网络地址');
  lastActive.set(current.Id, Date.now());
  return name;
}

/* Reclaim labelled guest containers after a full idle grace period. */
export function reapIdleGuestContainers(now = Date.now()): void {
  const result = docker(['ps', '-a', '--no-trunc', '--filter', `label=${kind}`,
    '--format', '{{.ID}}\t{{.Label "mobius.sandbox.project"}}\t{{.Label "mobius.sandbox.guest"}}']);
  if (result.status !== 0) return;
  const activeProjects = new Set(ExtensionGuestRepo.listActiveAgents().map((agent) => agent.project_id));
  const present = new Set<string>();
  for (const row of result.stdout.trim().split('\n')) {
    const [id, project, guest] = row.split('\t');
    if (!id || !project) continue;
    present.add(id);
    // Legacy shared-container layout (no per-guest label) does not isolate guests:
    // retire it as soon as it is not hosting an active legacy session.
    if (!guest) {
      const userResult = docker(['inspect', id, '--format', '{{.Config.Labels "mobius.sandbox.user"}}']);
      const userLabel = userResult.status === 0 ? userResult.stdout.trim() : '';
      let active = false;
      if (userLabel) {
        try {
          active = !!db.prepare("SELECT 1 FROM sessions_v2 WHERE user_id = ? AND agent_status IN ('running','waiting') LIMIT 1").get(userLabel);
        } catch { active = false; }
      }
      if (!active && docker(['rm', '-f', id]).status === 0) lastActive.delete(id);
      continue;
    }
    if (activeProjects.has(project) || !lastActive.has(id)) lastActive.set(id, now);
    else if (now - lastActive.get(id)! >= SBX_IDLE_DESTROY_MS && docker(['rm', '-f', id]).status === 0) lastActive.delete(id);
  }
  for (const id of lastActive.keys()) if (!present.has(id)) lastActive.delete(id);
}

export function startGuestContainerReaper(): void {
  if (!isDockerIsolation() || reaper) return;
  reaper = setInterval(() => {
    try { reapIdleGuestContainers(); } catch (error) { console.warn('[user-isolation-for-ext] reaper:', error); }
  }, 60_000).unref();
}
