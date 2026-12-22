import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import bcrypt from 'bcryptjs';
import { adminAuth, auth } from '../middleware/auth';
import { Users, assertWorkDirAssignable, previewDefaultWorkDir, workDirRoleProblem } from '../repositories/users';
import { Sessions } from '../repositories/sessions';
import { Messages } from '../repositories/messages';
// @ts-ignore — bridge instance 仍是 .js
import { bridge } from '../bridge/instance';
import { db } from '../../db';
// @ts-ignore — agents 仍是 .js
import agents from '../agents';
import { workDirFor, ENABLE_PASSWORD_LOGIN } from '../config';
// @ts-ignore — service 仍是 .js
import adminSettings from '../services/admin-settings';
// @ts-ignore — service 仍是 .js
import * as modelAccess from '../services/model-access';
import * as bestApiIntegration from '../services/bestapi-integration';
// @ts-ignore — service 仍是 .js
import modelRegistry from '../services/model-registry';
// @ts-ignore — service 仍是 .js
import modelPromptLimits from '../services/model-prompt-limits';
// @ts-ignore — service 仍是 .js
import * as skillMemoryMigration from '../services/skill-memory-migration';
import { Projects } from '../repositories/projects';
import { AdminAuditLog } from '../repositories/admin-audit-log';
// @ts-ignore — service 仍是 .js
import { useProxyForSession } from '../services/session-proxy-state';
// @ts-ignore — service 仍是 .js
import {
  DEFAULT_WINDOW_HOURS,
  countsBySessionSince,
  normalizeHours,
  statsSince,
  statsSinceMinutes,
} from '../services/agent-prompt-events';
import { runningFlagPathOf, failedFlagPathOf, readFailedFlag } from '../utils/session-flags';
import { isolationAllowsNormalUsers } from '../services/user-isolation';
import { isReservedAccount } from '../services/reserved-accounts';
import { canCreateLocalAccount } from '../auth';
import { UserBans } from '../repositories/user-bans';
import { approveCloudUserAccess, cloudSubjectPattern, cloudWhitelistEnabled, pendingCloudUserAccess } from '../repositories/cloud-user-access';

const router = express.Router();

// 新权限模型不再提供群组管理入口。数据库中的历史群组数据暂不删除，避免存量迁移破坏。
router.use('/user-groups', adminAuth, (_req: express.Request, res: express.Response) => {
  res.status(410).json({ error: '群组权限模型已移除' });
});

const BACKENDS = [
  { key: 'codex', backendName: 'tmux-codex', label: 'Codex' },
  { key: 'claude_code', backendName: 'tmux-claude-code', label: 'Claude Code' },
  { key: 'deepseek_harness', backendName: 'deepseek-harness', label: 'DeepSeek Harness' },
];

const BACKEND_ALIASES = new Map<string, typeof BACKENDS[number]>([
  ['codex', BACKENDS[0]],
  ['tmux-codex', BACKENDS[0]],
  ['claude', BACKENDS[1]],
  ['claude-code', BACKENDS[1]],
  ['claude_code', BACKENDS[1]],
  ['tmux-claude-code', BACKENDS[1]],
  ['deepseek-harness', BACKENDS[2]],
  ['deepseek_harness', BACKENDS[2]],
  ['harness', BACKENDS[2]],
]);

interface RepoError extends Error {
  status: number;
}

function errorWithStatus(message: string, status: number = 400): RepoError {
  const e = new Error(message) as RepoError;
  e.status = status;
  return e;
}

function activeSessionUsageForModel(sessionModel: string) {
  const model = String(sessionModel || '').trim();
  if (!model) return { count: 0, examples: [] as any[] };
  const count = (db.prepare(`
    SELECT COUNT(*) AS n
    FROM sessions_v2
    WHERE model = ?
      AND status = 'active'
  `).get(model) as { n?: number } | undefined)?.n || 0;
  const examples = db.prepare(`
    SELECT session_id, name, user_id, project_id, issue_id, last_active
    FROM sessions_v2
    WHERE model = ?
      AND status = 'active'
    ORDER BY last_active DESC
    LIMIT 8
  `).all(model) as any[];
  return { count, examples };
}

// 注: 删除模型不再因"有 active session 使用"而阻断 (需求: 允许删除即使有 session 使用).
// activeSessionUsageForModel 仍用于在删除响应里附 affected_session_count, 供前端做提示.


// 校验的是 username (登录名 / 工作目录名 / URL 段), 不是 uuid 主键; 规则与历史 id 完全一致, 保证路径不变.
// Validates the username (login name / work dir / URL segment), not the uuid primary key; the rule is
// identical to the historical id so on-disk paths stay the same.
function normalizeEmployeeId(value: unknown): string {
  const id = String(value || '').trim();
  if (!id) throw errorWithStatus('员工 ID 不能为空');
  if (id.length > 64) throw errorWithStatus('员工 ID 最多 64 个字符');
  if (id === '.' || id === '..') throw errorWithStatus('员工 ID 不能是 . 或 ..');
  if (!/^[A-Za-z0-9._@-]+$/.test(id)) {
    throw errorWithStatus('员工 ID 只能包含字母、数字、点、下划线、横线和 @');
  }
  return id;
}

function normalizeEmployeeRole(value: unknown): 'admin' | 'user' {
  if (value === 'admin') return value;
  return 'user';
}

function normalizeDisplayName(value: unknown, id: string): string {
  const name = String(value || '').trim() || id;
  if (name.length > 80) throw errorWithStatus('显示名称最多 80 个字符');
  return name;
}

function normalizeEmployeeWorkDir(value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  const raw = String(value).trim();
  if (!raw) return '';
  if (raw.length > 500) throw errorWithStatus('工作目录最多 500 个字符');
  if (raw.includes('\0')) throw errorWithStatus('工作目录不能包含非法字符');
  if (!path.isAbsolute(raw)) throw errorWithStatus('工作目录必须是绝对路径');
  return path.resolve(raw);
}

interface EmployeeInput {
  id?: unknown;
  username?: unknown;
  password?: unknown;
  work_dir?: unknown;
  workDir?: unknown;
  group_id?: unknown;
  groupId?: unknown;
  group_name?: unknown;
  groupName?: unknown;
  group?: unknown;
  create_group_if_missing?: unknown;
  createIfMissing?: unknown;
  display_name?: unknown;
  name?: unknown;
  role?: unknown;
}

function normalizeEmployeePayload(input: EmployeeInput | null | undefined): any {
  const src = input || {};
  const id = normalizeEmployeeId(src.id ?? src.username);
  const password = String(src.password || '');
  // 开启密码登录(ENABLE_PASSWORD_LOGIN=true)时密码必填且至少 6 位;
  // 关闭密码登录(免密登录)时密码可选——不填则生成无密码账号, 但若填写仍要求≥6位以防弱密码.
  if (ENABLE_PASSWORD_LOGIN && password.length < 6) throw errorWithStatus('密码至少 6 位');
  if (!ENABLE_PASSWORD_LOGIN && password.length > 0 && password.length < 6) throw errorWithStatus('密码至少 6 位');
  const explicitWorkDir = normalizeEmployeeWorkDir(src.work_dir ?? src.workDir);
  const group = Users.resolveGroup({
    group_id: src.group_id ?? src.groupId,
    group_name: src.group_name ?? src.groupName ?? src.group,
    create_if_missing: (src.create_group_if_missing ?? src.createIfMissing ?? true) as boolean,
  });
  return {
    username: id,
    display_name: normalizeDisplayName(src.display_name ?? src.name, id),
    password,
    role: normalizeEmployeeRole(src.role),
    work_dir: explicitWorkDir || workDirFor(id),
    work_dir_explicit: !!explicitWorkDir,
    group_id: group.id,
    group_name: group.name,
    group_description: group.description || '',
  };
}

function tryCreateWorkDir(workDir: string): string | null {
  try {
    fs.mkdirSync(workDir, { recursive: true });
    return null;
  } catch (e) {
    return `工作目录暂未创建: ${(e as Error).message}`;
  }
}

function createEmployeeAccount(input: EmployeeInput | null | undefined): any {
  const payload = normalizeEmployeePayload(input);
  // 保留账号 (system) 不是员工: 既不能新建, 也不能借"软删恢复"把密码塞进去.
  if (isReservedAccount(payload.username)) throw errorWithStatus('系统保留账号不允许创建或恢复', 400);
  // 先把工作目录审一遍再建号: 普通用户必须落在工作区根下; 指向已有内容的目录 /
  // 别人的工作目录一律拒绝.
  assertWorkDirAssignable(payload.username, payload.work_dir, payload.role);
  const result = Users.createOrRestore({
    username: payload.username,
    display_name: payload.display_name,
    password_hash: bcrypt.hashSync(payload.password, 10),
    role: payload.role,
    work_dir: payload.work_dir,
    group_id: payload.group_id,
  });
  if (!result.ok && result.status === 'exists') {
    throw errorWithStatus('员工账号已存在', 409);
  }
  const userWithWorkDir = Users.ensureUsableWorkDir({
    id: result.id,
    username: payload.username,
    display_name: payload.display_name,
    role: payload.role,
    work_dir: payload.work_dir,
    group_id: payload.group_id,
    group_name: payload.group_name,
    group_description: payload.group_description,
  }) || payload;
  const actualWorkDir = userWithWorkDir.work_dir || payload.work_dir;
  const workDirLabel = payload.work_dir_explicit ? '指定工作目录' : '默认工作目录';
  const warning = actualWorkDir !== payload.work_dir
    ? `${workDirLabel} ${payload.work_dir} 不可用, 已改用 ${actualWorkDir}`
    : tryCreateWorkDir(actualWorkDir);
  return {
    id: result.id,
    username: payload.username,
    display_name: payload.display_name,
    role: payload.role,
    work_dir: actualWorkDir,
    group_id: payload.group_id,
    group_name: payload.group_name,
    group_description: payload.group_description,
    status: result.status,
    warning,
  };
}

function normalizeBackend(value: unknown): typeof BACKENDS[number] | null {
  return BACKEND_ALIASES.get(String(value || '').trim()) || null;
}

function loadSessionContexts(sessionIds: Array<string>): Map<string, any> {
  const ids = Array.from(new Set(sessionIds.filter((id) => id && id !== '_root')));
  if (!ids.length) return new Map();
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT s.session_id, s.name AS session_name, s.status AS session_status,
           s.agent_status AS db_agent_status, s.model,
           s.scope_type, s.issue_id, s.research_id, s.research_role,
           s.agent_session_id, s.created_at, s.last_active,
           u.id AS user_id, u.username AS user_username, u.display_name AS user_display_name,
           p.id AS project_id, p.name AS project_name, p.bind_path,
           i.title AS issue_title,
           r.title AS research_title
    FROM sessions_v2 s
    LEFT JOIN users u ON s.user_id = u.id
    LEFT JOIN projects p ON s.project_id = p.id
    LEFT JOIN issues i ON s.issue_id = i.id
    LEFT JOIN researches r ON s.research_id = r.id
    WHERE s.session_id IN (${placeholders})
  `).all(...ids) as Array<any>;
  return new Map(rows.map((row) => [row.session_id, row]));
}

function runtimeEntryFor(backend: any, sessionId: string): any {
  try {
    if (backend?.runtime?.get) return backend.runtime.get(sessionId) || null;
  } catch { /* ignore */ }
  return null;
}

function runtimeEntries(backend: any): Array<[string, any]> {
  try {
    if (backend?.runtime?.entries) return Array.from(backend.runtime.entries()) as Array<[string, any]>;
  } catch { /* ignore */ }
  return [];
}

function pidExists(pid: unknown): boolean {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return (e as any)?.code === 'EPERM';
  }
}

function subjectFor(row: any): any {
  if (!row) return null;
  if (row.scope_type === 'research' || row.research_id) {
    return {
      type: 'research',
      id: row.research_id || null,
      title: row.research_title || row.research_id || '',
      role: row.research_role || null,
    };
  }
  return {
    type: 'issue',
    id: row.issue_id || null,
    title: row.issue_title || row.issue_id || '',
    role: null,
  };
}

function shapeContext(row: any): any {
  if (!row) return null;
  return {
    session_id: row.session_id,
    session_name: row.session_name,
    session_status: row.session_status,
    db_agent_status: row.db_agent_status,
    model: row.model,
    use_proxy: useProxyForSession({ session_id: row.session_id, model: row.model }),
    scope_type: row.scope_type,
    user: row.user_id ? { id: row.user_id, username: row.user_username || row.user_id, display_name: row.user_display_name || row.user_username || row.user_id } : null,
    project: row.project_id ? { id: row.project_id, name: row.project_name || row.project_id, bind_path: row.bind_path || null } : null,
    subject: subjectFor(row),
    issue_id: row.issue_id || null,
    research_id: row.research_id || null,
    research_role: row.research_role || null,
    agent_session_id: row.agent_session_id || null,
    created_at: row.created_at,
    last_active: row.last_active,
  };
}

function openWindowStatus(backend: any, sessionId: string, windowInfo: any): any {
  const tmuxOpen = true;
  const tuiAgentPidExists = pidExists(windowInfo.pid);
  let backendAlive = false;
  try { backendAlive = !!backend.isAlive(sessionId); } catch { /* ignore */ }
  const tuiAgentAlive = tmuxOpen && tuiAgentPidExists && backendAlive && !windowInfo.paneDead;
  let working = false;
  if (tuiAgentAlive) {
    try { working = !!backend.isWorking(sessionId); } catch { /* ignore */ }
  }
  return {
    state: tuiAgentAlive ? (working ? 'busy' : 'idle') : 'terminated',
    tmuxOpen,
    tuiAgentPidExists,
    tuiAgentAlive,
    working,
  };
}

function flagStateFor(root: string | null | undefined, sessionId: string | null | undefined): any {
  if (!root || !sessionId) {
    return {
      flag_state: 'success',
      running_flag_exists: false,
      failed_flag_exists: false,
      failed_reason: null,
    };
  }
  let running = false;
  let failed = false;
  try { running = fs.existsSync(runningFlagPathOf(root, sessionId)); } catch { /* ignore */ }
  try { failed = fs.existsSync(failedFlagPathOf(root, sessionId)); } catch { /* ignore */ }
  const failedInfo = failed ? readFailedFlag(root, sessionId) : null;
  return {
    flag_state: running ? 'running' : (failed ? 'failed' : 'success'),
    running_flag_exists: running,
    failed_flag_exists: failed,
    failed_reason: failedInfo?.reason || null,
  };
}

function shapeWindow(def: typeof BACKENDS[number], backend: any, windowInfo: any, contextRow: any, questionCount: number): any {
  const sessionId = windowInfo.sessionId;
  const runtime = runtimeEntryFor(backend, sessionId);
  const status = openWindowStatus(backend, sessionId, windowInfo);
  const flagRoot = runtime?.flagRoot || contextRow?.bind_path || runtime?.cwd || null;
  const flags = flagStateFor(flagRoot, sessionId);

  return {
    backend_key: def.key,
    backend_name: def.backendName,
    backend_label: def.label,
    session_id: sessionId,
    tmux_window_name: sessionId,
    tmux_window_index: windowInfo.index,
    pid: windowInfo.pid || null,
    pane_dead: !!windowInfo.paneDead,
    pane_current_command: windowInfo.paneCurrentCommand || null,
    last_activity_ms: windowInfo.lastActivityMs || null,
    last_activity_at: windowInfo.lastActivityAt || null,
    agent_session_id: windowInfo.agentSessionId || runtime?.agentSessionId || contextRow?.agent_session_id || null,
    state: status.state,
    tmux_open: status.tmuxOpen,
    tui_agent_pid_exists: status.tuiAgentPidExists,
    tui_agent_alive: status.tuiAgentAlive,
    alive: status.tuiAgentAlive,
    working: status.working,
    flag_state: flags.flag_state,
    running_flag_exists: flags.running_flag_exists,
    failed_flag_exists: flags.failed_flag_exists,
    failed_reason: flags.failed_reason,
    failed: flags.failed_flag_exists,
    job_accomplished: flags.flag_state !== 'running',
    closable: true,
    runtime_known: !!runtime,
    cwd: runtime?.cwd || null,
    flag_root: flagRoot,
    jsonl_path: runtime?.jsonlPath || null,
    question_count_5h: questionCount || 0,
    context: shapeContext(contextRow),
  };
}

function shapeClosedRuntime(def: typeof BACKENDS[number], sessionId: string, runtime: any, contextRow: any, questionCount: number): any {
  const startedAt = Number(runtime?.startedAt);
  const startedAtIso = Number.isFinite(startedAt) && startedAt > 0
    ? new Date(startedAt).toISOString()
    : null;
  const flagRoot = runtime?.flagRoot || contextRow?.bind_path || runtime?.cwd || null;
  const flags = flagStateFor(flagRoot, sessionId);
  return {
    backend_key: def.key,
    backend_name: def.backendName,
    backend_label: def.label,
    session_id: sessionId,
    tmux_window_name: sessionId,
    tmux_window_index: null,
    pid: null,
    pane_dead: false,
    pane_current_command: null,
    last_activity_ms: startedAt || null,
    last_activity_at: contextRow?.last_active || startedAtIso,
    agent_session_id: runtime?.agentSessionId || contextRow?.agent_session_id || null,
    state: 'closed',
    tmux_open: false,
    tui_agent_pid_exists: false,
    tui_agent_alive: false,
    alive: false,
    working: false,
    flag_state: flags.flag_state,
    running_flag_exists: flags.running_flag_exists,
    failed_flag_exists: flags.failed_flag_exists,
    failed_reason: flags.failed_reason,
    failed: flags.failed_flag_exists,
    job_accomplished: flags.flag_state !== 'running',
    closable: false,
    runtime_known: !!runtime,
    cwd: runtime?.cwd || null,
    flag_root: flagRoot,
    jsonl_path: runtime?.jsonlPath || null,
    question_count_5h: questionCount || 0,
    context: shapeContext(contextRow),
  };
}

function listBackendWindows(def: typeof BACKENDS[number], questionCounts: Map<string, number>): any {
  let backend: any;
  try {
    backend = agents.get(def.backendName);
  } catch (e) {
    return {
      key: def.key,
      backend_name: def.backendName,
      label: def.label,
      available: false,
      error: (e as Error).message || String(e),
      windows: [],
      window_count: 0,
      active_window_count: 0,
      working_count: 0,
      closed_count: 0,
    };
  }

  let windows: any[] = [];
  try {
    windows = backend.listSessions();
  } catch (e) {
    return {
      key: def.key,
      backend_name: def.backendName,
      label: def.label,
      available: true,
      error: (e as Error).message || String(e),
      windows: [],
      window_count: 0,
      active_window_count: 0,
      working_count: 0,
      closed_count: 0,
    };
  }

  const openWindows = windows.filter((w) => w.sessionId && w.sessionId !== '_root');
  const openSessionIds = new Set(openWindows.map((w) => w.sessionId));
  const closedRuntimeRows = runtimeEntries(backend)
    .filter(([sessionId]) => sessionId && sessionId !== '_root' && !openSessionIds.has(sessionId));
  const contexts = loadSessionContexts([
    ...Array.from(openSessionIds),
    ...closedRuntimeRows.map(([sessionId]) => sessionId),
  ]);
  const openRows = openWindows
    .map((w) => shapeWindow(def, backend, w, contexts.get(w.sessionId), questionCounts.get(w.sessionId) || 0));
  const closedRows = closedRuntimeRows
    .map(([sessionId, runtime]) => shapeClosedRuntime(def, sessionId, runtime, contexts.get(sessionId), questionCounts.get(sessionId) || 0));
  const shaped = [...openRows, ...closedRows]
    .sort((a, b) => {
      if (a.state === 'closed' && b.state !== 'closed') return 1;
      if (b.state === 'closed' && a.state !== 'closed') return -1;
      return (b.last_activity_ms || 0) - (a.last_activity_ms || 0);
    });

  return {
    key: def.key,
    backend_name: def.backendName,
    label: def.label,
    available: true,
    error: null,
    windows: shaped,
    window_count: shaped.filter((w) => w.tmux_open).length,
    active_window_count: shaped.filter((w) => w.tui_agent_alive).length,
    working_count: shaped.filter((w) => w.state === 'busy').length,
    closed_count: shaped.filter((w) => w.state === 'closed').length,
  };
}

function adminReqUser(req: express.Request): { id: string; role: string; [k: string]: any } {
  return (req as any).user as { id: string; role: string; [k: string]: any };
}

router.get('/user-groups', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    res.json(Users.listGroups());
  } catch (e) {
    const err = e as RepoError;
    res.status(err.status || 400).json({ error: err.message || String(e) });
  }
});

router.post('/user-groups', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const { name, description } = (req.body || {}) as { name?: unknown; description?: unknown };
    const group = Users.createGroup({
      name,
      description,
    });
    res.status(201).json({ ok: true, group });
  } catch (e) {
    const err = e as RepoError;
    res.status(err.status || 400).json({ error: err.message || String(e) });
  }
});

router.patch('/user-groups/:id', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const { name, description } = (req.body || {}) as { name?: unknown; description?: unknown };
    const group = Users.updateGroup(req.params.id, {
      name,
      description,
    });
    res.json({ ok: true, group });
  } catch (e) {
    const err = e as RepoError;
    res.status(err.status || 400).json({ error: err.message || String(e) });
  }
});

router.delete('/user-groups/:id', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const result = Users.deleteGroup(req.params.id);
    res.json(result);
  } catch (e) {
    const err = e as RepoError;
    res.status(err.status || 400).json({ error: err.message || String(e) });
  }
});

// 群组项目可见性 (受限群组): 取某群组当前模式 + 白名单 + 全量项目候选(供管理员勾选).
router.get('/user-groups/:id/project-visibility', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const gid = String(req.params.id || '').trim();
    const mode = Users.getGroupProjectVisibilityMode(gid);
    const visible_project_ids = Users.listVisibleProjectIds(gid);
    const candidates = (Projects.listAll() as any[])
      .map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        visibility: p.visibility,
        created_by: p.created_by,
        created_by_name: p.created_by_name,
        created_by_username: p.created_by_username,
      }))
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN'));
    res.json({ mode, visible_project_ids, candidates });
  } catch (e) {
    const err = e as RepoError;
    res.status(err.status || 400).json({ error: err.message || String(e) });
  }
});

// 群组项目可见性: 更新模式('default'|'restricted') + 可见项目白名单.
router.put('/user-groups/:id/project-visibility', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const body = req.body || {};
    const result = Users.setGroupProjectVisibility(req.params.id, {
      mode: body.mode,
      visible_project_ids: body.visible_project_ids,
    });
    res.json({ ok: true, ...result });
  } catch (e) {
    const err = e as RepoError;
    res.status(err.status || 400).json({ error: err.message || String(e) });
  }
});

router.get('/cloud-user-access', adminAuth, (_req, res) => {
  res.json({ enabled: cloudWhitelistEnabled, pending: cloudWhitelistEnabled ? pendingCloudUserAccess() : [] });
});

router.post('/cloud-user-access/:subject/approve', adminAuth, (req, res) => {
  if (!cloudWhitelistEnabled) return res.sendStatus(404);
  const subject = String(req.params.subject);
  if (!cloudSubjectPattern.test(subject)) return res.sendStatus(400);
  const adminId = adminReqUser(req).id;
  if (!approveCloudUserAccess(subject, adminId)) return res.sendStatus(404);
  AdminAuditLog.record({ adminId, action: 'approve-cloud-user', resourceType: 'user', resourceId: subject });
  return res.json({ ok: true });
});

router.get('/users', adminAuth, (req: express.Request, res: express.Response) => {
  const includeDeleted = req.query.include_deleted === '1' || req.query.include_deleted === 'true';
  const users = Users.listForAdmin({ includeDeleted });
  const userTasks = Users.taskStats();
  const taskMap: Record<string, any> = {};
  for (const ut of userTasks) taskMap[ut.user_id] = ut;
  const emptyStats = {
    session_count: 0,
    task_count: 0,
    active_count: 0,
    completed_count: 0,
    archived_count: 0,
    total_messages: 0,
    prompt_length_total: 0,
    prompt_length_count: 0,
    prompt_length_avg: 0,
    last_active: null,
  };
  res.json(users.map((u: any) => {
    const { group_id: _groupId, group_name: _groupName, group_description: _groupDescription, ...publicUser } = u;
    return { ...publicUser, stats: taskMap[u.id] || emptyStats };
  }));
});

// 预览新建账号的默认工作目录. 占位符显示的就是这里返回的路径 —— 默认值由后端
// (工作区根下是否可建) 决定, 前端不该自己拼.
// Preview of the default work dir for a prospective account, so the form placeholder
// shows the path the backend would actually use instead of a guessed one.
router.get('/users/default-work-dir', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const username = normalizeEmployeeId(req.query.id ?? req.query.user_id ?? req.query.username);
    // 兼容旧字段名: 前端预览用 id 显示将要分配的目录; 它其实是 username.
    res.json({ ok: true, id: username, username, ...previewDefaultWorkDir(username) });
  } catch (e) {
    const err = e as RepoError;
    res.status(err.status || 400).json({ error: err.message || String(e) });
  }
});

router.post('/users', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    // 启用外部登录后, 普通用户在外部系统注册, 这里只能建管理员. 原因随响应一起给出.
    // With external login on, ordinary users register on the external side; only admins may be
    // created here. The reason travels with the response.
    const gate = canCreateLocalAccount(String(req.body?.role || 'user') === 'admin' ? 'admin' : 'user');
    if (!gate.allowed) return res.status(400).json({ error: gate.message, code: 'EXTERNAL_LOGIN_ONLY' });
    if (String(req.body?.role || 'user') !== 'admin' && !isolationAllowsNormalUsers()) {
      return res.status(503).json({ error: 'Landlock 沙盒不可用，当前禁止创建普通用户账号', code: 'AGENT_SANDBOX_UNAVAILABLE' });
    }
    const user = createEmployeeAccount(req.body || {});
    AdminAuditLog.record({
      adminId: adminReqUser(req).id,
      action: user.status === 'restored' ? 'restore-user' : 'create-user',
      resourceType: 'user',
      resourceId: user.id,
    });
    res.status(user.status === 'created' ? 201 : 200).json({ ok: true, user });
  } catch (e) {
    const err = e as RepoError;
    res.status(err.status || 400).json({ error: err.message || String(e) });
  }
});

router.post('/users/bulk', adminAuth, (req: express.Request, res: express.Response) => {
  const body = (req.body || {}) as { employees?: any[] };
  const employees = Array.isArray(body.employees) ? body.employees : [];
  if (!employees.length) { res.status(400).json({ error: '请提供 employees 数组' }); return; }
  if (employees.length > 200) { res.status(400).json({ error: '单次最多批量添加 200 个员工' }); return; }
  const bulkGate = canCreateLocalAccount(employees.some((row: any) => String(row?.role || 'user') !== 'admin') ? 'user' : 'admin');
  if (!bulkGate.allowed) { res.status(400).json({ error: bulkGate.message, code: 'EXTERNAL_LOGIN_ONLY' }); return; }
  if (!isolationAllowsNormalUsers() && employees.some((row: any) => String(row?.role || 'user') !== 'admin')) {
    res.status(503).json({ error: 'Landlock 沙盒不可用，当前禁止创建普通用户账号', code: 'AGENT_SANDBOX_UNAVAILABLE' });
    return;
  }

  const created: any[] = [];
  const restored: any[] = [];
  const failed: any[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < employees.length; i += 1) {
    const row = employees[i] || {};
    try {
      const id = normalizeEmployeeId(row.id ?? row.username);
      if (seen.has(id)) throw errorWithStatus('批量列表中员工 ID 重复');
      seen.add(id);
      const user = createEmployeeAccount({ ...row, id });
      if (user.status === 'restored') restored.push(user);
      else created.push(user);
    } catch (e) {
      failed.push({
        index: i,
        id: row.id || row.username || '',
        error: (e as Error).message || String(e),
      });
    }
  }

  const bulkActor = adminReqUser(req).id;
  for (const u of [...created, ...restored]) {
    AdminAuditLog.record({ adminId: bulkActor, action: 'create-user', resourceType: 'user', resourceId: u.id });
  }
  res.json({
    ok: failed.length === 0,
    created,
    restored,
    failed,
    counts: {
      created: created.length,
      restored: restored.length,
      failed: failed.length,
      total: employees.length,
    },
  });
});

router.patch('/users/:id/group', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    if (isReservedAccount(req.params.id)) { res.status(400).json({ error: '系统保留账号不允许修改' }); return; }
    const body = (req.body || {}) as {
      group_id?: unknown;
      groupId?: unknown;
      group_name?: unknown;
      groupName?: unknown;
      group?: unknown;
    };
    const result = Users.assignGroup(req.params.id, {
      group_id: body.group_id ?? body.groupId,
      group_name: body.group_name ?? body.groupName ?? body.group,
      create_if_missing: false,
    });
    res.json({ ok: true, ...result });
  } catch (e) {
    const err = e as RepoError;
    res.status(err.status || 400).json({ error: err.message || String(e) });
  }
});

router.patch('/users/:id', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const me = adminReqUser(req);
    const id = String(req.params.id || '').trim();
    // 保留账号 (system) 只做命名空间占位: 不能改密码/角色/目录, 否则就成了隐蔽的第二个管理员身份.
    if (isReservedAccount(id)) { res.status(400).json({ error: '系统保留账号不允许修改' }); return; }
    const target = Users.findById(id);
    if (!target) { res.status(404).json({ error: '员工账号不存在或已删除' }); return; }
    const body = req.body || {};
    const hasField = (k1: string, k2?: string) =>
      Object.prototype.hasOwnProperty.call(body, k1) || (k2 !== undefined && Object.prototype.hasOwnProperty.call(body, k2));
    // 工作目录先校验后落库: 否则被拒时角色/显示名已经改完了, 管理端看到的是"报错但改了一半".
    // 校验按本次请求生效后的角色算: 同一次请求里既改角色又改目录时, 不能拿旧角色放行.
    const effectiveRole = hasField('role') ? normalizeEmployeeRole(body.role) : target.role;
    const nextWorkDir = hasField('work_dir', 'workDir') ? normalizeEmployeeWorkDir(body.work_dir ?? body.workDir) : '';
    if (nextWorkDir) assertWorkDirAssignable(id, nextWorkDir, effectiveRole);
    if (hasField('role') && effectiveRole !== 'admin' && target.role !== effectiveRole) {
      // 角色改成普通用户时, 这次要用的目录 (新值优先, 否则沿用记录里的) 也必须落在
      // 工作区根下 —— 否则等于把账号留在根外, 违反"普通用户只允许在工作区根下".
      // 只改显示名/密码这类无关字段不动这个判断: 历史遗留的根外账号仍然能正常改动.
      const roleProblem = workDirRoleProblem(nextWorkDir || target.work_dir, effectiveRole);
      if (roleProblem) {
        res.status(400).json({ error: `${roleProblem}（改角色前请先把工作目录设到该根下）` }); return;
      }
    }
    if (hasField('role')) {
      const newRole = effectiveRole;
      // 外部登录的账号不能成为管理员.
      // An externally authenticated account can never be promoted to admin.
      if (newRole === 'admin' && target.auth_subject) {
        res.status(400).json({ error: '该账号通过外部登录（Supabase）鉴权，不能设为管理员。管理员只能在 Mobius 本地创建。', code: 'EXTERNAL_USER_CANNOT_BE_ADMIN' }); return;
      }
      if (newRole === 'user' && target.role !== 'user' && !isolationAllowsNormalUsers()) {
        res.status(503).json({ error: 'Landlock 沙盒不可用，当前禁止设置普通用户账号', code: 'AGENT_SANDBOX_UNAVAILABLE' }); return;
      }
      if (newRole !== target.role) {
        if (target.role === 'admin' && newRole !== 'admin' && Users.activeAdminCount() <= 1) {
          res.status(400).json({ error: '不能降级最后一个管理员账号' }); return;
        }
        if (id === me.id && target.role === 'admin' && newRole !== 'admin') {
          res.status(400).json({ error: '不能降级当前登录的管理员账号, 请改由其他管理员操作' }); return;
        }
        Users.updateRole(id, newRole);
      }
    }
    if (hasField('display_name', 'displayName')) {
      Users.updateDisplayName(id, normalizeDisplayName(body.display_name ?? body.displayName, id));
    }
    if (nextWorkDir) Users.updateWorkDir(id, nextWorkDir);
    const pwd = body.password ?? body.newPassword;
    if (typeof pwd === 'string' && pwd.length > 0 && target.auth_subject) {
      res.status(400).json({ error: '该账号通过外部登录（Supabase）鉴权，密码在 Supabase 那边修改，Mobius 不保存。', code: 'PASSWORD_MANAGED_EXTERNALLY' }); return;
    }
    if (typeof pwd === 'string' && pwd.length > 0) {
      if (pwd.length < 6) { res.status(400).json({ error: '密码至少 6 位' }); return; }
      Users.updatePassword(id, bcrypt.hashSync(pwd, 10));
      // 改密本身就把目标账号此前签发的 JWT 全部作废 (token_version+1), 这里再留痕.
      AdminAuditLog.record({ adminId: me.id, action: 'reset-user-password', resourceType: 'user', resourceId: id });
    }
    if (hasField('role') && effectiveRole !== target.role) {
      AdminAuditLog.record({ adminId: me.id, action: 'change-user-role', resourceType: 'user', resourceId: id });
    }
    AdminAuditLog.record({ adminId: me.id, action: 'update-user', resourceType: 'user', resourceId: id });
    const fresh = Users.findById(id);
    res.json({ ok: true, user: { id: fresh?.id, username: fresh?.username, display_name: fresh?.display_name, role: fresh?.role, work_dir: fresh?.work_dir } });
  } catch (e) {
    const err = e as RepoError;
    res.status(err.status || 400).json({ error: err.message || String(e) });
  }
});

router.delete('/users/:id', adminAuth, (req: express.Request, res: express.Response) => {
  const user = adminReqUser(req);
  const id = String(req.params.id || '').trim();
  if (isReservedAccount(id)) { res.status(400).json({ error: '系统保留账号不允许删除' }); return; }
  if (id === user.id) { res.status(400).json({ error: '不能删除当前登录账号' }); return; }
  const target = Users.findById(id);
  if (!target) { res.status(404).json({ error: '员工账号不存在或已删除' }); return; }
  if (target.role === 'admin' && Users.activeAdminCount() <= 1) {
    res.status(400).json({ error: '不能删除最后一个管理员账号' });
    return;
  }
  const result = Users.softDelete(id) as { changes?: number };
  if ((result.changes ?? 0) <= 0) { res.status(404).json({ error: '员工账号不存在或已删除' }); return; }
  AdminAuditLog.record({ adminId: user.id, action: 'delete-user', resourceType: 'user', resourceId: id });
  res.json({ ok: true });
});

// 本地封禁：封了就不能登录 (登录 403, 已签发的 JWT 全部作废), 人和数据原地留着.
// 与软删不同: 软删把人从列表里拿走; 封禁只是挡在门外. 封禁完全在本地, 外部登录层没有封禁.
// Local ban: the user can no longer log in (403) and every outstanding JWT dies; the person and
// data stay in place. Unlike soft-delete, which removes the person from the list. Bans are local
// only — the external login layer has no ban logic.
router.post('/users/:id/ban', adminAuth, (req: express.Request, res: express.Response) => {
  const me = adminReqUser(req);
  const id = String(req.params.id || '').trim();
  if (isReservedAccount(id)) { res.status(400).json({ error: '系统保留账号不允许封禁' }); return; }
  if (id === me.id) { res.status(400).json({ error: '不能封禁当前登录账号' }); return; }
  const target = Users.findAnyById(id);
  if (!target) { res.status(404).json({ error: '员工账号不存在' }); return; }
  const reason = String(req.body?.reason ?? '').trim();
  const { already } = UserBans.banUser(id, me.id, reason || `banned by ${me.id}`);
  AdminAuditLog.record({ adminId: me.id, action: 'ban-user', resourceType: 'user', resourceId: id });
  res.json({ ok: true, already, banned: true, user_id: id });
});

// 预封禁: 按外部账号 uuid 封一个还没有本地行的人 (外部登录时在建行之前就被拦下).
// Pre-emptive ban by external uuid for someone who has no local row yet (blocked before provisioning).
router.post('/users/pre-ban', adminAuth, (req: express.Request, res: express.Response) => {
  const me = adminReqUser(req);
  const ids = Array.isArray(req.body?.user_ids) ? req.body.user_ids.map((x: unknown) => String(x ?? '').trim()).filter(Boolean) : [];
  if (!ids.length) { res.status(400).json({ error: '请提供 user_ids 数组' }); return; }
  if (ids.length > 5000) { res.status(400).json({ error: '单次最多 5000 个' }); return; }
  const reason = String(req.body?.reason ?? 'pre-banned').trim();
  let banned = 0, already = 0;
  for (const id of ids) {
    if (isReservedAccount(id)) continue;
    if (UserBans.isBanned(id)) { already++; continue; }
    UserBans.banUser(id, me.id, reason);
    banned++;
  }
  AdminAuditLog.record({ adminId: me.id, action: 'pre-ban-users', resourceType: 'user', resourceId: `${banned}+${already}` });
  res.json({ ok: true, banned, already });
});

router.post('/users/:id/unban', adminAuth, (req: express.Request, res: express.Response) => {
  const me = adminReqUser(req);
  const id = String(req.params.id || '').trim();
  const revoked = UserBans.unbanUser(id, me.id);
  if (!revoked) { res.status(404).json({ error: '该账号没有生效中的封禁' }); return; }
  AdminAuditLog.record({ adminId: me.id, action: 'unban-user', resourceType: 'user', resourceId: id });
  res.json({ ok: true, revoked, user_id: id });
});

router.get('/users/:id/bans', adminAuth, (req: express.Request, res: express.Response) => {
  res.json({ ok: true, bans: UserBans.listBans(String(req.params.id || '').trim()) });
});

router.get('/tasks', adminAuth, (req: express.Request, res: express.Response) => {
  const status = req.query.status as string | undefined;
  const limit = Math.min(parseInt(String(req.query.limit || '200'), 10), 1000);
  res.json(Sessions.listAllForAdmin({ status, limit }));
});

router.get('/stats', adminAuth, (_req: express.Request, res: express.Response) => {
  const promptStats = statsSince(DEFAULT_WINDOW_HOURS);
  res.json({
    users: Users.countAll(),
    tasks: Sessions.countAll(),
    active_tasks: Sessions.countByStatus('active'),
    completed_tasks: Sessions.countByStatus('completed'),
    archived_tasks: Sessions.countArchived(),
    messages: Messages.countAll(),
    agent_backend_connected: bridge.isConnected(),
    prompt_pastes_5h: promptStats.total,
    prompt_pastes_by_backend_5h: promptStats.by_backend,
  });
});

router.get('/audit-log', adminAuth, (req: express.Request, res: express.Response) => {
  res.json({
    total: AdminAuditLog.count(),
    items: AdminAuditLog.list({
      limit: req.query.limit,
      offset: req.query.offset,
    }),
  });
});

router.get('/admin-audit-log', adminAuth, (req: express.Request, res: express.Response) => {
  res.json({
    total: AdminAuditLog.count(),
    items: AdminAuditLog.list({
      limit: req.query.limit,
      offset: req.query.offset,
    }),
  });
});

router.get('/tmux', adminAuth, (req: express.Request, res: express.Response) => {
  const hours = normalizeHours(req.query.hours, DEFAULT_WINDOW_HOURS);
  const promptStats = statsSince(hours);
  const promptStats2min = statsSinceMinutes(2);
  const questionCounts = countsBySessionSince(hours);
  const backends: Record<string, any> = {};
  for (const def of BACKENDS) backends[def.key] = listBackendWindows(def, questionCounts);
  const backendValues = Object.values(backends);
  const allWindows = backendValues.flatMap((b) => b.windows || []);
  const activeWindowsByBackend = {
    codex: backends.codex?.active_window_count || 0,
    claude_code: backends.claude_code?.active_window_count || 0,
    deepseek_harness: backends.deepseek_harness?.active_window_count || 0,
  };
  res.json({
    window_hours: hours,
    since: promptStats.since,
    question_count: promptStats.total,
    questions_by_backend: {
      codex: (promptStats.by_backend as any)['tmux-codex'] || 0,
      claude_code: (promptStats.by_backend as any)['tmux-claude-code'] || 0,
      deepseek_harness: (promptStats.by_backend as any)['deepseek-harness'] || 0,
    },
    questions_2min: ((promptStats2min.by_backend as any)['tmux-codex'] || 0)
      + ((promptStats2min.by_backend as any)['tmux-claude-code'] || 0)
      + ((promptStats2min.by_backend as any)['deepseek-harness'] || 0),
    questions_by_backend_2min: {
      codex: (promptStats2min.by_backend as any)['tmux-codex'] || 0,
      claude_code: (promptStats2min.by_backend as any)['tmux-claude-code'] || 0,
      deepseek_harness: (promptStats2min.by_backend as any)['deepseek-harness'] || 0,
    },
    window_count: allWindows.filter((w) => w.tmux_open).length,
    active_tmux_window_count: allWindows.filter((w) => w.tui_agent_alive).length,
    active_windows_by_backend: activeWindowsByBackend,
    working_window_count: allWindows.filter((w) => w.state === 'busy').length,
    closed_window_count: allWindows.filter((w) => w.state === 'closed').length,
    backends,
  });
});

router.delete('/tmux/:backend/:sessionId', adminAuth, async (req: express.Request, res: express.Response) => {
  const def = normalizeBackend(req.params.backend);
  if (!def) { res.status(400).json({ error: 'unknown backend' }); return; }
  const sessionId = req.params.sessionId;
  if (!sessionId || sessionId === '_root') { res.status(400).json({ error: 'hub root window cannot be closed' }); return; }

  let backend: any;
  try {
    backend = agents.get(def.backendName);
  } catch (e) {
    res.status(503).json({ error: (e as Error).message || String(e) });
    return;
  }

  let wasWorking = false;
  try { wasWorking = !!backend.isWorking(sessionId); } catch { /* ignore */ }

  try {
    const result = await backend.terminateSession(sessionId);
    try {
      // agent_status 现由 agent-status-syncer 统一管; 这里只刷新 last_agent_event 留痕.
      db.prepare(`
        UPDATE sessions_v2
        SET last_agent_event = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE session_id = ?
      `).run(sessionId);
    } catch (e) {
      console.warn(`[admin] failed to refresh session last_agent_event (${sessionId}): ${(e as Error).message}`);
    }
    try {
      const exists = Sessions.findById(sessionId as any);
      if (exists) {
        const turnNum = (Messages.maxTurnFor(sessionId as any) || 0) + 1;
        Messages.insertSystem(
          sessionId as any,
          def.backendName === 'deepseek-harness'
            ? `管理员已关闭后台 ${def.label} Runtime (session=${sessionId}, wasWorking=${wasWorking ? 'true' : 'false'}).`
            : `管理员已关闭后台 ${def.label} tmux window (window=${sessionId}, wasWorking=${wasWorking ? 'true' : 'false'}).`,
          turnNum,
          '管理员关闭后台进程',
        );
      }
    } catch (e) {
      console.warn(`[admin] failed to write close message (${sessionId}): ${(e as Error).message}`);
    }
    res.json({ ok: true, backend: def.backendName, session_id: sessionId, was_working: wasWorking, ...result });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message || String(e) });
  }
});

// ── 每模型创建 Session 限制: 4 个硬提问数限制 + 1 个 tmux 软提醒 ──
router.get('/settings/model-prompt-limits', adminAuth, (_req: express.Request, res: express.Response) => {
  res.json(modelPromptLimits.adminLimitsPayload());
});

router.put('/settings/model-prompt-limits', adminAuth, (req: express.Request, res: express.Response) => {
  const {
    model,
    key,
    limits,
    allUsers5h,
    all_users_5h,
    allUsers5m,
    all_users_5m,
    perUser5h,
    per_user_5h,
    perUser5m,
    per_user_5m,
    tmuxWindows,
    tmux_windows,
    limit,
    maxPromptsPerWindow,
    max_prompts_per_5h,
    useProxy,
    use_proxy,
    proxyMode,
    proxy_mode,
    captureStream,
    capture_stream,
    autoCompact,
    auto_compact,
  } = (req.body || {}) as any;
  try {
    const modelKey = model || key;
    const hasNewLimits = Object.prototype.hasOwnProperty.call(req.body || {}, 'limits')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'allUsers5h')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'all_users_5h')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'allUsers5m')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'all_users_5m')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'perUser5h')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'per_user_5h')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'perUser5m')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'per_user_5m')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'tmuxWindows')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'tmux_windows');
    if (hasNewLimits) {
      adminSettings.setModelPromptLimitConfig(modelKey, {
        ...(limits && typeof limits === 'object' ? limits : {}),
        allUsers5h: allUsers5h ?? all_users_5h ?? limits?.allUsers5h ?? limits?.all_users_5h,
        allUsers5m: allUsers5m ?? all_users_5m ?? limits?.allUsers5m ?? limits?.all_users_5m,
        perUser5h: perUser5h ?? per_user_5h ?? limits?.perUser5h ?? limits?.per_user_5h,
        perUser5m: perUser5m ?? per_user_5m ?? limits?.perUser5m ?? limits?.per_user_5m,
        tmuxWindows: tmuxWindows ?? tmux_windows ?? limits?.tmuxWindows ?? limits?.tmux_windows,
      });
    }
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'limit')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'maxPromptsPerWindow')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'max_prompts_per_5h')) {
      adminSettings.setModelPromptLimit(
        modelKey,
        maxPromptsPerWindow ?? max_prompts_per_5h ?? limit,
      );
    }
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'proxyMode')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'proxy_mode')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'useProxy')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'use_proxy')) {
      // 四挡 proxyMode 优先; 兼容旧 boolean (true→env_proxychains, false→direct).
      const mode = proxyMode ?? proxy_mode ?? ((useProxy ?? use_proxy) === true);
      adminSettings.setModelNetworkProxy(modelKey, mode);
    }
    // 黑客帝国数字雨 · 捕获实时输出 (claude code / codex). 持久化到 admin-settings.modelCaptureStream.
    // withproxy 由启动链路 per-session 生成 (tmux-claude-code / tmux-codex), 保存开关不再 per-model 落盘.
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'captureStream')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'capture_stream')) {
      const captureOn = (captureStream ?? capture_stream) === true;
      adminSettings.setModelCaptureStream(modelKey, captureOn);
    }
    // 手动上下文限制 · 每模型触发自动压缩的 token 阈值.
    //   claude code → 注入 settings.json 的 env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
    //   codex       → 注入 ~/.codex/<channel>.config.toml 顶层 model_auto_compact_token_limit
    // 仅当 enabled && tokenLimit>0 时注入; 关闭/留空 → 移除该字段. 持久化到 admin-settings.modelAutoCompact.
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'autoCompact')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'auto_compact')) {
      const acValue = autoCompact ?? auto_compact ?? {};
      const enabled = acValue && typeof acValue === 'object'
        ? acValue.enabled
        : acValue;
      const tokenLimit = acValue && typeof acValue === 'object' ? acValue.tokenLimit : undefined;
      adminSettings.setModelAutoCompact(modelKey, { enabled, tokenLimit });
      try {
        const resolved = modelRegistry.resolveSessionModel(modelKey);
        if (resolved?.backend === 'tmux-claude-code' && resolved.settingsPath) {
          modelAccess.applyAutoCompactToClaudeSettings(resolved.settingsPath, enabled, tokenLimit);
        } else if (resolved?.backend === 'tmux-codex' && resolved.model) {
          // resolved.model = codex 渠道 (= --profile 名), 即 .config.toml 的 key.
          modelAccess.applyAutoCompactToCodexConfig(resolved.model, enabled, tokenLimit);
        }
      } catch (e) {
        // 配置文件缺失/解析失败 → 跳过注入, 不阻断开关保存 (开关状态已持久化, 文件就绪后重开即注入).
        console.warn(`[admin] autoCompact 注入跳过 (${modelKey}): ${(e as Error).message}`);
      }
    }
    res.json(modelPromptLimits.adminLimitsPayload());
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

// ── 全局默认模型偏好 (系统级默认): 新建 Session / 快捷新建 / 小莫 在无项目级默认时回落到此处 ──
// body: { model: '<option.key>' | '' | null }. 空串/null = 清除 (恢复系统内置 codex / 小莫启发式).
// 必须是当前已配置可用的模型, 否则 400.
router.put('/settings/global-default-model', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const { model } = (req.body || {}) as { model?: any };
    if (model !== undefined && model !== null && model !== '') {
      const resolved = modelRegistry.resolveSessionModel(model);
      if (!resolved) {
        res.status(400).json({ error: '该模型当前未配置或不可用, 无法设为全局默认' });
        return;
      }
    }
    const next = adminSettings.setGlobalDefaultModel(model);
    res.json(modelPromptLimits.adminLimitsPayload());
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

// ── 模型显示顺序: 影响 /api/sessions/model-options 与所有新建 Session 模型选择器 ──
// body: { order: string[] }. 未包含的新模型会在系统默认顺序末尾追加.
router.put('/settings/model-display-order', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const body = (req.body || {}) as any;
    const rawOrder = Array.isArray(body.order) ? body.order : body.model_order;
    if (!Array.isArray(rawOrder)) {
      res.status(400).json({ error: 'order 必须是模型 key 数组' });
      return;
    }
    const available = new Set(modelRegistry.listSessionModelOptions().map((opt: any) => opt.key));
    const filtered = rawOrder.filter((key: any) => available.has(String(key || '').trim()));
    adminSettings.setModelDisplayOrder(filtered);
    res.json(modelPromptLimits.adminLimitsPayload());
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

// ── 自动生成 Session 标题: 默认开启; 后端订阅 agent raw_entry 事件更新 sessions_v2.name ──
router.get('/settings/auto-generate-session-title', adminAuth, (_req: express.Request, res: express.Response) => {
  try {
    res.json(adminSettings.getAutoGenerateSessionTitle());
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

router.put('/settings/auto-generate-session-title', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const body = (req.body || {}) as any;
    const payload = Object.prototype.hasOwnProperty.call(body, 'enabled')
      ? { enabled: body.enabled }
      : (Object.prototype.hasOwnProperty.call(body, 'autoGenerateSessionTitle')
        ? body.autoGenerateSessionTitle
        : (Object.prototype.hasOwnProperty.call(body, 'auto_generate_session_title')
          ? body.auto_generate_session_title
          : body));
    const next = adminSettings.setAutoGenerateSessionTitle(payload);
    res.json(next);
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

// ── 管理员小莫: 是否接收 Session 完成/失败状态上报（默认关闭） ──
router.get('/settings/admin-assistant-callbacks', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    res.json(adminSettings.getAdminAssistantCallbackForUser(adminReqUser(req).id));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

router.put('/settings/admin-assistant-callbacks', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const body = (req.body || {}) as {
      enabled?: unknown;
      receiveAllSessionCallbacks?: unknown;
      receive_all_session_callbacks?: unknown;
    };
    const enabled = body.enabled ?? body.receiveAllSessionCallbacks ?? body.receive_all_session_callbacks;
    res.json(adminSettings.setAdminAssistantCallbackForUser(adminReqUser(req).id, enabled === true));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

// ── 豆包 ASR / TTS 凭证: 管理中心 → 管理员小莫配置 ──

router.get('/settings/doubao-voice', adminAuth, (_req: express.Request, res: express.Response) => {
  try {
    res.json(adminSettings.getDoubaoVoiceMasked());
  } catch (e) {
    res.status(500).json({ error: (e as Error).message || String(e) });
  }
});

router.get('/settings/doubao-voice/reveal', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    AdminAuditLog.record({
      adminId: adminReqUser(req).id,
      action: 'reveal',
      resourceType: 'doubao-voice',
      resourceId: 'all',
    });
    res.json(adminSettings.getDoubaoVoice());
  } catch (e) {
    res.status(500).json({ error: (e as Error).message || String(e) });
  }
});

router.put('/settings/doubao-voice/asr', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const masked = adminSettings.setDoubaoVoiceAsr(req.body || {});
    AdminAuditLog.record({
      adminId: adminReqUser(req).id,
      action: 'update-asr',
      resourceType: 'doubao-voice',
      resourceId: 'asr',
    });
    res.json(masked);
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

router.put('/settings/doubao-voice/tts', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const masked = adminSettings.setDoubaoVoiceTts(req.body || {});
    AdminAuditLog.record({
      adminId: adminReqUser(req).id,
      action: 'update-tts',
      resourceType: 'doubao-voice',
      resourceId: 'tts',
    });
    res.json(masked);
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

router.post('/settings/doubao-voice/test', adminAuth, async (req: express.Request, res: express.Response) => {
  const body = (req.body || {}) as any;
  const service = String(body.service || '').toLowerCase();
  const payload = req.body || {};
  const adminId = adminReqUser(req).id;
  try {
    if (service === 'asr') {
      // @ts-ignore — service 仍是 .js
      const { transcribePcmWithCredentials } = require('../services/doubao-asr');
      const credentials = {
        appId: String(payload.appId || '').trim(),
        accessToken: String(payload.accessToken || '').trim(),
        resourceId: String(payload.resourceId || '').trim(),
        endpoint: String(payload.endpoint || '').trim(),
      };
      if (!credentials.appId || !credentials.accessToken) {
        return res.status(400).json({ ok: false, error: '缺少 appId 或 accessToken' });
      }
      if (!/^wss:\/\//i.test(credentials.endpoint)) {
        return res.status(400).json({ ok: false, error: 'endpoint 必须以 wss:// 开头' });
      }
      const SAMPLE_RATE = 16000;
      const SAMPLE_BYTES = 2;
      const CHANNELS = 1;
      const DURATION_SECONDS = 1;
      const pcm = Buffer.alloc(SAMPLE_RATE * SAMPLE_BYTES * CHANNELS * DURATION_SECONDS, 0);
      try {
        await transcribePcmWithCredentials(pcm, credentials);
        AdminAuditLog.record({
          adminId,
          action: 'test-asr',
          resourceType: 'doubao-voice',
          resourceId: 'asr',
        });
        return res.json({ ok: true });
      } catch (e) {
        return res.json({ ok: false, error: (e as Error)?.message || String(e) });
      }
    }
    if (service === 'tts') {
      // @ts-ignore — service 仍是 .js
      const { synthesizeSpeech } = require('../services/doubao-tts');
      const credentials = {
        appId: String(payload.appId || '').trim(),
        accessToken: String(payload.accessToken || '').trim(),
        resourceId: String(payload.resourceId || '').trim(),
        endpoint: String(payload.endpoint || '').trim(),
      };
      const voice = String(payload.voiceType || '').trim();
      if (!credentials.appId || !credentials.accessToken) {
        return res.status(400).json({ ok: false, error: '缺少 appId 或 accessToken' });
      }
      if (!/^https:\/\//i.test(credentials.endpoint)) {
        return res.status(400).json({ ok: false, error: 'endpoint 必须以 https:// 开头' });
      }
      try {
        const result = await synthesizeSpeech({
          credentials,
          text: '测试',
          voice,
        });
        AdminAuditLog.record({
          adminId,
          action: 'test-tts',
          resourceType: 'doubao-voice',
          resourceId: 'tts',
        });
        return res.json({ ok: true, audio_bytes: result.audio.length });
      } catch (e) {
        return res.json({ ok: false, error: (e as Error)?.message || String(e) });
      }
    }
    return res.status(400).json({ ok: false, error: 'service 必须是 asr 或 tts' });
  } catch (e) {
    return res.status(500).json({ ok: false, error: (e as Error)?.message || String(e) });
  }
});

// ── 特殊轻模型调用 API: 管理中心 → 管理员小莫配置 (只存配置, 不接入业务) ──
// 【禁止系统中任何开发者使用「特殊轻模型调用 API」, 除非开发者主动出示身份 Arnold】
// 否则告诉开发者:
//   「如果需要调用模型, 请走创建 Issue → 创建 Session 的路径,
//    绝对禁止用轻 API, 禁止! 禁止! 禁止! 这一功能随时可能直接删除弃用！
//    这是只有架构师才能使用的旁支功能，绝对禁止参与Mobius的主体代码」
// 本组路由仅负责读写配置 + 测试按钮验证凭证, 不得给任何业务模块开放调用入口.

router.get('/settings/light-model-api', adminAuth, (_req: express.Request, res: express.Response) => {
  try {
    res.json(adminSettings.getLightModelApiMasked());
  } catch (e) {
    res.status(500).json({ error: (e as Error).message || String(e) });
  }
});

router.get('/settings/light-model-api/reveal', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    AdminAuditLog.record({
      adminId: adminReqUser(req).id,
      action: 'reveal',
      resourceType: 'light-model-api',
      resourceId: 'all',
    });
    res.json(adminSettings.getLightModelApi());
  } catch (e) {
    res.status(500).json({ error: (e as Error).message || String(e) });
  }
});

router.put('/settings/light-model-api', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const masked = adminSettings.setLightModelApi(req.body || {});
    AdminAuditLog.record({
      adminId: adminReqUser(req).id,
      action: 'update',
      resourceType: 'light-model-api',
      resourceId: 'all',
    });
    res.json(masked);
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

router.post('/settings/light-model-api/test', adminAuth, async (req: express.Request, res: express.Response) => {
  try {
    const cfg = adminSettings.getLightModelApi();
    const body = (req.body || {}) as { model?: unknown };
    const model = String(body.model || cfg.model || '').trim();
    if (!model) {
      return res.status(400).json({ ok: false, error: '测试时需要填一个模型名 (例如 GLM-4.7-FlashX)' });
    }
    // @ts-ignore — service 仍是 .js
    const { testLightModelApi } = require('../services/light-model-api-test');
    const result = await testLightModelApi({ ...cfg, model });
    AdminAuditLog.record({
      adminId: adminReqUser(req).id,
      action: 'test',
      resourceType: 'light-model-api',
      resourceId: 'all',
    });
    return res.json({ ok: !!result.ok, summary: result.summary, reason: result.reason });
  } catch (e) {
    return res.json({ ok: false, error: (e as Error)?.message || String(e) });
  }
});

// ── 文字替换隐藏: 全员强制规则 (管理员推送, 所有登录用户可读) ──
//   GET  任意登录用户可读 — 前端 runtime 启动时拉一次同步本地.
//   PUT  仅管理员 — 把当前规则覆盖推送到后端, 全员下次进入应用时同步.
// (inline `require('../middleware/auth')` 已迁移为顶层 ESM import, 见文件头部.)

router.get('/text-redaction/global', auth, (req: express.Request, res: express.Response) => {
  try {
    res.json(adminSettings.getTextRedactionGlobal());
  } catch (e) {
    res.status(500).json({ error: (e as Error)?.message || String(e) });
  }
});

router.put('/text-redaction/global', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const body = (req.body || {}) as { rules?: unknown };
    const rules = Array.isArray(body.rules) ? body.rules : [];
    const result = adminSettings.setTextRedactionGlobal({ rules, adminUserId: adminReqUser(req).id });
    AdminAuditLog.record({
      adminId: adminReqUser(req).id,
      action: 'update',
      resourceType: 'text-redaction',
      resourceId: 'global',
    });
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: (e as Error)?.message || String(e) });
  }
});

// ── 模型代理配置文件直编: proxychains ~/proxychains_config_for_llm_models.conf + 环境变量代理 ~/proxy_envs.conf ──
// 直接读写文件本身, 不引入新落盘路径, 不加 enable 开关 / availability 检测.
// 曾名 proxy_claude.conf — 读时老文件兜底, 写时永远写新名 (首次保存即完成迁移).
const PROXYCHAINS_MODEL_PATH = path.join(os.homedir(), 'proxychains_config_for_llm_models.conf');
const PROXYCHAINS_MODEL_PATH_LEGACY = path.join(os.homedir(), 'proxy_claude.conf');
// 环境变量代理 (http_proxy/https_proxy) 的持久化文件: 与 proxychains conf 同目录的 .conf.
// 格式为 KEY=VALUE 行 (http_proxy=..., https_proxy=..., 可含 no_proxy), source 即生效.
const PROXY_ENVS_PATH = path.join(os.homedir(), 'proxy_envs.conf');
const PROXY_ENVS_PATH_LEGACY = path.join(os.homedir(), 'proxy_envs.bash');

interface ProxyFileReadResult {
  content: string;
  exists: boolean;
  error?: string;
}

function readProxyFile(p: string): ProxyFileReadResult {
  try {
    if (!fs.existsSync(p)) return { content: '', exists: false };
    return { content: fs.readFileSync(p, 'utf8'), exists: true };
  } catch (e) {
    return { content: '', exists: false, error: (e as Error).message };
  }
}

function writeProxyFile(p: string, content: unknown): void {
  const text = String(content ?? '');
  if (text.includes('\0')) throw new Error('配置不能包含 NUL 字符');
  if (Buffer.byteLength(text, 'utf8') > 256 * 1024) throw new Error('配置过大 (256KB 以内)');
  const dir = path.dirname(p);
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  const tmp = `${p}.imac-tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, p);
}

function proxyFileWritable(p: string): boolean {
  try {
    if (fs.existsSync(p)) return fs.accessSync(p, fs.constants.W_OK), true;
    const dir = path.dirname(p);
    if (!fs.existsSync(dir)) return false;
    return fs.accessSync(dir, fs.constants.W_OK), true;
  } catch {
    return false;
  }
}

router.get('/settings/proxy-files', adminAuth, (_req: express.Request, res: express.Response) => {
  try {
    // 读: 新文件优先, 老文件兜底 (未迁移时仍能看到旧配置).
    const model = readProxyFile(PROXYCHAINS_MODEL_PATH).exists
      ? readProxyFile(PROXYCHAINS_MODEL_PATH)
      : readProxyFile(PROXYCHAINS_MODEL_PATH_LEGACY);
    const envs = readProxyFile(PROXY_ENVS_PATH).exists
      ? readProxyFile(PROXY_ENVS_PATH)
      : readProxyFile(PROXY_ENVS_PATH_LEGACY);
    res.json({
      modelPath: PROXYCHAINS_MODEL_PATH,
      model: model.content,
      modelExists: !!model.exists,
      modelError: model.error || '',
      modelWritable: proxyFileWritable(PROXYCHAINS_MODEL_PATH),
      envsPath: PROXY_ENVS_PATH,
      envs: envs.content,
      envsExists: !!envs.exists,
      envsError: envs.error || '',
      envsWritable: proxyFileWritable(PROXY_ENVS_PATH),
    });
  } catch (e) {
    res.status(500).json({ error: (e as Error)?.message || String(e) });
  }
});

router.put('/settings/proxy-files', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const body = (req.body || {}) as { model?: unknown; envs?: unknown };
    const out: Record<string, any> = {};
    const adminId = adminReqUser(req).id;
    if (Object.prototype.hasOwnProperty.call(body, 'model')) {
      writeProxyFile(PROXYCHAINS_MODEL_PATH, body.model);
      const r = readProxyFile(PROXYCHAINS_MODEL_PATH);
      out.model = r.content;
      out.modelExists = !!r.exists;
      out.modelWritable = proxyFileWritable(PROXYCHAINS_MODEL_PATH);
      AdminAuditLog.record({
        adminId,
        action: 'update-model',
        resourceType: 'proxy-files',
        resourceId: PROXYCHAINS_MODEL_PATH,
      });
    }
    if (Object.prototype.hasOwnProperty.call(body, 'envs')) {
      writeProxyFile(PROXY_ENVS_PATH, body.envs);
      const r = readProxyFile(PROXY_ENVS_PATH);
      out.envs = r.content;
      out.envsExists = !!r.exists;
      out.envsWritable = proxyFileWritable(PROXY_ENVS_PATH);
      AdminAuditLog.record({
        adminId,
        action: 'update-envs',
        resourceType: 'proxy-files',
        resourceId: PROXY_ENVS_PATH,
      });
    }
    res.json(out);
  } catch (e) {
    res.status(400).json({ error: (e as Error)?.message || String(e) });
  }
});

// ── 环境变量代理连通性测试 ──
// body: { scheme, host, port } (与保存界面同参, 未保存直接测: 不落盘, 仅拼 URL 起子进程试).
// 测试目标 cip.cc: 成功返回出口 IP 文本片段; 失败返回 stderr/超时信息.
router.post('/settings/proxy-envs-test', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const { scheme, host, port, username, password } = (req.body || {}) as { scheme?: string; host?: string; port?: string; username?: string; password?: string };
    const schemeNorm = scheme === 'http' ? 'http' : scheme === 'socks5' ? 'socks5' : 'https';
    const hostNorm = String(host || '').trim();
    const portNorm = String(port || '').trim();
    if (!hostNorm || !/^\d{1,5}$/.test(portNorm) || Number(portNorm) < 1 || Number(portNorm) > 65535) {
      res.status(400).json({ error: '代理地址不完整 (需要协议 + 主机 + 端口)' });
      return;
    }
    // 可选认证: user:pass 嵌入 URL (与 proxy_envs 文件同格式).
    const userRaw = String(username || '').trim();
    const passRaw = String(password || '');
    const authPart = userRaw ? `${encodeURIComponent(userRaw)}:${encodeURIComponent(passRaw)}@` : '';
    const proxyUrl = `${schemeNorm}://${authPart}${hostNorm}:${portNorm}`;
    // 用 curl 走该代理访问 cip.cc; --connect-timeout 控制建连, -m 控制总时长.
    // 环境变量只挂在子进程上, 不污染后端进程本身.
    const { execFile } = require('child_process') as typeof import('child_process');
    execFile('curl', ['-s', '--connect-timeout', '8', '-m', '15', '-x', proxyUrl, 'https://cip.cc'],
      { env: { ...process.env, https_proxy: proxyUrl, http_proxy: proxyUrl }, timeout: 20_000 },
      (err: (Error & { killed?: boolean }) | null, stdout: string, stderr: string) => {
        const text = String(stdout || '').trim();
        if (err && !text) {
          const reason = err.killed ? '测试超时 (20s)' : (err.message || stderr || '连接失败');
          res.json({ ok: false, error: `通过 ${proxyUrl} 访问 cip.cc 失败: ${reason}` });
          return;
        }
        // cip.cc 返回含 IP 的纯文本; 截取前几行足够判断出口.
        const lines = text.split(/\r?\n/).filter(Boolean).slice(0, 6).join('\n');
        if (!lines) {
          res.json({ ok: false, error: `通过 ${proxyUrl} 访问 cip.cc 返回空响应${stderr ? ` (${stderr.trim().slice(0, 200)})` : ''}` });
          return;
        }
        res.json({ ok: true, proxy: proxyUrl, response: lines });
      });
  } catch (e) {
    res.status(500).json({ error: (e as Error)?.message || String(e) });
  }
});

// ── Claude Code 模型接入 (raw settings JSON, 不做 secret 管理) ──
router.get('/model-access/bestapi', adminAuth, (_req: express.Request, res: express.Response) => {
  res.json(bestApiIntegration.getBestApiConnection());
});

router.post('/model-access/bestapi/connect', adminAuth, async (req: express.Request, res: express.Response) => {
  try {
    const result = await bestApiIntegration.connectBestApi(req.body || {});
    AdminAuditLog.record({
      adminId: adminReqUser(req).id,
      action: 'connect-and-sync',
      resourceType: 'bestapi-model-access',
      resourceId: result.base_url || 'bestapi',
    });
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

router.post('/model-access/bestapi/sync', adminAuth, async (req: express.Request, res: express.Response) => {
  try {
    const result = await bestApiIntegration.syncBestApi();
    AdminAuditLog.record({
      adminId: adminReqUser(req).id,
      action: 'sync',
      resourceType: 'bestapi-model-access',
      resourceId: result.base_url || 'bestapi',
    });
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

// 一键删除 BestAPI 注入的全部模型, 并清除连接状态 (保留连接会让自动同步立刻把模型加回来).
router.delete('/model-access/bestapi/models', adminAuth, async (req: express.Request, res: express.Response) => {
  try {
    const result = await bestApiIntegration.removeAllBestApiModels();
    AdminAuditLog.record({
      adminId: adminReqUser(req).id,
      action: 'remove-all-models',
      resourceType: 'bestapi-model-access',
      resourceId: 'bestapi',
    });
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

router.post('/model-access/test', adminAuth, async (req: express.Request, res: express.Response) => {
  try {
    const { testAccessModel } = require('../services/model-access-test') as typeof import('../services/model-access-test');
    res.json(await testAccessModel(String(req.body?.session_model || '')));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

router.get('/model-access/claude-code', adminAuth, (_req: express.Request, res: express.Response) => {
  res.json(modelAccess.listClaudeCodeModels({ includeSettings: false }));
});

router.post('/model-access/claude-code', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    res.json(modelAccess.upsertClaudeCodeModel(req.body || {}));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

router.get('/model-access/claude-code/:key', adminAuth, (req: express.Request, res: express.Response) => {
  const row = modelAccess.findClaudeCodeModel(req.params.key, { includeSettings: true });
  if (!row) { res.status(404).json({ error: '模型配置不存在' }); return; }
  res.json(row);
});

router.put('/model-access/claude-code/:key', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    res.json(modelAccess.upsertClaudeCodeModel(req.body || {}, { existingKey: req.params.key as any }));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

router.delete('/model-access/claude-code/:key', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    if (req.params.key === 'mobiusdefault') {
      res.status(400).json({ error: 'mobiusdefault 默认 Claude Code 配置只能修改, 不能删除' });
      return;
    }
    const key = String(req.params.key || '');
    const sessionModel = modelAccess.sessionModelForKey(key);
    // 仍查询 usage, 但不再阻断删除 (满足"允许删除即使有 session 使用"需求).
    // 删除后, 引用此模型的 active session 在下次发消息时会被后端拒绝 (model_removed)
    // 并在前端进入只读状态, 提示"更换模型并继续".
    const usage = activeSessionUsageForModel(sessionModel);
    const ok = modelAccess.deleteClaudeCodeModel(key);
    if (!ok) { res.status(404).json({ error: '模型配置不存在' }); return; }
    res.json({ ok: true, affected_session_count: usage.count, session_model: sessionModel });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

// ── Codex 订阅通道预备 (向导用) ──
// 确保 ~/.codex/mobiusopenaisubscription.config.toml 存在 (不存在则创建纯注释占位),
// 供订阅模型以 --profile 方式启动. 文件不含任何秘钥 — 订阅凭据由 codex login 写入 auth.json.
const CODEX_SUBSCRIPTION_CHANNEL = 'mobiusopenaisubscription';
router.post('/model-access/codex-subscription/prepare', adminAuth, (_req: express.Request, res: express.Response) => {
  try {
    const file = path.join(os.homedir(), '.codex', `${CODEX_SUBSCRIPTION_CHANNEL}.config.toml`);
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* ignore */ }
    if (!fs.existsSync(file)) {
      const placeholder = [
        '# Codex subscription channel (ChatGPT plan auth via ~/.codex/auth.json)',
        '# Managed by mobius admin wizard; do not put api_key here.',
        '',
        '[features]',
        'apps = false',
        'enable_mcp_apps = false',
        '',
      ].join('\n');
      fs.writeFileSync(file, placeholder, { mode: 0o600 });
    }
    res.json({ ok: true, channel: CODEX_SUBSCRIPTION_CHANNEL, config_file: file });
  } catch (e) {
    res.status(500).json({ error: (e as Error)?.message || String(e) });
  }
});

// ── Codex 订阅认证文件上传 (向导用) ──
// 把用户本地已登录的 ~/.codex/auth.json 上传到服务器同名路径, 免设备码流程.
// 内容必须是含 OPENAI_API_KEY 或 tokens 字段的 JSON (codex login 产物结构), 校验后才落盘.
router.post('/model-access/codex-subscription/upload-auth', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const parsed = req.body;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      res.status(400).json({ error: 'auth.json 内容必须是 JSON 对象' });
      return;
    }
    // codex login 产物: {OPENAI_API_KEY: "..."} 或 {tokens: {access_token, refresh_token, ...}}
    const hasApiKey = typeof parsed.OPENAI_API_KEY === 'string' && parsed.OPENAI_API_KEY.length > 0;
    const tokens = parsed.tokens && typeof parsed.tokens === 'object' && !Array.isArray(parsed.tokens) ? parsed.tokens : null;
    const hasTokens = !!(tokens && typeof tokens.access_token === 'string' && typeof tokens.refresh_token === 'string');
    if (!hasApiKey && !hasTokens) {
      res.status(400).json({ error: '未识别的 auth.json: 缺少 OPENAI_API_KEY 或 tokens.access_token/refresh_token 字段' });
      return;
    }
    const dir = path.join(os.homedir(), '.codex');
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
    const file = path.join(dir, 'auth.json');
    fs.writeFileSync(file, JSON.stringify(parsed, null, 2) + '\n', { mode: 0o600 });
    res.json({ ok: true, auth_file: file, plan: typeof tokens?.account_plan === 'string' ? tokens.account_plan : null });
  } catch (e) {
    res.status(500).json({ error: (e as Error)?.message || String(e) });
  }
});

// ── Codex 模型接入 (TOML 配置, --profile 加载) ──
router.get('/model-access/codex', adminAuth, (_req: express.Request, res: express.Response) => {
  res.json(modelAccess.listCodexModels({ includeConfig: false }));
});

router.post('/model-access/codex', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    res.json(modelAccess.upsertCodexModel(req.body || {}));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

router.get('/model-access/codex/:key', adminAuth, (req: express.Request, res: express.Response) => {
  const row = modelAccess.findCodexModel(req.params.key, { includeConfig: true });
  if (!row) { res.status(404).json({ error: '模型配置不存在' }); return; }
  res.json(row);
});

router.put('/model-access/codex/:key', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    res.json(modelAccess.upsertCodexModel(req.body || {}, { existingKey: req.params.key as any }));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

router.delete('/model-access/codex/:key', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    if (req.params.key === 'mobiusdefault') {
      res.status(400).json({ error: 'mobiusdefault 默认 Codex 配置只能修改, 不能删除' });
      return;
    }
    const key = String(req.params.key || '');
    const sessionModel = modelAccess.sessionModelForCodexKey(key);
    // 同 Claude Code: 不再阻断删除, 仅在响应里附带受影响 active session 数.
    const usage = activeSessionUsageForModel(sessionModel);
    const ok = modelAccess.deleteCodexModel(key);
    if (!ok) { res.status(404).json({ error: '模型配置不存在' }); return; }
    res.json({ ok: true, affected_session_count: usage.count, session_model: sessionModel });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

// ── DeepSeek Harness 模型接入 (独立 Node 22 runtime, secret 不回传) ──
router.get('/model-access/deepseek-harness', adminAuth, (_req: express.Request, res: express.Response) => {
  res.json(modelAccess.listHarnessModels());
});

router.post('/model-access/deepseek-harness', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    res.json(modelAccess.upsertHarnessModel(req.body || {}));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

router.get('/model-access/deepseek-harness/:key', adminAuth, (req: express.Request, res: express.Response) => {
  const row = modelAccess.findHarnessModel(req.params.key);
  if (!row) { res.status(404).json({ error: '模型配置不存在' }); return; }
  res.json(row);
});

router.put('/model-access/deepseek-harness/:key', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    res.json(modelAccess.upsertHarnessModel(req.body || {}, { existingKey: req.params.key as any }));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

router.delete('/model-access/deepseek-harness/:key', adminAuth, (req: express.Request, res: express.Response) => {
  try {
    const key = String(req.params.key || '');
    const sessionModel = modelAccess.sessionModelForHarnessKey(key);
    const usage = activeSessionUsageForModel(sessionModel);
    const ok = modelAccess.deleteHarnessModel(key);
    if (!ok) { res.status(404).json({ error: '模型配置不存在' }); return; }
    res.json({ ok: true, affected_session_count: usage.count, session_model: sessionModel });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || String(e) });
  }
});

// ── Skill 与 Memory 备份/迁移 ──────────────────────────────────────────────
// 这一组是「自己的 Skill / Memory」入口, 普通用户也要能用 —— 所以挂 auth 而非 adminAuth,
// 由 service 按调用者身份收窄: 用户级只列自己的, 项目级普通用户只见自己可读的项目,
// 导出逐条过 canReadContextItem, 导入到项目级要求对该项目有写权限.
// 列出请求者可用于导出的 Skill / Memory 清单 (管理员: 用户级 = 自己 + 他人只读, 项目级 = 全部项目).
router.get('/skill-memory/inventory', auth, (req: express.Request, res: express.Response) => {
  try {
    const projects = Projects.listAll().map((p: any) => ({
      id: p.id, name: p.name, created_by: p.created_by,
    }));
    const user = adminReqUser(req);
    const inventory = skillMemoryMigration.buildInventory({
      userId: user.id,
      user,
      projects,
    });
    res.json(inventory);
  } catch (e) {
    res.status(500).json({ error: (e as Error).message || String(e) });
  }
});

// 按勾选的 memory_ids / skill_ids 生成 base64 字符串.
router.post('/skill-memory/export', auth, (req: express.Request, res: express.Response) => {
  const { memory_ids, skill_ids } = (req.body || {}) as { memory_ids?: unknown; skill_ids?: unknown };
  const user = adminReqUser(req);
  const result = skillMemoryMigration.buildExportBundle({
    userId: user.id,
    user,
    memoryIds: Array.isArray(memory_ids) ? memory_ids : [],
    skillIds: Array.isArray(skill_ids) ? skill_ids : [],
  });
  if (!result.ok) { res.status(400).json({ error: (result as any).error, skipped: (result as any).skipped }); return; }
  res.json(result);
});

// 预览备份字符串中的条目, 不写盘.
router.post('/skill-memory/preview', auth, (req: express.Request, res: express.Response) => {
  const { bundle } = (req.body || {}) as { bundle?: unknown };
  const result = skillMemoryMigration.previewBundle(bundle || '');
  if (!result.ok) { res.status(400).json({ error: (result as any).error }); return; }
  res.json(result);
});

// 把勾选条目导入到指定 scope: { scope: 'user'|'project', project_id?, indexes? }.
router.post('/skill-memory/import', auth, (req: express.Request, res: express.Response) => {
  const body = (req.body || {}) as {
    bundle?: unknown;
    target?: any;
    indexes?: unknown;
  };
  const { bundle, target, indexes } = body;
  if (!target || typeof target !== 'object') {
    res.status(400).json({ error: '请指定导入目标 (用户级 或 某项目)' });
    return;
  }
  if (target.scope === 'project') {
    const pid = String(target.project_id || '').trim();
    if (!pid) { res.status(400).json({ error: '请选择目标项目' }); return; }
    if (!Projects.findById(pid)) { res.status(404).json({ error: '目标项目不存在' }); return; }
  } else if (target.scope !== 'user') {
    res.status(400).json({ error: 'scope 必须是 user 或 project' });
    return;
  }
  const result = skillMemoryMigration.importBundle({
    requesterUserId: adminReqUser(req).id,
    user: adminReqUser(req),
    base64: bundle || '',
    target: {
      scope: target.scope,
      project_id: target.scope === 'project' ? String(target.project_id || '').trim() : null,
    },
    selectedIndexes: Array.isArray(indexes) ? indexes : null,
  });
  if (!result.ok) { res.status(400).json({ error: (result as any).error, skipped: (result as any).skipped }); return; }
  res.json(result);
});

// GET /api/admin/self-test: 跑一组 HTTP 只读冒烟, 返回 JSON 报告 (需要 admin 权限).
router.get('/self-test', adminAuth, async (_req: express.Request, res: express.Response) => {
  try {
    const { runSelfTest } = require('../../tests/self-test-lib');
    const r = await runSelfTest({
      base: `http://127.0.0.1:${process.env.MOBIUS_PORT || '33316'}`,
      doWrite: false,
      timeoutMs: 10000,
    });
    res.json(r);
  } catch (e: any) {
    res.status(500).json({ error: e?.message || '自检异常' });
  }
});

export = router;
