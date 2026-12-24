/** 已安装套件的本地记录 (按用户 + 安装位置), 用于展示、复制、权限、导出与卸载. */
import fs from 'fs';
import path from 'path';

const ROOT = path.join('/data', 'protected_data', 'skill-market', 'suites');

function safeUserDir(userId: string): string {
  const safe = String(userId || '').replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(ROOT, `user=${safe}`);
}

function safeSlug(slug: string): string {
  return String(slug || '').replace(/[^a-z0-9-]/gi, '-').slice(0, 80) || 'suite';
}

function safePart(value: string): string {
  return String(value || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
}

function locationSuffix(scope: string, projectId?: string): string {
  return scope === 'project' && projectId ? `__p-${safePart(projectId)}` : '__u';
}

function recordFile(userId: string, record: Pick<SuiteRecord, 'slug' | 'scope' | 'project_id'>): string {
  return path.join(safeUserDir(userId), `${safeSlug(record.slug)}${locationSuffix(record.scope, record.project_id)}.json`);
}

function legacyFile(userId: string, slug: string): string {
  return path.join(safeUserDir(userId), `${safeSlug(slug)}.json`);
}

export type SuiteRecord = {
  provider: 'nutshellai';
  slug: string;
  version: string;
  name?: string;
  summary?: string;
  license?: string;
  publisher?: any;
  sha256: string;
  scope: 'user' | 'project';
  project_id?: string;
  installed_at: string;
  members: Array<{
    path: string;
    slug: string;
    version: string;
    sha256: string;
    skill_id: string;
    dir_name: string;
    reused?: boolean;
  }>;
  folders?: Record<string, string>;
};

export function saveSuiteRecord(userId: string, record: SuiteRecord): void {
  const dir = safeUserDir(userId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(recordFile(userId, record), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  // 旧版记录不带位置前缀. 只在写入同一位置的新记录时移除旧文件,
  // 否则复制到另一个位置会把源位置的旧记录一起抹掉.
  const legacy = legacyFile(userId, record.slug);
  if (fs.existsSync(legacy)) {
    try {
      const old = JSON.parse(fs.readFileSync(legacy, 'utf8')) as SuiteRecord;
      const sameLocation = old?.slug === record.slug
        && old.scope === record.scope
        && (record.scope === 'user' || old.project_id === record.project_id);
      if (sameLocation) fs.rmSync(legacy, { force: true });
    } catch { /* 旧文件损坏就不动它 */ }
  }
}

export function listSuiteRecords(userId: string): SuiteRecord[] {
  const dir = safeUserDir(userId);
  if (!fs.existsSync(dir)) return [];
  const byLocation = new Map<string, { record: SuiteRecord; legacy: boolean }>();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    let record: SuiteRecord;
    try {
      record = JSON.parse(fs.readFileSync(path.join(dir, entry.name), 'utf8')) as SuiteRecord;
    } catch {
      continue;
    }
    if (!record?.slug) continue;
    const key = `${record.slug}::${record.scope}::${record.project_id || ''}`;
    const legacy = entry.name === `${safeSlug(record.slug)}.json`;
    const current = byLocation.get(key);
    if (!current || (current.legacy && !legacy)) byLocation.set(key, { record, legacy });
  }
  return Array.from(byLocation.values())
    .map(item => item.record)
    .sort((a, b) => String(a.slug).localeCompare(String(b.slug)) || String(a.scope).localeCompare(String(b.scope)));
}

export function findSuiteRecord(
  userId: string,
  slug: string,
  scope?: 'user' | 'project',
  projectId?: string,
): SuiteRecord | null {
  const records = listSuiteRecords(userId).filter(record => record.slug === slug);
  if (scope) {
    return records.find(record => record.scope === scope && (scope === 'user' || record.project_id === projectId)) || null;
  }
  return records[0] || null;
}

export function deleteSuiteRecord(
  userId: string,
  slug: string,
  scope?: 'user' | 'project',
  projectId?: string,
): void {
  const dir = safeUserDir(userId);
  if (scope) {
    try { fs.rmSync(recordFile(userId, { slug, scope, project_id: projectId }), { force: true }); } catch { /* ignore */ }
  }
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, entry.name), 'utf8')) as SuiteRecord;
      if (record?.slug !== slug) continue;
      if (scope && (record.scope !== scope || (scope === 'project' && record.project_id !== projectId))) continue;
      fs.rmSync(path.join(dir, entry.name), { force: true });
    } catch { /* skip unreadable */ }
  }
}

/**
 * 单个技能被删除后, 从所有套件记录里摘掉它; 套件成员清空时删除套件记录.
 * 用于普通「删除技能」入口, 避免套件卡片仍显示一个已不存在的技能.
 */
export function removeSkillFromAllSuiteRecords(skillId: string): string[] {
  if (!skillId || !fs.existsSync(ROOT)) return [];
  const touched: string[] = [];
  for (const entry of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('user=')) continue;
    const userId = entry.name.slice(5);
    for (const record of listSuiteRecords(userId)) {
      const before = record.members.length;
      const members = record.members.filter(member => member.skill_id !== skillId);
      if (members.length === before) continue;
      if (members.length === 0) deleteSuiteRecord(userId, record.slug, record.scope, record.project_id);
      else saveSuiteRecord(userId, { ...record, members });
      touched.push(`${userId}/${record.slug}/${record.scope}${record.project_id ? `:${record.project_id}` : ''}`);
    }
  }
  return touched;
}
