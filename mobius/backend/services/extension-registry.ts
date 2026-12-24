/**
 * extension-registry.ts — 拓展系统的内存注册表 + DB 同步.
 *
 * 启动时 (server.js 末尾) + 管理员调 POST /api/admin/extensions/reload 时:
 *   1. 扫描 mobius/extension/<name>/extension.json
 *   2. 校验 manifest (slug, 必填字段, 文件存在性)
 *   3. 与 projects WHERE kind='extension' diff:
 *        - 新拓展 → upsertExtension (插入 / 重新启用)
 *        - 目录消失的拓展 → setExtensionDisabled(true) (不删 DB 行, 保留用户数据)
 *   4. 内存表暴露给 /api/extensions、/api/ext、/extension/*。
 *
 * 注意:
 *   - extension_name 只接受 ^[a-z][a-z0-9-]{0,31}$ (防路径穿越/避免大小写文件系统坑)
 *   - manifest 失败的拓展不入注册表, 但不阻塞其他拓展 (记错误)
 *   - 同时 mkdir -p CORE_DATA_PATH/extension/<name>/, 让 handler 第一次跑时即可写
 */
import * as fs from 'fs';
import * as path from 'path';
import { db } from '../../db';
import { Projects } from '../repositories/projects';
import { Users } from '../repositories/users';
import { AdminAuditLog } from '../repositories/admin-audit-log';
import {
  APP_DIR,
  EXTENSION_DATA_ROOT,
  EXTENSION_SYSTEM_USER_ID,
  EXTENSION_SYSTEM_USER_UUID,
} from '../config';
import { fillManifestDefaults, writeManifestFile, extensionRootDir } from './extension-manifest';
import { normalizeGuestConfig, migrateLegacyGuestConfigs, migrateLegacyGuestDirs, migrateLegacyGuestUserDirs } from './extension-guest-config';

const EXT_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const MANIFEST_FILENAME = 'extension.json';
const HANDLER_RELATIVE = path.join('backend', 'extension_backend_handler.js');
const FRONTEND_RELATIVE = 'frontend';

// in-memory registry: Map<name, RegistryEntry>
// RegistryEntry: {
//   name, display_name, description, version, icon, icon_url?,
//   dir, handler_path, frontend_dir, data_dir,
//   project: { sync },
//   manifest_mtime, errors: []
// }
const registry = new Map<string, any>();
// 错误列表 (manifest 解析失败 / handler 缺失 等), 启动日志用
let lastReloadErrors: any[] = [];

function ensureSystemUser(): void {
  // system 只是拓展项目 URL 的命名空间占位 (/u/system/p/<id>), 不再是任何项目的所有者;
  // FK 仍要求 users 里有这行. INSERT OR IGNORE, 已存在则不动.
  // work_dir 给个不可能的占位, 避免误用.
  // id 是固定 uuid, 'system' 是 username (URL 段 / 登录名); 两者都保留, 永不可登录.
  // The id is a fixed uuid and 'system' is the username (URL segment / login name); both are reserved.
  db.prepare(`
    INSERT OR IGNORE INTO users (id, username, display_name, password_hash, role, work_dir)
    VALUES (?, ?, ?, '', 'admin', ?)
  `).run(EXTENSION_SYSTEM_USER_UUID, EXTENSION_SYSTEM_USER_ID, '系统(拓展)', '/__extension_system__');
  // 自愈: 这行一旦被改出密码 / 被降级 / 被软删, 立刻还原成不可登录的占位账号,
  // 并吊销它可能已签发的令牌. 每次注册表重载 (启动 + 管理员手动 reload) 都会跑一遍,
  // 所以"给 system 设个密码当后门"最多活到下一次重载.
  try {
    if (Users.repairReservedAccount(EXTENSION_SYSTEM_USER_UUID)) {
      console.warn(`[extension-registry] ⚠️ reserved account "${EXTENSION_SYSTEM_USER_ID}" was tampered; restored to non-loginable placeholder`);
      AdminAuditLog.record({
        adminId: 'system-selfheal',
        action: 'repair-reserved-account',
        resourceType: 'user',
        resourceId: EXTENSION_SYSTEM_USER_ID,
      });
    }
  } catch (e) {
    console.warn('[extension-registry] ⚠️ reserved account repair failed:', (e as Error).message);
  }
}

function ensureDirSync(p: string): void {
  try { fs.mkdirSync(p, { recursive: true }); } catch { /* noop */ }
}

function safeReadJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return { __error: e.message }; }
}

function validateManifest(name: string, manifest: any, dir: string): string[] {
  const errs: string[] = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    errs.push('manifest 不是 JSON 对象');
    return errs;
  }
  if (manifest.name !== name) {
    errs.push(`manifest.name "${manifest.name}" 与目录名 "${name}" 不一致`);
  }
  if (!manifest.display_name || typeof manifest.display_name !== 'string') {
    errs.push('display_name 必填');
  }
  if (manifest.version && typeof manifest.version !== 'string') {
    errs.push('version 必须是字符串');
  }
  // handler 文件必须存在
  const handler = path.join(dir, HANDLER_RELATIVE);
  if (!fs.existsSync(handler)) {
    errs.push(`handler 文件缺失: ${HANDLER_RELATIVE}`);
  }
  // frontend 目录是可选的: 纯后端拓展 (如 virtual-pet) 可以没有 frontend/.
  // 静态服务 (routes/ext.ts) 已对缺失的 frontend_dir/dist 做了 existsSync 兜底, 不会 500;
  // 之前把它当硬性校验会让这类拓展被 scanFilesystem 的 continue 直接跳过注册,
  // 并且每次启动都在 server.js 里 console.warn 刷一条 "frontend 目录缺失".
  return errs;
}

function scanFilesystem(): { found: Map<string, any>; errors: any[] } {
  const out = new Map<string, any>();
  const errors: any[] = [];
  const extensionRoot = extensionRootDir();
  if (!fs.existsSync(extensionRoot)) {
    return { found: out, errors };
  }
  for (const entry of fs.readdirSync(extensionRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    if (!EXT_NAME_RE.test(name)) {
      errors.push({ name, error: `目录名不符合 slug 规则 ${EXT_NAME_RE} -- 已跳过` });
      continue;
    }
    const dir = path.join(extensionRoot, name);
    const manifestPath = path.join(dir, MANIFEST_FILENAME);
    if (!fs.existsSync(manifestPath)) {
      errors.push({ name, error: 'extension.json 缺失' });
      continue;
    }
    const manifest = safeReadJson(manifestPath);
    if (manifest.__error) {
      errors.push({ name, error: `extension.json 解析失败: ${manifest.__error}` });
      continue;
    }
    // ⭐ 缺省填充: 缺失字段按 extension-manifest 的算法补齐, 校验通过后原子写回 extension.json
    // ⭐ Default fill: missing fields are filled by extension-manifest and written back atomically after validation
    const filled = fillManifestDefaults(name, manifest);
    let finalManifest = filled.manifest;
    let manifestChanged = filled.changed;
    const validateErrs = validateManifest(name, finalManifest, dir);
    if (!validateErrs.length) {
      try {
        const normalizedGuest = normalizeGuestConfig({ extension_name: name }, finalManifest.guest);
        if (JSON.stringify(finalManifest.guest) !== JSON.stringify(normalizedGuest)) {
          finalManifest = { ...finalManifest, guest: normalizedGuest };
          manifestChanged = true;
        }
      } catch (guestError) {
        validateErrs.push(`guest 配置非法: ${(guestError as Error).message}`);
      }
    }
    if (validateErrs.length) {
      errors.push({ name, error: validateErrs.join('; ') });
      continue;
    }
    if (manifestChanged) {
      try {
        writeManifestFile(name, finalManifest, dir);
      } catch (writeError) {
        errors.push({ name, error: `自动补全 extension.json 失败: ${(writeError as Error).message}` });
      }
    }
    const manifestStat = fs.statSync(manifestPath);
    const dataDir = path.join(EXTENSION_DATA_ROOT, name);
    ensureDirSync(dataDir);
    // icon 字段是相对路径, 拼到 /extension/<name>/<icon> (前端静态走 frontend/dist/)
    const iconUrl = (typeof finalManifest.icon === 'string' && finalManifest.icon)
      ? `/extension/${name}/${finalManifest.icon.replace(/^[./]+/, '')}`
      : null;
    out.set(name, {
      name,
      display_name: String(finalManifest.display_name).slice(0, 200),
      description: typeof finalManifest.description === 'string' ? finalManifest.description.slice(0, 2000) : '',
      version: typeof finalManifest.version === 'string' ? finalManifest.version : '0.0.0',
      icon_url: iconUrl,
      project: {
        // sync=false → 不进 DB (完全不存在于项目列表). default_hidden 已移除: 拓展一律默认可见.
        sync: !finalManifest.project || finalManifest.project.sync !== false,
      },
      manifest: finalManifest,
      dir,
      handler_path: path.join(dir, HANDLER_RELATIVE),
      frontend_dir: path.join(dir, FRONTEND_RELATIVE),
      data_dir: dataDir,
      manifest_mtime_ms: manifestStat.mtimeMs,
    });
  }
  return { found: out, errors };
}

function syncWithDb(found: Map<string, any>): void {
  ensureSystemUser();
  // 1. upsert 当前发现的拓展
  for (const [name, entry] of found.entries()) {
    if (entry.project && entry.project.sync === false) continue;
    // 不传 createdBy: 新建时由 repository 兜底归给系统里最早出现的非 system 管理员,
    // 已有行的所有者不动 (UI 创建路径会随后接管).
    Projects.upsertExtension({
      id: `ext_${name}`,
      name: entry.display_name,
      description: entry.description,
      bindPath: APP_DIR,
      extensionName: name,
    });
  }
  // 2. 目录已消失的拓展 → 标 disabled, 保留行 (用户数据不丢)
  const dbRows = Projects.listExtensions();
  for (const row of dbRows) {
    const entry = row!.extension_name ? found.get(row!.extension_name) : null;
    const stillThere = !!(entry && (!entry.project || entry.project.sync !== false));
    const shouldDisable = !stillThere;
    if (shouldDisable !== row!.disabled) {
      Projects.setExtensionDisabled(row!.extension_name || '', shouldDisable);
    }
  }
}

function reload(): { count: number; errors: any[] } {
  const migrationErrors: any[] = [];
  try {
    // 先把旧 guests/ 与 Guests/ 迁移为 Guests/<extensionName>/，并同步更新已有访客会话的 mount_dir
    // Migrate legacy guests/ and Guests/ dirs to Guests/<extensionName>/ and update stored guest mount_dir paths
    const dirMigration = migrateLegacyGuestDirs();
    if (dirMigration.migrated.length) {
      console.log(`[extension-registry] migrated guest dirs: ${dirMigration.migrated.join(', ')}`);
    }
    for (const skipped of dirMigration.skipped) {
      migrationErrors.push({ name: '__guest_dir_migration__', error: skipped });
    }
  } catch (e) {
    migrationErrors.push({ name: '__guest_dir_migration__', error: (e as Error).message });
  }
  try {
    // 把启用了 guests 存储布局的拓展的旧 users/<key> 迁入 Guests/<extensionName>/<key>/profile
    // Move legacy users/<key> directories into Guests/<extensionName>/<key>/profile for guest-storage extensions
    const userDirMigration = migrateLegacyGuestUserDirs();
    if (userDirMigration.migrated.length) {
      console.log(`[extension-registry] migrated legacy user dirs: ${userDirMigration.migrated.join(', ')}`);
    }
    for (const skipped of userDirMigration.skipped) {
      migrationErrors.push({ name: '__guest_user_dir_migration__', error: skipped });
    }
  } catch (e) {
    migrationErrors.push({ name: '__guest_user_dir_migration__', error: (e as Error).message });
  }
  try {
    // 先把旧 extension_guest_configs 表的配置迁入 extension.json 并删表，再做缺省填充与注册
    // Migrate legacy extension_guest_configs rows into extension.json and drop the table first
    const migration = migrateLegacyGuestConfigs();
    if (migration.migrated || migration.dropped) {
      console.log(`[extension-registry] migrated ${migration.migrated} legacy guest config(s), table dropped=${migration.dropped}`);
    }
    for (const skipped of migration.skipped) {
      migrationErrors.push({ name: '__guest_config_migration__', error: skipped });
    }
  } catch (e) {
    migrationErrors.push({ name: '__guest_config_migration__', error: (e as Error).message });
  }
  const { found, errors } = scanFilesystem();
  registry.clear();
  for (const [k, v] of found.entries()) registry.set(k, v);
  lastReloadErrors = [...migrationErrors, ...errors];
  try {
    syncWithDb(found);
  } catch (e) {
    lastReloadErrors.push({ name: '__db_sync__', error: e.message });
  }
  return { count: registry.size, errors: lastReloadErrors };
}

function getAll(): any[] {
  return Array.from(registry.values()).map((e) => ({
    name: e.name,
    display_name: e.display_name,
    description: e.description,
    version: e.version,
    icon_url: e.icon_url,
    entry_url: `/extension/${e.name}/`,
  }));
}

function get(name: any): any {
  return registry.get(name) || null;
}

function getLastReloadErrors(): any[] {
  return lastReloadErrors.slice();
}

export {
  reload,
  getAll,
  get,
  getLastReloadErrors,
  EXT_NAME_RE,
};
