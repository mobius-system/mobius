/*
 * extension-guest-config.ts — validation / path resolution for extension guest agent settings.
 *
 * All settings are stored in mobius/extension/<name>/extension.json (`guest` section).
 * Path templates use {{extensionDataRoot}} = EXTENSION_DATA_ROOT/<name> (ext_data_dir)
 * and {{extensionName}}, e.g. {{extensionDataRoot}}/Guests/{{extensionName}}/{{guestUUID}}/work.
 * Plain relative and absolute values are canonicalized into this form; legacy guests/...
 * paths are upgraded to the Guests/<extensionName>/ layout.
 * Per-guest paths carry the `{{guestUUID}}` placeholder expanded when a guest is created.
 * Container mounts reuse the same absolute path (same-path bind mount).
 */
import path from 'path';
import fs from 'fs';
import { EXTENSION_DATA_ROOT } from '../config';
import { db } from '../../db';
import { ExtensionGuestRepo } from '../repositories/extension-guest';
import { tightenHostGuestRoot } from './user-isolation-for-ext/guest-permissions';
import { VIRTUAL_USERNAME_PREFIX } from './reserved-accounts';
import {
  canonicalGuestPathTemplate,
  defaultGuestConfig,
  expandExtensionDataRoot,
  extensionDataDirFor,
  extensionUsesGuestStorage,
  fillManifestDefaults,
  readManifestRaw,
  upgradeLegacyGuestPathTemplate,
  writeManifestFile,
} from './extension-manifest';

export const GUEST_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAMPLE_GUEST_UUID = '00000000-0000-4000-8000-000000000000';
const MAX_PROMPT_LEN = 20000;

/* Normalize a list of explicitly selected project context items. */
function contextIds(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string' && !!id.trim()).map(id => id.trim()))] : [];
}

export type GuestOpenMode = 'developers' | 'guests' | 'everyone';
const OPEN_MODES: GuestOpenMode[] = ['developers', 'guests', 'everyone'];

export const GUEST_MODEL_FIELD_ADMIN = 'guest_agent_model_for_admin';
export const GUEST_MODEL_FIELD_TRUE_GUEST = 'guest_agent_model_for_true_guest';

/* Read one required guest-agent model field; missing/null/empty stay undefined so validation can throw. */
function readGuestModelField(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${field} 必须是字符串`);
  const trimmed = value.trim() || undefined;
  return trimmed;
}

export interface GuestPathSet {
  extName: string;
  guestUuid: string;
  guestsRoot: string;
  /* Extension-level shared root configured by guest.mount_dir (container mount source). */
  mountRoot: string;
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

/* Return the absolute guests root: <ext_data_dir>/Guests/<extensionName>. */
export function guestsRootFor(extName: string): string {
  return path.join(extensionDataDirFor(extName), 'Guests', String(extName));
}

/* Default absolute directory templates for a project without stored guest config. */
function defaultTemplates(extName: string): { mount_dir: string; guest_agent_work_dir: string; guest_storage_dir: string; public_storage_dir: string } {
  const root = guestsRootFor(extName);
  return {
    mount_dir: root,
    guest_agent_work_dir: path.join(root, '{{guestUUID}}', 'work'),
    guest_storage_dir: path.join(root, '{{guestUUID}}', 'profile'),
    public_storage_dir: path.join(root, 'Public'),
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

/* Resolve a stored template against {{extensionDataRoot}} / EXTENSION_DATA_ROOT/<name>. */
function resolvePathTemplate(extName: string, value: string, field: string): string {
  const raw = String(value || '').trim();
  if (!raw) throw new Error(`${field} 不能为空`);
  if (raw.split(/[\\/]+/).some((seg) => seg === '..')) throw new Error(`${field} 不能包含 ..`);
  const expandedRoot = expandExtensionDataRoot(extName, raw);
  const extDataDir = extensionDataDirFor(extName);
  return path.isAbsolute(expandedRoot) ? path.resolve(expandedRoot) : path.resolve(extDataDir, expandedRoot);
}

/*
 * Validate one guest path template and return its canonical stored form
 * ({{extensionDataRoot}}/... whenever it lives inside the extension data directory).
 */
function normalizeGuestPathTemplate(
  extName: string,
  value: string,
  field: string,
  requireGuestUuid: boolean,
): string {
  const upgraded = upgradeLegacyGuestPathTemplate(extName, String(value || '').trim(), field);
  const hasGuestUuid = upgraded.includes('{{guestUUID}}');
  if (requireGuestUuid && !hasGuestUuid) {
    throw new Error(`${field} 必须包含 {{guestUUID}} 以按访客隔离`);
  }
  const abs = resolvePathTemplate(extName, upgraded, field);
  const expanded = path.resolve(abs.replace(/\{\{guestUUID\}\}/g, SAMPLE_GUEST_UUID));
  const root = guestsRootFor(extName);
  if (expanded !== root && !expanded.startsWith(root + path.sep)) {
    throw new Error(`${field} 必须位于 ${root} 内`);
  }
  // <guestUUID> 必须在顶层: 带占位符的路径必须落在 Guests/<extensionName>/<guestUUID>/ 下
  // <guestUUID> must be top-level: templated paths must live under Guests/<extensionName>/<guestUUID>/
  if (hasGuestUuid) {
    const guestTop = path.join(root, SAMPLE_GUEST_UUID);
    if (expanded !== guestTop && !expanded.startsWith(guestTop + path.sep)) {
      throw new Error(`${field} 必须位于 ${guestTop} 内`);
    }
  }
  return canonicalGuestPathTemplate(extName, upgraded) || upgraded;
}

/* Validate and normalize a guest agent configuration object for an extension project. */
export function normalizeGuestConfig(project: any, raw: any): any {
  const extName = String(project?.extension_name || '').trim();
  if (!extName) throw new Error('不是拓展项目');
  const defaults = defaultGuestConfig();
  const src = raw && typeof raw === 'object' ? raw : {};
  const dirsSrc = src.dirs && typeof src.dirs === 'object' ? src.dirs : {};

  const mountDir = normalizeGuestPathTemplate(extName, String(src.mount_dir || defaults.mount_dir).trim(), 'mount_dir', false);
  const guestAgentWorkDir = normalizeGuestPathTemplate(extName, String(src.guest_agent_work_dir || src.guest_work_dir || defaults.guest_agent_work_dir).trim(), 'guest_agent_work_dir', true);
  const guestStorageDir = normalizeGuestPathTemplate(extName, String(dirsSrc.guest_storage_dir || defaults.dirs.guest_storage_dir).trim(), 'dirs.guest_storage_dir', true);
  const publicStorageDir = normalizeGuestPathTemplate(extName, String(dirsSrc.public_storage_dir || defaults.dirs.public_storage_dir).trim(), 'dirs.public_storage_dir', false);

  const prompt = String(src.session_prompt || '').slice(0, MAX_PROMPT_LEN);
  const model = String(src.model || '').trim();
  const guestModelForAdmin = readGuestModelField(src[GUEST_MODEL_FIELD_ADMIN], GUEST_MODEL_FIELD_ADMIN);
  const guestModelForTrueGuest = readGuestModelField(src[GUEST_MODEL_FIELD_TRUE_GUEST], GUEST_MODEL_FIELD_TRUE_GUEST);
  const paymentUrl = String(src.external_urls?.payment_url || '').trim();
  if (paymentUrl && !/^https?:\/\//i.test(paymentUrl)) {
    throw new Error('external_urls.payment_url 必须是 http(s) URL');
  }
  const enabled = !!src.enabled;
  // ✨ 核心：启用 guest agent 的拓展必须显式配置两类模型，缺失/undefined 直接报错，禁止托底
  // ✨ Core: enabled guest agents must configure both model fields; missing/undefined throws, no fallback
  if (enabled) {
    if (!guestModelForAdmin) throw new Error(`${GUEST_MODEL_FIELD_ADMIN} 缺失：启用 guest agent 的拓展必须配置该字段`);
    if (!guestModelForTrueGuest) throw new Error(`${GUEST_MODEL_FIELD_TRUE_GUEST} 缺失：启用 guest agent 的拓展必须配置该字段`);
  }

  return {
    enabled,
    max_parallel_sessions: readNonnegativeInteger(src.max_parallel_sessions, 'max_parallel_sessions'),
    session_prompt: prompt,
    mount_dir: mountDir,
    guest_agent_work_dir: guestAgentWorkDir,
    model,
    guest_agent_model_for_admin: guestModelForAdmin,
    guest_agent_model_for_true_guest: guestModelForTrueGuest,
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

/* Read the guest config from mobius/extension/<name>/extension.json (`guest` section). */
export function getGuestConfig(project: any): any {
  const extName = String(project?.extension_name || '').trim();
  if (!extName) throw new Error('不是拓展项目');
  const { raw, error } = readManifestRaw(extName);
  const manifest = !error && raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return normalizeGuestConfig(project, manifest.guest || {});
}

/* Validate and persist a guest agent configuration into extension.json (no database copy). */
export function saveGuestConfig(project: any, raw: any, actorId?: string): any {
  const extName = String(project?.extension_name || '').trim();
  if (!extName) throw new Error('不是拓展项目');
  const normalized = normalizeGuestConfig(project, raw);
  const { raw: current, error } = readManifestRaw(extName);
  if (error) throw new Error(`读取 extension.json 失败: ${error}`);
  const base = current && typeof current === 'object' && !Array.isArray(current) ? current : { name: extName };
  const { manifest } = fillManifestDefaults(extName, { ...base, guest: normalized });
  manifest.guest = normalized;
  writeManifestFile(extName, manifest);
  if (actorId) console.log(`[extension-guest-config] saved guest config for ${extName} by ${actorId}`);
  return normalized;
}

/* Convert legacy absolute guest paths into relative `guests/...` templates before migration. */
function stripLegacyGuestRoot(value: any): any {
  const raw = String(value || '').trim();
  if (!raw || !path.isAbsolute(raw)) return raw;
  const slashed = raw.replace(/\\/g, '/');
  const match = /(?:^|\/)guests\/(.+)$/i.exec(slashed);
  return match ? `guests/${match[1]}` : raw;
}

/*
 * One-time migration: move rows from the removed extension_guest_configs table into
 * extension.json and drop the table so declarative config has a single source of truth.
 */
export function migrateLegacyGuestConfigs(): { migrated: number; dropped: boolean; skipped: string[] } {
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'extension_guest_configs'").get() as { name?: string } | undefined;
  if (!table) return { migrated: 0, dropped: false, skipped: [] };
  let rows: Array<{ project_id: string; config_json: string }> = [];
  try { rows = db.prepare('SELECT project_id, config_json FROM extension_guest_configs').all() as any[]; } catch { rows = []; }
  let migrated = 0;
  const skipped: string[] = [];
  for (const row of rows) {
    const project = db.prepare("SELECT extension_name FROM projects WHERE id = ? AND kind = 'extension'").get(String(row.project_id)) as { extension_name?: string } | undefined;
    const extName = String(project?.extension_name || '').trim();
    if (!extName) { skipped.push(`${row.project_id}: project not found`); continue; }
    let legacy: any = {};
    try { legacy = JSON.parse(row.config_json || '{}'); } catch { skipped.push(`${extName}: invalid config_json`); continue; }
    const { raw: current, error } = readManifestRaw(extName);
    if (error || !current || typeof current !== 'object' || Array.isArray(current)) {
      skipped.push(`${extName}: extension.json unreadable (${error || 'invalid'})`);
      continue;
    }
    try {
      const migratedGuest = { ...legacy };
      migratedGuest.mount_dir = stripLegacyGuestRoot(migratedGuest.mount_dir);
      if (migratedGuest.dirs && typeof migratedGuest.dirs === 'object') {
        migratedGuest.dirs = { ...migratedGuest.dirs };
        migratedGuest.dirs.guest_storage_dir = stripLegacyGuestRoot(migratedGuest.dirs.guest_storage_dir);
        migratedGuest.dirs.public_storage_dir = stripLegacyGuestRoot(migratedGuest.dirs.public_storage_dir);
      }
      const normalized = normalizeGuestConfig({ extension_name: extName }, migratedGuest);
      const { manifest, changed } = fillManifestDefaults(extName, { ...current, guest: normalized });
      manifest.guest = normalized;
      if (changed || JSON.stringify(current.guest || null) !== JSON.stringify(normalized)) {
        writeManifestFile(extName, manifest);
      }
      migrated += 1;
    } catch (e) {
      skipped.push(`${extName}: ${(e as Error).message}`);
    }
  }
  let dropped = false;
  try { db.exec('DROP TABLE IF EXISTS extension_guest_configs'); dropped = true; } catch (e) { skipped.push(`drop table: ${(e as Error).message}`); }
  return { migrated, dropped, skipped };
}

/*
 * Normalize on-disk guest directories into <ext_data_dir>/Guests/<extensionName>/:
 *   - legacy guests/ -> Guests/
 *   - entries directly under Guests/ (guest UUID dirs, user profile dirs, Public, _system)
 *     are moved under Guests/<extensionName>/
 *   - stored extension_guest_agents.mount_dir prefixes are rewritten accordingly
 */
export function migrateLegacyGuestDirs(): { migrated: string[]; skipped: string[] } {
  const migrated: string[] = [];
  const skipped: string[] = [];
  const root = String(EXTENSION_DATA_ROOT);
  if (!fs.existsSync(root)) return { migrated, skipped };
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return { migrated, skipped }; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const extName = entry.name;
    const extDataDir = path.join(root, extName);
    const oldLower = path.join(extDataDir, 'guests');
    const legacyUpper = path.join(extDataDir, 'Guests');
    const newRoot = guestsRootFor(extName);
    const migratedPrefixes: Array<[string, string]> = [];
    let moved = false;
    try {
      if (fs.existsSync(oldLower)) {
        if (!fs.existsSync(legacyUpper)) {
          fs.renameSync(oldLower, legacyUpper);
        } else {
          movePathContents(oldLower, legacyUpper);
          fs.rmSync(oldLower, { recursive: true, force: true });
        }
        migratedPrefixes.push([`${oldLower}${path.sep}`, `${newRoot}${path.sep}`]);
        moved = true;
      }
      if (fs.existsSync(legacyUpper)) {
        fs.mkdirSync(newRoot, { recursive: true });
        for (const child of fs.readdirSync(legacyUpper, { withFileTypes: true })) {
          if (child.name === extName) continue;
          let targetName = child.name;
          if (targetName.toLowerCase() === 'public' && targetName !== 'Public' &&
              !fs.existsSync(path.join(newRoot, 'Public')) && !fs.existsSync(path.join(newRoot, targetName))) {
            targetName = 'Public';
          }
          const src = path.join(legacyUpper, child.name);
          const dst = path.join(newRoot, targetName);
          try {
            if (!fs.existsSync(dst)) fs.renameSync(src, dst);
            else if (child.isDirectory() && fs.statSync(dst).isDirectory()) {
              movePathContents(src, dst);
              fs.rmSync(src, { recursive: true, force: true });
            } else {
              skipped.push(`${extName}: migration target exists ${dst}`);
            }
            moved = true;
          } catch (e) {
            skipped.push(`${extName}/${child.name}: ${(e as Error).message}`);
          }
        }
        if (path.resolve(legacyUpper) !== path.resolve(newRoot)) {
          migratedPrefixes.push([`${legacyUpper}${path.sep}`, `${newRoot}${path.sep}`]);
        }
      }
      if (migratedPrefixes.length) {
        // 更新已存访客会话的绝对 mount_dir 前缀 (避免重复添加 extensionName)
        // Rewrite stored absolute mount_dir prefixes for existing guest agents
        try {
          const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'extension_guest_agents'").get();
          if (table) {
            const rows = db.prepare('SELECT id, mount_dir FROM extension_guest_agents WHERE mount_dir IS NOT NULL').all() as Array<{ id: string; mount_dir: string }>;
            const newPrefix = `${newRoot}${path.sep}`;
            const stmt = db.prepare('UPDATE extension_guest_agents SET mount_dir = ? WHERE id = ?');
            for (const row of rows) {
              if (row.mount_dir.startsWith(newPrefix)) continue;
              for (const [oldPrefix, mapped] of migratedPrefixes) {
                if (row.mount_dir === oldPrefix.slice(0, -1) || row.mount_dir.startsWith(oldPrefix)) {
                  stmt.run(`${mapped}${row.mount_dir.slice(oldPrefix.length)}`, row.id);
                  break;
                }
              }
            }
          }
        } catch (e) {
          skipped.push(`${extName}: agent mount_dir update failed: ${(e as Error).message}`);
        }
      }
      if (moved) migrated.push(extName);
    } catch (e) {
      skipped.push(`${extName}: ${(e as Error).message}`);
    }
    try {
      if (fs.existsSync(newRoot)) tightenHostGuestRoot(newRoot, path.join(newRoot, 'Public'));
    } catch { /* best-effort */ }
  }
  return { migrated, skipped };
}

/* Recursively move entries from source into target, keeping existing target files. */
function movePathContents(sourceDir: string, targetDir: string): void {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const ent of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const src = path.join(sourceDir, ent.name);
    const dst = path.join(targetDir, ent.name);
    if (!fs.existsSync(dst)) { fs.renameSync(src, dst); continue; }
    if (ent.isDirectory() && fs.statSync(dst).isDirectory()) {
      movePathContents(src, dst);
      try { fs.rmdirSync(src); } catch { /* best-effort */ }
      continue;
    }
    throw new Error(`target exists: ${dst}`);
  }
}

/*
 * Move legacy per-user directories (<ext>/users/<key>) into the guest storage layout
 * (<ext>/Guests/<extensionName>/<key>/profile) for extensions with storage_layout=guests.
 */
export function migrateLegacyGuestUserDirs(): { migrated: string[]; skipped: string[] } {
  const migrated: string[] = [];
  const skipped: string[] = [];
  const root = String(EXTENSION_DATA_ROOT);
  if (!fs.existsSync(root)) return { migrated, skipped };
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return { migrated, skipped }; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const extName = entry.name;
    if (!extensionUsesGuestStorage(extName)) continue;
    const usersDir = path.join(root, extName, 'users');
    if (!fs.existsSync(usersDir)) continue;
    const guestsRoot = guestsRootFor(extName);
    let movedAny = false;
    let userEntries: fs.Dirent[] = [];
    try { userEntries = fs.readdirSync(usersDir, { withFileTypes: true }); } catch { continue; }
    for (const userEntry of userEntries) {
      if (!userEntry.isDirectory()) continue;
      const key = safeGuestUserKey(userEntry.name);
      const source = path.join(usersDir, userEntry.name);
      const target = path.join(guestsRoot, key, 'profile');
      try {
        if (!fs.existsSync(target)) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.renameSync(source, target);
        } else {
          movePathContents(source, target);
          fs.rmSync(source, { recursive: true, force: true });
        }
        movedAny = true;
      } catch (e) {
        skipped.push(`${extName}/${userEntry.name}: ${(e as Error).message}`);
      }
    }
    try { if (fs.readdirSync(usersDir).length === 0) fs.rmdirSync(usersDir); } catch { /* best-effort */ }
    if (movedAny) migrated.push(extName);
  }
  return { migrated, skipped };
}

/* Stable per-user directory key under Guests/<extensionName>/<key> (same sanitization as handlers). */
export function safeGuestUserKey(userKey: unknown): string {
  return String(userKey || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100) || 'unknown';
}

/*
 * Resolve configured guest mount/storage/public paths for a logged-in user's own subpath.
 * {{extensionDataRoot}} expands to ext_data_dir and {{guestUUID}} to the user's key.
 */
export function resolveGuestUserPaths(extName: string, userKey: unknown, config?: any): {
  guestKey: string;
  guestsRoot: string;
  guestRoot: string;
  mountDir: string;
  storageDir: string;
  publicDir: string;
} {
  const cfg = config || getGuestConfig({ extension_name: extName });
  const guestKey = safeGuestUserKey(userKey);
  const extDataDir = extensionDataDirFor(extName);
  const resolveOne = (template: string, field: string): string => {
    const upgraded = upgradeLegacyGuestPathTemplate(extName, String(template || '').trim(), field);
    if (!upgraded) throw new Error(`${field} 不能为空`);
    if (upgraded.split(/[\\/]+/).some((seg) => seg === '..')) throw new Error(`${field} 不能包含 ..`);
    const expandedRoot = expandExtensionDataRoot(extName, upgraded);
    const absTemplate = path.isAbsolute(expandedRoot) ? path.resolve(expandedRoot) : path.resolve(extDataDir, expandedRoot);
    const expanded = absTemplate.replace(/\{\{guestUUID\}\}/g, guestKey);
    validateAbsoluteUnderRoot(expanded, field, guestsRootFor(extName));
    return path.resolve(expanded);
  };
  const guestsRoot = guestsRootFor(extName);
  const guestRoot = path.join(guestsRoot, guestKey);
  const defaultCfg = defaultGuestConfig();
  const rawWorkDir = String(cfg.guest_agent_work_dir || cfg.guest_work_dir
    || (cfg.mount_dir && String(cfg.mount_dir).includes('{{guestUUID}}') ? cfg.mount_dir : defaultCfg.guest_agent_work_dir)).trim();
  const mountDir = resolveOne(rawWorkDir, 'guest_agent_work_dir');
  const storageDir = resolveOne(cfg.dirs?.guest_storage_dir, 'dirs.guest_storage_dir');
  const publicDir = resolveOne(cfg.dirs?.public_storage_dir, 'dirs.public_storage_dir');
  if (mountDir !== guestRoot && !mountDir.startsWith(guestRoot + path.sep)) {
    throw new Error('mount_dir 必须位于当前访客目录');
  }
  if (storageDir !== guestRoot && !storageDir.startsWith(guestRoot + path.sep)) {
    throw new Error('dirs.guest_storage_dir 必须位于当前访客目录');
  }
  return { guestKey, guestsRoot, guestRoot, mountDir, storageDir, publicDir };
}

/* Expand {{guestUUID}} templates into the concrete absolute path set of one guest. */
export function resolveGuestPaths(extName: string, guestUuid: string, config: any, sessionMountDir?: string | null): GuestPathSet {
  if (!GUEST_UUID_RE.test(String(guestUuid || ''))) throw new Error('guestUUID 非法');
  const defaults = defaultTemplates(extName);
  // ✨ 核心：展开 {{extensionDataRoot}} 与 {{guestUUID}} 得到访客真实绝对路径并校验边界
  // ✨ Core: expand {{extensionDataRoot}} and {{guestUUID}} into the guest's absolute path and validate bounds
  const extDataDir = extensionDataDirFor(extName);
  const resolveOne = (template: string, field: string): string => {
    const upgraded = upgradeLegacyGuestPathTemplate(extName, String(template || '').trim(), field);
    if (!upgraded) throw new Error(`${field} 不能为空`);
    if (upgraded.split(/[\\/]+/).some((seg) => seg === '..')) throw new Error(`${field} 不能包含 ..`);
    const expandedRoot = expandExtensionDataRoot(extName, upgraded);
    const absTemplate = path.isAbsolute(expandedRoot) ? path.resolve(expandedRoot) : path.resolve(extDataDir, expandedRoot);
    const expanded = absTemplate.replace(/\{\{guestUUID\}\}/g, guestUuid);
    validateAbsoluteUnderRoot(expanded, field, guestsRootFor(extName));
    return path.resolve(expanded);
  };
  const guestsRoot = guestsRootFor(extName);
  const guestRoot = path.join(guestsRoot, guestUuid);
  const rawMountRoot = String(config?.mount_dir || defaults.mount_dir).trim();
  const mountRootTemplate = rawMountRoot.includes('{{guestUUID}}') ? String(defaults.mount_dir) : rawMountRoot;
  const mountRoot = resolveOne(mountRootTemplate, 'mount_dir');
  if (guestRoot !== mountRoot && !guestRoot.startsWith(mountRoot + path.sep)) throw new Error('mount_dir 必须包含当前访客目录');
  const rawMountDir = String(sessionMountDir || config?.guest_agent_work_dir || config?.guest_work_dir
    || (config?.mount_dir && String(config.mount_dir).includes('{{guestUUID}}') ? config.mount_dir : defaults.guest_agent_work_dir)).trim();
  const mountDir = resolveOne(rawMountDir, 'guest_agent_work_dir');
  const storageDir = resolveOne(config?.dirs?.guest_storage_dir || defaults.guest_storage_dir, 'dirs.guest_storage_dir');
  const publicDir = resolveOne(config?.dirs?.public_storage_dir || defaults.public_storage_dir, 'dirs.public_storage_dir');
  if (mountDir !== guestRoot && !mountDir.startsWith(guestRoot + path.sep)) throw new Error('mount_dir 必须位于当前访客目录');
  const homeDir = path.join(storageDir, 'home');
  const tmpDir = path.join(storageDir, 'tmp');
  return {
    extName,
    guestUuid,
    guestsRoot,
    mountRoot,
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
  const dirs = [paths.guestsRoot, paths.mountRoot, paths.guestRoot, paths.storageDir, paths.homeDir, paths.tmpDir, paths.mountDir, paths.workIn, paths.workOut, paths.publicDir, paths.sessionConfigRoot, paths.virtualUserHome];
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
    mount_dir: ctx.paths.mountRoot,
    guest_agent_work_dir: ctx.paths.mountDir,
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
