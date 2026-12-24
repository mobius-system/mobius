/*
 * extension-guest-config.ts — validation / path resolution for extension guest agent settings.
 *
 * Every directory setting is an absolute host path. Per-guest paths carry the
 * `{{guestUUID}}` placeholder which is expanded when a guest agent is created.
 * Container mounts reuse the same absolute path (same-path bind mount).
 */
import path from 'path';
import fs from 'fs';
import { EXTENSION_DATA_ROOT } from '../config';
import { db } from '../../db';
import { ExtensionGuestRepo } from '../repositories/extension-guest';
import { VIRTUAL_USERNAME_PREFIX } from './reserved-accounts';

export const GUEST_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAMPLE_GUEST_UUID = '00000000-0000-4000-8000-000000000000';
const MAX_PROMPT_LEN = 20000;

/* Normalize a list of explicitly selected project context items. */
function contextIds(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string' && !!id.trim()).map(id => id.trim()))] : [];
}

export type GuestOpenMode = 'developers' | 'guests' | 'everyone';
const OPEN_MODES: GuestOpenMode[] = ['developers', 'guests', 'everyone'];

export interface GuestPathSet {
  extName: string;
  guestUuid: string;
  guestsRoot: string;
  guestRoot: string;
  storageDir: string;
  homeDir: string;
  tmpDir: string;
  mountDir: string;
  workIn: string;
  workOut: string;
  publicDir: string;
  sessionConfigRoot: string;
  virtualUserHome: string;
}

/* Return the absolute guests root directory for an extension. */
export function guestsRootFor(extName: string): string {
  return path.resolve(String(EXTENSION_DATA_ROOT), String(extName), 'guests');
}

/* Default absolute directory templates for a project without stored guest config. */
function defaultTemplates(extName: string): { mount_dir: string; guest_storage_dir: string; public_storage_dir: string } {
  const root = guestsRootFor(extName);
  return {
    mount_dir: path.join(root, '{{guestUUID}}', 'work'),
    guest_storage_dir: path.join(root, '{{guestUUID}}', 'profile'),
    public_storage_dir: path.join(root, 'public'),
  };
}

/* Normalize the open access mode to a supported enum value. */
function normalizeOpen(value: unknown): GuestOpenMode {
  const s = String(value || '').trim();
  return (OPEN_MODES as string[]).includes(s) ? (s as GuestOpenMode) : 'developers';
}

/* Normalize resource consume gate settings and fill dummy defaults. */
function normalizeGate(raw: any): any {
  const g = raw && typeof raw === 'object' ? raw : {};
  const type = g.type === 'remote' ? 'remote' : 'none';
  return {
    type,
    get_fn: typeof g.get_fn === 'string' ? g.get_fn.trim() : 'dummy',
    report_consume_fn: typeof g.report_consume_fn === 'string' ? g.report_consume_fn.trim() : 'dummy',
    allowed_to_use: g.allowed_to_use === false ? false : true,
  };
}

/* Validate that a configured path is absolute and stays inside the guests root. */
function validateAbsoluteUnderRoot(value: string, field: string, root: string): void {
  if (!value || !path.isAbsolute(value)) {
    throw new Error(`${field} 必须是绝对路径`);
  }
  if (value.split(/[\\/]+/).some((seg) => seg === '..')) {
    throw new Error(`${field} 不能包含 ..`);
  }
  const resolved = path.resolve(value.replace(/\{\{guestUUID\}\}/g, SAMPLE_GUEST_UUID));
  const rootAbs = path.resolve(root);
  if (resolved !== rootAbs && !resolved.startsWith(rootAbs + path.sep)) {
    throw new Error(`${field} 必须位于 ${rootAbs} 内`);
  }
}

/* Validate and normalize a guest agent configuration object for an extension project. */
export function normalizeGuestConfig(project: any, raw: any): any {
  const extName = String(project?.extension_name || '').trim();
  if (!extName) throw new Error('不是拓展项目');
  const defaults = defaultTemplates(extName);
  const src = raw && typeof raw === 'object' ? raw : {};
  const dirsSrc = src.dirs && typeof src.dirs === 'object' ? src.dirs : {};

  const mountDir = String(src.mount_dir || defaults.mount_dir).trim();
  const guestStorageDir = String(dirsSrc.guest_storage_dir || defaults.guest_storage_dir).trim();
  const publicStorageDir = String(dirsSrc.public_storage_dir || defaults.public_storage_dir).trim();
  const root = guestsRootFor(extName);
  validateAbsoluteUnderRoot(mountDir, 'mount_dir', root);
  validateAbsoluteUnderRoot(guestStorageDir, 'dirs.guest_storage_dir', root);
  validateAbsoluteUnderRoot(publicStorageDir, 'dirs.public_storage_dir', root);
  // <guestUUID> 必须在顶层: mount_dir 与 guest_storage_dir 都要包含占位符并落在 guests/<guestUUID>/ 下
  // <guestUUID> must be top-level: mount_dir/guest_storage_dir must carry it and live under guests/<guestUUID>/
  const guestTop = path.join(root, SAMPLE_GUEST_UUID);
  for (const [field, tpl] of [['mount_dir', mountDir], ['dirs.guest_storage_dir', guestStorageDir]] as Array<[string, string]>) {
    if (!tpl.includes('{{guestUUID}}')) throw new Error(`${field} 必须包含 {{guestUUID}} 以按访客隔离`);
    const expanded = path.resolve(tpl.replace(/\{\{guestUUID\}\}/g, SAMPLE_GUEST_UUID));
    if (expanded !== guestTop && !expanded.startsWith(guestTop + path.sep)) {
      throw new Error(`${field} 必须位于 ${guestTop} 内`);
    }
  }

  const prompt = String(src.session_prompt || '').slice(0, MAX_PROMPT_LEN);
  const model = String(src.model || '').trim();
  const paymentUrl = String(src.external_urls?.payment_url || '').trim();
  if (paymentUrl && !/^https?:\/\//i.test(paymentUrl)) {
    throw new Error('external_urls.payment_url 必须是 http(s) URL');
  }

  return {
    enabled: !!src.enabled,
    max_parallel_sessions: readNonnegativeInteger(src.max_parallel_sessions, 'max_parallel_sessions'),
    session_prompt: prompt,
    mount_dir: mountDir,
    model,
    skill_ids: contextIds(src.skill_ids),
    memory_ids: contextIds(src.memory_ids),
    dirs: {
      guest_storage_dir: guestStorageDir,
      public_storage_dir: publicStorageDir,
    },
    resource_consume_gate: normalizeGate(src.resource_consume_gate),
    custom_resource_gate: normalizeGate(src.custom_resource_gate),
    mock_token_balance: readNonnegativeInteger(src.mock_token_balance, 'mock_token_balance', 1000000),
    mock_custom_balance: readNonnegativeInteger(src.mock_custom_balance, 'mock_custom_balance', 1000),
    external_urls: { payment_url: paymentUrl },
    open: normalizeOpen(src.open),
  };
}

function readNonnegativeInteger(value: unknown, field: string, fallback = 0): number {
  if (value == null) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`${field} 必须是非负整数`);
  return value;
}

/* Read the stored guest config (falling back to normalized defaults). */
export function getGuestConfig(project: any): any {
  const stored = ExtensionGuestRepo.getConfig(String(project.id));
  return normalizeGuestConfig(project, stored || {});
}

/* Validate and persist a guest agent configuration. */
export function saveGuestConfig(project: any, raw: any, actorId: string): any {
  const normalized = normalizeGuestConfig(project, raw);
  ExtensionGuestRepo.saveConfig(String(project.id), normalized, actorId);
  return normalized;
}

/* Expand {{guestUUID}} templates into the concrete absolute path set of one guest. */
export function resolveGuestPaths(extName: string, guestUuid: string, config: any, sessionMountDir?: string | null): GuestPathSet {
  if (!GUEST_UUID_RE.test(String(guestUuid || ''))) throw new Error('guestUUID 非法');
  const defaults = defaultTemplates(extName);
  // ✨ 核心：展开 {{guestUUID}} 得到访客真实绝对路径并校验边界
  // ✨ Core: expand {{guestUUID}} into the guest's absolute path and validate containment
  const resolveOne = (template: string, field: string): string => {
    const expanded = String(template || '').replace(/\{\{guestUUID\}\}/g, guestUuid);
    validateAbsoluteUnderRoot(expanded, field, guestsRootFor(extName));
    return path.resolve(expanded);
  };
  const mountDir = resolveOne(sessionMountDir || config?.mount_dir || defaults.mount_dir, 'mount_dir');
  const storageDir = resolveOne(config?.dirs?.guest_storage_dir || defaults.guest_storage_dir, 'dirs.guest_storage_dir');
  const publicDir = resolveOne(config?.dirs?.public_storage_dir || defaults.public_storage_dir, 'dirs.public_storage_dir');
  const guestsRoot = guestsRootFor(extName);
  const guestRoot = path.join(guestsRoot, guestUuid);
  if (mountDir !== guestRoot && !mountDir.startsWith(guestRoot + path.sep)) throw new Error('mount_dir 必须位于当前访客目录');
  const homeDir = path.join(storageDir, 'home');
  const tmpDir = path.join(storageDir, 'tmp');
  return {
    extName,
    guestUuid,
    guestsRoot,
    guestRoot,
    storageDir,
    homeDir,
    tmpDir,
    mountDir,
    workIn: path.join(mountDir, 'in'),
    workOut: path.join(mountDir, 'out'),
    publicDir,
    sessionConfigRoot: path.join(storageDir, 'session-config'),
    virtualUserHome: path.join(guestsRoot, '_system', 'virtual-user'),
  };
}

/* Create guest directories and apply restrictive host-side permissions. */
export function ensureGuestDirectories(paths: GuestPathSet): void {
  const dirs = [paths.guestsRoot, paths.guestRoot, paths.storageDir, paths.homeDir, paths.tmpDir, paths.mountDir, paths.workIn, paths.workOut, paths.publicDir, paths.sessionConfigRoot, paths.virtualUserHome];
  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
  // ✨ 访客私有目录在首次开会话前由后端用户持有, 必须是 0700: 否则同容器里别的访客 uid 能读
  // ✨ Guest-private dirs are backend-owned until the first session; 0700 keeps other guest uids out
  const privateDirs = [paths.guestRoot, paths.storageDir, paths.homeDir, paths.tmpDir, paths.mountDir, paths.workIn, paths.workOut, paths.sessionConfigRoot];
  const backendUid = process.getuid?.();
  for (const dir of privateDirs) {
    try {
      // 已交给访客 uid 的目录不能回退权限, 否则正在跑的会话会瞬间读不到自己的文件
      // Never tighten a dir already handed to the guest uid, or a live session loses its own files
      if (backendUid !== undefined && fs.statSync(dir).uid !== backendUid) continue;
      fs.chmodSync(dir, 0o700);
    } catch { /* best-effort */ }
  }
  try { fs.chmodSync(paths.guestsRoot, 0o711); } catch { /* best-effort */ }
  try { fs.chmodSync(paths.virtualUserHome, 0o700); } catch { /* best-effort */ }
  try { fs.chmodSync(path.dirname(paths.virtualUserHome), 0o711); } catch { /* best-effort */ }
  try { fs.chmodSync(paths.publicDir, 0o755); } catch { /* best-effort */ }
}

/* Replace prompt placeholders with the guest's absolute paths and input. */
export function renderGuestPrompt(template: string, ctx: { guestUuid: string; paths: GuestPathSet; question?: string }): string {
  const map: Record<string, string> = {
    guest_uuid: ctx.guestUuid,
    guest_dir: ctx.paths.guestRoot,
    mount_dir: ctx.paths.mountDir,
    guest_storage_dir: ctx.paths.storageDir,
    public_dir: ctx.paths.publicDir,
    question: String(ctx.question || ''),
  };
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (whole, key) => (
    Object.prototype.hasOwnProperty.call(map, key) ? map[key] : whole
  ));
}

export { defaultTemplates };

/* Derive the reserved virtual username for an extension project. */
export function virtualUsernameFor(projectId: string): string {
  const safeProjectId = String(projectId || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  return `${VIRTUAL_USERNAME_PREFIX}${safeProjectId}`;
}

/* Load an extension project row by id. */
export function getExtensionProject(projectId: string): any | null {
  const row = db.prepare("SELECT * FROM projects WHERE id = ? AND kind = 'extension'").get(String(projectId)) as any | undefined;
  return row || null;
}

/* Load an extension project row by extension name. */
export function getExtensionProjectByName(extName: string): any | null {
  const row = db.prepare("SELECT * FROM projects WHERE extension_name = ? AND kind = 'extension'").get(String(extName)) as any | undefined;
  return row || null;
}

/* Resolve guest agent/profile/config/paths from a guest session id. */
export function guestPathsForSession(sessionId: string): { agent: any; profile: any; project: any; config: any; paths: GuestPathSet } | null {
  const agent = ExtensionGuestRepo.findAgentBySessionId(sessionId);
  if (!agent) return null;
  const profile = ExtensionGuestRepo.getProfile(agent.guest_uuid);
  const project = getExtensionProject(agent.project_id);
  if (!profile || !project?.extension_name) throw new Error(`访客会话 ${sessionId} 缺少访客或拓展项目记录`);
  const config = getGuestConfig(project);
  const paths = resolveGuestPaths(String(project.extension_name), agent.guest_uuid, config, agent.mount_dir);
  return { agent, profile, project, config, paths };
}
