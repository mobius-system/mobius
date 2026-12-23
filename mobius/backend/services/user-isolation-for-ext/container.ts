import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { APP_DIR } from '../../config';
import { ExtensionGuestRepo } from '../../repositories/extension-guest';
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

/* Resolve the expected bind mounts without letting public storage alias a private tree. */
function mountsFor(paths: GuestPathSet) {
  const root = fs.realpathSync(paths.guestsRoot);
  const publicDir = fs.realpathSync(paths.publicDir);
  const publicTop = path.relative(root, publicDir).split(path.sep)[0];
  if (!publicDir.startsWith(root + path.sep) || !publicTop || publicTop === '_system' || /^[\da-f-]{36}$/i.test(publicTop)) {
    throw new Error('访客公共目录不能与访客私有目录重叠');
  }
  const mounts: Array<[string, 'rw' | 'ro']> = [[root, 'rw'], [publicDir, 'ro']];
  for (const optional of [path.join(APP_DIR, 'mobius/deepseek-harness-runtime'), path.join(APP_DIR, 'mobius/scripts/cli')]) {
    if (fs.existsSync(optional)) mounts.push([fs.realpathSync(optional), 'ro']);
  }
  return mounts;
}

/* Start or adopt a project-scoped container without registering it as a normal user sandbox. */
export function ensureGuestContainer(userId: string, projectId: string, paths: GuestPathSet): string {
  assertGuestContainerAvailable();
  const name = containerNameFor(userId);
  const mounts = mountsFor(paths);
  let current = inspect(name);
  if (current) {
    const labels = current.Config?.Labels;
    if (labels?.['mobius.sandbox.kind'] !== 'extension-guest' || labels['mobius.sandbox.project'] !== projectId || labels['mobius.sandbox.user'] !== userId) {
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
      '--label', `mobius.sandbox.user=${userId}`, '-u', '0:0', '-e', `HOME=${paths.virtualUserHome}`,
      '-e', 'IS_SANDBOX=1', '-w', paths.virtualUserHome];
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

/* Reclaim only labelled guest containers after a full idle grace period. */
export function reapIdleGuestContainers(now = Date.now()): void {
  const result = docker(['ps', '-a', '--no-trunc', '--filter', `label=${kind}`, '--format', '{{.ID}}\t{{.Label "mobius.sandbox.project"}}']);
  if (result.status !== 0) return;
  const activeProjects = new Set(ExtensionGuestRepo.listActiveAgents().map((agent) => agent.project_id));
  const present = new Set<string>();
  for (const row of result.stdout.trim().split('\n')) {
    const [id, project] = row.split('\t');
    if (!id || !project) continue;
    present.add(id);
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
