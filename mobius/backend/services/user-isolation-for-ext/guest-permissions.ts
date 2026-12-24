/*
 * guest-permissions.ts — permission repair for extension guest directories.
 *
 * Guest directories are private by design: the extension Guests root is 0711,
 * each guest's <guestUUID> tree is owned by guestUID:hostGid with 2770
 * directories and 660 files, and backend-owned directories that have not been
 * handed to a guest yet stay 0700. This module applies that state on
 * migration/container start instead of waiting for a specific session spawn.
 */
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { db } from '../../../db';

const HOST_GID = process.getgid?.() ?? 1000;

function shellQuote(value: unknown): string {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`;
}

/*
 * Host-side fast repair: fix the shared root/public/system directory modes and
 * tighten any backend-owned guest directory to 0700 so other guest UIDs can
 * never traverse it. Guest-owned directories (already 2770 by their UID) are
 * left untouched.
 */
export function tightenHostGuestRoot(guestsRoot: string, publicDir?: string | null): void {
  const backendUid = process.getuid?.();
  try { if (fs.existsSync(guestsRoot)) fs.chmodSync(guestsRoot, 0o711); } catch { /* best-effort */ }
  if (publicDir) {
    try { if (fs.existsSync(publicDir)) fs.chmodSync(publicDir, 0o755); } catch { /* best-effort */ }
  }
  const systemDir = path.join(guestsRoot, '_system');
  try { if (fs.existsSync(systemDir)) fs.chmodSync(systemDir, 0o711); } catch { /* best-effort */ }
  const virtualHome = path.join(systemDir, 'virtual-user');
  try { if (fs.existsSync(virtualHome)) fs.chmodSync(virtualHome, 0o700); } catch { /* best-effort */ }
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(guestsRoot, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === '_system') continue;
    const dir = path.join(guestsRoot, entry.name);
    if (publicDir && path.resolve(dir) === path.resolve(publicDir)) continue;
    let st: fs.Stats;
    try { st = fs.lstatSync(dir); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    // 已交给访客 uid 的目录由容器内 fix/repair 负责，不能在这里改回 0700
    // Directories already handed to a guest uid belong to the container repair path.
    if (backendUid !== undefined && st.uid !== backendUid) continue;
    try { fs.chmodSync(dir, 0o700); } catch { /* best-effort */ }
  }
}

/* Run chown/chmod inside the shared container for every profile that owns a UID. */
export function repairGuestPermissionsInContainer(options: {
  container: string;
  projectId: string;
  guestsRoot: string;
  publicDir?: string | null;
}): boolean {
  const { container, projectId, guestsRoot, publicDir } = options;
  tightenHostGuestRoot(guestsRoot, publicDir);
  let rows: Array<{ guest_uuid: string; container_uid: number }> = [];
  try {
    rows = db.prepare('SELECT guest_uuid, container_uid FROM extension_guest_profiles WHERE project_id = ? AND container_uid IS NOT NULL')
      .all(String(projectId)) as Array<{ guest_uuid: string; container_uid: number }>;
  } catch { return false; }
  const commands: string[] = [];
  for (const row of rows) {
    const guestUuid = String(row.guest_uuid || '');
    const uid = Number(row.container_uid || 0);
    if (!uid || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(guestUuid)) continue;
    const dir = path.join(guestsRoot, guestUuid);
    if (!fs.existsSync(dir)) continue;
    const quoted = shellQuote(dir);
    commands.push(`chown -R ${uid}:${HOST_GID} ${quoted} && find ${quoted} -type d -exec chmod 2770 {} + && find ${quoted} -type f -exec chmod 660 {} +`);
  }
  if (!commands.length) return true;
  try { fs.chmodSync(guestsRoot, 0o711); } catch { /* best-effort */ }
  const result = spawnSync('docker', ['exec', '-u', '0', container, 'bash', '-lc', commands.join(' && ')], { encoding: 'utf8', timeout: 120_000 });
  if (result.status !== 0) {
    console.warn(`[guest-permissions] repair failed for ${container}: ${(result.stderr || result.error?.message || '').trim().slice(0, 300)}`);
    return false;
  }
  return true;
}

/* Repair all guest-storage extensions on host startup/migration (host-side tightening only). */
export function tightenAllGuestRoots(extensionRoot: string, extensionUsesGuestStorage: (name: string) => boolean, guestsRootFor: (name: string) => string): void {
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(extensionRoot, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !extensionUsesGuestStorage(entry.name)) continue;
    const guestsRoot = guestsRootFor(entry.name);
    if (!fs.existsSync(guestsRoot)) continue;
    tightenHostGuestRoot(guestsRoot, path.join(guestsRoot, 'Public'));
  }
}

export { HOST_GID, shellQuote };
