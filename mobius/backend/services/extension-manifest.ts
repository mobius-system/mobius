/**
 * extension-manifest.ts — single source of truth for extension.json and its default-fill algorithm.
 *
 * Declarative extension properties (manifest metadata + guest-agent config) live only in
 * mobius/extension/<name>/extension.json. Nothing here touches SQLite.
 *
 * Default-fill rules (fillManifestDefaults):
 *   1. Missing (undefined / null) top-level fields are filled in a fixed schema order.
 *   2. `project` defaults to { sync: true }; `guest` defaults to defaultGuestConfig().
 *   3. Nested guest objects are filled recursively; arrays default to [] and are never merged.
 *   4. Explicit falsy values (false / 0 / "" / []) are preserved; only empty path templates
 *      (mount_dir / dirs.guest_storage_dir / dirs.public_storage_dir) fall back to defaults.
 *   5. Unknown fields are preserved so newer manifests are not stripped by older code.
 */
import fs from 'fs';
import path from 'path';
import { EXTENSION_ROOT, EXTENSION_DATA_ROOT } from '../config';

export const MANIFEST_FILENAME = 'extension.json';

/* Placeholder expanded to the extension's own data directory: EXTENSION_DATA_ROOT/<name>. */
export const EXTENSION_DATA_ROOT_TOKEN = '{{EXTENSION_DATA_ROOT}}';
const EXTENSION_DATA_ROOT_TOKEN_RE = /\{\{\s*EXTENSION_DATA_ROOT\s*\}\}/g;

/* Guest path templates use {{EXTENSION_DATA_ROOT}} = EXTENSION_DATA_ROOT/<name> (ext_data_dir). */
export const GUEST_PATH_DEFAULTS = Object.freeze({
  mount_dir: '{{EXTENSION_DATA_ROOT}}/Guests/{{guestUUID}}/work',
  guest_storage_dir: '{{EXTENSION_DATA_ROOT}}/Guests/{{guestUUID}}/profile',
  public_storage_dir: '{{EXTENSION_DATA_ROOT}}/Guests/Public',
});

/* Default guest-agent configuration shared by manifest filling and normalization. */
export function defaultGuestConfig(): any {
  return {
    enabled: false,
    open: 'developers',
    max_parallel_sessions: 0,
    session_prompt: '',
    model: '',
    skill_ids: [],
    memory_ids: [],
    mount_dir: GUEST_PATH_DEFAULTS.mount_dir,
    dirs: {
      guest_storage_dir: GUEST_PATH_DEFAULTS.guest_storage_dir,
      public_storage_dir: GUEST_PATH_DEFAULTS.public_storage_dir,
    },
    resource_consume_gate: { type: 'none', get_fn: 'dummy', report_consume_fn: 'dummy', allowed_to_use: true },
    custom_resource_gate: { type: 'none', get_fn: 'dummy', report_consume_fn: 'dummy', allowed_to_use: true },
    mock_token_balance: 1000000,
    mock_custom_balance: 1000,
    external_urls: { payment_url: '' },
  };
}

/* Return the extension root directory (override via MOBIUS_EXTENSION_ROOT for tests). */
export function extensionRootDir(): string {
  return process.env.MOBIUS_EXTENSION_ROOT || EXTENSION_ROOT;
}

/* Return the extension directory under mobius/extension. */
export function extensionDirFor(extName: string): string {
  return path.join(String(extensionRootDir()), String(extName));
}

/* Return the absolute extension.json path for an extension directory. */
export function manifestPathFor(extName: string, dir?: string): string {
  return path.join(dir || extensionDirFor(extName), MANIFEST_FILENAME);
}

/* Deep-copy plain JSON data. */
function cloneJson(value: any): any {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/* Check whether a value is a plain JSON object. */
function isPlainObject(value: any): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/* Treat undefined / null as missing; explicit false / 0 / "" are preserved. */
function isMissing(value: any): boolean {
  return value === undefined || value === null;
}

/* Recursively fill missing keys from default object without merging arrays. */
function fillObjectDefaults(target: any, defaults: any): boolean {
  let changed = false;
  for (const [key, def] of Object.entries(defaults)) {
    if (isMissing(target[key])) {
      target[key] = cloneJson(def);
      changed = true;
      continue;
    }
    if (isPlainObject(def) && isPlainObject(target[key])) {
      if (fillObjectDefaults(target[key], def)) changed = true;
    }
  }
  return changed;
}

/* Return the extension-level data directory EXTENSION_DATA_ROOT/<name> (ctx.ext_data_dir). */
export function extensionDataDirFor(extName: string): string {
  return path.resolve(String(EXTENSION_DATA_ROOT), String(extName));
}

/* Expand {{EXTENSION_DATA_ROOT}} into the extension-level data directory. */
export function expandExtensionDataRoot(extName: string, value: string): string {
  return String(value || '').replace(EXTENSION_DATA_ROOT_TOKEN_RE, extensionDataDirFor(extName));
}

/* Upgrade legacy guests/... templates to the new {{EXTENSION_DATA_ROOT}}/Guests/... layout. */
export function upgradeLegacyGuestPathTemplate(extName: string, value: string, field = ''): string {
  const raw = String(value || '').trim().replace(/\\/g, '/');
  if (!raw) return raw;
  const fixPublic = (rest: string) => (
    field.endsWith('public_storage_dir') && rest.toLowerCase() === 'public' ? 'Public' : rest
  );
  if (/^(?:\.\/)?guests\//i.test(raw)) {
    const rest = raw.replace(/^(?:\.\/)?guests\//i, '');
    return `${EXTENSION_DATA_ROOT_TOKEN}/Guests/${fixPublic(rest)}`;
  }
  const tokenLegacy = /^\{\{\s*EXTENSION_DATA_ROOT\s*\}\}\/guests\/(.*)$/i.exec(raw);
  if (tokenLegacy) {
    return `${EXTENSION_DATA_ROOT_TOKEN}/Guests/${fixPublic(tokenLegacy[1])}`;
  }
  const legacyPrefix = `${extensionDataDirFor(extName).replace(/\\/g, '/')}/guests/`;
  if (path.isAbsolute(raw) && raw.startsWith(legacyPrefix)) {
    const rest = raw.slice(legacyPrefix.length);
    return `${EXTENSION_DATA_ROOT_TOKEN}/Guests/${fixPublic(rest)}`;
  }
  return raw;
}

/* Canonicalize any path inside the extension data directory into {{EXTENSION_DATA_ROOT}}/... form. */
export function canonicalGuestPathTemplate(extName: string, value: string): string {
  const raw = String(value || '').trim();
  if (!raw) return raw;
  const extDataDir = extensionDataDirFor(extName);
  const expanded = expandExtensionDataRoot(extName, raw);
  const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(extDataDir, expanded);
  const rel = path.relative(extDataDir, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return raw;
  return `${EXTENSION_DATA_ROOT_TOKEN}/${rel.split(path.sep).join('/')}`;
}

/* Fill missing extension.json fields and return the canonical manifest plus a changed flag. */
export function fillManifestDefaults(extName: string, raw: any): { manifest: any; changed: boolean } {
  if (!isPlainObject(raw)) return { manifest: raw, changed: false };
  const source = cloneJson(raw);
  let changed = false;

  if (isMissing(source.name) || !String(source.name).trim()) {
    source.name = extName;
    changed = true;
  }
  if (isMissing(source.display_name) || (typeof source.display_name === 'string' && !source.display_name.trim())) {
    source.display_name = String(source.name || extName);
    changed = true;
  }
  if (isMissing(source.description)) { source.description = ''; changed = true; }
  if (isMissing(source.version) || (typeof source.version === 'string' && !source.version.trim())) {
    source.version = '0.0.0';
    changed = true;
  }
  if (isMissing(source.icon)) { source.icon = ''; changed = true; }

  if (isMissing(source.project) || !isPlainObject(source.project)) {
    source.project = { sync: true };
    changed = true;
  } else if (isMissing(source.project.sync)) {
    source.project.sync = true;
    changed = true;
  }

  if (!isPlainObject(source.guest)) {
    source.guest = defaultGuestConfig();
    changed = true;
  } else {
    if (fillObjectDefaults(source.guest, defaultGuestConfig())) changed = true;
    // 路径模板留空等同于缺失，回落到默认模板
    // Blank path templates count as missing and fall back to defaults
    if (typeof source.guest.mount_dir === 'string' && !source.guest.mount_dir.trim()) {
      source.guest.mount_dir = GUEST_PATH_DEFAULTS.mount_dir;
      changed = true;
    }
    if (isPlainObject(source.guest.dirs)) {
      for (const key of ['guest_storage_dir', 'public_storage_dir'] as const) {
        if (typeof source.guest.dirs[key] === 'string' && !source.guest.dirs[key].trim()) {
          source.guest.dirs[key] = GUEST_PATH_DEFAULTS[key];
          changed = true;
        }
      }
    }
  }

  // 固定字段顺序输出，未知字段保持原顺序追加在末尾
  // Emit known keys in fixed order, then append unknown keys in their original order
  const ordered: any = {};
  for (const key of ['name', 'display_name', 'description', 'version', 'icon', 'project', 'guest']) {
    if (key in source) ordered[key] = source[key];
  }
  for (const key of Object.keys(source)) {
    if (!(key in ordered)) ordered[key] = source[key];
  }
  return { manifest: ordered, changed };
}

/* Read and parse extension.json; returns { raw, error } without throwing. */
export function readManifestRaw(extName: string, dir?: string): { raw: any; error: string } {
  const file = manifestPathFor(extName, dir);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { raw, error: '' };
  } catch (e) {
    return { raw: null, error: (e as Error).message };
  }
}

/* Whether the extension opts into storing user data in the configured guest directories. */
export function extensionUsesGuestStorage(extName: string): boolean {
  const { raw, error } = readManifestRaw(extName);
  return !error && !!raw && typeof raw === 'object' && !Array.isArray(raw) && raw.storage_layout === 'guests';
}

/* Atomically write extension.json (tmp file + rename, preserving the old file mode). */
export function writeManifestFile(extName: string, manifest: any, dir?: string): void {
  const file = manifestPathFor(extName, dir);
  let mode = 0o644;
  try { mode = fs.statSync(file).mode & 0o777; } catch { /* new file */ }
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { mode });
  try { fs.chmodSync(temporary, mode); } catch { /* best-effort */ }
  fs.renameSync(temporary, file);
}
