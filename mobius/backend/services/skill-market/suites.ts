/** 已安装套件的本地记录 (用户级), 用于展示与卸载. */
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

export type SuiteRecord = {
  provider: 'medbuddy';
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
  const file = path.join(dir, `${safeSlug(record.slug)}.json`);
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
}

export function listSuiteRecords(userId: string): SuiteRecord[] {
  const dir = safeUserDir(userId);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .map(entry => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, entry.name), 'utf8')) as SuiteRecord;
      } catch {
        return null;
      }
    })
    .filter((item): item is SuiteRecord => !!item)
    .sort((a, b) => String(a.slug).localeCompare(String(b.slug)));
}

export function findSuiteRecord(userId: string, slug: string): SuiteRecord | null {
  const file = path.join(safeUserDir(userId), `${safeSlug(slug)}.json`);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as SuiteRecord;
  } catch {
    return null;
  }
}

export function deleteSuiteRecord(userId: string, slug: string): void {
  const file = path.join(safeUserDir(userId), `${safeSlug(slug)}.json`);
  try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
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
      if (members.length === 0) deleteSuiteRecord(userId, record.slug);
      else saveSuiteRecord(userId, { ...record, members });
      touched.push(`${userId}/${record.slug}`);
    }
  }
  return touched;
}
