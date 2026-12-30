/**
 * user-isolation/admin-routes.ts — 沙箱运维面 (挂载于 /api/admin/sandboxes, adminAuth).
 */
import express from 'express';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { containerNameFilter, isDockerIsolation, USER_ISOLATION_DOCKER_IMAGE, SBX_IDLE_DESTROY_MS } from './config';
import * as registry from './registry';
import { rebuildNow, containerAlive, destroySandbox } from './docker-sandbox';
import { Projects } from '../../repositories/projects';

const router = express.Router();
const execFileAsync = promisify(execFile);
const extensionGuestLabel = 'mobius.sandbox.kind=extension-guest';

async function listExtensionSandboxes() {
  // 只列本实例前缀下的访客容器, 同机其他实例的容器不进本实例的运维面
  // Only guest containers under this instance's prefix; other instances on the host stay out of this admin face
  const { stdout } = await execFileAsync('docker', ['ps', '-a', '--no-trunc',
    '--filter', `label=${extensionGuestLabel}`, '--filter', `name=${containerNameFilter('ext-')}`, '--format',
    '{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Image}}\t{{.Label "mobius.sandbox.project"}}\t{{.Label "mobius.sandbox.guest"}}',
  ], { timeout: 5_000 });
  const projects = new Map<string, ReturnType<typeof Projects.findById>>();
  return stdout.split('\n').filter(Boolean).map((line) => {
    const [id, containerName, state, image, projectId, guestUuid] = line.split('\t');
    if (projectId && !projects.has(projectId)) projects.set(projectId, Projects.findById(projectId));
    const project = projects.get(projectId);
    return { id, containerName, state, image, projectId, guestUuid: guestUuid || null,
      extensionName: project?.extension_name || null, projectName: project?.name || null };
  });
}

router.get('/', async (req, res) => {
  if (!isDockerIsolation()) {
    res.json({ method: 'landlock', sandboxes: [], extensionSandboxes: [], selfCheck: null });
    return;
  }
  const { runSelfCheck, selfCheckResult } = require('./selfcheck');
  // ?refresh=1 强制重跑四步自检 (daemon/镜像/挂卷/端口)
  const selfCheck = String(req.query.refresh) === '1' ? await runSelfCheck(true) : (selfCheckResult() || await runSelfCheck());
  const sandboxes = registry.allEntries().map((e) => ({
    ...e,
    alive: containerAlive(e.user),
  }));
  // idleDestroyMs 下发给前端算"销毁倒计时" (心跳制: lastActiveAt + idleDestroyMs 被 reaper 回收)
  const extensionInventory = await listExtensionSandboxes()
    .then((extensionSandboxes) => ({ extensionSandboxes }))
    .catch((error) => {
      console.warn('[admin/sandboxes] Failed to list extension containers:', error.message);
      return { extensionSandboxes: [], extensionSandboxesError: '无法读取拓展访客容器，请检查 Docker 状态后刷新。' };
    });
  res.json({ method: 'docker', image: USER_ISOLATION_DOCKER_IMAGE, idleDestroyMs: SBX_IDLE_DESTROY_MS,
    sandboxes, ...extensionInventory, selfCheck });
});

router.post('/extension/:containerId/stop', async (req, res) => {
  if (!isDockerIsolation()) { res.status(400).json({ error: '当前不是 docker 隔离模式' }); return; }
  const { containerId } = req.params;
  if (!/^[a-f0-9]{64}$/.test(containerId)) { res.status(400).json({ error: '无效的容器 ID' }); return; }
  try {
    const { stdout } = await execFileAsync('docker', ['ps', '-a', '--no-trunc',
      '--filter', `label=${extensionGuestLabel}`, '--filter', `name=${containerNameFilter('ext-')}`,
      '--filter', `id=${containerId}`, '--format', '{{.ID}}',
    ], { timeout: 5_000 });
    if (!stdout.trim().split('\n').includes(containerId)) {
      res.status(404).json({ error: '拓展访客容器不存在，请刷新列表' });
      return;
    }
    await execFileAsync('docker', ['container', 'stop', '--time', '5', containerId], { timeout: 15_000 });
    res.json({ ok: true });
  } catch (error) {
    console.warn('[admin/sandboxes] Failed to stop extension container:', (error as Error).message);
    res.status(500).json({ error: '关闭拓展访客容器失败，请刷新后重试' });
  }
});

router.post('/:userId/rebuild', (req, res) => {
  if (!isDockerIsolation()) { res.status(400).json({ error: '当前不是 docker 隔离模式' }); return; }
  try {
    rebuildNow([req.params.userId]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

router.post('/:userId/stop', (req, res) => {
  if (!isDockerIsolation()) { res.status(400).json({ error: '当前不是 docker 隔离模式' }); return; }
  destroySandbox(String(req.params.userId));
  res.json({ ok: true });
});

export = router;
