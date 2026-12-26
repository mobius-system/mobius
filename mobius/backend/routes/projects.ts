import express from 'express';
import fs from 'fs';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
// @ts-ignore — multer 没有 TS 类型声明
import multer from 'multer';
import { extractArchiveFile, removeIfExists, detectArchiveKind } from '../services/context-import-utils';
import { v4 as uuid } from 'uuid';
import { db } from '../../db';
import { auth, downloadAuth } from '../middleware/auth';
import { Projects } from '../repositories/projects';
import { ProjectMemberships, PROJECT_ROLE_LABELS } from '../repositories/project-memberships';
import { ProjectTodos } from '../repositories/project-todos';
import { Issues } from '../repositories/issues';
import { Researches } from '../repositories/researches';
import { Sessions } from '../repositories/sessions';
import { Skills } from '../repositories/skills';
import { Memories } from '../repositories/memories';
// @ts-ignore — service 仍是 .js
import {
  buildIssueContextPreview,
  buildIssueSelectionDefaults,
  buildProjectIssueContextPreview,
  buildProjectIssueSelectionDefaults,
  stripContextItemBodies,
  guestContextItems,
} from '../services/session-context';
import { Users } from '../repositories/users';
import { ProjectDeletionAudit, type ProjectDeletionImpact } from '../repositories/project-deletion-audit';
// @ts-ignore — service 仍是 .js
import { ensureGuidedDemoAssets } from '../services/guided-demo-assets';
import { searchDirectory } from '../services/user-directory';
// @ts-ignore — service 仍是 .js
import { defaultCodeServerWorkspace } from '../services/code-server-workspace';
import {
  FileOpError,
  validateNewName,
  assertNoSymlink,
  isDirEqualOrChild,
  copyEntryRecursive,
  contentDispositionAttachment,
  contentTypeFor,
} from '../services/project-file-ops';
import { resolveProjectPath } from '../services/project-path';
import { isWithin } from '../services/file-access';
import * as aimuxRemote from '../services/aimux-remote';
import { aimuxRemoteNameFromMeta, parsePcClientMetadata } from '../services/pc-client-context';
// @ts-ignore — service 仍是 .js
import {
  canReadProject,
  effectiveProjectRole,
  canReadIssue,
  canReadResearch,
  canReadSession,
  canManageProject,
  canCreateIssue,
  isHidden,
  normalizeProjectVisibility,
  projectAllowsReaderWrite,
  projectAccessPayload,
  setHidden,
  setProjectAccess,
  uniqStringList,
} from '../services/access-control';
// @ts-ignore — service 仍是 .js
import {
  UserProjectView,
  filterProjectListForUser,
  normalizeProjectSearch,
} from '../services/user-project-view';
import { searchProjectSessionMetadata } from '../services/project-session-search';
import { searchProjectHierarchy } from '../services/project-hierarchy-search';
import {
  projectDeletePolicy,
  type ProjectDeleteMode,
} from '../services/project-deletion-policy';
import { verifySensitiveActionPassword } from '../services/sensitive-action-auth';
// @ts-ignore — service 仍是 .js
import { recordAdminAuditIfCrossUser } from '../services/admin-audit';
import { getGuestConfig, saveGuestConfig, normalizeGuestConfig } from '../services/extension-guest-config';
import { resolveGuestModelForRole } from '../services/extension-guest-models';
import { getRsiConfig, saveRsiConfig } from '../services/extension-rsi-config';
import { configuredNutshellAIAgentConfig, nonAdminModelProvider, nutshellAIModelOption } from '../services/non-admin-model-provider';
import { assertGuestAgentAvailable } from '../services/extension-guest-agent';
// @ts-ignore — service 仍是 .js
import modelRegistry from '../services/model-registry';
import {
  APP_DIR,
  BACKEND_WORKER_LOG_DIR,
  UPLOAD_DIR,
  MOBIUS_SSH_FORWARD_USER,
  MOBIUS_SSH_PORT,
  MOBIUS_SSH_PRIVATE_KEY_PATH,
  MOBIUS_SSH_URL,
  VSCODE_WEB_URL,
  FORGOTTEN_FLAG_ISSUE_INTERVAL_MINUTES_MIN,
  FORGOTTEN_FLAG_RESEARCH_INTERVAL_MINUTES_MIN,
  FORGOTTEN_FLAG_INTERVAL_MINUTES_MAX,
  FORGOTTEN_FLAG_BACKOFF_MIN,
  FORGOTTEN_FLAG_BACKOFF_MAX,
  FORGOTTEN_FLAG_PATIENCE_MIN,
  FORGOTTEN_FLAG_PATIENCE_MAX,
  HIDDEN_FOLDER_NAME,
} from '../config';
// @ts-ignore — user-isolation 统一出口 (TS)
import { codeServerAllowedFor } from '../services/user-isolation';

const router = express.Router();
const GIT_SOURCES_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
type GitSourceCacheEntry = { expiresAt: number; scannedAt: string; source: any };
const gitSourceCache = new Map<string, GitSourceCacheEntry>();
const remotePathCache = new Map<string, { expiresAt: number; path: string }>();

function gitSourceCacheKey(remote: string, pathValue: string): string {
  return `${remote}\u0000${pathValue}`;
}

function isAbsoluteRemotePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value);
}

async function resolveAbsoluteRemotePath(remoteName: string, requestedPath: string): Promise<string> {
  const raw = requestedPath.trim() || '~';
  if (isAbsoluteRemotePath(raw)) return raw;
  const cacheKey = `${remoteName}\u0000${raw}`;
  const cached = remotePathCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.path;
  const browsed = await aimuxRemote.browseRemotePath(remoteName, raw, '10s');
  const resolved = String(browsed?.path || '').trim();
  if (!resolved || !isAbsoluteRemotePath(resolved)) {
    throw new Error('无法解析远端 Git 路径为绝对路径');
  }
  remotePathCache.set(cacheKey, { path: resolved, expiresAt: Date.now() + GIT_SOURCES_CACHE_TTL_MS });
  return resolved;
}
// 上传 ZIP 导入: 放宽到 200MB (解压后另有 inspectExtractedTree 的 1GB/5w 文件配额兜底).
const importZipUpload = multer({ dest: UPLOAD_DIR, limits: { fileSize: 200 * 1024 * 1024 } });
const MAIN_PROJECT_PORT_REL = path.join(HIDDEN_FOLDER_NAME, 'port_forward', 'main_project_port.txt');
// 多端口注册表: 一个前后端项目通常有多个对外端口 (前端/后端/认证中心/...),
// 单一 main_project_port.txt 装不下. ports.json 存带标签的端口列表, 读取时
// 向后兼容旧 txt (仅当 ports.json 不存在或为空时回落). 供前端"端口预览栏"消费.
const DEV_PORTS_REL = path.join(HIDDEN_FOLDER_NAME, 'port_forward', 'ports.json');

// 统一取当前用户 (auth 中间件已塞到 req.user)
function userOf(req: express.Request): any {
  return (req as any).user;
}

function normalizeRollbackHash(value: unknown): string {
  const hash = String(value || '').trim();
  if (!/^[0-9a-f]{7,40}$/i.test(hash)) return '';
  return hash;
}

function spawnProductOtherVersion(gitHash: string): { pid: number | undefined; log_path: string } {
  const logDir = BACKEND_WORKER_LOG_DIR;
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, 'deploy_other_version.log');
  const out = fs.openSync(logPath, 'a');
  const child = spawn('python3', ['start.py', '--detach', '--other-versions', gitHash], {
    cwd: APP_DIR,
    detached: true,
    stdio: ['ignore', out, out],
    env: process.env,
  });
  child.unref();
  // 子进程已通过 stdio 继承自己的 fd 副本, 父进程关闭自身引用防止 fd 泄漏 (长期运行致 EMFILE).
  fs.closeSync(out);
  return { pid: child.pid, log_path: logPath };
}

function normalizeProjectPort(value: unknown): number | null {
  const text = String(value ?? '').trim();
  if (!/^[0-9]{1,5}$/.test(text)) return null;
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

interface ParsedSshUrl {
  raw: string;
  host: string;
  port: number | null;
}

function parseMobiusSshUrl(value: unknown): ParsedSshUrl {
  const raw = String(value || '').trim();
  if (!raw) return { raw, host: '', port: null };

  if (/^ssh:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      return {
        raw,
        host: parsed.hostname || '',
        port: parsed.port ? normalizeProjectPort(parsed.port) : null,
      };
    } catch {
      return { raw, host: '', port: null };
    }
  }

  const withoutUser = raw.includes('@') ? raw.slice(raw.lastIndexOf('@') + 1) : raw;
  if (withoutUser.startsWith('[')) {
    const end = withoutUser.indexOf(']');
    const host = end > 0 ? withoutUser.slice(1, end) : '';
    const rest = end > 0 ? withoutUser.slice(end + 1) : '';
    const port = rest.startsWith(':') ? normalizeProjectPort(rest.slice(1)) : null;
    return { raw, host, port };
  }

  const lastColon = withoutUser.lastIndexOf(':');
  if (lastColon > 0 && withoutUser.indexOf(':') === lastColon) {
    const host = withoutUser.slice(0, lastColon).trim();
    const port = normalizeProjectPort(withoutUser.slice(lastColon + 1));
    return { raw, host, port };
  }

  return { raw, host: withoutUser.trim(), port: null };
}

function readSshPrivateKey(): { privateKey: string; privateKeyExists: boolean } {
  const keyPath = String(MOBIUS_SSH_PRIVATE_KEY_PATH || '').trim();
  if (!keyPath) return { privateKey: '', privateKeyExists: false };
  try {
    const stat = fs.statSync(keyPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 64 * 1024) {
      return { privateKey: '', privateKeyExists: false };
    }
    return { privateKey: fs.readFileSync(keyPath, 'utf8'), privateKeyExists: true };
  } catch {
    return { privateKey: '', privateKeyExists: false };
  }
}

function mainProjectPortPath(project: any): string {
  if (!project?.bind_path) return '';
  return path.join(project.bind_path, MAIN_PROJECT_PORT_REL);
}

// 一个开发端口条目: port 必填, label/kind 可选 (给前端 chip 显示用).
// kind 约定值: frontend / backend / api / db / admin / other (仅用于图标/配色, 不强校验).
interface DevPortEntry {
  port: number;
  label: string;
  kind: string;
}

function devPortsPath(project: any): string {
  if (!project?.bind_path) return '';
  return path.join(project.bind_path, DEV_PORTS_REL);
}

function coerceDevPortEntry(item: any): DevPortEntry | null {
  const port = normalizeProjectPort(item?.port);
  if (port === null) return null;
  const label = item?.label ? String(item.label).trim().slice(0, 40) : '';
  const kind = item?.kind ? String(item.kind).trim().slice(0, 20) : '';
  return { port, label, kind };
}

// 读取项目的开发端口列表. 优先 ports.json; 若 ports.json 缺失/损坏/为空, 回落
// 到旧 main_project_port.txt 的单端口 (兼容已部署的旧项目). 始终返回去重+校验过的数组.
function readDevPorts(project: any): DevPortEntry[] {
  const filePath = devPortsPath(project);
  if (filePath) {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed && Array.isArray(parsed.ports)) {
          // ports.json 存在且格式正确 → 以它为准 (即使空数组也尊重, 不回落旧 txt):
          // 用户主动清空 (DELETE 到空) 表示"不要端口了", 不该再暴露旧 txt 里残留的端口.
          // 仅当 ports.json 文件完全不存在时才回落 main_project_port.txt (兼容旧部署).
          const seen = new Set<number>();
          const out: DevPortEntry[] = [];
          for (const item of parsed.ports) {
            const entry = coerceDevPortEntry(item);
            if (!entry || seen.has(entry.port)) continue;
            seen.add(entry.port);
            out.push(entry);
          }
          return out;
        }
      }
    } catch {
      // ports.json 损坏: 落到旧 txt 兜底, 不抛错
    }
  }
  const legacy = mainProjectPortPath(project);
  if (legacy && fs.existsSync(legacy)) {
    try {
      const port = normalizeProjectPort(fs.readFileSync(legacy, 'utf8'));
      if (port !== null) return [{ port, label: '', kind: '' }];
    } catch {
      // 忽略
    }
  }
  return [];
}

function writeDevPorts(project: any, ports: DevPortEntry[]): void {
  const filePath = devPortsPath(project);
  if (!filePath) throw new Error('项目未配置 bind_path');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // 原子写: 先写临时文件再 rename, 避免 AI/前端并发写读到半截 JSON.
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ports, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function spawnProductHardReset(gitHash: string): { pid: number | undefined; log_path: string } {
  const logDir = BACKEND_WORKER_LOG_DIR;
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, 'hard_reset_version.log');
  const out = fs.openSync(logPath, 'a');
  const child = spawn('python3', ['start.py', '--detach', '--hard-reset', gitHash], {
    cwd: APP_DIR,
    detached: true,
    stdio: ['ignore', out, out],
    env: process.env,
  });
  child.unref();
  // 子进程已通过 stdio 继承自己的 fd 副本, 父进程关闭自身引用防止 fd 泄漏 (长期运行致 EMFILE).
  fs.closeSync(out);
  return { pid: child.pid, log_path: logPath };
}

// 在项目 bind_path 内解析子路径的逻辑已抽到 services/project-path.ts (便于单测穿越防护)。

function isProjectImportDemoBindPath(bindPath: unknown): boolean {
  const normalized = path.resolve(String(bindPath || '')).replace(/\\/g, '/');
  return normalized.endsWith('/imac-demo/todomvc-import');
}

function fileIncludes(absPath: string, marker: string): boolean {
  try {
    return fs.readFileSync(absPath, 'utf8').includes(marker);
  } catch {
    return false;
  }
}

function removePathIfExists(absPath: string, root: string, removed: string[]): void {
  if (!absPath || !isWithin(root, absPath)) return;
  if (!fs.existsSync(absPath)) return;
  fs.rmSync(absPath, { recursive: true, force: true });
  removed.push('/' + path.relative(root, absPath).replace(/\\/g, '/'));
}

function clearProjectImportUploadedSample(project: any): string[] {
  const resolved = resolveProjectPath(project.bind_path, '/');
  if ('error' in resolved) throw new Error(resolved.error);
  const { root } = resolved;
  const removed: string[] = [];

  removePathIfExists(path.join(root, 'vanilla-todomvc'), root, removed);
  removePathIfExists(path.join(root, 'vanilla-todomvc-upload-sample.zip'), root, removed);

  const rootLooksLikeSample = (
    fileIncludes(path.join(root, 'package.json'), 'vanilla-todomvc-upload-sample') ||
    fileIncludes(path.join(root, 'index.html'), 'todo-app') ||
    fileIncludes(path.join(root, 'src', 'app.js'), 'todoStorageKey')
  );

  if (rootLooksLikeSample) {
    for (const rel of ['index.html', 'package.json', 'src']) {
      removePathIfExists(path.join(root, rel), root, removed);
    }
  }

  return removed;
}

// 校验 bindPath：必须位于用户 work_dir 内；默认要求已存在且为目录。
// 新建项目可传 createIfMissing，在确认创建时同步创建目录。
// rawPath 可以是绝对路径（必须在 work_dir 下），或相对家目录的路径（如 "/imac-test"，会被解析到 work_dir 下）。
// 规范化 git 仓库数组：[{url, name?}, ...]。空 URL 项被丢弃；非数组抛错。
function normalizeGitRepos(raw: unknown): Array<{ url: string; name?: string }> | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) throw new Error('git 仓库列表格式错误');
  const out: Array<{ url: string; name?: string }> = [];
  for (const item of raw) {
    if (!item) continue;
    const url = typeof item === 'string' ? item : (typeof (item as any).url === 'string' ? (item as any).url : '');
    const trimmed = url.trim();
    if (!trimmed) continue;
    if (trimmed.length > 500) throw new Error('git 仓库地址过长');
    const name = (typeof item === 'object' && typeof (item as any).name === 'string') ? (item as any).name.trim().slice(0, 100) : '';
    out.push(name ? { url: trimmed, name } : { url: trimmed });
  }
  return out;
}

interface ResolveBindPathOptions {
  createIfMissing?: boolean;
}

function resolveBindPath(rawPath: unknown, userWorkDir: unknown, options: ResolveBindPathOptions = {}): string {
  if (rawPath === undefined || rawPath === null || rawPath === '') throw new Error('绑定路径为必填项');
  if (typeof rawPath !== 'string') throw new Error('绑定路径格式错误');
  if (!userWorkDir) throw new Error('用户尚未配置 work_dir, 无法绑定项目路径');
  const createIfMissing = !!options.createIfMissing;
  const userRoot = path.resolve(String(userWorkDir));
  let abs: string;
  if (path.isAbsolute(rawPath) && isWithin(userRoot, rawPath)) {
    abs = path.resolve(rawPath);
  } else {
    // 相对路径或相对家目录的伪绝对路径 (e.g. "/imac-test")
    abs = path.resolve(userRoot, rawPath.replace(/^\//, ''));
  }
  if (!isWithin(userRoot, abs)) throw new Error('绑定路径必须位于您的工作目录下');
  if (!fs.existsSync(abs)) {
    if (!createIfMissing) throw new Error('路径不存在');
    try {
      fs.mkdirSync(abs, { recursive: true });
    } catch (e) {
      throw new Error(`创建绑定路径失败: ${(e as Error).message}`);
    }
  }
  if (!fs.statSync(abs).isDirectory()) throw new Error('绑定路径必须是目录');
  return abs;
}

// 手动输入的绑定路径: 用户显式选择"不校验" —— 不检查是否目录 / 是否落在 work_dir 内,
// 把控制权完全交给用户. 仅做非空与(绝对路径)规范化.
// 合法的绝对路径若不存在则自动创建空目录 (符合"创建项目时路径不存在但合法则建空目录"):
// 否则项目建好了但绑定路径缺失, 后续建会话会报"项目绑定路径不存在". 相对路径不自动创建
// (会落在不可预测的 CWD 下), 保持原样返回.
function resolveBindPathManual(rawPath: unknown): string {
  if (rawPath === undefined || rawPath === null || rawPath === '') throw new Error('绑定路径为必填项');
  if (typeof rawPath !== 'string') throw new Error('绑定路径格式错误');
  const p = rawPath.trim();
  if (!p) throw new Error('绑定路径为必填项');
  const resolved = path.isAbsolute(p) ? path.resolve(p) : p;
  if (path.isAbsolute(resolved) && !fs.existsSync(resolved)) {
    try {
      fs.mkdirSync(resolved, { recursive: true });
    } catch (e) {
      throw new Error(`创建绑定路径失败: ${(e as Error).message}`);
    }
  }
  return resolved;
}

function removeDemoWorkspaceIfRequested(
  project: any,
  user: any,
  cleanupRequested: boolean,
): { removed: boolean; reason?: string; path?: string } {
  if (!cleanupRequested) return { removed: false };
  const bindPath = (project?.bind_path || '').trim();
  const workDir = (user?.work_dir || '').trim();
  if (!bindPath || !workDir) return { removed: false };

  const root = path.resolve(workDir);
  const demoRoot = path.resolve(root, 'imac-demo');
  const target = path.resolve(bindPath);
  const rel = path.relative(root, target);
  const isDemoPath = rel && !rel.startsWith('..') && !path.isAbsolute(rel) && rel.split(path.sep)[0] === 'imac-demo';
  if (!isDemoPath || target === root || target === demoRoot) {
    return { removed: false, reason: '非演示目录, 已跳过工作区清理' };
  }
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true });
    return { removed: true, path: target };
  }
  return { removed: false };
}

function normalizeIntervalMinutes(raw: unknown, label: string, min: number): number {
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error(`${label}必须是整数分钟`);
  if (n < min) throw new Error(`${label}不能小于 ${min} 分钟`);
  if (n > FORGOTTEN_FLAG_INTERVAL_MINUTES_MAX) {
    throw new Error(`${label}不能超过 ${FORGOTTEN_FLAG_INTERVAL_MINUTES_MAX} 分钟`);
  }
  return n;
}

function normalizeBackoff(raw: unknown, label: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${label}必须是数字`);
  if (n < FORGOTTEN_FLAG_BACKOFF_MIN) throw new Error(`${label}不能小于 ${FORGOTTEN_FLAG_BACKOFF_MIN}`);
  if (n > FORGOTTEN_FLAG_BACKOFF_MAX) throw new Error(`${label}不能超过 ${FORGOTTEN_FLAG_BACKOFF_MAX}`);
  return n;
}

function normalizePatience(raw: unknown, label: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error(`${label}必须是整数`);
  if (n < FORGOTTEN_FLAG_PATIENCE_MIN) throw new Error(`${label}不能小于 ${FORGOTTEN_FLAG_PATIENCE_MIN}`);
  if (n > FORGOTTEN_FLAG_PATIENCE_MAX) throw new Error(`${label}不能超过 ${FORGOTTEN_FLAG_PATIENCE_MAX}`);
  return n;
}

function accessList(body: any, snakeKey: string, camelKey: string): string[] {
  return uniqStringList(body?.[snakeKey] ?? body?.[camelKey]);
}

interface ProjectAccessBodyResult {
  visibility: unknown;
  allowUserIds: string[] | undefined;
  allowGroupIds: string[] | undefined;
}

function projectAccessBody(body: any = {}): ProjectAccessBodyResult {
  const maybeList = (snakeKey: string, camelKey: string): string[] | undefined => (
    Object.prototype.hasOwnProperty.call(body, snakeKey) || Object.prototype.hasOwnProperty.call(body, camelKey)
      ? accessList(body, snakeKey, camelKey)
      : undefined
  );
  return {
    visibility: body.visibility,
    allowUserIds: maybeList('allow_user_ids', 'allowUserIds'),
    allowGroupIds: maybeList('allow_group_ids', 'allowGroupIds'),
  };
}

const TODO_TITLE_MAX_LENGTH = 500;
const TODO_DESCRIPTION_MAX_LENGTH = 4000;
const EXTENSION_DISPLAY_NAME_MAX_LENGTH = 120;
const EXTENSION_DESCRIPTION_MAX_LENGTH = 1000;
const PROJECT_OVERVIEW_MAX_PROJECTS = 100;
const PROJECT_OVERVIEW_ITEM_LIMIT = 5;
const CLUSTER_OVERVIEW_RANGES_MS: Record<string, number> = {
  '1h': 60 * 60 * 1000,
  '4h': 4 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '48h': 48 * 60 * 60 * 1000,
  '72h': 72 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
  // 前端「全部」档 (TIME_RANGE_OPTIONS 的 'all'), 与前端保持一致 (10 年).
  all: 10 * 365 * 24 * 60 * 60 * 1000,
};

function hasOwn(obj: any, key: string): boolean {
  return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
}

function normalizeTodoTitle(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('待办标题格式错误');
  const title = raw.trim();
  if (!title) throw new Error('请填写待办标题');
  if (title.length > TODO_TITLE_MAX_LENGTH) throw new Error(`待办标题不能超过 ${TODO_TITLE_MAX_LENGTH} 字符`);
  return title;
}

function normalizeTodoDescription(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new Error('待办描述格式错误');
  if (raw.length > TODO_DESCRIPTION_MAX_LENGTH) throw new Error(`待办描述不能超过 ${TODO_DESCRIPTION_MAX_LENGTH} 字符`);
  return raw;
}

function normalizeTodoSortOrder(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error('待办排序值必须是整数');
  return n;
}

function boolFromBody(body: any, snakeKey: string, camelKey: string, fallback = false): boolean {
  if (hasOwn(body, snakeKey)) return !!body[snakeKey];
  if (hasOwn(body, camelKey)) return !!body[camelKey];
  return fallback;
}

function hasBoolField(body: any, snakeKey: string, camelKey: string): boolean {
  return hasOwn(body, snakeKey) || hasOwn(body, camelKey);
}

// 项目级默认模型偏好: 接受 null/空串 (表示"未指定, 跟系统默认"), 或 model-registry
// listSessionModelOptions() 暴露的某个 key. 不在白名单 → 抛 400.
function normalizeDefaultModel(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const allowed = modelRegistry.listSessionModelOptions().map((opt: any) => opt.key);
  if (!allowed.includes(trimmed)) {
    throw new Error(`默认模型偏好必须是可选模型之一: ${allowed.join(', ') || '(暂无可选模型)'}`);
  }
  return trimmed;
}

const PROJECT_CARD_BORDER_THEME_IDS = new Set([
  'auto',
  'neutral',
  'dark-gold',
  'dark-cyan',
  'latex-paper',
  'latex-violet',
  'emerald-copper',
]);

function normalizeProjectCardBorderTheme(raw: unknown): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return 'auto';
  if (!PROJECT_CARD_BORDER_THEME_IDS.has(trimmed)) {
    throw new Error('项目卡片边框主题不在候选列表中');
  }
  return trimmed;
}

function shapeProjectForUser(project: any, user: any, opts: { mutedIds?: Set<string> } = {}): any {
  if (!project) return project;
  const canCreate = canCreateIssue(user, project);
  // 当前用户在该项目的成员角色 (非成员为 null), 供前端区分"项目组成员"与"可见性读者".
  const membershipRole = user?.id ? effectiveProjectRole(user, project) : null;
  const muted = opts.mutedIds
    ? opts.mutedIds.has(project.id)
    : (user?.id ? UserProjectView.isMuted(user.id, project.id) : false);
  // 可见性单一来源 = 用户屏蔽 (muted, Store B). project_user_hidden (A) 已一次性迁移并入 mute,
  // user_resource_hides (C) 对 project 恒与 mute 同步写入 → 二者都冗余, 不再参与判定.
  // project.hidden (A) 仅保留给未登录回退 (实际不会出现).
  const hidden = user?.id ? !!muted : !!project.hidden;
  return {
    ...project,
    visibility: normalizeProjectVisibility(project.visibility, 'private'),
    access: projectAccessPayload(project.id),
    can_manage: canManageProject(user, project),
    project_role: membershipRole,
    is_project_member: !!membershipRole,
    can_create_issue: canCreate,
    can_create_session: projectAllowsReaderWrite(user, project, 'can_run_session'),
    can_create_research: canCreate && !!project.research_enabled,
    delete_policy: projectDeletePolicy(project, user),
    muted,
    muted_label: muted ? '已屏蔽' : null,
    hidden,
  };
}

async function stopProjectSessionsForUser(projectId: string, userId: string): Promise<void> {
  try {
    const { terminateBackgroundSession } = require('./sessions');
    const rows = db.prepare(`
      SELECT * FROM sessions_v2
      WHERE project_id = ? AND user_id = ? AND status = 'active'
    `).all(projectId, userId) as any[];
    for (const session of rows) {
      try { await terminateBackgroundSession(session, String(session.session_id)); } catch (e) {
        console.warn(`[project-membership] stop session failed ${session.session_id}: ${(e as Error).message}`);
      }
      try { db.prepare("UPDATE sessions_v2 SET agent_status = 'idle' WHERE session_id = ?").run(session.session_id); } catch {}
    }
  } catch (e) {
    console.warn(`[project-membership] stop sessions unavailable: ${(e as Error).message}`);
  }
}

function normalizeText(value: unknown, fallback: string, maxLength: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  return (text || fallback).slice(0, maxLength);
}

function writeFileExclusive(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { flag: 'wx' });
}

interface ExtensionSkeletonArgs {
  extensionName: string;
  displayName: unknown;
  description: unknown;
}

interface ExtensionManifest {
  name: string;
  display_name: string;
  description: string;
  version: string;
  rsi: { enable: boolean; rsi_issue: string; rsi_session: string; leading_prompt: string };
}

interface ExtensionSkeletonResult {
  extRoot: string;
  manifest: ExtensionManifest;
}

interface HttpError extends Error {
  statusCode?: number;
}

function createExtensionSkeleton({ extensionName, displayName, description }: ExtensionSkeletonArgs): ExtensionSkeletonResult {
  // 局部 require 以避免顶层导入未迁移的 .js service
  const { EXTENSION_ROOT } = require('../config');
  const { DEFAULT_RSI_LEADING_PROMPT } = require('../services/extension-manifest');
  const extRoot = path.join(EXTENSION_ROOT, extensionName);
  if (fs.existsSync(extRoot)) {
    throw Object.assign(new Error(`拓展目录已存在：mobius/extension/${extensionName}/`), { statusCode: 400 }) as HttpError;
  }

  const safeDisplayName = normalizeText(displayName, extensionName, EXTENSION_DISPLAY_NAME_MAX_LENGTH);
  const safeDescription = typeof description === 'string' ? description.trim().slice(0, EXTENSION_DESCRIPTION_MAX_LENGTH) : '';
  const manifest: ExtensionManifest = {
    name: extensionName,
    display_name: safeDisplayName,
    description: safeDescription,
    version: '0.1.0',
    // leading_prompt 写入真正的默认提示词: 留空会被归一化回落到默认, 但磁盘上写着 "" 会让人以为
    // 引导提示词是关掉的, 而实际上访客反馈原文会被直接喂给管理员 Agent.
    // Write the real default: a blank is normalized back to the default, but "" on disk reads as
    // "prompt disabled" while raw guest feedback is in fact handed straight to the admin agent.
    rsi: { enable: false, rsi_issue: '', rsi_session: '', leading_prompt: DEFAULT_RSI_LEADING_PROMPT },
  };

  fs.mkdirSync(path.join(extRoot, 'backend'), { recursive: true });
  fs.mkdirSync(path.join(extRoot, 'frontend'), { recursive: true });
  try {
    writeFileExclusive(path.join(extRoot, 'extension.json'), JSON.stringify(manifest, null, 2) + '\n');
    writeFileExclusive(path.join(extRoot, 'backend', 'extension_backend_handler.js'), `/**
 * ${extensionName}/backend/extension_backend_handler.js
 *
 * CommonJS handler for /api/ext. Keep it stateless and write only under ext_data_dir.
 */
const path = require('path');
const fs = require('fs/promises');

const STATE_FILE = 'state.json';

async function readState(file) {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

module.exports = async function extensionBackendHandler({
  username,
  display_name,
  ext_main_payload,
  ext_data_dir,
  extension_name,
  logger,
}) {
  const action = ext_main_payload && ext_main_payload.action;
  const stateFile = path.join(ext_data_dir, STATE_FILE);

  if (action === 'whoami') {
    return { ok: true, username, display_name, extension_name };
  }

  if (action === 'save_note') {
    const note = typeof ext_main_payload.note === 'string' ? ext_main_payload.note.slice(0, 2000) : '';
    const state = await readState(stateFile);
    state[username] = { note, updated_at: Date.now() };
    await fs.writeFile(stateFile, JSON.stringify(state, null, 2));
    logger && logger.info && logger.info('save_note', { username });
    return { ok: true };
  }

  if (action === 'load_note') {
    const state = await readState(stateFile);
    return { ok: true, note: state[username]?.note || '' };
  }

  return { ok: true, message: 'Hello from ${extensionName}', action: action || null };
};
`);
    writeFileExclusive(path.join(extRoot, 'frontend', 'index.html'), `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeDisplayName.replace(/[<>&]/g, '')}</title>
  <link rel="stylesheet" href="./styles.css">
</head>
<body>
  <main class="app">
    <section class="hero">
      <p class="eyebrow">Mobius Extension</p>
      <h1>${safeDisplayName.replace(/[<>&]/g, '')}</h1>
      <p class="description">${(safeDescription || `拓展 ${extensionName} 已创建，可以从这里继续开发前端与后端 handler。`).replace(/[<>&]/g, '')}</p>
    </section>

    <section class="panel">
      <div>
        <div class="label">当前拓展</div>
        <div class="value" id="extensionName">${extensionName}</div>
      </div>
      <div>
        <div class="label">当前用户</div>
        <div class="value" id="identity">-</div>
      </div>
      <textarea id="noteInput" placeholder="写一点只有你能看到的调试备注"></textarea>
      <div class="actions">
        <button id="saveBtn" type="button">保存备注</button>
        <button id="loadBtn" type="button">读取备注</button>
      </div>
      <div id="status" class="status"></div>
    </section>
  </main>
  <script type="module" src="./main.js"></script>
</body>
</html>
`);
    writeFileExclusive(path.join(extRoot, 'frontend', 'main.js'), `import { extCall, extName } from '/extension/_sdk/ext.js';

const identityEl = document.getElementById('identity');
const noteInput = document.getElementById('noteInput');
const saveBtn = document.getElementById('saveBtn');
const loadBtn = document.getElementById('loadBtn');
const statusEl = document.getElementById('status');

function setStatus(text, error = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', error);
}

async function refreshIdentity() {
  try {
    const data = await extCall({ action: 'whoami' });
    identityEl.textContent = data.display_name || data.username || '-';
    document.getElementById('extensionName').textContent = extName();
  } catch (err) {
    setStatus(err.message || '加载用户信息失败', true);
  }
}

async function saveNote() {
  try {
    await extCall({ action: 'save_note', note: noteInput.value });
    setStatus('已保存');
  } catch (err) {
    setStatus(err.message || '保存失败', true);
  }
}

async function loadNote() {
  try {
    const data = await extCall({ action: 'load_note' });
    noteInput.value = data.note || '';
    setStatus('已读取');
  } catch (err) {
    setStatus(err.message || '读取失败', true);
  }
}

saveBtn.addEventListener('click', saveNote);
loadBtn.addEventListener('click', loadNote);
refreshIdentity();
`);
    writeFileExclusive(path.join(extRoot, 'frontend', 'styles.css'), `:root {
  color-scheme: dark;
  font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  background: #0f172a;
  color: #e5e7eb;
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  background:
    radial-gradient(circle at 20% 20%, rgba(59, 130, 246, 0.22), transparent 32rem),
    linear-gradient(135deg, #0f172a 0%, #111827 52%, #172554 100%);
}

.app {
  width: min(920px, calc(100vw - 40px));
  margin: 0 auto;
  padding: 56px 0;
}

.hero {
  margin-bottom: 22px;
}

.eyebrow {
  margin: 0 0 10px;
  font-size: 12px;
  letter-spacing: 0;
  color: #93c5fd;
}

h1 {
  margin: 0;
  font-size: 34px;
  line-height: 1.15;
}

.description {
  max-width: 680px;
  color: #cbd5e1;
  line-height: 1.7;
}

.panel {
  display: grid;
  gap: 14px;
  padding: 18px;
  border: 1px solid rgba(148, 163, 184, 0.22);
  border-radius: 8px;
  background: rgba(15, 23, 42, 0.72);
}

.label {
  margin-bottom: 4px;
  font-size: 12px;
  color: #94a3b8;
}

.value {
  font-size: 14px;
  color: #f8fafc;
}

textarea {
  width: 100%;
  min-height: 120px;
  resize: vertical;
  border: 1px solid rgba(148, 163, 184, 0.28);
  border-radius: 8px;
  padding: 10px 12px;
  background: rgba(15, 23, 42, 0.88);
  color: #f8fafc;
  font: inherit;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

button {
  height: 34px;
  border: 1px solid rgba(96, 165, 250, 0.35);
  border-radius: 8px;
  padding: 0 14px;
  background: rgba(59, 130, 246, 0.18);
  color: #bfdbfe;
  cursor: pointer;
}

button:hover {
  background: rgba(59, 130, 246, 0.28);
}

.status {
  min-height: 18px;
  font-size: 12px;
  color: #86efac;
}

.status.error {
  color: #fca5a5;
}
`);
    return { extRoot, manifest };
  } catch (e) {
    try { fs.rmSync(extRoot, { recursive: true, force: true }); } catch {}
    throw e;
  }
}

function loadReadableProject(req: express.Request, res: express.Response, id: string, notFoundText = '项目未找到'): any | null {
  const user = userOf(req);
  const project = Projects.findById(id, user?.id);
  if (!project || !canReadProject(user, project)) {
    res.status(404).json({ error: notFoundText });
    return null;
  }
  recordAdminAuditIfCrossUser(user, 'read_project', 'project', project.id, project.created_by);
  return project;
}

function loadManageableProject(req: express.Request, res: express.Response, id: string): any | null {
  const user = userOf(req);
  const project = user?.role === 'admin' ? Projects.findById(id) : loadReadableProject(req, res, id);
  if (!project) {
    if (user?.role === 'admin') res.status(404).json({ error: '项目未找到' });
    return null;
  }
  if (user?.role !== 'admin' && !canManageProject(user, project)) {
    res.status(403).json({ error: '只有项目 owner/admin 可以修改项目待办' });
    return null;
  }
  return project;
}

function loadWritableProject(req: express.Request, res: express.Response, id: string): any | null {
  const project = loadReadableProject(req, res, id);
  if (!project) return null;
  const user = userOf(req);
  if (!projectAllowsReaderWrite(user, project, 'can_write_files')) {
    res.status(403).json({ error: '当前项目角色没有文件写入权限' });
    return null;
  }
  return project;
}

function deletionRequestAddress(req: express.Request): string {
  return String(req.ip || req.socket?.remoteAddress || '').trim();
}

function recordProjectDeletionAudit(args: {
  req: express.Request;
  actor: any;
  project: any;
  mode: ProjectDeleteMode | null;
  reason?: string;
  outcome: 'pending' | 'succeeded' | 'denied' | 'failed';
  failureCode?: string;
  impact: ProjectDeletionImpact;
}): number | null {
  try {
    return ProjectDeletionAudit.record({
      actorId: args.actor.id,
      actorSystemRole: args.actor.role || '',
      projectId: args.project.id,
      projectName: args.project.name || '',
      projectCreator: args.project.created_by || '',
      deletionMode: args.mode,
      reason: args.reason,
      outcome: args.outcome,
      failureCode: args.failureCode,
      impact: args.impact,
      requestIp: deletionRequestAddress(args.req),
    });
  } catch (error) {
    console.warn('[project-delete-audit] record failed:', (error as Error).message);
    if (args.outcome === 'pending') throw error;
    return null;
  }
}

const GIT_REPO_SCAN_MAX_DEPTH = 3;
const GIT_REPO_SCAN_MAX_DIRS = 500;
const GIT_COMMIT_LIMIT_DEFAULT = 12;
const GIT_COMMIT_LIMIT_MAX = 30;
const ARCHITECTURE_ISSUE_TITLE = '项目结构绘制';
const ARCHITECTURE_ISSUE_DESCRIPTION = [
  '自动生成或刷新项目系统结构剖析图。',
  `请分析当前项目结构，优先输出单文件 HTML/SVG 架构图到项目绑定路径下的 ${HIDDEN_FOLDER_NAME}/generated_figures/arch.html。`,
  '如需兼容截图或封面，也可以额外输出 arch.svg、arch.png、arch.jpg、arch.jpeg、arch.webp 等常见预览格式。',
].join('\n');
const ARCHITECTURE_FIGURE_EXTENSIONS = ['.html', '.htm', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'];
const GIT_FIELD_SEPARATOR = '\x1f';
const GIT_RECORD_SEPARATOR = '\x1e';
const PACKAGE_ZIP_RELATIVE_DIR = path.join(HIDDEN_FOLDER_NAME, 'package_zip');
const PACKAGE_SIZE_WARNING_BYTES = 500 * 1024 * 1024;
const GIT_SCAN_SKIP_DIRS = new Set([
  '.git',
  HIDDEN_FOLDER_NAME,
  '.cache',
  '.next',
  '.nuxt',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'target',
  'uploads',
  'vendor',
]);

function normalizeCommitLimit(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return GIT_COMMIT_LIMIT_DEFAULT;
  return Math.min(Math.max(Math.floor(n), 1), GIT_COMMIT_LIMIT_MAX);
}

function isWithinPath(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function packageZipDir(root: string): string {
  return path.join(root, PACKAGE_ZIP_RELATIVE_DIR);
}

function isPackageZipPath(root: string, target: string): boolean {
  return isWithinPath(packageZipDir(root), target);
}

function packageEntryType(dirent: fs.Dirent, absPath: string): 'symlink' | 'dir' | 'file' | 'other' {
  if (dirent.isSymbolicLink()) return 'symlink';
  if (dirent.isDirectory()) return 'dir';
  if (dirent.isFile()) return 'file';
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink()) return 'symlink';
    if (st.isDirectory()) return 'dir';
    if (st.isFile()) return 'file';
  } catch {}
  return 'other';
}

function safePackageName(name: unknown): string {
  const raw = String(name || 'project').trim() || 'project';
  const cleaned = raw
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return cleaned || 'project';
}

function normalizePackageEntryNames(rawNames: unknown): string[] {
  if (!Array.isArray(rawNames)) throw new Error('请选择要打包的文件或文件夹');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawNames) {
    const name = String(raw || '').trim();
    if (!name || name === '.' || name === '..') continue;
    if (name.includes('/') || name.includes('\\') || name.includes('\0')) {
      throw new Error('打包条目只能选择项目根目录下的表层文件或文件夹');
    }
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  if (out.length === 0) throw new Error('请至少选择一个文件或文件夹');
  return out;
}

function directorySizeWithoutPackageZip(root: string, target: string): number {
  if (isPackageZipPath(root, target)) return 0;
  let st: fs.Stats;
  try {
    st = fs.lstatSync(target);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink()) {
    try {
      return Buffer.byteLength(fs.readlinkSync(target));
    } catch {
      return 0;
    }
  }
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;
  let total = 0;
  let children: string[] = [];
  try {
    children = fs.readdirSync(target);
  } catch {
    return 0;
  }
  for (const child of children) {
    total += directorySizeWithoutPackageZip(root, path.join(target, child));
  }
  return total;
}

function projectPackageRoot(project: any): string {
  if (!project?.bind_path) throw new Error('项目未绑定路径');
  const root = path.resolve(project.bind_path);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error('项目绑定路径不存在或不是目录');
  return root;
}

interface PackageListEntry {
  name: string;
  type: 'symlink' | 'dir' | 'file' | 'other';
  size: number;
  modified: Date;
  default_selected: boolean;
  excluded_children: string[];
}

function listPackageEntries(project: any): { root: string; entries: PackageListEntry[] } {
  const root = projectPackageRoot(project);
  const entries = fs.readdirSync(root, { withFileTypes: true })
    .map((dirent): PackageListEntry | null => {
      const absPath = path.join(root, dirent.name);
      const type = packageEntryType(dirent, absPath);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(absPath);
      } catch {
        return null;
      }
      return {
        name: dirent.name,
        type,
        size: directorySizeWithoutPackageZip(root, absPath),
        modified: st.mtime,
        default_selected: dirent.name !== HIDDEN_FOLDER_NAME,
        excluded_children: dirent.name === HIDDEN_FOLDER_NAME ? [PACKAGE_ZIP_RELATIVE_DIR.replace(/\\/g, '/')] : [],
      } as PackageListEntry;
    })
    .filter((x): x is PackageListEntry => x !== null)
    .sort((a, b) => {
      const aDir = a.type === 'dir';
      const bDir = b.type === 'dir';
      if (aDir !== bDir) return aDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  return { root, entries };
}

interface PackageSelectionEntry {
  name: string;
  size: number;
}

interface EstimatePackageResult {
  names: string[];
  selected: PackageSelectionEntry[];
  total_size: number;
  warning_threshold: number;
  over_warning_threshold: boolean;
}

function estimatePackageSelection(project: any, rawNames: unknown): EstimatePackageResult {
  const root = projectPackageRoot(project);
  const names = normalizePackageEntryNames(rawNames);
  let totalSize = 0;
  const selected: PackageSelectionEntry[] = [];
  for (const name of names) {
    const absPath = path.join(root, name);
    if (!isWithinPath(root, absPath) || !fs.existsSync(absPath)) {
      throw new Error(`打包条目不存在: ${name}`);
    }
    const size = directorySizeWithoutPackageZip(root, absPath);
    selected.push({ name, size });
    totalSize += size;
  }
  return {
    names,
    selected,
    total_size: totalSize,
    warning_threshold: PACKAGE_SIZE_WARNING_BYTES,
    over_warning_threshold: totalSize > PACKAGE_SIZE_WARNING_BYTES,
  };
}

const PYTHON_ZIP_SCRIPT = String.raw`
import json
import os
import stat
import sys
import time
import zipfile

payload = json.load(sys.stdin)
root = os.path.abspath(payload["root"])
out_path = os.path.abspath(payload["out_path"])
names = payload["names"]
package_dir = os.path.realpath(os.path.join(root, "${HIDDEN_FOLDER_NAME}", "package_zip"))

def is_inside_package(path):
    real = os.path.realpath(path)
    return real == package_dir or real.startswith(package_dir + os.sep)

def zip_info(name, mode, is_dir=False, is_symlink=False):
    archive_name = name.replace(os.sep, "/")
    if is_dir and not archive_name.endswith("/"):
        archive_name += "/"
    info = zipfile.ZipInfo(archive_name, time.localtime()[:6])
    kind = stat.S_IFLNK if is_symlink else (stat.S_IFDIR if is_dir else stat.S_IFREG)
    info.external_attr = (kind | mode) << 16
    return info

def add_symlink(zf, abs_path, arcname):
    try:
        target = os.readlink(abs_path)
    except OSError:
        return
    zf.writestr(zip_info(arcname, 0o777, is_symlink=True), target)

def add_file(zf, abs_path, arcname):
    if is_inside_package(abs_path):
        return
    try:
        st = os.lstat(abs_path)
    except OSError:
        return
    mode = stat.S_IMODE(st.st_mode) or 0o644
    if stat.S_ISLNK(st.st_mode):
        add_symlink(zf, abs_path, arcname)
    elif stat.S_ISREG(st.st_mode):
        zf.write(abs_path, arcname)
    elif stat.S_ISDIR(st.st_mode):
        add_dir(zf, abs_path, arcname)

def add_dir(zf, abs_path, arcname):
    if is_inside_package(abs_path):
        return
    try:
        st = os.lstat(abs_path)
    except OSError:
        return
    zf.writestr(zip_info(arcname, stat.S_IMODE(st.st_mode) or 0o755, is_dir=True), b"")
    for current, dirs, files in os.walk(abs_path, topdown=True, followlinks=False):
        if is_inside_package(current):
            dirs[:] = []
            continue
        keep_dirs = []
        for dirname in dirs:
            child = os.path.join(current, dirname)
            child_arc = os.path.relpath(child, root)
            if is_inside_package(child):
                continue
            if os.path.islink(child):
                add_symlink(zf, child, child_arc)
            else:
                keep_dirs.append(dirname)
        dirs[:] = keep_dirs
        if current != abs_path:
            rel_dir = os.path.relpath(current, root)
            try:
                dir_st = os.lstat(current)
                zf.writestr(zip_info(rel_dir, stat.S_IMODE(dir_st.st_mode) or 0o755, is_dir=True), b"")
            except OSError:
                pass
        for filename in files:
            child = os.path.join(current, filename)
            child_arc = os.path.relpath(child, root)
            add_file(zf, child, child_arc)

compression = zipfile.ZIP_DEFLATED
os.makedirs(os.path.dirname(out_path), exist_ok=True)
with zipfile.ZipFile(out_path, "w", compression=compression, allowZip64=True) as zf:
    for name in names:
        abs_path = os.path.abspath(os.path.join(root, name))
        if not (abs_path == root or abs_path.startswith(root + os.sep)):
            raise SystemExit(f"invalid path: {name}")
        if not os.path.lexists(abs_path):
            raise SystemExit(f"missing path: {name}")
        add_file(zf, abs_path, name)
print(json.dumps({"ok": True, "size": os.path.getsize(out_path)}))
`;

interface CreatePackageZipResult extends EstimatePackageResult {
  file_name: string;
  file_path: string;
  zip_size: number | null;
}

function createPackageZip(project: any, rawNames: unknown): CreatePackageZipResult {
  const estimate = estimatePackageSelection(project, rawNames);
  const root = projectPackageRoot(project);
  const outDir = packageZipDir(root);
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  const fileName = `${safePackageName(project.name)}-${stamp}-${uuid().slice(0, 8)}.zip`;
  const outPath = path.join(outDir, fileName);
  const result = spawnSync('python3', ['-c', PYTHON_ZIP_SCRIPT], {
    input: JSON.stringify({ root, out_path: outPath, names: estimate.names }),
    encoding: 'utf8',
    timeout: 30 * 60 * 1000,
    maxBuffer: 1024 * 1024,
  });
  if (result.error) throw new Error(`创建压缩包失败: ${(result.error as Error).message}`);
  if (result.status !== 0) {
    const stderr = String(result.stderr || '').trim();
    const stdout = String(result.stdout || '').trim();
    throw new Error(stderr || stdout || `创建压缩包失败: python3 exited ${result.status}`);
  }
  return {
    ...estimate,
    file_name: fileName,
    file_path: outPath,
    zip_size: fs.existsSync(outPath) ? fs.statSync(outPath).size : null,
  };
}

interface GitRunOptions {
  timeout?: number;
  maxBuffer?: number;
}

interface GitRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status?: number;
  error?: string;
}

function runGit(cwd: string, args: string[], opts: GitRunOptions = {}): GitRunResult {
  try {
    const result = spawnSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout: opts.timeout || 5000,
      maxBuffer: opts.maxBuffer || 1024 * 1024,
    });
    const stdout = typeof result.stdout === 'string' ? result.stdout : '';
    const stderr = typeof result.stderr === 'string' ? result.stderr : '';
    if (result.error) {
      return { ok: false, stdout, stderr, error: (result.error as Error).message };
    }
    if (result.status !== 0) {
      return {
        ok: false,
        stdout,
        stderr,
        status: result.status ?? undefined,
        error: stderr.trim() || `git exited with status ${result.status}`,
      };
    }
    return { ok: true, stdout, stderr };
  } catch (e) {
    return { ok: false, stdout: '', stderr: '', error: (e as Error).message };
  }
}

interface GitActionSpec {
  label: string;
  args: string[];
  timeout: number;
}

const PROJECT_GIT_ACTIONS = Object.freeze<Record<string, GitActionSpec>>({
  pull: {
    label: '拉取',
    args: ['pull', '--ff-only'],
    timeout: 60 * 1000,
  },
  push: {
    label: '推送',
    args: ['push'],
    timeout: 60 * 1000,
  },
  stage: {
    label: '暂存',
    args: ['add', '-A'],
    timeout: 30 * 1000,
  },
});

function compactGitOutput(...parts: unknown[]): string {
  const text = parts.map((part) => String(part || '').trim()).filter(Boolean).join('\n');
  if (!text) return '';
  return text.length > 4000 ? `${text.slice(0, 4000)}\n...` : text;
}

function projectGitActionError(message: string, statusCode = 400): HttpError {
  return Object.assign(new Error(message), { statusCode }) as HttpError;
}

function runProjectGitAction(project: any, action: string): any {
  const spec = PROJECT_GIT_ACTIONS[action];
  if (!spec) {
    throw projectGitActionError('不支持的 Git 操作');
  }

  const discovered = discoverGitRepo(project.bind_path);
  if (!discovered.available) {
    throw projectGitActionError(discovered.reason || '绑定路径下未检测到 Git 仓库');
  }

  const result = runGit(discovered.repo_path!, spec.args, {
    timeout: spec.timeout,
    maxBuffer: 4 * 1024 * 1024,
  });
  const output = compactGitOutput(result.stdout, result.stderr);
  if (!result.ok) {
    throw projectGitActionError(
      `${spec.label}失败${result.error ? `: ${result.error}` : ''}${output ? `\n${output}` : ''}`,
      409,
    );
  }

  return {
    ok: true,
    action,
    label: spec.label,
    repo_path: discovered.repo_path,
    output,
    message: output ? `${spec.label}完成` : `${spec.label}完成，没有额外输出`,
    tracking: readProjectGitTracking(project, 12),
  };
}

function hasGitMarker(dir: string): boolean {
  try {
    return fs.existsSync(path.join(dir, '.git'));
  } catch {
    return false;
  }
}

function discoverNestedGitRepo(root: string): string | null {
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  const seen = new Set<string>();
  let scanned = 0;

  while (queue.length > 0 && scanned < GIT_REPO_SCAN_MAX_DIRS) {
    const { dir, depth } = queue.shift()!;
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    scanned += 1;

    if (hasGitMarker(resolved)) {
      const top = runGit(resolved, ['rev-parse', '--show-toplevel']);
      if (top.ok && top.stdout.trim()) {
        const repoPath = path.resolve(top.stdout.trim());
        if (isWithinPath(root, repoPath)) return repoPath;
      }
    }

    if (depth >= GIT_REPO_SCAN_MAX_DEPTH) continue;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(resolved, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || GIT_SCAN_SKIP_DIRS.has(entry.name)) continue;
      const child = path.join(resolved, entry.name);
      if (!isWithinPath(root, child)) continue;
      queue.push({ dir: child, depth: depth + 1 });
    }
  }
  return null;
}

interface DiscoveredGitRepo {
  available: boolean;
  bind_path?: string;
  repo_path?: string;
  source?: string;
  reason?: string;
}

function discoverGitRepo(bindPath: unknown): DiscoveredGitRepo {
  if (!bindPath) {
    return { available: false, reason: '项目未绑定路径' };
  }
  const root = path.resolve(String(bindPath));
  try {
    if (!fs.existsSync(root)) {
      return { available: false, bind_path: root, reason: '绑定路径不存在' };
    }
    if (!fs.statSync(root).isDirectory()) {
      return { available: false, bind_path: root, reason: '绑定路径不是目录' };
    }
  } catch (e) {
    return { available: false, bind_path: root, reason: `无法读取绑定路径: ${(e as Error).message}` };
  }

  const containing = runGit(root, ['rev-parse', '--show-toplevel']);
  if (containing.ok && containing.stdout.trim()) {
    return {
      available: true,
      bind_path: root,
      repo_path: path.resolve(containing.stdout.trim()),
      source: 'containing',
    };
  }

  const nested = discoverNestedGitRepo(root);
  if (nested) {
    return {
      available: true,
      bind_path: root,
      repo_path: nested,
      source: nested === root ? 'root' : 'nested',
    };
  }

  return { available: false, bind_path: root, reason: '绑定路径下未检测到 Git 仓库' };
}

interface GitStatusSummary {
  dirty_count: number;
  staged_count: number;
  unstaged_count: number;
  untracked_count: number;
}

function parseGitStatus(stdout: unknown): GitStatusSummary {
  const lines = String(stdout || '').split(/\r?\n/).filter(Boolean);
  const summary: GitStatusSummary = { dirty_count: lines.length, staged_count: 0, unstaged_count: 0, untracked_count: 0 };
  for (const line of lines) {
    if (line.startsWith('??')) {
      summary.untracked_count += 1;
      continue;
    }
    if (line[0] && line[0] !== ' ') summary.staged_count += 1;
    if (line[1] && line[1] !== ' ') summary.unstaged_count += 1;
  }
  return summary;
}

interface GitCommitInfo {
  hash: string;
  short_hash: string;
  author_name: string;
  author_email: string;
  date: string;
  relative_date: string;
  subject: string;
  refs: string[];
}

function parseGitCommits(stdout: unknown): GitCommitInfo[] {
  return String(stdout || '')
    .split(GIT_RECORD_SEPARATOR)
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const fields = record.split(GIT_FIELD_SEPARATOR);
      const refs = String(fields[7] || '')
        .split(',')
        .map((ref) => ref.trim())
        .filter(Boolean);
      return {
        hash: fields[0] || '',
        short_hash: fields[1] || '',
        author_name: fields[2] || '',
        author_email: fields[3] || '',
        date: fields[4] || '',
        relative_date: fields[5] || '',
        subject: fields[6] || '',
        refs,
      };
    })
    .filter((commit) => commit.hash);
}

function readProjectGitTracking(project: any, rawLimit: unknown): any {
  const limit = normalizeCommitLimit(rawLimit);
  const discovered = discoverGitRepo(project.bind_path);
  const base = {
    available: false,
    bind_path: discovered.bind_path || project.bind_path || '',
    repo_path: '',
    repo_name: '',
    source: discovered.source || '',
    branch: '',
    head: '',
    remote: '',
    dirty: false,
    dirty_count: 0,
    staged_count: 0,
    unstaged_count: 0,
    untracked_count: 0,
    commits: [] as GitCommitInfo[],
    updated_at: new Date().toISOString(),
  };
  if (!discovered.available) {
    return { ...base, reason: discovered.reason || '未检测到 Git 仓库' };
  }

  const repoPath = discovered.repo_path!;
  const branch = runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const head = runGit(repoPath, ['rev-parse', '--short', 'HEAD']);
  const remote = runGit(repoPath, ['config', '--get', 'remote.origin.url']);
  const status = runGit(repoPath, ['status', '--porcelain=v1'], { maxBuffer: 512 * 1024 });
  const log = runGit(repoPath, [
    'log',
    `-${limit}`,
    '--date=iso-strict',
    `--pretty=format:%H%x1f%h%x1f%an%x1f%ae%x1f%ad%x1f%ar%x1f%s%x1f%D%x1e`,
  ]);

  const statusSummary = status.ok ? parseGitStatus(status.stdout) : parseGitStatus('');
  const commits = log.ok ? parseGitCommits(log.stdout) : [];
  const logError = log.ok || /does not have any commits|bad default revision/i.test(log.error || '')
    ? ''
    : (log.error || '读取提交历史失败');

  return {
    ...base,
    available: true,
    repo_path: repoPath,
    repo_name: path.basename(repoPath),
    source: discovered.source || '',
    branch: branch.ok ? branch.stdout.trim() : '',
    head: head.ok ? head.stdout.trim() : '',
    remote: remote.ok ? remote.stdout.trim() : '',
    dirty: statusSummary.dirty_count > 0,
    ...statusSummary,
    commits,
    ...(logError ? { log_error: logError } : {}),
  };
}

interface ContextItemRow {
  id: string;
  scope: string;
  owner_id: string;
  name: string;
  description?: string | null;
}

function shapeContextItem(row: ContextItemRow): ContextItemRow {
  return {
    id: row.id,
    scope: row.scope,
    owner_id: row.owner_id,
    name: row.name,
    description: row.description || '',
  };
}

function idsAllowedByAvailable(raw: unknown, available: ContextItemRow[]): string[] {
  const allowed = new Set(available.map((item) => item.id));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of Array.isArray(raw) ? raw : []) {
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (!trimmed || !allowed.has(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

interface UserContextWhitelistPayload {
  skill_whitelist_enabled: boolean;
  builtin_skill_whitelist_enabled: boolean;
  memory_whitelist_enabled: boolean;
  skill_ids: string[];
  builtin_skill_ids: string[];
  memory_ids: string[];
  available_skills: ContextItemRow[];
  available_builtin_skills: ContextItemRow[];
  available_memories: ContextItemRow[];
  updated_at: string | null;
}

function buildUserContextWhitelistPayload(projectId: string, user: { id: string; username: string }): UserContextWhitelistPayload {
  const whitelist = Projects.getUserContextWhitelist(projectId, user.id);
  const availableSkills = Skills.listForUser(user.username).map(shapeContextItem);
  const availableBuiltinSkills = Skills.listBuiltin().map(shapeContextItem);
  const availableMemories = Memories.listForUser(user.username).map(shapeContextItem);
  const skillIds = Array.isArray(whitelist.skill_ids)
    ? idsAllowedByAvailable(whitelist.skill_ids, availableSkills)
    : [];
  const builtinSkillIds = Array.isArray(whitelist.builtin_skill_ids)
    ? idsAllowedByAvailable(whitelist.builtin_skill_ids, availableBuiltinSkills)
    : [];
  const memoryIds = Array.isArray(whitelist.memory_ids)
    ? idsAllowedByAvailable(whitelist.memory_ids, availableMemories)
    : [];
  return {
    skill_whitelist_enabled: Array.isArray(whitelist.skill_ids),
    builtin_skill_whitelist_enabled: Array.isArray(whitelist.builtin_skill_ids),
    memory_whitelist_enabled: Array.isArray(whitelist.memory_ids),
    skill_ids: skillIds,
    builtin_skill_ids: builtinSkillIds,
    memory_ids: memoryIds,
    available_skills: availableSkills,
    available_builtin_skills: availableBuiltinSkills,
    available_memories: availableMemories,
    updated_at: whitelist.updated_at || null,
  };
}

function findArchitectureIssue(projectId: string): any {
  return Issues.findByProjectAndTitle(projectId, ARCHITECTURE_ISSUE_TITLE);
}

function ensureArchitectureIssue(projectId: string, userId: string): { issue: any; created: boolean } {
  const existing = findArchitectureIssue(projectId);
  if (existing) return { issue: existing, created: false };
  const issueId = uuid().slice(0, 8);
  Issues.insert({
    id: issueId,
    project_id: projectId,
    title: ARCHITECTURE_ISSUE_TITLE,
    description: ARCHITECTURE_ISSUE_DESCRIPTION,
    created_by: userId,
    use_worktree: false,
    worktree_branch: '',
  } as any);
  return { issue: Issues.findById(issueId), created: true };
}

function toIdList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v: any) => String(v).trim()).filter(Boolean);
  if (typeof value === 'string' && value.length > 0) {
    return value.split(',').map((v) => v.trim()).filter(Boolean);
  }
  return [];
}

function contentTypeForFigure(file: string): string {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'text/html; charset=utf-8';
  if (ext === '.svg') return 'image/svg+xml; charset=utf-8';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.bmp') return 'image/bmp';
  return 'application/octet-stream';
}

function figureKind(file: string): 'html' | 'svg' | 'image' {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.svg') return 'svg';
  return 'image';
}

interface ArchitectureFigure {
  absPath: string;
  name: string;
  ext: string;
  stat: fs.Stats;
}

function findArchitectureFigure(project: any): ArchitectureFigure | null {
  const bindPath = (project?.bind_path || '').trim();
  if (!bindPath) return null;
  const dir = path.resolve(bindPath, HIDDEN_FOLDER_NAME, 'generated_figures');
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return null;
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile())
      .map((entry): ArchitectureFigure | null => {
        const absPath = path.join(dir, entry.name);
        const ext = path.extname(entry.name).toLowerCase();
        if (!ARCHITECTURE_FIGURE_EXTENSIONS.includes(ext)) return null;
        if (path.basename(entry.name, ext).toLowerCase() !== 'arch') return null;
        const stat = fs.statSync(absPath);
        return { absPath, name: entry.name, ext, stat };
      })
      .filter((x): x is ArchitectureFigure => x !== null)
      .sort((a, b) => {
        const pa = ARCHITECTURE_FIGURE_EXTENSIONS.indexOf(a.ext);
        const pb = ARCHITECTURE_FIGURE_EXTENSIONS.indexOf(b.ext);
        if (pa !== pb) return pa - pb;
        return b.stat.mtimeMs - a.stat.mtimeMs;
      });
    return entries[0] || null;
  } catch {
    return null;
  }
}

function readableProjectsForUser(user: any): any[] {
  return Projects.listAll(user.id).filter((project: any) => canReadProject(user, project));
}

function shapeProjectList(projects: any[], req: express.Request): any[] {
  const user = userOf(req);
  const mutedIds = UserProjectView.mutedIds(user.id);
  return projects.map((project) => shapeProjectForUser(project, user, { mutedIds }));
}

function auditAdminProjectList(req: express.Request, action: string, projects: any[]): void {
  const user = userOf(req);
  if (user?.role !== 'admin') return;
  if (!projects.some((project) => project.created_by && project.created_by !== user.id)) return;
  recordAdminAuditIfCrossUser(user, action, 'project', '*', '');
}

function projectSearchResults(req: express.Request): any[] {
  const user = userOf(req);
  const query = req.query.q ?? req.query.search ?? '';
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  return filterProjectListForUser(readableProjectsForUser(user), user, { query: String(query) } as any)
    .slice(0, limit);
}

function sendProjectSearch(req: express.Request, res: express.Response): void {
  const projects = projectSearchResults(req);
  auditAdminProjectList(req, 'search_projects', projects);
  res.json(shapeProjectList(projects, req));
}

function sendProjectHierarchySearch(req: express.Request, res: express.Response): void {
  const user = userOf(req);
  // ?project_id=: 限定在单个项目内搜索 (项目内页/搜索弹窗的范围切换); 缺省跨全部项目.
  const result = searchProjectHierarchy(req.query.q ?? req.query.search ?? '', user, req.query.project_id);
  const projects = result.projects.map((group) => group.project);
  auditAdminProjectList(req, 'search_project_hierarchy', projects);
  res.json({
    ...result,
    projects: result.projects.map((group) => ({
      ...group,
      project: shapeProjectForUser(group.project, user),
    })),
  });
}

function parseProjectOverviewIds(raw: unknown): string[] {
  const input = Array.isArray(raw) ? raw.join(',') : String(raw || '');
  const seen = new Set<string>();
  const ids: string[] = [];
  input.split(',').forEach((part) => {
    const id = part.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  });
  return ids.slice(0, PROJECT_OVERVIEW_MAX_PROJECTS);
}

function projectOverviewLimit(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isInteger(n)) return PROJECT_OVERVIEW_ITEM_LIMIT;
  return Math.min(Math.max(n, 1), 20);
}

function statusCounts(items: Array<{ status?: string }>): { total: number; active: number; completed: number } {
  let active = 0;
  let completed = 0;
  items.forEach((item) => {
    if (item?.status === 'completed') completed += 1;
    else active += 1;
  });
  return { total: items.length, active, completed };
}

function shapeOverviewItem(item: any): any {
  return {
    id: item.id,
    project_id: item.project_id,
    title: item.title,
    description: item.description,
    status: item.status,
    created_by: item.created_by,
    pinned: item.pinned,
    created_at: item.created_at,
    last_active: item.last_active,
    message_count: item.message_count,
    session_count: item.session_count,
    running_session_count: item.running_session_count,
    chief_count: item.chief_count,
    starred: item.starred,
    visibility: item.visibility,
  };
}

function createSessionBucket(ids: Set<string>): Record<string, any[]> {
  const bucket: Record<string, any[]> = {};
  ids.forEach((id) => { bucket[id] = []; });
  return bucket;
}

function clusterOverviewRange(raw: unknown): { key: string; ms: number } {
  const key = String(raw || '24h');
  return { key: CLUSTER_OVERVIEW_RANGES_MS[key] ? key : '24h', ms: CLUSTER_OVERVIEW_RANGES_MS[key] || CLUSTER_OVERVIEW_RANGES_MS['24h'] };
}

function overviewActivityMs(item: any): number {
  const value = item?.last_session_activity_at || item?.last_active || item?.updated_at || item?.created_at;
  const ms = new Date(value || 0).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function rowsForProjects(table: 'issues' | 'researches', projectIds: string[]): any[] {
  if (projectIds.length === 0) return [];
  const alias = table === 'issues' ? 'i' : 'r';
  const rows: any[] = [];
  for (let offset = 0; offset < projectIds.length; offset += 100) {
    const chunk = projectIds.slice(offset, offset + 100);
    const placeholders = chunk.map(() => '?').join(',');
    rows.push(...db.prepare(`
      SELECT ${alias}.*, u.display_name AS created_by_name, u.username AS created_by_username
      FROM ${table} ${alias}
      LEFT JOIN users u ON ${alias}.created_by = u.id
      WHERE ${alias}.project_id IN (${placeholders})
      ORDER BY ${alias}.last_active DESC
    `).all(...chunk));
  }
  return rows;
}

// 点阵纵观首屏快照：项目、父级与时间窗口内的会话一次返回。旧实现对每个项目分别请求
// issues / researches / sessions-overview（3 × N 个 HTTP 请求），大项目还会把数百个父级 ID
// 拼进 URL。批量快照在服务端按至多 100 个项目一批完成查询、权限过滤和分桶；前端首屏
// 与轮询都只需一个请求，也不会因项目总数超过 100 而静默漏掉活跃数据。
router.get('/cluster-overview', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const { key: range, ms: rangeMs } = clusterOverviewRange(req.query.range);
  const sinceMs = Date.now() - rangeMs;
  const sinceIso = new Date(sinceMs).toISOString();
  const readableProjects = filterProjectListForUser(readableProjectsForUser(user), user, { showAll: true })
    .filter((project: any) => !isHidden(user.id, 'project', project.id));
  const activeProjects = readableProjects
    .filter((project: any) => overviewActivityMs(project) >= sinceMs);
  const projectIds = activeProjects.map((project: any) => String(project.id));

  const readableIssues = rowsForProjects('issues', projectIds)
    .filter((issue: any) => canReadIssue(user, issue));
  const readableResearches = rowsForProjects('researches', projectIds)
    .filter((research: any) => canReadResearch(user, research));
  const issuesById = new Map(readableIssues.map((issue: any) => [String(issue.id), issue]));
  const researchesById = new Map(readableResearches.map((research: any) => [String(research.id), research]));
  const sessions = Sessions.listActiveForProjectsSince(projectIds, sinceIso, 500)
    .filter((session: any) => {
      if (!canReadSession(user, session)) return false;
      if (session.scope_type === 'issue') return issuesById.has(String(session.issue_id || ''));
      if (session.scope_type === 'research') return researchesById.has(String(session.research_id || ''));
      return false;
    });

  const graphs: Record<string, any> = {};
  activeProjects.forEach((project: any) => {
    graphs[project.id] = { issues: [], researches: [], sessionsByIssue: {}, sessionsByResearch: {} };
  });
  sessions.forEach((session: any) => {
    const graph = graphs[String(session.project_id || '')];
    if (!graph) return;
    if (session.scope_type === 'issue') {
      const parentId = String(session.issue_id || '');
      if (!graph.sessionsByIssue[parentId]) graph.sessionsByIssue[parentId] = [];
      graph.sessionsByIssue[parentId].push(session);
    } else if (session.scope_type === 'research') {
      const parentId = String(session.research_id || '');
      if (!graph.sessionsByResearch[parentId]) graph.sessionsByResearch[parentId] = [];
      graph.sessionsByResearch[parentId].push(session);
    }
  });
  readableIssues.forEach((issue: any) => {
    const graph = graphs[String(issue.project_id || '')];
    const bucket = graph?.sessionsByIssue?.[String(issue.id)] || [];
    if (!graph || bucket.length === 0) return;
    graph.issues.push(shapeOverviewItem({
      ...issue,
      session_count: bucket.length,
      running_session_count: bucket.filter((session: any) => session.agent_status === 'running').length,
    }));
  });
  readableResearches.forEach((research: any) => {
    const graph = graphs[String(research.project_id || '')];
    const bucket = graph?.sessionsByResearch?.[String(research.id)] || [];
    if (!graph || bucket.length === 0) return;
    graph.researches.push(shapeOverviewItem({
      ...research,
      session_count: bucket.length,
      running_session_count: bucket.filter((session: any) => session.agent_status === 'running').length,
      chief_count: bucket.filter((session: any) => session.research_role === 'chief_researcher').length,
    }));
  });

  auditAdminProjectList(req, 'cluster_overview_projects', activeProjects);
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({
    range,
    generated_at: new Date().toISOString(),
    projects: shapeProjectList(readableProjects, req),
    graphs,
  });
});

router.get('/overview', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const ids = parseProjectOverviewIds(req.query.ids);
  const limit = projectOverviewLimit(req.query.limit);
  if (ids.length === 0) { res.json({}); return; }

  const result: Record<string, any> = {};
  const auditedProjects: any[] = [];
  ids.forEach((projectId) => {
    const project = Projects.findById(projectId);
    if (!project || !canReadProject(user, project) || isHidden(user.id, 'project', project.id)) return;
    auditedProjects.push(project);
    const readableIssues = Issues.listForProject(project.id, undefined, user?.id)
      .filter((issue: any) => canReadIssue(user, issue));
    const readableResearches = project.research_enabled
      ? Researches.listForProject(project.id)
        .filter((research: any) => canReadResearch(user, research))
      : [];
    result[project.id] = {
      issue_counts: statusCounts(readableIssues),
      research_counts: statusCounts(readableResearches),
      issues: readableIssues.slice(0, limit).map(shapeOverviewItem),
      researches: readableResearches.slice(0, limit).map(shapeOverviewItem),
    };
  });
  auditAdminProjectList(req, 'overview_projects', auditedProjects);
  res.json(result);
});

router.get('/:id/sessions-overview', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const projectId = String(req.params.id);
  const project = Projects.findById(projectId);
  if (!project) { res.status(404).json({ error: '未找到' }); return; }
  if (!canReadProject(user, project) || isHidden(user.id, 'project', project.id)) {
    res.status(404).json({ error: '未找到' });
    return;
  }

  const requestedIssueIds = parseProjectOverviewIds(req.query.issue_ids ?? req.query.issueIds);
  const requestedResearchIds = project.research_enabled
    ? parseProjectOverviewIds(req.query.research_ids ?? req.query.researchIds)
    : [];
  const readableIssueIds = new Set<string>();
  requestedIssueIds.forEach((issueId) => {
    const issue = Issues.findById(issueId, user?.id);
    if (!issue || String(issue.project_id) !== project.id || !canReadIssue(user, issue)) return;
    readableIssueIds.add(issueId);
  });
  const readableResearchIds = new Set<string>();
  requestedResearchIds.forEach((researchId) => {
    const research = Researches.findById(researchId);
    if (!research || String(research.project_id) !== project.id || !canReadResearch(user, research)) return;
    readableResearchIds.add(researchId);
  });
  const issues = createSessionBucket(readableIssueIds);
  const researches = createSessionBucket(readableResearchIds);

  const previewLimit = Math.max(1, Math.min(Number(req.query.preview_limit ?? req.query.previewLimit) || 4, 500));
  const sessions = Sessions.listActiveForProjectCardIds(project.id, [...readableIssueIds], [...readableResearchIds], previewLimit);
  sessions.forEach((session: any) => {
    if (!canReadSession(user, session)) return;
    if (session.scope_type === 'issue') {
      const issueId = String(session.issue_id || '');
      if (!readableIssueIds.has(issueId)) return;
      issues[issueId].push(session);
      return;
    }
    if (session.scope_type === 'research') {
      const researchId = String(session.research_id || '');
      if (!readableResearchIds.has(researchId)) return;
      researches[researchId].push(session);
    }
  });

  auditAdminProjectList(req, 'overview_project_sessions', [project]);
  res.json({ issues, researches });
});

// 项目页「列表」密度: 按活跃顺序返回项目内的会话 (scope=issue|research), 而不是父级任务/研究.
// Project page list density: sessions of one scope ordered by activity instead of parent items.
router.get('/:id/sessions', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const projectId = String(req.params.id);
  const project = Projects.findById(projectId);
  if (!project || !canReadProject(user, project) || isHidden(user.id, 'project', project.id)) {
    res.status(404).json({ error: '未找到' });
    return;
  }

  const scope: 'issue' | 'research' = String(req.query.scope || '') === 'research' ? 'research' : 'issue';
  if (scope === 'research' && !project.research_enabled) {
    res.json({ sessions: [], truncated: false });
    return;
  }
  const rawLimit = Number(req.query.limit || 500);
  const limit = Math.max(1, Math.min(500, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 500));

  // 父级可读性: 会话本身可见但父级不可见的行不返回 (与会话搜索同口径).
  // Parent readability: skip sessions whose parent issue/research is not readable.
  const readableIssueIds = new Set(Issues.listForProject(project.id, undefined, user?.id)
    .filter((issue: any) => canReadIssue(user, issue))
    .map((issue: any) => String(issue.id)));
  const readableResearchIds = new Set(Researches.listForProject(project.id)
    .filter((research: any) => canReadResearch(user, research))
    .map((research: any) => String(research.id)));

  // 权限过滤会丢弃部分行, 多取一段再截断, 避免结果被挤空.
  // Permission filtering may drop rows; over-fetch a little before truncating.
  const rows = Sessions.listByProjectScopeActivity(projectId, scope, Math.min(1000, limit * 2) + 1)
    .filter((session: any) => {
      if (!canReadSession(user, session)) return false;
      if (session.scope_type === 'issue') return readableIssueIds.has(String(session.issue_id || ''));
      return readableResearchIds.has(String(session.research_id || ''));
    });

  const sessions = rows.slice(0, limit).map((session: any) => ({
    session_id: session.session_id,
    name: session.name || '',
    scope_type: session.scope_type,
    issue_id: session.issue_id || null,
    research_id: session.research_id || null,
    research_role: session.research_role || null,
    status: session.status,
    agent_status: session.agent_status,
    created_at: session.created_at,
    completed_at: session.completed_at,
    last_active: session.last_active,
    message_count: Number(session.message_count || 0),
    user_display_name: session.user_display_name || '',
    parent_title: session.parent_title || '',
    parent_status: session.parent_status || null,
  }));

  auditAdminProjectList(req, 'list_project_sessions', [project]);
  res.json({ sessions, truncated: rows.length > limit });
});

router.get('/:id/session-matches', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const projectId = String(req.params.id);
  const project = Projects.findById(projectId);
  if (!project || !canReadProject(user, project) || isHidden(user.id, 'project', project.id)) {
    res.status(404).json({ error: '未找到' });
    return;
  }

  const result = searchProjectSessionMetadata(projectId, req.query.q, user);
  auditAdminProjectList(req, 'search_project_sessions', [project]);
  res.json(result);
});

router.get('/', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  if (normalizeProjectSearch(req.query.q ?? req.query.search ?? '')) {
    return sendProjectSearch(req, res);
  }
  // ?all=true: 跳过 user_view_prefs.hide_others_projects, 让当前用户拿到自己可见的全部项目
  // (默认 /api/projects 仍然尊重该偏好, 用于 chip 筛选等窄视角场景).
  const showAll = String(req.query.all || '').toLowerCase() === 'true' || req.query.all === '1';
  const projects = filterProjectListForUser(readableProjectsForUser(user), user, { showAll })
    .filter((project: any) => !isHidden(user.id, 'project', project.id));
  auditAdminProjectList(req, 'list_projects', projects);
  res.json(shapeProjectList(projects, req));
});

router.get('/search', auth, sendProjectSearch);
router.get('/hierarchy-search', auth, sendProjectHierarchySearch);

router.get('/view-prefs', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  res.json(UserProjectView.getPrefs(user.id));
});

router.patch('/view-prefs', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  if (!hasBoolField(req.body || {}, 'hide_others_projects', 'hideOthersProjects')) {
    return res.status(400).json({ error: 'hide_others_projects 必须是布尔值' });
  }
  res.json(UserProjectView.setPrefs(user.id, {
    hideOthersProjects: boolFromBody(req.body || {}, 'hide_others_projects', 'hideOthersProjects'),
  }));
});

router.get('/muted', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const mutedIds = UserProjectView.mutedIds(user.id);
  const projects = readableProjectsForUser(user).filter((project: any) => mutedIds.has(project.id));
  res.json(shapeProjectList(projects, req));
});

router.post('/', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const {
    name,
    description,
    bindPath,
    bindPathManual,
    gitRepos,
    defaultUseWorktree,
    researchEnabled,
    guidedDemoKind,
    kind,
    extensionName,
  } = (req.body || {}) as {
    name?: string;
    description?: string;
    bindPath?: string;
    bindPathManual?: boolean;
    gitRepos?: unknown;
    defaultUseWorktree?: boolean;
    researchEnabled?: boolean;
    guidedDemoKind?: string;
    kind?: string;
    extensionName?: string;
  };
  if (bindPathManual && user.role !== 'admin') {
    return res.status(403).json({ error: '只有管理员可以使用手动绑定路径' });
  }
  if (!name) return res.status(400).json({ error: '请填写项目名称' });
  const visibility = normalizeProjectVisibility(req.body?.visibility, 'private');
  const canPostIssue = boolFromBody(req.body || {}, 'can_post_issue', 'canPostIssue', false);
  const canRunSession = boolFromBody(req.body || {}, 'can_run_session', 'canRunSession', false);
  // 创建时一并加入的首批项目组成员; 支持 members (带角色, 优先) 或 member_user_ids (全 developer). 排除创建者本人.
  const rawMembers = req.body?.members;
  const members = Array.isArray(rawMembers)
    ? (rawMembers as any[])
        .map((m: any) => ({
          user_id: String(m?.user_id ?? m?.userId ?? '').trim(),
          role: String(m?.role || 'developer').trim() || 'developer',
        }))
        .filter((m: { user_id: string; role: string }) => m.user_id && m.user_id !== user.id)
    : null;
  const rawMemberIds = req.body?.member_user_ids ?? req.body?.memberUserIds;
  const memberUserIds = !members && Array.isArray(rawMemberIds)
    ? Array.from(new Set((rawMemberIds as any[]).map((x: any) => String(x || '').trim()).filter((u: string) => u && u !== user.id)))
    : [];

  // ── 莫比乌斯拓展项目 ──────────────────────────────────────────────────────
  if (kind === 'extension') {
    if (user.role !== 'admin') {
      return res.status(403).json({ error: '只有管理员可以创建莫比乌斯拓展项目' });
    }
    if (hasBoolField(req.body || {}, 'can_post_issue', 'canPostIssue')
      || hasBoolField(req.body || {}, 'can_run_session', 'canRunSession')) {
      return res.status(400).json({ error: '拓展项目的写权限开关由系统管理, 不可手动修改' });
    }
    if (req.body?.default_model !== undefined || req.body?.defaultModel !== undefined) {
      return res.status(400).json({ error: '拓展项目的默认模型偏好由 manifest 管理, 不可手动修改' });
    }
    const registry = require('../services/extension-registry');
    const normalizedExtensionName = typeof extensionName === 'string' ? extensionName.trim().toLowerCase() : '';
    if (!normalizedExtensionName || !registry.EXT_NAME_RE.test(normalizedExtensionName)) {
      return res.status(400).json({ error: '拓展标识名格式不符：需以小写字母开头，可含小写字母、数字和连字符，1-32字符' });
    }
    try {
      createExtensionSkeleton({
        extensionName: normalizedExtensionName,
        displayName: name,
        description,
      });
      const reloadResult = registry.reload();
      const project = Projects.findByExtensionName(normalizedExtensionName, user.id);
      if (!project) {
        const error = reloadResult?.errors?.find((item: any) => item?.name === normalizedExtensionName)?.error || '拓展注册失败';
        return res.status(500).json({ error });
      }
      // 扫描落库时只认兜底管理员, 这里把所有权交给真正点创建的管理员 (created_by 即所有者).
      Projects.transferOwnership(project.id, user.id);
      setProjectAccess(project.id, { ...projectAccessBody(req.body), visibility });
      return res.json({
        ...shapeProjectForUser(Projects.findById(project.id, user.id), user),
        extension_reload: reloadResult,
      });
    } catch (e) {
      const err = e as HttpError;
      return res.status(err.statusCode || 500).json({ error: '创建拓展项目失败：' + err.message });
    }
  }

  // ── 普通 / Research 项目 ──────────────────────────────────────────────────
  let resolvedPath = '';
  let repos: Array<{ url: string; name?: string }> = [];
  let normalizedDefaultModel: string | null | undefined;
  try {
    resolvedPath = bindPathManual
      ? resolveBindPathManual(bindPath)
      : resolveBindPath(bindPath, user.work_dir, { createIfMissing: true });
    repos = normalizeGitRepos(gitRepos) || [];
    normalizedDefaultModel = normalizeDefaultModel(req.body?.default_model ?? req.body?.defaultModel);
  } catch (e) {
    return res.status(400).json({ error: (e as Error).message });
  }
  const projectId = uuid().slice(0, 8);
  // 未显式传则默认 true (保持存量行为: 新建 Issue 时 worktree 勾选框默认打钩)
  let defWt = defaultUseWorktree === undefined ? true : !!defaultUseWorktree;
  const nextResearchEnabled = researchEnabled === undefined ? false : !!researchEnabled;
  // 项目级规则: Research 启用时强制禁用 worktree (research 流程不走 worktree)
  if (nextResearchEnabled) defWt = false;
  // 项目级规则: 自迭代项目 (bind_path === APP_DIR, 即 is_self_develop) 强制禁用 worktree ——
  // 莫比乌斯自身源码仓由 PM2 单进程托管, agent 必须直接在主 checkout 上改再用 `python3 start.py`
  // 部署; worktree 会切到独立工作副本导致部署拿不到改动.
  if (resolvedPath && APP_DIR && path.resolve(resolvedPath) === path.resolve(APP_DIR)) defWt = false;
  try {
    Projects.insert({
      id: projectId,
      name,
      description,
      createdBy: user.id,
      bindPath: resolvedPath,
      bindPathManual: !!bindPathManual,
      gitRepos: repos as any,
      defaultUseWorktree: defWt,
      researchEnabled: nextResearchEnabled,
      visibility: visibility as any,
      canPostIssue,
      canRunSession,
      defaultModel: normalizedDefaultModel,
      memberUserIds,
      members: members || undefined,
    });
  } catch (e) {
    return res.status(400).json({ error: (e as Error).message || '创建项目失败' });
  }
  setProjectAccess(projectId, { ...projectAccessBody(req.body), visibility });
  const project = Projects.findById(projectId, user.id);
  const guidedKind = typeof guidedDemoKind === 'string' ? guidedDemoKind.trim() : '';
  let guidedDemoAssets: any = null;
  if (guidedKind) {
    guidedDemoAssets = ensureGuidedDemoAssets({ kind: guidedKind, project, user });
    if (!guidedDemoAssets.ok) {
      try {
        Skills.deleteForProject(projectId);
        Memories.deleteForProject(projectId);
        removeDemoWorkspaceIfRequested(project, user, true);
        Projects.delete(projectId);
      } catch {}
      return res.status(400).json({ error: guidedDemoAssets.error || '演示项目资料准备失败' });
    }
  }
  res.json({ ...shapeProjectForUser(project, user), guided_demo_assets: guidedDemoAssets });
});

// ===== 项目组成员管理 (project membership) =====
// 与"项目可见性 / allowlist"是两个层次: 成员是协作层 (有角色, 可读可写可管理),
// 可见性是共享层 (只读). 写操作统一要求 owner/manager (canManage); reader 仅能 GET 列表.

router.get('/:id/members', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const id = String(req.params.id);
  const project = Projects.findById(id);
  if (!project || (user.role !== 'admin' && !canReadProject(user, project))) return res.status(404).json({ error: '未找到' });
  const dbRole = ProjectMemberships.roleFor(id, user.id);
  const actorRole = dbRole || (project.created_by === user.id ? 'owner' : null);
  res.json({
    members: ProjectMemberships.list(id),
    counts: ProjectMemberships.counts(id),
    can_manage: ProjectMemberships.canManage(id, user),
    actor_role: actorRole,
    role_labels: PROJECT_ROLE_LABELS,
  });
});

// 项目团队管理者可搜的候选员工; 只返回 id/display_name/already_member,
// 绝不暴露 password/work_dir/preference/管理员字段.
// 名册查询走 services/user-directory: 管理员可包含匹配, 普通用户 (即使他有本项目
// 管理权限) 也只能按完整账号 id / 完整昵称精确解析, 拿不到全站账号列表.
router.get('/:id/member-candidates', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const id = String(req.params.id);
  const project = Projects.findById(id);
  if (!project || (user.role !== 'admin' && !canReadProject(user, project))) return res.status(404).json({ error: '未找到' });
  if (!ProjectMemberships.canManage(id, user)) return res.status(403).json({ error: '需要项目管理权限' });
  const memberIds = new Set(ProjectMemberships.list(id).map((m) => m.user_id));
  const candidates = searchDirectory(user, req.query.q, 30).map((r) => ({
    id: r.id,
    display_name: r.display_name || r.id,
    already_member: memberIds.has(r.id),
  }));
  // 返回数组: UserPicker 期望 searchPath 返回数组 (非 {candidates} 对象), 否则判定为空.
  res.json(candidates);
});

router.post('/:id/members', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const id = String(req.params.id);
  const project = Projects.findById(id);
  if (!project) return res.status(404).json({ error: '未找到' });
  if (!ProjectMemberships.canManage(id, user)) return res.status(403).json({ error: '需要项目管理权限' });
  const rawIds = req.body?.user_ids ?? req.body?.userIds;
  const userIds = Array.isArray(rawIds) ? rawIds : [];
  const role = String(req.body?.role || 'developer').trim() || 'developer';
  const targetIds = userIds.map((x: any) => String(x || '').trim()).filter(Boolean);
  // 拓展项目里的普通用户只能被设为 viewer 或 none/none 等同于访客(guest): none/无记录用户在 mobius extension 中被视为访客（guest），记住 guest=none。访客会有一些 extension 系统中的低级权限。
  // In extension projects a normal user can only be viewer or none; none/no-record users are guests in mobius extension (guest=none) and keep low-level extension permissions.
  if (project.kind === 'extension' && role !== 'viewer' && role !== 'none') {
    const targetRows = targetIds.length ? db.prepare(`SELECT id, role FROM users WHERE id IN (${targetIds.map(() => '?').join(',')})`).all(...targetIds) as any[] : [];
    if (user.role !== 'admin' || targetRows.some((x) => x.role !== 'admin')) {
      return res.status(400).json({ error: '拓展项目中的普通用户只能是 viewer 或 none' });
    }
  }
  // developer 不能添加 owner —— 只有项目负责人/系统管理员可以.
  const actorRole = ProjectMemberships.roleFor(id, user.id);
  if (role === 'owner') return res.status(403).json({ error: '项目负责人由项目创建者唯一确定' });
  if (role === 'owner' && actorRole !== 'owner' && user.role !== 'admin') {
    return res.status(403).json({ error: '只有项目负责人可以添加负责人' });
  }
  try {
    const result = ProjectMemberships.addMany({ projectId: id, userIds, role, actorId: user.id });
    res.json({ ...result, members: ProjectMemberships.list(id), counts: ProjectMemberships.counts(id) });
  } catch (e) {
    const err = e as { status?: number; message?: string };
    res.status(err.status || 400).json({ error: err.message || '添加成员失败' });
  }
});

router.patch('/:id/members/:userId', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const id = String(req.params.id);
  const userId = String(req.params.userId);
  const project = Projects.findById(id);
  if (!project) return res.status(404).json({ error: '未找到' });
  if (!ProjectMemberships.canManage(id, user)) return res.status(403).json({ error: '需要项目管理权限' });
  const role = String(req.body?.role || '').trim();
  const actorRole = ProjectMemberships.roleFor(id, user.id);
  const target = ProjectMemberships.roleFor(id, userId);
  const targetSystemRole = (db.prepare('SELECT role FROM users WHERE id = ?').get(userId) as any)?.role;
  // 访客说明: none/无记录用户被视为访客（guest），记住 guest=none；访客仍有一些 extension 系统的低级权限。
  // Guest note: none/no-record users are treated as guests in mobius extension (guest=none) with low-level extension permissions.
  if (project.kind === 'extension' && (role === 'developer' || role === 'owner')
      && targetSystemRole !== 'admin') {
    return res.status(400).json({ error: '拓展项目中的普通用户只能是 viewer 或 none' });
  }
  // created_by 是唯一 owner 真相；任何人都不能改动项目创建者的 owner 身份。
  if (userId === project.created_by || target === 'owner' || role === 'owner') {
    return res.status(403).json({ error: '项目负责人身份不可通过成员接口变更' });
  }
  if (user.role !== 'admin') {
    if (actorRole === 'owner') {
      // 项目负责人可以调整普通成员，但不能降低管理员的系统权限映射。
      if (targetSystemRole === 'admin' && role !== 'developer') {
        return res.status(403).json({ error: '项目负责人只能提升管理员在项目中的角色' });
      }
    } else if (actorRole === 'developer') {
      if (userId !== user.id) return res.status(403).json({ error: '开发者只能调整自己的项目角色' });
      const rank: Record<string, number> = { none: -1, viewer: 0, developer: 1, owner: 2 };
      if ((rank[role] ?? -2) > (rank[target || 'developer'] ?? 1)) {
        return res.status(403).json({ error: '开发者只能降低自己的项目角色' });
      }
    } else {
      return res.status(403).json({ error: '需要项目负责人权限' });
    }
  }
  try {
    const result = ProjectMemberships.updateRole({ projectId: id, userId, role, actorId: user.id });
    if (role === 'none' || role === 'viewer') void stopProjectSessionsForUser(id, userId);
    res.json({ ...result, members: ProjectMemberships.list(id), counts: ProjectMemberships.counts(id) });
  } catch (e) {
    const err = e as { status?: number; message?: string };
    res.status(err.status || 400).json({ error: err.message || '修改角色失败' });
  }
});

router.delete('/:id/members/:userId', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const id = String(req.params.id);
  const userId = String(req.params.userId);
  const project = Projects.findById(id);
  if (!project) return res.status(404).json({ error: '未找到' });
  if (!ProjectMemberships.canManage(id, user)) return res.status(403).json({ error: '需要项目管理权限' });
  const actorRole = ProjectMemberships.roleFor(id, user.id);
  const target = ProjectMemberships.roleFor(id, userId);
  if (actorRole !== 'owner' && user.role !== 'admin' && target === 'owner') {
    return res.status(403).json({ error: '只有项目负责人可以移除负责人' });
  }
  try {
    ProjectMemberships.remove({ projectId: id, userId });
    void stopProjectSessionsForUser(id, userId);
    res.json({ ok: true, members: ProjectMemberships.list(id), counts: ProjectMemberships.counts(id) });
  } catch (e) {
    const err = e as { status?: number; message?: string };
    res.status(err.status || 400).json({ error: err.message || '移除成员失败' });
  }
});

router.get('/:id/delete-preview', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const id = String(req.params.id);
  const project = Projects.findById(id);
  if (!project || (user.role !== 'admin' && !canReadProject(user, project))) return res.status(404).json({ error: '未找到' });
  res.json({
    policy: projectDeletePolicy(project, user),
    impact: ProjectDeletionAudit.impact(id),
  });
});

router.delete('/:id', auth, (req: express.Request, res: express.Response, next: express.NextFunction) => {
  // 处理函数是 async 的 (敏感操作密码校验要 await 外部登录层); Express 4 不会接住 rejected promise, 这里手动接住.
  // The handler is async (the sensitive-action password check awaits the login layer); Express 4
  // does not catch rejected promises, so route them to the error handler here.
  void deleteProjectHandler(req, res).catch(next);
});

async function deleteProjectHandler(req: express.Request, res: express.Response): Promise<any> {
  const user = userOf(req);
  const id = String(req.params.id);
  const project = Projects.findById(id);
  if (!project || (user.role !== 'admin' && !canReadProject(user, project))) return res.status(404).json({ error: '未找到' });

  const policy = projectDeletePolicy(project, user);
  const impact = ProjectDeletionAudit.impact(id);
  const body = req.body || {};
  const reason = String(body.reason || '').trim().slice(0, 1000);
  if (!policy.allowed) {
    recordProjectDeletionAudit({
      req,
      actor: user,
      project,
      mode: policy.mode,
      reason,
      outcome: 'denied',
      failureCode: policy.protected ? 'protected_project' : 'not_authorized',
      impact,
    });
    return res.status(policy.protected ? 409 : 403).json({
      error: policy.denial_reason || '当前账号没有删除此项目的权限',
      code: policy.protected ? 'protected_project' : 'not_authorized',
    });
  }

  const confirm = body.confirm;
  const normalizedConfirm = String(confirm || '').trim();
  const accepted = new Set([project.name, project.id].filter(Boolean).map(String));
  if (!accepted.has(normalizedConfirm)) {
    recordProjectDeletionAudit({ req, actor: user, project, mode: policy.mode, reason, outcome: 'denied', failureCode: 'confirmation_mismatch', impact });
    return res.status(400).json({ error: '请输入项目名或项目 ID 确认' });
  }
  if (body.irreversible_acknowledged !== true) {
    recordProjectDeletionAudit({ req, actor: user, project, mode: policy.mode, reason, outcome: 'denied', failureCode: 'acknowledgement_required', impact });
    return res.status(400).json({ error: '请确认理解删除操作不可恢复' });
  }
  if (policy.requires_reason && !reason) {
    recordProjectDeletionAudit({ req, actor: user, project, mode: policy.mode, reason, outcome: 'denied', failureCode: 'reason_required', impact });
    return res.status(400).json({ error: '系统管理员代删他人项目时必须填写原因' });
  }

  const passwordResult = await verifySensitiveActionPassword({
    userId: user.id,
    password: body.current_password ?? body.password,
    clientAddress: deletionRequestAddress(req),
  });
  if (!passwordResult.ok) {
    const rateLimited = passwordResult.code === 'rate_limited';
    recordProjectDeletionAudit({ req, actor: user, project, mode: policy.mode, reason, outcome: 'denied', failureCode: passwordResult.code, impact });
    if (rateLimited) {
      res.setHeader('Retry-After', String(passwordResult.retry_after_seconds || 1));
      return res.status(429).json({ error: '密码验证失败次数过多，请稍后再试', code: passwordResult.code });
    }
    return res.status(422).json({
      error: passwordResult.code === 'password_required' ? '请输入当前账号密码' : '当前账号密码验证失败',
      code: passwordResult.code,
    });
  }

  if (impact.running_session_count > 0) {
    recordProjectDeletionAudit({ req, actor: user, project, mode: policy.mode, reason, outcome: 'failed', failureCode: 'running_sessions', impact });
    return res.status(409).json({
      error: `项目仍有 ${impact.running_session_count} 个正在执行的会话，请先停止后再删除`,
      code: 'running_sessions',
    });
  }

  let auditId: number | null = null;
  try {
    auditId = recordProjectDeletionAudit({ req, actor: user, project, mode: policy.mode, reason, outcome: 'pending', impact });
    if (!auditId) throw new Error('无法建立删除审计记录');
    const contextCleanup = {
      skills: Skills.deleteForProject(id),
      memories: Memories.deleteForProject(id),
    };
    const workspaceCleanup = removeDemoWorkspaceIfRequested(project, user, !!body.cleanup_demo_workspace);
    recordAdminAuditIfCrossUser(user, 'delete_project', 'project', project.id, project.created_by);
    db.transaction(() => {
      Projects.delete(id);
      ProjectDeletionAudit.complete(auditId!, 'succeeded');
    })();
    res.json({ ok: true, context_cleanup: contextCleanup, workspace_cleanup: workspaceCleanup });
  } catch (e) {
    if (auditId) {
      try { ProjectDeletionAudit.complete(auditId, 'failed', 'delete_failed'); } catch {}
    }
    res.status(500).json({ error: (e as Error).message || '删除项目失败' });
  }
}

// ── 拓展项目访客 Agent 配置 ─────────────────────────────────────────────────
// Extension project guest agent config endpoints
// 读取配置: 项目可读成员或 admin 可读, 返回配置与 docker 可用性
// Read config for readable project members or admin, with docker availability
router.get('/:id/extension-guest-model-options', auth, async (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const project = Projects.findById(String(req.params.id));
  if (!project || project.kind !== 'extension' || (user.role !== 'admin' && !effectiveProjectRole(user, project))) {
    return res.status(404).json({ error: '未找到该拓展项目' });
  }
  res.set('Cache-Control', 'private, no-store');
  try {
    const localOptions = modelRegistry.listSessionModelOptions().filter(option => option.backend === 'tmux-claude-code');
    if (nonAdminModelProvider() === 'nutshellai') {
      const nutshellOptions = (await configuredNutshellAIAgentConfig().getModels())
        .map(nutshellAIModelOption)
        .filter(option => option.backend === 'tmux-claude-code');
      return res.json({ provider: 'nutshellai', admin_options: localOptions, true_guest_options: nutshellOptions });
    }
    return res.json({ provider: 'share', admin_options: localOptions, true_guest_options: localOptions });
  } catch {
    return res.status(503).json({ error: '访客模型目录暂不可用' });
  }
});

router.get('/:id/extension-guest-config', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const id = String(req.params.id);
  const project = Projects.findById(id);
  if (!project || project.kind !== 'extension') return res.status(404).json({ error: '未找到该拓展项目' });
  const role = effectiveProjectRole(user, project);
  if (user.role !== 'admin' && !role) return res.status(404).json({ error: '未找到该拓展项目' });
  try {
    const config = getGuestConfig(project);
    let available = true;
    let reason = '';
    try { assertGuestAgentAvailable(); } catch (e: any) { available = false; reason = e?.message || 'docker 模式不可用'; }
    const { skills, memories } = guestContextItems(project.id);
    res.json({ ok: true, config, available, reason, can_edit: user.role === 'admin' || role === 'owner' || role === 'developer',
      skills: skills.map(({ id, name, description, scope, dirName, market, meta }) => ({ id, name, description, scope, dirName, market, meta })),
      memories: memories.map(({ id, name, description, scope }) => ({ id, name, description, scope })) });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message || '读取访客 Agent 配置失败' });
  }
});

// 修改配置: 仅 owner/developer 或 admin, 非 docker 模式禁止 enabled=true
// Update config: owner/developer/admin only; non-docker mode rejects enabled=true
router.patch('/:id/extension-guest-config', auth, async (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const id = String(req.params.id);
  const project = Projects.findById(id);
  if (!project || project.kind !== 'extension') return res.status(404).json({ error: '未找到该拓展项目' });
  const role = effectiveProjectRole(user, project);
  if (user.role !== 'admin' && role !== 'owner' && role !== 'developer') {
    return res.status(403).json({ error: '只有项目所有者/开发者可以修改访客 Agent 配置' });
  }
  try {
    const raw = req.body?.config && typeof req.body.config === 'object' ? req.body.config : req.body;
    const base = getGuestConfig(project);
    const r = raw && typeof raw === 'object' ? raw : {};
    const merged = {
      ...base, ...r,
      resource_consume_gate: { ...base.resource_consume_gate, ...r.resource_consume_gate },
      custom_resource_gate: { ...base.custom_resource_gate, ...r.custom_resource_gate },
      external_urls: { ...base.external_urls, ...r.external_urls },
    };
    const normalized = normalizeGuestConfig(project, merged);
    const modelChecks: Array<['admin' | 'true_guest', unknown]> = [
      ['admin', normalized.guest_agent_model_for_admin],
      ['true_guest', normalized.guest_agent_model_for_true_guest],
    ];
    for (const [role, modelKey] of modelChecks) {
      if (!normalized.enabled && !modelKey) continue;
      try {
        await resolveGuestModelForRole(role, modelKey);
      } catch (e: any) {
        return res.status(e?.status || 400).json({ error: e?.message || '访客模型无效', code: e?.code || 'GUEST_MODEL_INVALID' });
      }
    }
    if (normalized.enabled) {
      try { assertGuestAgentAvailable(); } catch (e: any) {
        return res.status(e?.status || 503).json({ error: e?.message || 'guest agent 仅支持 docker 隔离模式', code: e?.code || 'DOCKER_MODE_REQUIRED' });
      }
    }
    // ✨ 核心：校验通过后写入 extension.json 并刷新注册表
    // ✨ Core: persist the guest agent config into extension.json and refresh the registry
    const saved = saveGuestConfig(project, normalized, user.id);
    try { require('../services/extension-registry').reload(); } catch {}
    res.json({ ok: true, config: saved });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || '保存访客 Agent 配置失败' });
  }
});

// ── 拓展项目 RSI 配置 (extension.json 顶层 rsi 段) ─────────────────────────
// Extension RSI config endpoints (top-level rsi section in extension.json)
router.get('/:id/extension-rsi-config', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const project = Projects.findById(String(req.params.id));
  if (!project || project.kind !== 'extension') return res.status(404).json({ error: '未找到该拓展项目' });
  const role = effectiveProjectRole(user, project);
  if (user.role !== 'admin' && !role) return res.status(404).json({ error: '未找到该拓展项目' });
  try {
    const config = getRsiConfig(project);
    const issues = (Issues.listForProject(project.id, undefined, user?.id) as any[])
      .filter((issue: any) => canReadIssue(user, issue))
      .map((issue: any) => ({ id: issue.id, title: issue.title, status: issue.status }));
    let sessions: any[] = [];
    if (config.rsi_issue) {
      sessions = (Sessions.listForIssue(config.rsi_issue) as any[])
        .filter((session: any) => canReadSession(user, session))
        .map((session: any) => ({ session_id: session.session_id, name: session.name || '', issue_id: session.issue_id, model: session.model || '' }));
    } else if (config.rsi_session) {
      const session = Sessions.findById(config.rsi_session) as any;
      if (session && session.project_id === project.id && canReadSession(user, session)) {
        sessions = [{ session_id: session.session_id, name: session.name || '', issue_id: session.issue_id, model: session.model || '' }];
      }
    }
    res.json({ ok: true, config, can_edit: user.role === 'admin' || role === 'owner' || role === 'developer', issues, sessions });
  } catch (e: any) {
    // 字段类型写错时 normalizeRsiConfig 抛的是 400. 一律回 500 会让面板永远渲染不出表单,
    // 管理员只能去改磁盘上的 extension.json, 只能靠猜. 保留原始状态码.
    // A bad field type throws with status 400. Collapsing everything to 500 means the panel never
    // renders its form and the admin can only guess at the file on disk. Keep the original status.
    res.status(e?.status || 500).json({ error: e?.message || '读取 RSI 配置失败' });
  }
});

// 修改 RSI 配置: 仅 owner/developer 或 admin
router.patch('/:id/extension-rsi-config', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const project = Projects.findById(String(req.params.id));
  if (!project || project.kind !== 'extension') return res.status(404).json({ error: '未找到该拓展项目' });
  const role = effectiveProjectRole(user, project);
  if (user.role !== 'admin' && role !== 'owner' && role !== 'developer') {
    return res.status(403).json({ error: '只有项目所有者/开发者可以修改 RSI 配置' });
  }
  try {
    const raw = req.body?.config && typeof req.body.config === 'object' ? req.body.config : req.body;
    const saved = saveRsiConfig(project, raw, user.id);
    try { require('../services/extension-registry').reload(); } catch {}
    res.json({ ok: true, config: saved });
  } catch (e: any) {
    res.status(e?.status || 400).json({ error: e?.message || '保存 RSI 配置失败' });
  }
});

// 拓展项目: 每用户隐藏 (隐藏卡片, 不动数据). 可被同一用户自己撤销, 也可被管理员撤销.
router.post('/:id/hide', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const id = String(req.params.id);
  const project = Projects.findById(id);
  if (!project) return res.status(404).json({ error: '未找到' });
  if (!canReadProject(user, project)) return res.status(404).json({ error: '未找到' });
  if (project.kind === 'extension') Projects.setHidden(id, user.id, true);
  UserProjectView.mute(user.id, id);
  setHidden(user.id, 'project', id, true);
  recordAdminAuditIfCrossUser(user, 'mute_project', 'project', project.id, project.created_by);
  res.json({ ok: true, muted: true });
});

router.post('/:id/unhide', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const id = String(req.params.id);
  const project = Projects.findById(id);
  if (!project) return res.status(404).json({ error: '未找到' });
  if (!canReadProject(user, project)) return res.status(404).json({ error: '未找到' });
  if (project.kind === 'extension') Projects.setHidden(id, user.id, false);
  UserProjectView.unmute(user.id, id);
  setHidden(user.id, 'project', id, false);
  recordAdminAuditIfCrossUser(user, 'unmute_project', 'project', project.id, project.created_by);
  res.json({ ok: true, muted: false });
});

router.post('/:id/mute', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const id = String(req.params.id);
  const project = Projects.findById(id);
  if (!project) return res.status(404).json({ error: '未找到' });
  if (!canReadProject(user, project)) return res.status(404).json({ error: '未找到' });
  UserProjectView.mute(user.id, id);
  setHidden(user.id, 'project', id, true);
  recordAdminAuditIfCrossUser(user, 'mute_project', 'project', project.id, project.created_by);
  res.json({ ok: true, muted: true });
});

router.post('/:id/unmute', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const id = String(req.params.id);
  const project = Projects.findById(id);
  if (!project) return res.status(404).json({ error: '未找到' });
  if (!canReadProject(user, project)) return res.status(404).json({ error: '未找到' });
  UserProjectView.unmute(user.id, id);
  setHidden(user.id, 'project', id, false);
  // /hide 对拓展同时写了 project_user_hidden; 这里一并清掉, 使"恢复显示"对拓展也完整生效.
  if (project.kind === 'extension') Projects.setHidden(id, user.id, false);
  recordAdminAuditIfCrossUser(user, 'unmute_project', 'project', project.id, project.created_by);
  res.json({ ok: true, muted: false });
});

router.patch('/:id/star', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const id = String(req.params.id);
  const project = Projects.findById(id);
  if (!project) return res.status(404).json({ error: '未找到' });
  if (!canReadProject(user, project)) return res.status(404).json({ error: '未找到' });
  if (typeof req.body?.starred !== 'boolean') {
    return res.status(400).json({ error: '星标状态格式错误' });
  }
  Projects.setStarred(id, user.id, req.body.starred);
  res.json(shapeProjectForUser(Projects.findById(id, user.id), user));
});

router.patch('/:id', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const id = String(req.params.id);
  const project = Projects.findById(id);
  if (!project) return res.status(404).json({ error: '未找到' });
  if (user.role !== 'admin' && !canManageProject(user, project)) return res.status(403).json({ error: '只有项目 owner/admin 可以修改项目设置' });
  const {
    name,
    description,
    bindPath,
    bindPathManual,
    gitRepos,
    defaultUseWorktree,
    researchEnabled,
    canPostIssue,
    canRunSession,
    visibility,
    defaultModel,
    cardBorderTheme,
    forgottenFlagMessage,
    forgottenFlagIssueIntervalMinutes,
    forgottenFlagResearchIntervalMinutes,
    forgottenFlagIssueInitMinutes,
    forgottenFlagIssueBackoff,
    forgottenFlagIssuePatience,
    forgottenFlagResearchInitMinutes,
    forgottenFlagResearchBackoff,
    forgottenFlagResearchPatience,
  } = (req.body || {}) as {
    name?: string;
    description?: string;
    bindPath?: string;
    bindPathManual?: boolean;
    gitRepos?: unknown;
    defaultUseWorktree?: boolean;
    researchEnabled?: boolean;
    canPostIssue?: unknown;
    canRunSession?: unknown;
    visibility?: unknown;
    defaultModel?: unknown;
    cardBorderTheme?: unknown;
    forgottenFlagMessage?: string;
    forgottenFlagIssueIntervalMinutes?: unknown;
    forgottenFlagResearchIntervalMinutes?: unknown;
    forgottenFlagIssueInitMinutes?: unknown;
    forgottenFlagIssueBackoff?: unknown;
    forgottenFlagIssuePatience?: unknown;
    forgottenFlagResearchInitMinutes?: unknown;
    forgottenFlagResearchBackoff?: unknown;
    forgottenFlagResearchPatience?: unknown;
  };
  // 拓展项目: name/description/bindPath/gitRepos/defaultUseWorktree/researchEnabled 由 registry 锁定,
  // 任何尝试修改这些字段的请求都拒掉. forgotten_flag.* 与星标仍允许.
  if (project.kind === 'extension') {
    const locked: Array<[string, unknown]> = [
      ['name', name],
      ['description', description],
      ['bindPath', bindPath],
      ['bindPathManual', bindPathManual],
      ['gitRepos', gitRepos],
      ['defaultUseWorktree', defaultUseWorktree],
      ['researchEnabled', researchEnabled],
      ['canPostIssue', canPostIssue],
      ['can_run_session', req.body?.can_run_session],
      ['canRunSession', canRunSession],
      ['can_post_issue', req.body?.can_post_issue],
      ['visibility', visibility],
      ['default_model', req.body?.default_model],
      ['defaultModel', defaultModel],
    ];
    const offender = locked.find(([, v]) => v !== undefined);
    if (offender) {
      return res.status(400).json({ error: `拓展项目的 ${offender[0]} 由 manifest 管理, 不可手动修改` });
    }
  }
  if (defaultModel !== undefined || req.body?.default_model !== undefined) {
    try {
      const normalized = normalizeDefaultModel(defaultModel ?? req.body?.default_model);
      Projects.updateDefaultModel(id, normalized as any);
    } catch (e) {
      return res.status(400).json({ error: (e as Error).message });
    }
  }
  if (cardBorderTheme !== undefined || req.body?.card_border_theme !== undefined) {
    try {
      Projects.updateCardBorderTheme(id, normalizeProjectCardBorderTheme(cardBorderTheme ?? req.body?.card_border_theme));
    } catch (e) {
      return res.status(400).json({ error: (e as Error).message });
    }
  }
  if (forgottenFlagMessage !== undefined) {
    if (typeof forgottenFlagMessage !== 'string') {
      return res.status(400).json({ error: '被遗忘 flag 提醒消息格式错误' });
    }
    if (forgottenFlagMessage.length > 4000) {
      return res.status(400).json({ error: '被遗忘 flag 提醒消息过长 (上限 4000 字符)' });
    }
    Projects.updateForgottenFlagMessage(id, forgottenFlagMessage);
  }
  const issuePolicyTouched = (
    forgottenFlagIssueIntervalMinutes !== undefined ||
    forgottenFlagIssueInitMinutes !== undefined ||
    forgottenFlagIssueBackoff !== undefined ||
    forgottenFlagIssuePatience !== undefined
  );
  if (issuePolicyTouched) {
    try {
      const initRaw = forgottenFlagIssueInitMinutes !== undefined
        ? forgottenFlagIssueInitMinutes
        : (forgottenFlagIssueIntervalMinutes !== undefined
          ? forgottenFlagIssueIntervalMinutes
          : project.forgotten_flag_issue_init_minutes);
      const policy = {
        initMinutes: normalizeIntervalMinutes(initRaw, 'Issue Session Init', FORGOTTEN_FLAG_ISSUE_INTERVAL_MINUTES_MIN),
        backoff: normalizeBackoff(
          forgottenFlagIssueBackoff !== undefined ? forgottenFlagIssueBackoff : project.forgotten_flag_issue_backoff,
          'Issue Session Backoff',
        ),
        patience: normalizePatience(
          forgottenFlagIssuePatience !== undefined ? forgottenFlagIssuePatience : project.forgotten_flag_issue_patience,
          'Issue Session Patience',
        ),
      };
      Projects.updateForgottenFlagIssuePolicy(id, policy);
    } catch (e) {
      return res.status(400).json({ error: (e as Error).message });
    }
  }
  const researchPolicyTouched = (
    forgottenFlagResearchIntervalMinutes !== undefined ||
    forgottenFlagResearchInitMinutes !== undefined ||
    forgottenFlagResearchBackoff !== undefined ||
    forgottenFlagResearchPatience !== undefined
  );
  if (researchPolicyTouched) {
    try {
      const initRaw = forgottenFlagResearchInitMinutes !== undefined
        ? forgottenFlagResearchInitMinutes
        : (forgottenFlagResearchIntervalMinutes !== undefined
          ? forgottenFlagResearchIntervalMinutes
          : project.forgotten_flag_research_init_minutes);
      const policy = {
        initMinutes: normalizeIntervalMinutes(initRaw, 'Research Agent Init', FORGOTTEN_FLAG_RESEARCH_INTERVAL_MINUTES_MIN),
        backoff: normalizeBackoff(
          forgottenFlagResearchBackoff !== undefined ? forgottenFlagResearchBackoff : project.forgotten_flag_research_backoff,
          'Research Agent Backoff',
        ),
        patience: normalizePatience(
          forgottenFlagResearchPatience !== undefined ? forgottenFlagResearchPatience : project.forgotten_flag_research_patience,
          'Research Agent Patience',
        ),
      };
      Projects.updateForgottenFlagResearchPolicy(id, policy);
    } catch (e) {
      return res.status(400).json({ error: (e as Error).message });
    }
  }
  let resolvedBindPath: string | undefined;
  if (bindPath !== undefined) {
    if (bindPathManual && user.role !== 'admin') {
      return res.status(403).json({ error: '只有管理员可以使用手动绑定路径' });
    }
    try {
      resolvedBindPath = bindPathManual
        ? resolveBindPathManual(bindPath)
        : resolveBindPath(bindPath, user.work_dir, { createIfMissing: true });
      Projects.updateBindPath(id, resolvedBindPath, !!bindPathManual);
    } catch (e) {
      return res.status(400).json({ error: (e as Error).message });
    }
  }
  if (gitRepos !== undefined) {
    try {
      const repos = normalizeGitRepos(gitRepos);
      if (repos !== null) Projects.updateGitRepos(id, repos as any);
    } catch (e) {
      return res.status(400).json({ error: (e as Error).message });
    }
  }
  // 项目级规则: Research 启用时强制禁用 worktree.
  // 先算出本次 PATCH 后 research 的最终值, 再据此决定 worktree 是否要强制 false.
  const nextResearchEnabled = (researchEnabled !== undefined) ? !!researchEnabled : !!project.research_enabled;
  if (researchEnabled !== undefined) Projects.updateResearchEnabled(id, nextResearchEnabled);
  // 项目级规则: Research 启用 或 自迭代项目 (bind_path === APP_DIR) 时强制禁用 worktree.
  // 用本次 PATCH 后的生效 bind_path 判断 (改 bind_path 到 APP_DIR 也立即生效), 与 research 同理.
  const effectiveBindPath = resolvedBindPath ?? project.bind_path;
  const forceNoWorktree = nextResearchEnabled
    || !!(effectiveBindPath && APP_DIR && path.resolve(effectiveBindPath) === path.resolve(APP_DIR));
  if (forceNoWorktree) {
    Projects.updateDefaultUseWorktree(id, false);
  } else if (defaultUseWorktree !== undefined) {
    Projects.updateDefaultUseWorktree(id, !!defaultUseWorktree);
  }
  if (hasBoolField(req.body || {}, 'can_post_issue', 'canPostIssue')) {
    Projects.updateCanPostIssue(id, boolFromBody(req.body || {}, 'can_post_issue', 'canPostIssue'));
  }
  if (hasBoolField(req.body || {}, 'can_run_session', 'canRunSession')) {
    Projects.updateCanRunSession(id, boolFromBody(req.body || {}, 'can_run_session', 'canRunSession'));
  }
  if (name) Projects.updateName(id, name);
  if (description !== undefined) Projects.updateDescription(id, description);
  if (visibility !== undefined
    || req.body?.allow_user_ids !== undefined || req.body?.allowUserIds !== undefined
    || req.body?.allow_group_ids !== undefined || req.body?.allowGroupIds !== undefined) {
    setProjectAccess(id, projectAccessBody(req.body));
  }
  recordAdminAuditIfCrossUser(user, 'write_project', 'project', project.id, project.created_by);
  res.json(shapeProjectForUser(Projects.findById(id, user.id), user));
});

router.get('/:id/git-tracking', auth, (req: express.Request, res: express.Response) => {
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  try {
    res.json(readProjectGitTracking(project, req.query.limit));
  } catch (e) {
    res.status(500).json({ error: (e as Error).message || '读取 Git 追踪信息失败' });
  }
});

// 会话侧栏 Git Tab 使用的轻量仓库清单：中枢项目绑定路径 + 当前项目已登记的远程机器。
// Electron 本机路径只由桌面端 IPC 读取，避免中枢误把本机路径当成服务器路径。
router.get('/:id/git-sources', auth, async (req: express.Request, res: express.Response) => {
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;

  const forceRefresh = ['1', 'true', 'yes'].includes(String(req.query.refresh || '').toLowerCase());
  const sources: any[] = [];
  const cacheEntries: GitSourceCacheEntry[] = [];
  let queriedSourceCount = 0;
  try {
    const inventory = Array.isArray(project.aimux_remote_inventory) ? project.aimux_remote_inventory : [];
    // ✨ 会话绑定的 aimux bridge 设备恒为第一优先远程源: bridge 连接名随客户端重连而变,
    // 项目清单里登记的旧名字会变成"失联但状态仍是 connected"的幽灵条目, 以会话实时绑定为准.
    // ✨ The session-bound aimux bridge device is always the first remote source: bridge names
    // change when a client reconnects, so inventory entries go stale while still saying "connected".
    const bridge = sessionAimuxBridgeDevice(req, req.query.session);
    const remoteTargets: Array<{ name: string; remotePath: string; status: string; hostname: string; bridge: boolean }> = [];
    if (bridge) {
      remoteTargets.push({
        name: bridge.aimuxId,
        remotePath: bridge.localPath,
        status: 'connected',
        hostname: '',
        bridge: true,
      });
    }
    for (const remote of inventory) {
      const name = String(remote?.name || '').trim();
      if (!name || name === bridge?.aimuxId) continue;
      remoteTargets.push({
        name,
        remotePath: String(remote?.remote_path || '').trim(),
        status: String(remote?.status || ''),
        hostname: String(remote?.hostname || ''),
        bridge: false,
      });
    }
    const remember = (key: string, source: any): any => {
      const expiresAt = Date.now() + GIT_SOURCES_CACHE_TTL_MS;
      const entry = { expiresAt, scannedAt: new Date().toISOString(), source: { ...source, cache_expires_at: expiresAt } };
      gitSourceCache.set(key, entry);
      cacheEntries.push(entry);
      queriedSourceCount += 1;
      return entry.source;
    };
    const readSource = (key: string): any | null => {
      if (forceRefresh) return null;
      const entry = gitSourceCache.get(key);
      if (!entry || entry.expiresAt <= Date.now()) return null;
      cacheEntries.push(entry);
      return { ...entry.source, cache_expires_at: entry.expiresAt };
    };

    const hubCacheKey = gitSourceCacheKey('hub', String(project.bind_path || ''));
    const cachedHub = readSource(hubCacheKey);
    if (cachedHub) {
      sources.push({ ...cachedHub, id: `hub:${project.id}` });
    } else {
      const hub = readProjectGitTracking(project, 1);
      sources.push(remember(hubCacheKey, {
        id: `hub:${project.id}`,
        kind: 'hub',
        label: '中枢',
        available: !!hub.available,
        branch: hub.available ? (hub.branch || null) : null,
        head: hub.available ? (hub.head || null) : null,
        path: hub.repo_path || hub.bind_path || project.bind_path || '',
        dirty: hub.available ? !!hub.dirty : false,
        dirty_count: hub.available ? Number(hub.dirty_count || 0) : 0,
        reason: hub.available ? '' : (hub.reason || '未检测到 Git 仓库'),
      }));
    }

    const remoteSources = await Promise.all(remoteTargets.map(async (target) => {
      const name = target.name;
      const requestedPath = target.remotePath || '~';
      let rootPath = '';
      try {
        // ✨ bridge 设备不做绝对化解析: 它的 file list 不回显解析后的根目录 (相对根返回相对条目),
        // 而 bridge 客户端本身就把 '.' 与相对路径按自己的工作目录展开, 照原样传给它即可.
        // ✨ Bridge sources skip absolute-path resolution: a bridge never echoes the resolved root,
        // and the client itself resolves '.' / relative roots against its own working directory.
        rootPath = target.bridge ? (target.remotePath || '.') : await resolveAbsoluteRemotePath(name, requestedPath);
      } catch (e) {
        const message = (e as Error).message || '';
        // ✨ 名字既不在 ssh config 也不在 bridge registry = 这台机器彻底失联 (bridge 设备重连会换名,
        // 项目清单里冻结的旧名字就会永久查不到). 原样把 aimux 的英文报错甩给用户没有意义,
        // 同时清掉清单里那份早已过期的 connected 快照, 避免卡片自相矛盾.
        // ✨ The name resolves nowhere: the machine is gone (bridge names change on reconnect), so the
        // frozen inventory snapshot is stale — say so in plain words and drop the bogus "connected".
        const lostRemote = /not found in ~\/\.ssh\/config or bridge registry|所选设备连接已失效/i.test(message);
        return {
          id: `remote:${name}`,
          kind: 'remote',
          label: name,
          available: false,
          branch: null,
          head: null,
          path: isAbsoluteRemotePath(requestedPath) ? requestedPath : '',
          status: lostRemote ? '' : target.status,
          hostname: target.hostname,
          bridge: target.bridge,
          reason: lostRemote
            ? '机器已离线或名称已变更（bridge 重连会换名）'
            : (message || '无法解析远端 Git 路径为绝对路径'),
        };
      }
      const remoteCacheKey = gitSourceCacheKey(name, rootPath);
      const cachedRemote = readSource(remoteCacheKey);
      if (cachedRemote) {
        return {
          ...cachedRemote,
          id: `remote:${name}`,
          label: name,
          path: rootPath,
          status: target.status,
          hostname: target.hostname,
          bridge: target.bridge,
        };
      }
      const unavailable = (reason: string) => ({
        id: `remote:${name}`,
        kind: 'remote',
        label: name,
        available: false,
        branch: null,
        head: null,
        path: rootPath,
        status: target.status,
        hostname: target.hostname,
        bridge: target.bridge,
        reason,
      });
      try {
        let head: any;
        let headSource = '/.git/HEAD';
        try {
          head = await aimuxRemote.readRemoteFile(name, rootPath, '/.git/HEAD');
        } catch {
          // git worktree 的 .git 可能是文件；只确认仓库存在，不虚构分支名。
          headSource = '/.git';
          head = await aimuxRemote.readRemoteFile(name, rootPath, '/.git');
        }
        const content = String(head?.content || '').trim();
        const branchMatch = content.match(/^ref:\s+refs\/heads\/(.+)$/m);
        const detachedHead = headSource === '/.git/HEAD' && /^[0-9a-f]{7,64}$/i.test(content) ? content.slice(0, 12) : null;
        return remember(remoteCacheKey, {
          id: `remote:${name}`,
          kind: 'remote',
          label: name,
          available: true,
          branch: branchMatch?.[1]?.trim() || null,
          head: detachedHead,
          path: rootPath,
          status: target.status,
          hostname: target.hostname,
          bridge: target.bridge,
          reason: branchMatch ? '' : (detachedHead ? '游离 HEAD，当前没有分支' : '已检测到 Git，但无法从 HEAD 解析分支'),
        });
      } catch (e) {
        const message = (e as Error).message || '';
        const noRepo = /not exist|不存在|no such|not found|未找到|不是文件|目标不是文件/i.test(message);
        return remember(remoteCacheKey, unavailable(noRepo ? '未检测到 Git 仓库' : `远端 Git 扫描失败：${message}`));
      }
    }));
    sources.push(...remoteSources.filter(Boolean));
    const payload = {
      project_id: project.id,
      sources,
      registered_remote_names: remoteTargets.map(target => target.name),
      scanned_at: new Date().toISOString(),
    };
    const expiresAt = cacheEntries.length ? Math.min(...cacheEntries.map(entry => entry.expiresAt)) : Date.now();
    const scannedAt = cacheEntries.length
      ? cacheEntries.map(entry => entry.scannedAt).sort().at(-1) || payload.scanned_at
      : payload.scanned_at;
    res.json({
      ...payload,
      scanned_at: scannedAt,
      cached: queriedSourceCount === 0,
      cache_expires_at: new Date(expiresAt).toISOString(),
    });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message || '读取 Git 仓库清单失败' });
  }
});

router.post('/:id/git-action', auth, (req: express.Request, res: express.Response) => {
  const project = loadManageableProject(req, res, String(req.params.id));
  if (!project) return;
  const action = String(req.body?.action || '').trim();
  try {
    res.json(runProjectGitAction(project, action));
  } catch (e) {
    const err = e as HttpError;
    res.status(err.statusCode || 500).json({ error: err.message || '执行 Git 操作失败' });
  }
});

router.post('/:id/deploy-version', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!project.is_self_develop) return res.status(400).json({ error: '只有 Mobius 自迭代项目可以回退版本' });
  if (user?.role !== 'admin') return res.status(403).json({ error: '只有管理员可以回退 Mobius 版本' });

  const gitHash = normalizeRollbackHash(req.body?.git_hash || req.body?.hash || req.body?.commit);
  if (!gitHash) return res.status(400).json({ error: 'git_hash 必须是 7-40 位 commit hash' });

  try {
    const spawned = spawnProductOtherVersion(gitHash);
    res.json({
      ok: true,
      git_hash: gitHash,
      pid: spawned.pid,
      log_path: spawned.log_path,
      message: `已开始回退到 ${gitHash}`,
    });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message || '启动版本回退失败' });
  }
});

router.post('/:id/hard-reset-version', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!project.is_self_develop) return res.status(400).json({ error: '只有 Mobius 自迭代项目可以硬回退版本' });
  if (user?.role !== 'admin') return res.status(403).json({ error: '只有管理员可以硬回退 Mobius 版本' });

  const gitHash = normalizeRollbackHash(req.body?.git_hash || req.body?.hash || req.body?.commit);
  if (!gitHash) return res.status(400).json({ error: 'git_hash 必须是 7-40 位 commit hash' });

  try {
    const spawned = spawnProductHardReset(gitHash);
    res.json({
      ok: true,
      git_hash: gitHash,
      pid: spawned.pid,
      log_path: spawned.log_path,
      message: `已开始硬回退到 ${gitHash}, 当前版本会先保存到 discard/<timestamp> 分支`,
    });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message || '启动版本硬回退失败' });
  }
});

router.get('/:id/todos', auth, (req: express.Request, res: express.Response) => {
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  res.json({ items: ProjectTodos.listForProject(project.id) });
});

router.post('/:id/todos', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const project = loadManageableProject(req, res, String(req.params.id));
  if (!project) return;

  let title: string;
  let descriptionValue: string;
  try {
    title = normalizeTodoTitle(req.body?.title);
    descriptionValue = normalizeTodoDescription(req.body?.description);
  } catch (e) {
    return res.status(400).json({ error: (e as Error).message });
  }

  const completed = typeof req.body?.completed === 'boolean' ? req.body.completed : false;
  let sortOrder: number | undefined;
  if (hasOwn(req.body, 'sort_order') || hasOwn(req.body, 'sortOrder')) {
    try {
      sortOrder = normalizeTodoSortOrder(req.body.sort_order ?? req.body.sortOrder);
    } catch (e) {
      return res.status(400).json({ error: (e as Error).message });
    }
  }

  const todoId = uuid().slice(0, 8);
  res.json(ProjectTodos.insert({
    id: todoId,
    projectId: project.id,
    title,
    description: descriptionValue,
    completed,
    sortOrder,
    createdBy: user.id,
  } as any));
});

router.patch('/:id/todos/:todoId', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const project = loadManageableProject(req, res, String(req.params.id));
  if (!project) return;

  const patch: any = {};
  try {
    if (hasOwn(req.body, 'title')) patch.title = normalizeTodoTitle(req.body.title);
    if (hasOwn(req.body, 'description')) patch.description = normalizeTodoDescription(req.body.description);
    if (hasOwn(req.body, 'completed')) {
      if (typeof req.body.completed !== 'boolean') throw new Error('待办完成状态格式错误');
      patch.completed = req.body.completed;
    }
    if (hasOwn(req.body, 'sort_order') || hasOwn(req.body, 'sortOrder')) {
      patch.sortOrder = normalizeTodoSortOrder(req.body.sort_order ?? req.body.sortOrder);
    }
  } catch (e) {
    return res.status(400).json({ error: (e as Error).message });
  }

  const todo = ProjectTodos.update(project.id, String(req.params.todoId), patch, user.id);
  if (!todo) return res.status(404).json({ error: '待办不存在' });
  res.json(todo);
});

router.delete('/:id/todos/:todoId', auth, (req: express.Request, res: express.Response) => {
  const project = loadManageableProject(req, res, String(req.params.id));
  if (!project) return;
  const result = ProjectTodos.delete(project.id, String(req.params.todoId));
  if (result.changes === 0) return res.status(404).json({ error: '待办不存在' });
  res.json({ ok: true });
});

router.put('/:id/todos/reorder', auth, (req: express.Request, res: express.Response) => {
  const project = loadManageableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!Array.isArray(req.body?.ids)) return res.status(400).json({ error: '待办排序列表格式错误' });
  try {
    res.json({ items: ProjectTodos.reorder(project.id, req.body.ids) });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || '待办排序失败' });
  }
});

router.get('/:id/package/items', auth, (req: express.Request, res: express.Response) => {
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  try {
    const { root, entries } = listPackageEntries(project);
    res.json({
      bind_path: root,
      package_dir: packageZipDir(root),
      excluded_path: PACKAGE_ZIP_RELATIVE_DIR.replace(/\\/g, '/'),
      warning_threshold: PACKAGE_SIZE_WARNING_BYTES,
      entries,
    });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || '读取可打包文件失败' });
  }
});

router.post('/:id/package/estimate', auth, (req: express.Request, res: express.Response) => {
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  try {
    res.json(estimatePackageSelection(project, req.body?.names));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || '统计打包大小失败' });
  }
});

router.post('/:id/package/download', auth, (req: express.Request, res: express.Response) => {
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  let created: CreatePackageZipResult;
  try {
    created = createPackageZip(project, req.body?.names);
  } catch (e) {
    return res.status(400).json({ error: (e as Error).message || '创建压缩包失败' });
  }
  res.setHeader('Content-Type', 'application/zip');
  res.download(created.file_path, created.file_name, (err) => {
    if (err && !res.headersSent) {
      res.status(500).json({ error: (err as Error).message || '下载压缩包失败' });
    }
  });
});

function handleArchitectureSessionPresetContextPreview(req: express.Request, res: express.Response): void {
  const user = userOf(req);
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  const src = (req.method === 'POST' && req.body && typeof req.body === 'object')
    ? req.body : req.query;
  const draftSession = {
    name: typeof src.name === 'string' ? src.name : '',
    description: typeof src.description === 'string' ? src.description : '',
    pc_client_metadata: src.pc_client_metadata ?? null,
  };
  const excludedSkillIds = toIdList(src.excluded_skill_ids);
  const excludedMemoryIds = toIdList(src.excluded_memory_ids);
  const language = src.language === 'en' ? 'en' : 'zh';
  const boolFlag = (v: unknown): boolean => v === true || v === 'true' || v === '1' || v === 1;
  const falseFlag = (v: unknown): boolean => v === false || v === 'false' || v === '0' || v === 0;
  const includeBody = !falseFlag((src as any).include_body);
  const includeItemBodies = !falseFlag((src as any).include_item_bodies);
  const existingIssue = findArchitectureIssue(project.id);
  const ctx = existingIssue
    ? buildIssueContextPreview(user, existingIssue.id, draftSession, excludedSkillIds, excludedMemoryIds, language, { includeBody })
    : buildProjectIssueContextPreview(
      user,
      project.id,
      { title: ARCHITECTURE_ISSUE_TITLE, description: ARCHITECTURE_ISSUE_DESCRIPTION },
      draftSession,
      excludedSkillIds,
      excludedMemoryIds,
      language,
      { includeBody },
    );
  const canReuseSourcesForDefaults = excludedSkillIds.length === 0 && excludedMemoryIds.length === 0;
  const includeDefaults = boolFlag((src as any).include_defaults);
  const defaults = includeDefaults
    ? existingIssue
      ? buildIssueSelectionDefaults(user, existingIssue.id, canReuseSourcesForDefaults ? ctx.sources : undefined)
      : buildProjectIssueSelectionDefaults(user, project.id, {
        title: ARCHITECTURE_ISSUE_TITLE,
        description: ARCHITECTURE_ISSUE_DESCRIPTION,
      }, canReuseSourcesForDefaults ? ctx.sources : undefined)
    : null;
  res.json({
    body: ctx.body,
    sources: includeItemBodies ? ctx.sources : stripContextItemBodies(ctx.sources),
    ...(includeDefaults ? { defaults } : {}),
  });
}

router.get('/:id/architecture-session-preset/context-preview', auth, handleArchitectureSessionPresetContextPreview);
router.post('/:id/architecture-session-preset/context-preview', auth, handleArchitectureSessionPresetContextPreview);

router.get('/:id/architecture-session-preset/session-selection-defaults', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  const existingIssue = findArchitectureIssue(project.id);
  if (existingIssue) return res.json(buildIssueSelectionDefaults(user, existingIssue.id));
  res.json(buildProjectIssueSelectionDefaults(user, project.id, {
    title: ARCHITECTURE_ISSUE_TITLE,
    description: ARCHITECTURE_ISSUE_DESCRIPTION,
  }));
});

router.post('/:id/architecture-issue', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!canCreateIssue(user, project)) return res.status(403).json({ error: '无权在此项目创建 Issue' });
  const result = ensureArchitectureIssue(project.id, user.id);
  res.json(result);
});

router.get('/:id/architecture-figure', auth, (req: express.Request, res: express.Response) => {
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  const figure = findArchitectureFigure(project);
  if (!figure) return res.status(404).json({ error: '项目结构图不存在或正在绘制中' });
  const kind = figureKind(figure.name);
  res.setHeader('Content-Type', contentTypeForFigure(figure.name));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Architecture-Figure-Name', encodeURIComponent(figure.name));
  res.setHeader('X-Architecture-Figure-Kind', kind);
  res.setHeader('X-Architecture-Figure-Updated-At', figure.stat.mtime.toISOString());
  if (kind === 'html' || kind === 'svg') {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; script-src 'none'"
    );
  }
  res.sendFile(figure.absPath);
});

// 项目设置中的"用户级 Skill 与 Memory 白名单".
// 只影响当前用户的用户级条目和平台内置 Skill; 项目级 Skill/Memory 始终保留.
router.get('/:id/user-context-whitelist', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const id = String(req.params.id);
  const project = loadReadableProject(req, res, id);
  if (!project) return;
  res.json(buildUserContextWhitelistPayload(id, user));
});

router.patch('/:id/user-context-whitelist', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const id = String(req.params.id);
  const project = loadReadableProject(req, res, id);
  if (!project) return;

  const availableSkills = Skills.listForUser(user.username).map(shapeContextItem);
  const availableBuiltinSkills = Skills.listBuiltin().map(shapeContextItem);
  const availableMemories = Memories.listForUser(user.username).map(shapeContextItem);
  const skillEnabled = !!req.body?.skill_whitelist_enabled;
  const builtinSkillEnabled = !!req.body?.builtin_skill_whitelist_enabled;
  const memoryEnabled = !!req.body?.memory_whitelist_enabled;
  const skillIds = skillEnabled ? idsAllowedByAvailable(req.body?.skill_ids, availableSkills) : null;
  const builtinSkillIds = builtinSkillEnabled ? idsAllowedByAvailable(req.body?.builtin_skill_ids, availableBuiltinSkills) : null;
  const memoryIds = memoryEnabled ? idsAllowedByAvailable(req.body?.memory_ids, availableMemories) : null;

  Projects.setUserContextWhitelist(id, user.id, { skillIds, builtinSkillIds, memoryIds });
  res.json(buildUserContextWhitelistPayload(id, user));
});

router.post('/:id/guided-demo/import/clear-upload-sample', auth, (req: express.Request, res: express.Response) => {
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!isProjectImportDemoBindPath(project.bind_path)) {
    return res.status(400).json({ error: '只能清理导入演示项目的上传样例' });
  }
  try {
    const removed = clearProjectImportUploadedSample(project);
    res.json({ ok: true, removed });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message || '清理上传样例失败' });
  }
});

// 项目 bind_path 下的文件浏览 + VSCode Web 反代入口.
// v1.9 主栈版: vscode_web_url 改为相对路径 `/code-server/<userId>__<projectId>`,
// 走 mobius 反代 + JWT, 每(用户, 项目)独立 code-server 进程 (services/code-server-pool.js).
// 旧 VSCODE_WEB_URL env (绝对 URL) 仅 fallback (vscode_web_url_legacy).
//
// 新增字段:
//   - bind_path_writable: bind_path 对服务进程是否可写 (不可写则前端屏蔽"打开"按钮)
//   - cs_url_token_required: 前端首次 navigate 必须把 JWT 当 ?_jwt=<token> 拼上
router.get('/:id/files', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!project.bind_path) {
    return res.json({
      bind_path: '', vscode_web_url: '', vscode_web_url_legacy: VSCODE_WEB_URL || '',
      vscode_workspace_path: '',
      bind_path_writable: false, cs_url_token_required: true,
      code_server_allowed: codeServerAllowedFor(user),
      path: '/', entries: [],
    });
  }

  let writable = false;
  try { fs.accessSync(project.bind_path, fs.constants.W_OK); writable = true; } catch {}

  const csUrl = `/code-server/${user.id}__${project.id}`;
  const vscodeWorkspacePath = defaultCodeServerWorkspace(project);

  const resolved = resolveProjectPath(project.bind_path, req.query.path || '/');
  if ('error' in resolved) return res.status(400).json({ error: resolved.error });
  const { absPath, relPath } = resolved;
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isDirectory()) return res.status(404).json({ error: 'Not found' });
  try {
    const entries = fs.readdirSync(absPath, { withFileTypes: true })
      .filter((e: fs.Dirent) => e.name !== 'node_modules' && e.name !== '.git')
      .map((e: fs.Dirent) => {
        const full = path.join(absPath, e.name);
        let stat: fs.Stats;
        try { stat = fs.statSync(full); } catch { return null; }
        return {
          name: e.name,
          type: e.isDirectory() ? 'dir' : 'file',
          size: e.isFile() ? stat.size : null,
          modified: stat.mtime,
          abs_path: full,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => a.type !== b.type ? (a.type === 'dir' ? -1 : 1) : a.name.localeCompare(b.name));
    res.json({
      bind_path: project.bind_path,
      vscode_web_url: csUrl,
      vscode_web_url_legacy: VSCODE_WEB_URL || '',
      vscode_workspace_path: vscodeWorkspacePath,
      bind_path_writable: writable,
      cs_url_token_required: true,
      // landlock 模式下普通用户为 false: 前端据此把「代码 / 在 VSCode 中打开」改为激活原生文件编辑器.
      code_server_allowed: codeServerAllowedFor(user),
      path: relPath,
      entries,
    });
  } catch {
    res.status(500).json({ error: 'Read failed' });
  }
});

// 当前会话绑定的 aimux bridge 设备 (与前端元素1 RemoteAimuxMcpIndicator 同一判定口径:
// pc_client_metadata.add_remote_aimux_mcp === true 且 aimux_id 非空)。用户须能读该会话,
// 否则不暴露。返回 { aimuxId, localPath } 或 null。localPath 优先取 pc_client_metadata.local_path,
// 缺失时回落 '.' (aimux 登录目录)。
function sessionAimuxBridgeDevice(req: express.Request, sessionId: unknown): { aimuxId: string; localPath: string } | null {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const session = Sessions.findById(sessionId);
  if (!session || !canReadSession(userOf(req), session)) return null;
  const aimuxId = aimuxRemoteNameFromMeta(session.pc_client_metadata);
  if (!aimuxId) return null;
  const meta = parsePcClientMetadata(session.pc_client_metadata);
  const localPath = typeof meta?.local_path === 'string' ? meta.local_path.trim() : '';
  return { aimuxId, localPath: localPath || '.' };
}

/*
 * Normalize the optional browse-root the user typed in the remote file browser.
 * An empty result means "keep the project's registered remote_path"; only the format is
 * checked here (control chars, "." and ".." segments) — existence is left to aimux.
 */
function remoteRootOverride(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';
  if (text.length > 1000 || /[\r\n\0]/.test(text)) throw new Error('远程目录格式非法');
  if (text.split(/[\\/]/).some((part) => part === '.' || part === '..')) throw new Error('远程目录不能包含 . 或 ..');
  return text;
}

function projectRemoteFileSource(project: any, rawName: unknown, bridge: { aimuxId: string; localPath: string } | null): any | null {
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!name) return null;
  // 会话绑定的 bridge 设备优先: 即使不在项目清单里也可作为远程文件源 (第一优先顺序)。
  if (bridge && name === bridge.aimuxId) {
    return { name: bridge.aimuxId, status: 'connected', remote_path: bridge.localPath };
  }
  const inventory = Array.isArray(project?.aimux_remote_inventory) ? project.aimux_remote_inventory : [];
  return inventory.find((entry: any) => entry?.name === name) || null;
}

// 当前 Project 已注册的远程算力文件源。只暴露项目清单内的机器，不返回全局 aimux remote。
// 若带 ?session=<id> 且该会话绑定了 aimux bridge 设备, 则该设备作为第一优先的远程文件源注入列表。
router.get('/:id/remote-file-sources', auth, (req: express.Request, res: express.Response) => {
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  const bridge = sessionAimuxBridgeDevice(req, req.query.session);
  const inventory = Array.isArray(project.aimux_remote_inventory) ? project.aimux_remote_inventory : [];
  const bridgeRemotes = bridge ? [{
    name: bridge.aimuxId,
    status: 'unknown',
    remote_path: bridge.localPath,
    hostname: '',
    hardware: '',
    bridge: true,
  }] : [];
  // 清单里与 bridge 设备同名的旧条目会被 bridge 行顶替, 必须剔除否则下拉框出现两条一样的机器.
  // Inventory rows sharing the bridge device name are superseded by the bridge row; drop them or the list duplicates.
  const seenNames = new Set(bridgeRemotes.map(remote => remote.name));
  const inventoryRemotes: any[] = [];
  for (const entry of inventory) {
    const name = String(entry?.name || '');
    if (!name || seenNames.has(name)) continue;
    seenNames.add(name);
    inventoryRemotes.push({
      name,
      status: 'unknown',
      remote_path: String(entry.remote_path || ''),
      hostname: String(entry.hostname || ''),
      hardware: String(entry.hardware || ''),
    });
  }
  // 登记和绑定只能证明设备属于此列表，不能证明当前在线。
  res.setHeader('Cache-Control', 'no-store');
  res.json({ remotes: [...bridgeRemotes, ...inventoryRemotes] });
});

// 远程文件统一走 aimux file：普通 SSH remote 与 reverse bridge remote 自动分派。
router.get('/:id/remote-files', auth, async (req: express.Request, res: express.Response) => {
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  const bridge = sessionAimuxBridgeDevice(req, req.query.session);
  try {
    const remote = projectRemoteFileSource(project, req.query.remote, bridge);
    if (!remote) return res.status(400).json({ error: '设备未登记到当前项目或当前不可用' });
    // ✨ 「远程」模式可带 ?root= 覆盖根目录 (用户在文件浏览器里更改目录), 缺省用项目注册的 remote_path
    // ✨ Optional ?root= overrides the browse root in remote mode; defaults to the project's registered remote_path
    const root = remoteRootOverride(req.query.root) || remote.remote_path;
    res.json(await aimuxRemote.listRemoteFiles(remote.name, root, req.query.path || '/'));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || '加载远程文件失败' });
  }
});

router.get('/:id/remote-file', auth, async (req: express.Request, res: express.Response) => {
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  const bridge = sessionAimuxBridgeDevice(req, req.query.session);
  try {
    const remote = projectRemoteFileSource(project, req.query.remote, bridge);
    if (!remote) return res.status(400).json({ error: '设备未登记到当前项目或当前不可用' });
    // 根目录同列表接口: 与 listRemoteFiles 用同一覆盖值, 相对路径才能对齐
    // Same root override as the listing API so relative paths stay aligned
    const root = remoteRootOverride(req.query.root) || remote.remote_path;
    res.json(await aimuxRemote.readRemoteFile(remote.name, root, req.query.path || '/'));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || '读取远程文件失败' });
  }
});

router.post('/:id/remote-file', auth, async (req: express.Request, res: express.Response) => {
  const project = loadWritableProject(req, res, String(req.params.id));
  if (!project) return;
  const bridge = sessionAimuxBridgeDevice(req, req.query.session);
  try {
    const remote = projectRemoteFileSource(project, req.body?.remote, bridge);
    if (!remote) return res.status(400).json({ error: '设备未登记到当前项目或当前不可用' });
    // 根目录同列表接口 (写入也必须对齐, 否则会写错机器上的路径)
    // Same root override as the listing API, otherwise the write lands on the wrong path
    const root = remoteRootOverride(req.body?.root) || remote.remote_path;
    res.json(await aimuxRemote.writeRemoteFile(remote.name, root, req.body?.path || '/', req.body?.content));
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || '保存远程文件失败' });
  }
});

// 远程文件下载: window.open 直下无法带 Authorization 头, 故走 downloadAuth (token 可走 query),
// 其余 remote/root/session 解析与 GET /:id/remote-file 完全一致 (同一套 bridge/清单派发).
router.get('/:id/remote-file/download', downloadAuth, async (req: express.Request, res: express.Response) => {
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  const bridge = sessionAimuxBridgeDevice(req, req.query.session);
  let buffer: Buffer;
  try {
    const remote = projectRemoteFileSource(project, req.query.remote, bridge);
    if (!remote) return res.status(400).json({ error: '设备未登记到当前项目或当前不可用' });
    // 根目录同读取接口, 相对路径才能对齐; 越界符号已由 normalizeRemoteRelativePath 拒绝
    // Same root override as the read API so relative paths stay aligned
    const root = remoteRootOverride(req.query.root) || remote.remote_path;
    buffer = await aimuxRemote.readRemoteFileRaw(remote.name, root, req.query.path || '/');
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || '下载远程文件失败' });
    return;
  }
  // ✨ 名字取 path 末段而非远程 basename 工具: 中间已统一斜杠口径, 这里只兜底空值
  // ✨ Name from the last path segment; only the empty case needs a fallback here
  const rawPath = String(req.query.path || '');
  const fileName = rawPath.split(/[\\/]/).filter(Boolean).pop() || 'remote-file';
  res.setHeader('Content-Type', contentTypeFor(fileName));
  res.setHeader('Content-Disposition', contentDispositionAttachment(fileName));
  res.setHeader('Content-Length', String(buffer.length));
  res.end(buffer);
});

// 项目内文件读写的符号链接护栏: 逐段 lstat, 任一环是链接即拒 (防止链接把真实路径引出项目根).
// 路径不存在时返回 false, 交由调用方后续 stat 给出 404, 保持原有响应语义。
async function rejectIfSymlinked(res: express.Response, root: string, absPath: string, message: string): Promise<boolean> {
  try {
    await assertNoSymlink(root, absPath);
    return false;
  } catch (e) {
    if ((e as FileOpError)?.code === 'NOT_FOUND') return false;
    res.status(403).json({ error: message });
    return true;
  }
}

// 读取项目 bind_path 下单个文件内容 (代码对话 v2 的"代码浏览"用).
// 复用 resolveProjectPath 做路径穿越防护; 限制: 必须是文件, ≤ 1.5MB (超出截断 + truncated:true),
// 含 NUL 字节视为二进制不返回内容. 只读, 不写.
const FILE_READ_MAX_BYTES = 1.5 * 1024 * 1024;
router.get('/:id/file', auth, async (req: express.Request, res: express.Response) => {
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!project.bind_path) return res.status(400).json({ error: '项目未绑定路径' });

  const resolved = resolveProjectPath(project.bind_path, req.query.path || '/');
  if ('error' in resolved) return res.status(400).json({ error: resolved.error });
  const { absPath, relPath } = resolved;
  // assertNoSymlink 是异步的: 必须 await, 否则拒绝变成未处理的 rejection 而被静默跳过。
  if (await rejectIfSymlinked(res, resolved.root, absPath, '不支持读取符号链接')) return;
  let stat: fs.Stats;
  try { stat = fs.statSync(absPath); } catch { return res.status(404).json({ error: 'Not found' }); }
  if (!stat.isFile()) return res.status(400).json({ error: 'Not a file' });

  try {
    const buf = fs.readFileSync(absPath);
    const name = path.basename(absPath);
    // 二进制检测: NUL 字节出现即视为二进制, 不返回文本内容 (避免乱码污染前端).
    if (buf.indexOf(0) !== -1) {
      return res.json({ path: relPath, name, abs_path: absPath, size: buf.length, content: '', truncated: false, binary: true });
    }
    const fullText = buf.toString('utf8');
    const truncated = buf.length > FILE_READ_MAX_BYTES;
    const content = truncated ? fullText.slice(0, FILE_READ_MAX_BYTES) : fullText;
    res.json({ path: relPath, name, abs_path: absPath, size: buf.length, content, truncated, binary: false });
  } catch {
    res.status(500).json({ error: 'Read failed' });
  }
});

// 保存文件内容 (代码对话 v2 的代码编辑用). 与 GET /:id/file 对称的写端点.
// 复用 resolveProjectPath 防穿越; 限制: 必须是已存在文件 (不新建, 避免任意路径写),
// content 为字符串且 ≤ 5MB, 同步覆盖写. 不处理并发冲突 (last-write-wins, 编辑器场景可接受).
const FILE_WRITE_MAX_BYTES = 5 * 1024 * 1024;
router.post('/:id/file', auth, async (req: express.Request, res: express.Response) => {
  const project = loadWritableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!project.bind_path) return res.status(400).json({ error: '项目未绑定路径' });

  const resolved = resolveProjectPath(project.bind_path, req.body?.path || '/');
  if ('error' in resolved) return res.status(400).json({ error: resolved.error });
  const { absPath, relPath } = resolved;
  // 与 GET 对称: 读写都不许经过符号链接, 否则写会顺着链接落到项目根之外。
  if (await rejectIfSymlinked(res, resolved.root, absPath, '不支持写入符号链接')) return;
  let stat: fs.Stats;
  try { stat = fs.statSync(absPath); } catch { return res.status(404).json({ error: 'Not found' }); }
  if (!stat.isFile()) return res.status(400).json({ error: 'Not a file' });

  const content = typeof req.body?.content === 'string' ? req.body.content : null;
  if (content === null) return res.status(400).json({ error: 'content 必须是字符串' });
  // UTF-8 字节数估算 (Buffer.byteLength 精确, 含多字节字符).
  const byteLen = Buffer.byteLength(content, 'utf8');
  if (byteLen > FILE_WRITE_MAX_BYTES) {
    return res.status(413).json({ error: `文件过大 (${byteLen} 字节)，超过 ${FILE_WRITE_MAX_BYTES} 上限` });
  }
  try {
    fs.writeFileSync(absPath, content, 'utf8');
    res.json({ path: relPath, name: path.basename(absPath), abs_path: absPath, size: byteLen, saved: true });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message || 'Write failed' });
  }
});

// =====================================================================
// 原生文件编辑器右键菜单: 下载 / 复制 / 重命名 (设计文档 §8, §12, §14)。
// 写操作权限策略与现有 POST /:id/file (保存) 一致: loadReadableProject
// (可读成员可改文件) + bind_path 可写 (fs W_OK) + 目标父目录 W_OK。
// 符号链接一律拒绝, 防止通过链接越出项目根目录。所有错误带统一 code。
// =====================================================================
function sendFileOpError(res: express.Response, e: unknown): void {
  if (e instanceof FileOpError) {
    res.status(e.status).json({ error: e.message, code: e.code });
    return;
  }
  res.status(500).json({ error: (e as Error)?.message || '操作失败', code: 'UNKNOWN' });
}

// 校验项目可写 (bind_path 存在 + 服务进程可写)。不可写时已发送响应, 返回 false。
function ensureProjectWritable(res: express.Response, project: { bind_path?: string | null }): boolean {
  if (!project.bind_path) {
    res.status(400).json({ error: '项目未绑定路径', code: 'READ_ONLY' });
    return false;
  }
  try {
    fs.accessSync(project.bind_path, fs.constants.W_OK);
  } catch {
    res.status(403).json({ error: '项目目录只读或无写权限', code: 'READ_ONLY' });
    return false;
  }
  return true;
}

// =====================================================================
// 上传 ZIP 导入项目代码 (git clone 之外的兜底导入方式, 仅 Web 端前端暴露入口).
// 解压复用 extractArchiveFile (内含 zip-slip 校验 + 拒符号链接 + 解压后配额);
// 智能扁平化后合并进 bind_path (同名覆盖), 非 git 仓库自动 git init 接回能力栈.
// =====================================================================

// 智能扁平化: 解压根下若仅一个目录条目 (无散落文件), 以该目录为源; 否则以解压根为源.
// 解决 zip 常见 "套一层根目录" (如 myproject/src/...) 的问题.
function pickFlattenedSource(root: string): string {
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch { return root; }
  if (entries.length === 1 && entries[0].isDirectory()) {
    return path.join(root, entries[0].name);
  }
  return root;
}

// 把 src 合并复制进 dest (同名覆盖), 跳过 skipNames 中的顶层条目 (如 .mobius/.imac 元数据).
// 双保险再跳过符号链接. 返回写入文件数.
function mergeCopyDir(src: string, dest: string, skipNames: Set<string>): number {
  let count = 0;
  const walk = (s: string, d: string) => {
    fs.mkdirSync(d, { recursive: true });
    for (const entry of fs.readdirSync(s, { withFileTypes: true })) {
      if (skipNames.has(entry.name)) continue;
      const sChild = path.join(s, entry.name);
      const dChild = path.join(d, entry.name);
      const stat = fs.lstatSync(sChild);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) walk(sChild, dChild);
      else if (stat.isFile()) { fs.copyFileSync(sChild, dChild); count += 1; }
    }
  };
  walk(src, dest);
  return count;
}

// bind_path 非 git 仓库时初始化 git, 接回 mobius 的 commit/worktree 能力.
function ensureGitInitIfNeeded(bindPath: string): void {
  if (hasGitMarker(bindPath)) return;
  try { runGit(bindPath, ['init']); } catch { /* git init 失败不阻塞导入 */ }
}

// POST /:id/import-zip — multipart 上传 zip/tar, 解压导入到项目 bind_path.
router.post('/:id/import-zip', auth, importZipUpload.single('file'), (req: express.Request, res: express.Response) => {
  const project = loadWritableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!ensureProjectWritable(res, project)) return;
  const file = (req as any).file as { path: string; originalname: string; size: number } | undefined;
  if (!file) { res.status(400).json({ error: '未收到文件' }); return; }

  // multer dest 模式保存的临时文件无原始扩展名, 用 originalname 判断压缩类型.
  const kind = detectArchiveKind(file.originalname);
  if (!kind) {
    removeIfExists(file.path);
    res.status(400).json({ error: '只支持 .zip / .tar / .tar.gz / .tgz 压缩包' });
    return;
  }
  const tempZip = file.path;
  const tempRoot = fs.mkdtempSync(path.join(UPLOAD_DIR, 'mobius-import-'));
  try {
    extractArchiveFile(tempZip, tempRoot, { kind });
    const source = pickFlattenedSource(tempRoot);
    const fileCount = mergeCopyDir(source, project.bind_path, new Set([HIDDEN_FOLDER_NAME]));
    ensureGitInitIfNeeded(project.bind_path);
    res.json({ ok: true, fileCount, bind_path: project.bind_path });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message || '导入失败' });
  } finally {
    removeIfExists(tempZip);
    removeIfExists(tempRoot);
  }
});

// GET /:id/file/download?path=<rel> - 流式下载单个文件 (设计文档 §8.1, §14.3)。
// 只读, 不要求写权限; 拒绝符号链接与目录; 客户端断开时销毁 stream。
router.get('/:id/file/download', auth, async (req: express.Request, res: express.Response) => {
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!project.bind_path) return res.status(400).json({ error: '项目未绑定路径', code: 'READ_ONLY' });
  const resolved = resolveProjectPath(project.bind_path, req.query.path || '/');
  if ('error' in resolved) return res.status(400).json({ error: resolved.error, code: 'OUTSIDE_ROOT' });
  const { absPath } = resolved;
  let lst: fs.Stats;
  try {
    lst = await fs.promises.lstat(absPath);
  } catch {
    return res.status(404).json({ error: '文件不存在', code: 'NOT_FOUND' });
  }
  if (lst.isSymbolicLink()) return res.status(400).json({ error: '不支持下载符号链接', code: 'SYMLINK_UNSUPPORTED' });
  try { await assertNoSymlink(resolved.root, absPath); } catch { return res.status(403).json({ error: '不支持下载符号链接', code: 'SYMLINK_UNSUPPORTED' }); }
  if (!lst.isFile()) return res.status(400).json({ error: '只能下载文件，目录打包下载暂不支持', code: 'INVALID_NAME' });
  const name = path.basename(absPath);
  res.setHeader('Content-Type', contentTypeFor(name));
  res.setHeader('Content-Disposition', contentDispositionAttachment(name));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const stream = fs.createReadStream(absPath);
  stream.on('error', () => {
    if (!res.headersSent) res.status(500).json({ error: '下载失败', code: 'UNKNOWN' });
    else res.destroy();
  });
  // 客户端断开 (取消/网络中断) 时销毁 stream, 释放文件句柄。
  res.on('close', () => { stream.destroy(); });
  stream.pipe(res);
});

// POST /:id/files/copy { sourcePath, targetDir } - 同项目内复制文件/目录 (设计文档 §8.3, §14)。
router.post('/:id/files/copy', auth, async (req: express.Request, res: express.Response) => {
  const project = loadWritableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!ensureProjectWritable(res, project)) return;
  const src = resolveProjectPath(project.bind_path, req.body?.sourcePath);
  if ('error' in src) return res.status(400).json({ error: src.error, code: 'OUTSIDE_ROOT' });
  const tgt = resolveProjectPath(project.bind_path, req.body?.targetDir);
  if ('error' in tgt) return res.status(400).json({ error: tgt.error, code: 'OUTSIDE_ROOT' });
  const { absPath: srcAbs, relPath: srcRel, root } = src;
  const { absPath: tgtAbs, relPath: tgtRel } = tgt;
  try {
    let srcLst: fs.Stats;
    try {
      srcLst = await fs.promises.lstat(srcAbs);
    } catch {
      return res.status(404).json({ error: '源文件不存在', code: 'NOT_FOUND' });
    }
    if (srcLst.isSymbolicLink()) return res.status(400).json({ error: '不支持操作符号链接', code: 'SYMLINK_UNSUPPORTED' });
    let tgtLst: fs.Stats;
    try {
      tgtLst = await fs.promises.lstat(tgtAbs);
    } catch {
      return res.status(404).json({ error: '目标目录不存在', code: 'NOT_FOUND' });
    }
    if (tgtLst.isSymbolicLink()) return res.status(400).json({ error: '不支持操作符号链接', code: 'SYMLINK_UNSUPPORTED' });
    if (!tgtLst.isDirectory()) return res.status(400).json({ error: '目标必须是目录', code: 'INVALID_NAME' });
    // 中间目录符号链接防御 (root -> src / root -> tgt 逐段 lstat)。
    await assertNoSymlink(root, srcAbs);
    await assertNoSymlink(root, tgtAbs);
    try {
      await fs.promises.access(tgtAbs, fs.constants.W_OK);
    } catch {
      return res.status(403).json({ error: '目标目录只读或无写权限', code: 'READ_ONLY' });
    }
    // 拒绝把目录复制到自身或子目录, 否则递归爆炸。
    if (srcLst.isDirectory() && isDirEqualOrChild(srcAbs, tgtAbs)) {
      return res.status(400).json({ error: '不能将目录复制到自身或其子目录', code: 'CONFLICT' });
    }
    const baseName = path.basename(srcAbs);
    const dstAbs = path.join(tgtAbs, baseName);
    // 同名冲突: 不静默覆盖 (设计文档 §5.6)。
    try {
      await fs.promises.lstat(dstAbs);
      return res.status(409).json({ error: '目标目录已存在同名文件或目录，请先重命名', code: 'CONFLICT' });
    } catch { /* 目标不存在, 继续 */ }
    await copyEntryRecursive(srcAbs, dstAbs);
    const newPath = (tgtRel === '/' ? '' : tgtRel) + '/' + baseName;
    res.json({ sourcePath: srcRel, path: newPath, type: srcLst.isDirectory() ? 'dir' : 'file', copied: true });
  } catch (e) {
    sendFileOpError(res, e);
  }
});

// POST /:id/files/move { sourcePath, targetDir } - 在项目目录内移动文件/目录到另一目录.
// 跨目录 fs.rename 即移动 (同卷原子). 拒绝移动到自身/子目录; 同名 CONFLICT; 已在目标目录则空操作.
router.post('/:id/files/move', auth, async (req: express.Request, res: express.Response) => {
  const project = loadWritableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!ensureProjectWritable(res, project)) return;
  const src = resolveProjectPath(project.bind_path, req.body?.sourcePath);
  if ('error' in src) return res.status(400).json({ error: src.error, code: 'OUTSIDE_ROOT' });
  const tgt = resolveProjectPath(project.bind_path, req.body?.targetDir);
  if ('error' in tgt) return res.status(400).json({ error: tgt.error, code: 'OUTSIDE_ROOT' });
  const { absPath: srcAbs, relPath: srcRel, root } = src;
  const { absPath: tgtAbs, relPath: tgtRel } = tgt;
  if (srcAbs === root) return res.status(400).json({ error: '不能移动项目根目录', code: 'INVALID_NAME' });
  try {
    let srcLst: fs.Stats;
    try {
      srcLst = await fs.promises.lstat(srcAbs);
    } catch {
      return res.status(404).json({ error: '源文件不存在', code: 'NOT_FOUND' });
    }
    if (srcLst.isSymbolicLink()) return res.status(400).json({ error: '不支持操作符号链接', code: 'SYMLINK_UNSUPPORTED' });
    let tgtLst: fs.Stats;
    try {
      tgtLst = await fs.promises.lstat(tgtAbs);
    } catch {
      return res.status(404).json({ error: '目标目录不存在', code: 'NOT_FOUND' });
    }
    if (tgtLst.isSymbolicLink()) return res.status(400).json({ error: '不支持操作符号链接', code: 'SYMLINK_UNSUPPORTED' });
    if (!tgtLst.isDirectory()) return res.status(400).json({ error: '目标必须是目录', code: 'INVALID_NAME' });
    await assertNoSymlink(root, srcAbs);
    await assertNoSymlink(root, tgtAbs);
    try {
      await fs.promises.access(tgtAbs, fs.constants.W_OK);
    } catch {
      return res.status(403).json({ error: '目标目录只读或无写权限', code: 'READ_ONLY' });
    }
    // 拒绝把目录移动到自身或其子目录.
    if (srcLst.isDirectory() && isDirEqualOrChild(srcAbs, tgtAbs)) {
      return res.status(400).json({ error: '不能将目录移动到自身或其子目录', code: 'CONFLICT' });
    }
    const baseName = path.basename(srcAbs);
    const dstAbs = path.join(tgtAbs, baseName);
    if (!isWithin(root, dstAbs)) {
      return res.status(400).json({ error: '新路径越出项目根目录', code: 'OUTSIDE_ROOT' });
    }
    // 已在目标目录 (源父目录 === 目标): 空操作, 视为成功 (与复制语义对齐, 避免误报).
    if (path.dirname(srcAbs) === tgtAbs) {
      const cur = '/' + path.relative(root, srcAbs).replace(/\\/g, '/');
      return res.json({ oldPath: srcRel, path: cur, name: baseName, moved: false });
    }
    // 同名冲突: 不静默覆盖.
    try {
      await fs.promises.lstat(dstAbs);
      return res.status(409).json({ error: '目标目录已存在同名文件或目录，请先重命名', code: 'CONFLICT' });
    } catch { /* 目标不存在, 继续 */ }
    await fs.promises.rename(srcAbs, dstAbs);
    const newPath = (tgtRel === '/' ? '' : tgtRel) + '/' + baseName;
    res.json({ oldPath: srcRel, path: newPath, name: baseName, moved: true });
  } catch (e) {
    sendFileOpError(res, e);
  }
});

// POST /:id/files/mkdir { parentPath, name } - 在项目目录内创建单个新目录。
router.post('/:id/files/mkdir', auth, async (req: express.Request, res: express.Response) => {
  const project = loadWritableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!ensureProjectWritable(res, project)) return;
  const parent = resolveProjectPath(project.bind_path, req.body?.parentPath || '/');
  if ('error' in parent) return res.status(400).json({ error: parent.error, code: 'OUTSIDE_ROOT' });
  let name: string;
  try {
    name = validateNewName(req.body?.name);
  } catch (e) {
    return sendFileOpError(res, e);
  }
  const { root, absPath: parentAbs, relPath: parentRel } = parent;
  try {
    let parentLst: fs.Stats;
    try {
      parentLst = await fs.promises.lstat(parentAbs);
    } catch {
      return res.status(404).json({ error: '父目录不存在', code: 'NOT_FOUND' });
    }
    if (parentLst.isSymbolicLink()) return res.status(400).json({ error: '不支持操作符号链接', code: 'SYMLINK_UNSUPPORTED' });
    if (!parentLst.isDirectory()) return res.status(400).json({ error: '目标父路径不是目录', code: 'INVALID_NAME' });
    await assertNoSymlink(root, parentAbs);
    try {
      await fs.promises.access(parentAbs, fs.constants.W_OK);
    } catch {
      return res.status(403).json({ error: '目录只读或无写权限', code: 'READ_ONLY' });
    }
    const dstAbs = path.join(parentAbs, name);
    if (!isWithin(root, dstAbs)) {
      return res.status(400).json({ error: '新路径越出项目根目录', code: 'OUTSIDE_ROOT' });
    }
    try {
      await fs.promises.lstat(dstAbs);
      return res.status(409).json({ error: '已存在同名文件或目录', code: 'CONFLICT' });
    } catch { /* 目标不存在, 继续 */ }
    await fs.promises.mkdir(dstAbs, { recursive: false });
    const newRel = '/' + path.relative(root, dstAbs).replace(/\\/g, '/');
    res.json({ parentPath: parentRel, path: newRel, name, type: 'dir', created: true });
  } catch (e) {
    sendFileOpError(res, e);
  }
});

// POST /:id/files/create { parentPath, name } - 在项目目录内创建空文件。
router.post('/:id/files/create', auth, async (req: express.Request, res: express.Response) => {
  const project = loadWritableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!ensureProjectWritable(res, project)) return;
  const parent = resolveProjectPath(project.bind_path, req.body?.parentPath || '/');
  if ('error' in parent) return res.status(400).json({ error: parent.error, code: 'OUTSIDE_ROOT' });
  let name: string;
  try {
    name = validateNewName(req.body?.name);
  } catch (e) {
    return sendFileOpError(res, e);
  }
  const { root, absPath: parentAbs, relPath: parentRel } = parent;
  try {
    let parentLst: fs.Stats;
    try {
      parentLst = await fs.promises.lstat(parentAbs);
    } catch {
      return res.status(404).json({ error: '父目录不存在', code: 'NOT_FOUND' });
    }
    if (parentLst.isSymbolicLink()) return res.status(400).json({ error: '不支持操作符号链接', code: 'SYMLINK_UNSUPPORTED' });
    if (!parentLst.isDirectory()) return res.status(400).json({ error: '目标父路径不是目录', code: 'INVALID_NAME' });
    await assertNoSymlink(root, parentAbs);
    try {
      await fs.promises.access(parentAbs, fs.constants.W_OK);
    } catch {
      return res.status(403).json({ error: '目录只读或无写权限', code: 'READ_ONLY' });
    }
    const dstAbs = path.join(parentAbs, name);
    if (!isWithin(root, dstAbs)) {
      return res.status(400).json({ error: '新路径越出项目根目录', code: 'OUTSIDE_ROOT' });
    }
    try {
      await fs.promises.writeFile(dstAbs, '', { flag: 'wx' });
    } catch (e: any) {
      if (e?.code === 'EEXIST') return res.status(409).json({ error: '已存在同名文件或目录', code: 'CONFLICT' });
      throw e;
    }
    const newRel = '/' + path.relative(root, dstAbs).replace(/\\/g, '/');
    res.json({ parentPath: parentRel, path: newRel, name, type: 'file', created: true });
  } catch (e) {
    sendFileOpError(res, e);
  }
});

// POST /:id/files/rename { path, newName } - 重命名文件/目录 (设计文档 §8.6, §14)。
router.post('/:id/files/rename', auth, async (req: express.Request, res: express.Response) => {
  const project = loadWritableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!ensureProjectWritable(res, project)) return;
  const resolved = resolveProjectPath(project.bind_path, req.body?.path);
  if ('error' in resolved) return res.status(400).json({ error: resolved.error, code: 'OUTSIDE_ROOT' });
  const { root, relPath, absPath } = resolved;
  if (absPath === root) return res.status(400).json({ error: '不能重命名项目根目录', code: 'INVALID_NAME' });
  let newName: string;
  try {
    newName = validateNewName(req.body?.newName);
  } catch (e) {
    return sendFileOpError(res, e);
  }
  try {
    let srcLst: fs.Stats;
    try {
      srcLst = await fs.promises.lstat(absPath);
    } catch {
      return res.status(404).json({ error: '文件不存在', code: 'NOT_FOUND' });
    }
    if (srcLst.isSymbolicLink()) return res.status(400).json({ error: '不支持操作符号链接', code: 'SYMLINK_UNSUPPORTED' });
    await assertNoSymlink(root, absPath);
    const parentAbs = path.dirname(absPath);
    const newAbs = path.join(parentAbs, newName);
    // newName 已确保无分隔符, 父目录在根内, 新路径必在根内; 仍防御性校验。
    if (!isWithin(root, newAbs)) {
      return res.status(400).json({ error: '新路径越出项目根目录', code: 'OUTSIDE_ROOT' });
    }
    try {
      await fs.promises.lstat(newAbs);
      return res.status(409).json({ error: '已存在同名文件或目录', code: 'CONFLICT' });
    } catch { /* 不存在, 继续 */ }
    try {
      await fs.promises.access(parentAbs, fs.constants.W_OK);
    } catch {
      return res.status(403).json({ error: '目录只读或无写权限', code: 'READ_ONLY' });
    }
    await fs.promises.rename(absPath, newAbs);
    const newRel = '/' + path.relative(root, newAbs).replace(/\\/g, '/');
    res.json({ oldPath: relPath, path: newRel, name: newName, renamed: true });
  } catch (e) {
    sendFileOpError(res, e);
  }
});

router.get('/:id/main-project-port', auth, (req: express.Request, res: express.Response) => {
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  const filePath = mainProjectPortPath(project);
  if (!filePath) return res.json({ port: null, valid: false, exists: false });
  try {
    if (!fs.existsSync(filePath)) {
      return res.json({ port: null, valid: false, exists: false });
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const port = normalizeProjectPort(raw);
    return res.json({ port, valid: port !== null, exists: true });
  } catch (e) {
    return res.status(500).json({ error: (e as Error).message || '读取项目端口失败' });
  }
});

router.get('/:id/ssh-forward-config', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;

  const parsed = parseMobiusSshUrl(MOBIUS_SSH_URL);
  const invalidUrlPort = parsed.port === 443;
  const sshPort = invalidUrlPort ? null : (parsed.port || MOBIUS_SSH_PORT || null);
  const key = readSshPrivateKey();
  const missing: string[] = [];
  if (!parsed.host) missing.push('MOBIUS_SSH_URL');
  if (invalidUrlPort) missing.push('MOBIUS_SSH_URL_port_must_not_be_443');
  if (!sshPort) missing.push('MOBIUS_SSH_PORT');
  if (!key.privateKeyExists) missing.push('ssh_private_key');

  // 私钥本体是服务器 forward 账号的登录凭据: 只要给出去就等于交出主机访问权,
  // 所以只有管理员能拿到; 普通项目成员只看到"有没有配好"和连接参数.
  const isAdmin = user?.role === 'admin';
  res.json({
    enabled: missing.length === 0,
    ssh_url: MOBIUS_SSH_URL || '',
    host: parsed.host,
    port: sshPort,
    mobius_ssh_port: MOBIUS_SSH_PORT || null,
    user: MOBIUS_SSH_FORWARD_USER,
    private_key: isAdmin ? key.privateKey : '',
    private_key_path: isAdmin ? (MOBIUS_SSH_PRIVATE_KEY_PATH || '') : '',
    private_key_exists: key.privateKeyExists,
    missing,
  });
});

router.post('/:id/main-project-port', auth, (req: express.Request, res: express.Response) => {
  const project = loadWritableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!project.bind_path) return res.status(400).json({ error: '项目未配置 bind_path' });
  const port = normalizeProjectPort(req.body?.port);
  if (port === null) return res.status(400).json({ error: '端口必须是 1-65535 的整数' });
  const filePath = mainProjectPortPath(project);
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${port}\n`, 'utf8');
    return res.json({ port, valid: true, exists: true });
  } catch (e) {
    return res.status(500).json({ error: (e as Error).message || '保存项目端口失败' });
  }
});

// ── 多端口注册表 (dev-ports) ──────────────────────────────────────
// 前端"端口预览栏"读取这里; AI 启动多端口项目后也可调用写入 (或直接写 ports.json).
// GET    /:id/dev-ports            → { ports: DevPortEntry[] } (兼容旧 main_project_port.txt)
// POST   /:id/dev-ports            → body.ports 数组 = 全量替换; 否则 body.{port,label,kind} = 单个 upsert
// DELETE /:id/dev-ports/:port      → 删除单个端口
router.get('/:id/dev-ports', auth, (req: express.Request, res: express.Response) => {
  const project = loadReadableProject(req, res, String(req.params.id));
  if (!project) return;
  res.json({ ports: readDevPorts(project) });
});

router.post('/:id/dev-ports', auth, (req: express.Request, res: express.Response) => {
  const project = loadWritableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!project.bind_path) return res.status(400).json({ error: '项目未配置 bind_path' });
  try {
    let ports: DevPortEntry[];
    if (Array.isArray(req.body?.ports)) {
      // 全量替换: AI 一次写清所有端口 (清掉旧条目).
      const seen = new Set<number>();
      ports = [];
      for (const item of req.body.ports) {
        const entry = coerceDevPortEntry(item);
        if (!entry || seen.has(entry.port)) continue;
        seen.add(entry.port);
        ports.push(entry);
      }
    } else {
      // 单个 upsert: 按 port 合并进现有列表.
      const entry = coerceDevPortEntry(req.body);
      if (!entry) return res.status(400).json({ error: '端口必须是 1-65535 的整数' });
      ports = readDevPorts(project).filter(p => p.port !== entry.port);
      ports.push(entry);
    }
    writeDevPorts(project, ports);
    res.json({ ports });
  } catch (e) {
    return res.status(500).json({ error: (e as Error).message || '保存开发端口失败' });
  }
});

router.delete('/:id/dev-ports/:port', auth, (req: express.Request, res: express.Response) => {
  const project = loadWritableProject(req, res, String(req.params.id));
  if (!project) return;
  if (!project.bind_path) return res.status(400).json({ error: '项目未配置 bind_path' });
  const port = normalizeProjectPort(req.params.port);
  if (port === null) return res.status(400).json({ error: '端口必须是 1-65535 的整数' });
  try {
    const ports = readDevPorts(project).filter(p => p.port !== port);
    writeDevPorts(project, ports);
    res.json({ ports });
  } catch (e) {
    return res.status(500).json({ error: (e as Error).message || '删除开发端口失败' });
  }
});

export = router;
