import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { db } from '../../db';
import { isWithin } from './file-access';
import { guestPathsForSession, getGuestConfig, resolveGuestUserPaths } from './extension-guest-config';
import { extensionUsesGuestStorage } from './extension-manifest';
import { EXTENSION_DATA_ROOT } from '../config';

interface SessionWorkspaceRow {
  project_id: string | null;
  issue_id: string | null;
  scope_type: string | null;
  research_id: string | null;
  project_name: string | null;
  bind_path: string | null;
  project_kind: string | null;
  extension_name: string | null;
  use_worktree: number | null;
  worktree_branch: string | null;
  research_title: string | null;
}

function gitTopLevel(abs: string): string | null {
  const r = spawnSync('git', ['-C', abs, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const top = (r.stdout || '').trim();
  return top ? path.resolve(top) : null;
}

function isGitRepoRoot(abs: string): boolean {
  return gitTopLevel(abs) === path.resolve(abs);
}

// 解析某 session 下的 CC_WORK_DIR. 调用方必须先完成 Session 权限判断。
//   规则: 基于 session 所属 project 的 bind_path.
//   - session 必须绑定 project
//   - project 必须有 bind_path, 且真实存在且为目录
//   - 若所属 Issue 启用 git worktree 且 bind_path 是 Git 仓库根:
//     workDir = bind_path/<分支>, 平台只创建该空目录占位 (mkdir -p);
//     真正的 `git worktree add` 由 agent 执行 (见 session-context.js 注入的提示).
//   - 若 Issue 勾了 git worktree 但 bind_path 不是 Git 仓库根: 忽略该选项,
//     降级为普通工作目录 bind_path.
//   任一前置条件不满足 → 返回 { error }, 由调用方拒绝执行并提示用户去补齐.
// 返回 { workDir, projectRoot, worktree, branch, projectName } 或 { error }.
//   projectRoot — bind_path 仓库根 (running.flag 锚定在此, 不随 worktree 漂移)
function resolveSessionWorkspace(user: any, sessionId: string): any {
  // guest agent 会话的 cwd 固定在访客自己的 mount_dir, 不暴露项目 bind_path
  // Guest agent sessions use the guest mount_dir as cwd and never expose project bind_path
  try {
    const guest = guestPathsForSession(String(sessionId));
    if (guest) {
      fs.mkdirSync(guest.paths.mountDir, { recursive: true });
      return {
        workDir: guest.paths.mountDir,
        // flag 根放在 guest 自己的 storageDir(已 chown 给 guestUID:hostGid 2770), 不污染 mount_dir
        // Flag root lives in the guest storageDir (owned by guestUID:hostGid 2770), not mount_dir
        projectRoot: guest.paths.storageDir,
        worktree: false,
        branch: null,
        projectName: guest.project?.name || '',
      };
    }
  } catch (error) {
    return { error: `访客工作目录不可用：${(error as Error).message}` };
  }
  const session = db.prepare(`
    SELECT s.project_id, s.issue_id, s.scope_type, s.research_id, s.user_id,
           p.name as project_name, p.bind_path as bind_path,
           p.kind as project_kind, p.extension_name as extension_name,
           i.use_worktree as use_worktree, i.worktree_branch as worktree_branch,
           r.title as research_title
    FROM sessions_v2 s
    LEFT JOIN projects p ON s.project_id = p.id
    LEFT JOIN issues i ON s.issue_id = i.id
    LEFT JOIN researches r ON s.research_id = r.id
    WHERE s.session_id = ?
  `).get(sessionId) as SessionWorkspaceRow | undefined;

  if (!session || !session.project_id) {
    return { error: 'Session 未关联到项目, 无法确定工作目录' };
  }
  // 隔离的普通用户运行拓展项目会话时，项目 bind_path 通常不在其沙箱挂载内；
  // 使用该用户在本拓展下的私有数据目录作为 cwd (docker-sandbox 会挂载同一目录)。
  // For isolated non-admin users, extension sessions run inside their per-user extension data
  // directory (the same path is bind-mounted by docker-sandbox).
  const extSessionUserId = user?.id || (session as any).user_id || null;
  if (session.project_kind === 'extension' && session.extension_name && extSessionUserId) {
    try {
      const { isolationActiveFor } = require('./user-isolation');
      if (isolationActiveFor(extSessionUserId)) {
        if (extensionUsesGuestStorage(session.extension_name)) {
          // 启用 guests 存储布局的拓展: cwd 用 guest.mount_dir, flag 根用 guest_storage_dir
          // Guest-storage extensions use guest.mount_dir as cwd and guest_storage_dir as flag root
          const config = getGuestConfig({ extension_name: session.extension_name });
          const guestUserPaths = resolveGuestUserPaths(session.extension_name, extSessionUserId, config);
          fs.mkdirSync(guestUserPaths.mountDir, { recursive: true });
          fs.mkdirSync(guestUserPaths.storageDir, { recursive: true });
          return {
            workDir: guestUserPaths.mountDir,
            projectRoot: guestUserPaths.storageDir,
            worktree: false,
            branch: null,
            projectName: session.project_name || '',
          };
        }
        const userExtRoot = path.join(String(EXTENSION_DATA_ROOT), String(session.extension_name), 'users', String(extSessionUserId));
        const workDir = path.join(userExtRoot, 'work');
        fs.mkdirSync(workDir, { recursive: true });
        return {
          workDir,
          projectRoot: userExtRoot,
          worktree: false,
          branch: null,
          projectName: session.project_name || '',
        };
      }
    } catch (e) {
      return { error: `拓展工作目录不可用：${(e as Error).message}` };
    }
  }
  const bindPath = (session.bind_path || '').trim();
  if (!bindPath) {
    return { error: `项目「${session.project_name || session.project_id}」尚未配置绑定路径, 请到项目设置补全 bind_path 后再发起对话` };
  }
  const abs = path.resolve(bindPath);
  if (!fs.existsSync(abs)) {
    return { error: `项目绑定路径不存在: ${abs}`, projectRoot: abs };
  }
  try {
    if (!fs.statSync(abs).isDirectory()) {
      return { error: `项目绑定路径不是目录: ${abs}` };
    }
  } catch (e) {
    return { error: `项目绑定路径不可访问: ${abs}` };
  }

  if (session.scope_type === 'research') {
    return {
      workDir: abs,
      projectRoot: abs,
      worktree: false,
      branch: null,
      projectName: session.project_name || '',
      researchId: session.research_id || null,
      researchTitle: session.research_title || '',
    };
  }

  const useWorktree = !!session.use_worktree;
  if (useWorktree) {
    const resolvedGitRoot = gitTopLevel(abs);
    if (resolvedGitRoot !== abs) {
      const branch = ((session.worktree_branch || '').trim() || session.issue_id) as string;
      return {
        workDir: abs,
        projectRoot: abs,
        worktree: false,
        branch: null,
        projectName: session.project_name || '',
        worktreeIgnored: true,
        requestedBranch: branch,
        worktreeIgnoreReason: `Issue 启用了 git worktree，但项目绑定路径不是 Git 仓库根，已忽略 git worktree 选项并改用普通工作目录: ${abs}`,
      };
    }

    const branch = ((session.worktree_branch || '').trim() || session.issue_id) as string;
    const wtPath = path.join(abs, branch);
    if (!isWithin(abs, wtPath)) {
      return { error: `worktree 分支名非法 (路径越界): ${branch}` };
    }
    // 平台只创建空占位目录; agent 第一步会清理并 git worktree add.
    try {
      fs.mkdirSync(wtPath, { recursive: true });
    } catch (e) {
      return { error: `创建 worktree 占位目录失败: ${wtPath} (${e.message})` };
    }
    return {
      workDir: wtPath,
      projectRoot: abs,
      worktree: true,
      branch,
      projectName: session.project_name || '',
    };
  }

  return {
    workDir: abs,
    projectRoot: abs,
    worktree: false,
    branch: null,
    projectName: session.project_name || '',
  };
}

export { resolveSessionWorkspace, gitTopLevel, isGitRepoRoot };
