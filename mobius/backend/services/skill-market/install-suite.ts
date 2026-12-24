/**
 * skill-market/install-suite.ts — 套件安装.
 *
 * 套件 ZIP 只含 COLLECTION.json 与 FOLDER.md, 成员技能需逐个下载并验签.
 * 落盘策略: 成员平铺安装为普通技能, 目录名带套件前缀, sidecar 记录 suite 关系;
 * 任一成员失败则回滚本次新建的技能, 避免装一半.
 */
import fs from 'fs';
import path from 'path';
import { Skills } from '../../repositories/skills';
import { getMarketConfig } from './config';
import { downloadVerifiedArtifact, cleanupWorkDir } from './download';
import { readCollectionFromZip, extractZipSecure, assertSafeTree, findSkillRoot } from './archive';
import { MarketError } from './errors';
import { saveSuiteRecord, listSuiteRecords, deleteSuiteRecord, type SuiteRecord } from './suites';

type SuiteEntry = {
  path: string;
  slug: string;
  version: string;
  sha256: string;
  available?: boolean;
};

export type ImportSuiteOptions = {
  userId: string;
  scope: 'user' | 'project';
  projectId?: string;
  slug: string;
  version: string;
};

const MAX_FOLDER_MD_BYTES = 100 * 1024;

function suiteMemberDirName(suiteSlug: string, memberPath: string, memberSlug: string): string {
  // 成员 path 本身以 member slug 结尾, 目录名只取「套件 + 父目录 + 成员 slug」, 避免重复截断.
  const folder = String(memberPath || '')
    .replace(/[\\/]+/g, '/')
    .split('/')
    .slice(0, -1)
    .join('__');
  return `${suiteSlug}__${folder ? `${folder}__` : ''}${memberSlug}`
    .replace(/[^\w一-鿿.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100) || `${suiteSlug}-${memberSlug}`;
}

function listScopeSkills(userId: string, scope: 'user' | 'project', projectId?: string) {
  if (scope === 'project') {
    if (!projectId) return [];
    const prefix = `project:${userId}:${projectId}:`;
    return Skills.listForProject(projectId).filter((skill: any) => String(skill.id).startsWith(prefix));
  }
  return Skills.listForUser(userId);
}

function findExistingMember(
  userId: string,
  scope: 'user' | 'project',
  projectId: string | undefined,
  entry: SuiteEntry,
): any | null {
  return listScopeSkills(userId, scope, projectId).find((skill: any) => {
    const market = skill.market;
    if (!market || market.slug !== entry.slug || market.version !== entry.version) return false;
    return !entry.sha256 || !market.sha256 || market.sha256 === entry.sha256;
  }) || null;
}

function skillIdDirName(id: string): string {
  const parts = String(id).split(':');
  return parts[parts.length - 1] || '';
}

function readFolderDocs(extractDir: string): Record<string, string> {
  const docs: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile() || entry.name !== 'FOLDER.md') continue;
      const relDir = path.relative(extractDir, path.dirname(full)).replace(/\\/g, '/');
      try {
        const stat = fs.statSync(full);
        if (stat.size > MAX_FOLDER_MD_BYTES) continue;
        docs[relDir === '.' ? '' : relDir] = fs.readFileSync(full, 'utf8');
      } catch { /* skip unreadable */ }
    }
  };
  walk(extractDir);
  return docs;
}

function parentFolder(memberPath: string): string {
  const normalized = String(memberPath || '').replace(/\\/g, '/');
  const index = normalized.lastIndexOf('/');
  return index < 0 ? '' : normalized.slice(0, index);
}

function appendSuiteMembership(skillId: string, suiteEntry: any): void {
  const bundle = Skills.readSkillBundle(skillId);
  const meta = bundle?.meta || {};
  const existing = Array.isArray(meta.suites) ? meta.suites : [];
  const suites = existing.some((item: any) => item?.slug === suiteEntry.slug && item?.path === suiteEntry.path)
    ? existing
    : [...existing, suiteEntry];
  Skills.updateMarketMeta(skillId, { suite: suiteEntry, suites });
}

export async function importSuite(options: ImportSuiteOptions) {
  const suiteArtifact = await downloadVerifiedArtifact({
    kind: 'suite',
    slug: options.slug,
    version: options.version,
  });
  const workDirs: string[] = [suiteArtifact.workDir];
  const createdSkillIds: string[] = [];
  const members: SuiteRecord['members'] = [];

  try {
    const detail = suiteArtifact.detail;
    const detailEntries: SuiteEntry[] = (Array.isArray(detail?.entries) ? detail.entries : [])
      .filter((entry: any) => entry?.kind === 'skill');
    const unavailable = detailEntries.filter(entry => entry.available === false);
    if (unavailable.length > 0) {
      throw new MarketError(
        409,
        'suite_member_unavailable',
        `套件有 ${unavailable.length} 个成员不可用：${unavailable.map(entry => entry.path || entry.slug).join(', ')}`,
      );
    }

    const collection = readCollectionFromZip(suiteArtifact.zipPath);
    const collectionEntries: SuiteEntry[] = (Array.isArray(collection?.entries) ? collection.entries : [])
      .filter((entry: any) => entry?.kind === 'skill');
    if (collectionEntries.length !== detailEntries.length) {
      throw new MarketError(422, 'manifest_mismatch', '套件成员清单与市场详情不一致');
    }

    const extractDir = path.join(suiteArtifact.workDir, 'extract');
    extractZipSecure(suiteArtifact.zipPath, extractDir);
    assertSafeTree(extractDir);
    const folders = readFolderDocs(extractDir);
    const config = getMarketConfig();

    for (const entry of collectionEntries) {
      const folder = parentFolder(entry.path);
      const suiteEntry = {
        slug: String(detail.slug),
        version: String(detail.version),
        path: entry.path,
        name: detail.name || '',
        folder_md: folders[folder] || '',
      };

      const existing = findExistingMember(options.userId, options.scope, options.projectId, entry);
      if (existing) {
        appendSuiteMembership(existing.id, suiteEntry);
        members.push({
          path: entry.path,
          slug: entry.slug,
          version: entry.version,
          sha256: entry.sha256,
          skill_id: existing.id,
          dir_name: skillIdDirName(existing.id),
          reused: true,
        });
        continue;
      }

      const memberArtifact = await downloadVerifiedArtifact({
        kind: 'skill',
        slug: entry.slug,
        version: entry.version,
      });
      workDirs.push(memberArtifact.workDir);
      const memberExtract = path.join(memberArtifact.workDir, 'extract');
      extractZipSecure(memberArtifact.zipPath, memberExtract);
      assertSafeTree(memberExtract);
      const skillRoot = findSkillRoot(memberExtract);
      assertSafeTree(skillRoot);

      const meta = {
        provider: 'nutshellai',
        api_base: config.apiBase,
        slug: entry.slug,
        version: entry.version,
        sha256: entry.sha256,
        name: memberArtifact.detail.name || '',
        summary: memberArtifact.detail.summary || '',
        license: memberArtifact.detail.license || '',
        publisher: memberArtifact.detail.publisher || null,
        categories: [],
        capabilities: [],
        size_bytes: memberArtifact.detail.sizeBytes || null,
        origin: 'suite',
        suite: suiteEntry,
        suites: [suiteEntry],
        imported_at: new Date().toISOString(),
        verified_at: memberArtifact.verifiedAt,
        submission_id: null,
        submission_status: null,
      };

      const installed = Skills.installFromMarket({
        userId: options.userId,
        scope: options.scope,
        projectId: options.projectId,
        sourceDir: skillRoot,
        desiredDirName: suiteMemberDirName(String(detail.slug), entry.path, entry.slug),
        conflict: 'rename',
        meta,
      });
      if (!installed.ok) {
        throw new MarketError(422, 'install_failed', installed.error || `安装 ${entry.slug} 失败`);
      }
      createdSkillIds.push(installed.skill.id);
      members.push({
        path: entry.path,
        slug: entry.slug,
        version: entry.version,
        sha256: entry.sha256,
        skill_id: installed.skill.id,
        dir_name: installed.dirName,
      });
    }

    const record: SuiteRecord = {
      provider: 'nutshellai',
      slug: String(detail.slug),
      version: String(detail.version),
      name: detail.name || '',
      summary: detail.summary || '',
      license: detail.license || '',
      publisher: detail.publisher || null,
      sha256: suiteArtifact.sha256,
      scope: options.scope,
      project_id: options.projectId,
      installed_at: new Date().toISOString(),
      members,
      folders,
    };
    saveSuiteRecord(options.userId, record);
    return {
      suite: record,
      members,
      installed: members.filter(member => !member.reused),
      reused: members.filter(member => member.reused),
    };
  } catch (error) {
    for (const id of createdSkillIds) {
      try { Skills.delete(id); } catch { /* best effort */ }
    }
    throw error;
  } finally {
    workDirs.forEach(cleanupWorkDir);
  }
}

/** 卸载套件: 只删除仍属于该套件、且未转投其他套件的成员. */
export function uninstallSuite(input: { userId: string; slug: string; scope?: 'user' | 'project'; projectId?: string }) {
  const records = listSuiteRecords(input.userId).filter(record => (
    record.slug === input.slug
    && (!input.scope || (record.scope === input.scope && (input.scope === 'user' || record.project_id === input.projectId)))
  ));
  if (records.length === 0) throw new MarketError(404, 'suite_not_installed', '该套件未安装');
  let removed = 0;
  const skipped: string[] = [];
  for (const record of records) {
    for (const member of record.members) {
      const bundle = Skills.readSkillBundle(member.skill_id);
      if (!bundle) continue;
      const meta = bundle.meta || {};
      const suites = Array.isArray(meta.suites) ? meta.suites : [];
      const belongs = meta.suite?.slug === input.slug || suites.some((item: any) => item?.slug === input.slug);
      if (!belongs) { skipped.push(member.slug); continue; }
      const remaining = suites.filter((item: any) => item?.slug !== input.slug);
      if (remaining.length > 0) {
        // 仍被其他套件引用: 只摘掉当前套件的成员关系.
        Skills.updateMarketMeta(member.skill_id, {
          suite: remaining[remaining.length - 1],
          suites: remaining,
        });
        continue;
      }
      if (Skills.delete(member.skill_id)) removed += 1;
      else skipped.push(member.slug);
    }
    deleteSuiteRecord(input.userId, record.slug, record.scope, record.project_id);
  }
  return { removed, skipped };
}
