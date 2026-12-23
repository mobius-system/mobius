/*
 * extension-guest.ts — persistence for extension guest agents.
 *
 * Tables:
 *   extension_guest_configs  — per-extension-project guest agent settings
 *   extension_guest_profiles — stable guest identity + Linux UID inside the guest container
 *   extension_guest_agents   — one row per guest agent session (issue/session binding)
 *
 * Tables are created lazily on module load with CREATE TABLE IF NOT EXISTS so an
 * existing database upgrades without a separate migration step.
 */
import { randomUUID } from 'crypto';
import { db } from '../../db';

export interface ExtensionGuestConfigRow {
  project_id: string;
  config_json: string;
  updated_by: string | null;
  updated_at: string;
  created_at: string;
}

export interface ExtensionGuestProfileRow {
  guest_uuid: string;
  project_id: string;
  user_id: string | null;
  token_hash: string;
  display_name: string | null;
  guest_token_version: number;
  container_uid: number | null;
  created_at: string;
  last_seen_at: string | null;
  status: string;
}

export interface ExtensionGuestAgentRow {
  id: string;
  guest_uuid: string;
  project_id: string;
  virtual_user_id: string;
  issue_id: string;
  session_id: string;
  model: string | null;
  mount_dir: string | null;
  status: string;
  created_at: string;
  stopped_at: string | null;
  token_in: number;
  token_out: number;
  gate_snapshot: string | null;
  input_text: string | null;
  error: string | null;
}

function ensureTables(): void {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS extension_guest_configs (
        project_id TEXT PRIMARY KEY,
        config_json TEXT NOT NULL,
        updated_by TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE TABLE IF NOT EXISTS extension_guest_profiles (
        guest_uuid TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        user_id TEXT,
        token_hash TEXT NOT NULL,
        display_name TEXT,
        guest_token_version INTEGER NOT NULL DEFAULT 1,
        container_uid INTEGER,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        last_seen_at TEXT,
        status TEXT NOT NULL DEFAULT 'active'
      );
      CREATE INDEX IF NOT EXISTS idx_ext_guest_profiles_project_user
        ON extension_guest_profiles(project_id, user_id);
      CREATE TABLE IF NOT EXISTS extension_guest_agents (
        id TEXT PRIMARY KEY,
        guest_uuid TEXT NOT NULL,
        project_id TEXT NOT NULL,
        virtual_user_id TEXT NOT NULL,
        issue_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        model TEXT,
        mount_dir TEXT,
        status TEXT NOT NULL DEFAULT 'starting',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        stopped_at TEXT,
        token_in INTEGER NOT NULL DEFAULT 0,
        token_out INTEGER NOT NULL DEFAULT 0,
        gate_snapshot TEXT,
        input_text TEXT,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_ext_guest_agents_project_status
        ON extension_guest_agents(project_id, status);
      CREATE INDEX IF NOT EXISTS idx_ext_guest_agents_guest
        ON extension_guest_agents(guest_uuid, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_ext_guest_agents_session
        ON extension_guest_agents(session_id);
    `);
    const cols = (db.prepare('PRAGMA table_info(extension_guest_agents)').all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('error')) db.exec('ALTER TABLE extension_guest_agents ADD COLUMN error TEXT');
  } catch (e) {
    console.warn('[extension-guest] ensureTables failed:', (e as Error).message);
  }
}

let tablesReady = false;
function ready(): void {
  if (tablesReady) return;
  tablesReady = true;
  ensureTables();
}

function nowIso(): string {
  return new Date().toISOString();
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? (value as T) : fallback;
  } catch {
    return fallback;
  }
}

const ExtensionGuestRepo = {
  /* ---------- config ---------- */
  getConfigRow(projectId: string): ExtensionGuestConfigRow | undefined {
    ready();
    return db.prepare('SELECT * FROM extension_guest_configs WHERE project_id = ?').get(String(projectId)) as ExtensionGuestConfigRow | undefined;
  },

  getConfig(projectId: string): any | null {
    const row = this.getConfigRow(projectId);
    if (!row) return null;
    return parseJson(row.config_json, {});
  },

  saveConfig(projectId: string, config: any, updatedBy: string | null = null): void {
    ready();
    const json = JSON.stringify(config ?? {});
    const existing = db.prepare('SELECT project_id FROM extension_guest_configs WHERE project_id = ?').get(String(projectId));
    if (existing) {
      db.prepare(`UPDATE extension_guest_configs
        SET config_json = ?, updated_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE project_id = ?`).run(json, updatedBy, String(projectId));
    } else {
      db.prepare(`INSERT INTO extension_guest_configs (project_id, config_json, updated_by)
        VALUES (?, ?, ?)`).run(String(projectId), json, updatedBy);
    }
  },

  /* ---------- profiles ---------- */
  getProfile(guestUuid: string): ExtensionGuestProfileRow | undefined {
    ready();
    return db.prepare('SELECT * FROM extension_guest_profiles WHERE guest_uuid = ?').get(String(guestUuid)) as ExtensionGuestProfileRow | undefined;
  },

  findProfileForUser(projectId: string, userId: string): ExtensionGuestProfileRow | undefined {
    ready();
    return db.prepare(`SELECT * FROM extension_guest_profiles
      WHERE project_id = ? AND user_id = ? AND status = 'active'
      ORDER BY created_at ASC LIMIT 1`).get(String(projectId), String(userId)) as ExtensionGuestProfileRow | undefined;
  },

  createProfile(input: {
    guest_uuid?: string;
    project_id: string;
    user_id?: string | null;
    token_hash: string;
    display_name?: string | null;
  }): ExtensionGuestProfileRow {
    ready();
    const guestUuid = input.guest_uuid || randomUUID();
    db.prepare(`INSERT INTO extension_guest_profiles
      (guest_uuid, project_id, user_id, token_hash, display_name, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      guestUuid,
      String(input.project_id),
      input.user_id || null,
      input.token_hash,
      input.display_name || null,
      nowIso(),
    );
    return this.getProfile(guestUuid) as ExtensionGuestProfileRow;
  },

  touchProfile(guestUuid: string): void {
    ready();
    db.prepare('UPDATE extension_guest_profiles SET last_seen_at = ? WHERE guest_uuid = ?').run(nowIso(), String(guestUuid));
  },

  setProfileUid(guestUuid: string, uid: number): void {
    ready();
    db.prepare('UPDATE extension_guest_profiles SET container_uid = ? WHERE guest_uuid = ?').run(Number(uid), String(guestUuid));
  },

  allocateUid(projectId: string, guestUuid: string): number {
    ready();
    const row = this.getProfile(guestUuid);
    if (row?.container_uid) return Number(row.container_uid);
    const used = new Set<number>(
      (db.prepare('SELECT container_uid FROM extension_guest_profiles WHERE project_id = ? AND container_uid IS NOT NULL').all(String(projectId)) as Array<{ container_uid: number }>)
        .map((r) => Number(r.container_uid)),
    );
    let uid = 20000;
    while (uid < 60000 && used.has(uid)) uid += 1;
    if (uid >= 60000) throw new Error('guest UID pool exhausted');
    this.setProfileUid(guestUuid, uid);
    return uid;
  },

  /* ---------- agents ---------- */
  createAgent(input: {
    id?: string;
    guest_uuid: string;
    project_id: string;
    virtual_user_id: string;
    issue_id: string;
    session_id: string;
    model?: string | null;
    mount_dir?: string | null;
    status?: string;
    gate_snapshot?: string | null;
    input_text?: string | null;
  }): ExtensionGuestAgentRow {
    ready();
    const id = input.id || randomUUID();
    db.prepare(`INSERT INTO extension_guest_agents
      (id, guest_uuid, project_id, virtual_user_id, issue_id, session_id, model, mount_dir, status, gate_snapshot, input_text)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id,
      input.guest_uuid,
      input.project_id,
      input.virtual_user_id,
      input.issue_id,
      input.session_id,
      input.model || null,
      input.mount_dir || null,
      input.status || 'starting',
      input.gate_snapshot || null,
      input.input_text || null,
    );
    return this.getAgent(id) as ExtensionGuestAgentRow;
  },

  getAgent(agentId: string): ExtensionGuestAgentRow | undefined {
    ready();
    return db.prepare('SELECT * FROM extension_guest_agents WHERE id = ?').get(String(agentId)) as ExtensionGuestAgentRow | undefined;
  },

  findAgentBySessionId(sessionId: string): ExtensionGuestAgentRow | undefined {
    ready();
    return db.prepare('SELECT * FROM extension_guest_agents WHERE session_id = ?').get(String(sessionId)) as ExtensionGuestAgentRow | undefined;
  },

  listAgentsByGuest(guestUuid: string, limit = 20): ExtensionGuestAgentRow[] {
    ready();
    return db.prepare(`SELECT * FROM extension_guest_agents
      WHERE guest_uuid = ? ORDER BY created_at DESC LIMIT ?`).all(String(guestUuid), Math.max(1, Math.min(100, Number(limit) || 20))) as ExtensionGuestAgentRow[];
  },

  listActiveAgents(projectId?: string | null): ExtensionGuestAgentRow[] {
    ready();
    if (projectId) {
      return db.prepare(`SELECT * FROM extension_guest_agents
        WHERE project_id = ? AND status IN ('starting','running') ORDER BY created_at ASC`).all(String(projectId)) as ExtensionGuestAgentRow[];
    }
    return db.prepare("SELECT * FROM extension_guest_agents WHERE status IN ('starting','running') ORDER BY created_at ASC").all() as ExtensionGuestAgentRow[];
  },

  tokenUsage(projectId: string, guestUuid: string): number {
    ready();
    const row = db.prepare(`SELECT COALESCE(SUM(token_in + token_out), 0) AS total
      FROM extension_guest_agents WHERE project_id = ? AND guest_uuid = ?`).get(projectId, guestUuid) as { total: number };
    return row.total;
  },

  updateAgent(agentId: string, patch: Record<string, any>): void {
    ready();
    const fields: string[] = [];
    const values: any[] = [];
    for (const key of ['status', 'model', 'mount_dir', 'gate_snapshot', 'stopped_at', 'token_in', 'token_out', 'error', 'issue_id', 'session_id', 'virtual_user_id']) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        fields.push(`${key} = ?`);
        values.push(patch[key]);
      }
    }
    if (!fields.length) return;
    values.push(String(agentId));
    db.prepare(`UPDATE extension_guest_agents SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  },

  addTokenUsage(agentId: string, tokenIn: number, tokenOut: number): void {
    ready();
    db.prepare(`UPDATE extension_guest_agents
      SET token_in = token_in + ?, token_out = token_out + ? WHERE id = ?`)
      .run(Math.max(0, Number(tokenIn) || 0), Math.max(0, Number(tokenOut) || 0), String(agentId));
  },
};

export { ExtensionGuestRepo };
export default ExtensionGuestRepo;
