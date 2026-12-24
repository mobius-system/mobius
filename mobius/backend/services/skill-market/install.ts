/**
 * skill-market/install.ts — 市场技能导入 Mobius 本地技能库.
 *
 * 流程: 下载验签 → 安全解压 → 定位 SKILL.md → 校验 manifest → 写入 skills-fs.
 * 导入后就是一条普通本地技能, 现有编辑/复制/删除/会话注入逻辑全部适用.
 */
import fs from 'fs';
import path from 'path';
import { Skills } from '../../repositories/skills';
import { getMarketConfig } from './config';
import { downloadVerifiedArtifact, cleanupWorkDir } from './download';
import { extractZipSecure, assertSafeTree, findSkillRoot } from './archive';
import { MarketError } from './errors';

export type ImportOptions = {
  userId: string;
  scope: 'user' | 'project';
  projectId?: string;
  slug: string;
  version: string;
  conflict?: 'skip' | 'overwrite' | 'rename';
};

function readManifest(skillRoot: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(skillRoot, 'manifest.json'), 'utf8'));
  } catch {
    return null;
  }
}

export async function importMarketSkill(options: ImportOptions) {
  const verified = await downloadVerifiedArtifact({
    kind: 'skill',
    slug: options.slug,
    version: options.version,
  });
  try {
    const extractDir = path.join(verified.workDir, 'extract');
    extractZipSecure(verified.zipPath, extractDir);
    assertSafeTree(extractDir);
    const skillRoot = findSkillRoot(extractDir);
    assertSafeTree(skillRoot);

    const manifest = readManifest(skillRoot);
    if (manifest?.slug && String(manifest.slug) !== String(verified.detail.slug)) {
      throw new MarketError(422, 'manifest_mismatch', '技能包 manifest 与市场详情不一致');
    }
    if (manifest?.version && String(manifest.version) !== String(verified.detail.version)) {
      throw new MarketError(422, 'manifest_mismatch', '技能包版本与市场详情不一致');
    }

    const config = getMarketConfig();
    const meta = {
      provider: 'nutshellai',
      api_base: config.apiBase,
      slug: verified.detail.slug,
      version: verified.detail.version,
      sha256: verified.sha256,
      name: verified.detail.name || manifest?.name || '',
      summary: verified.detail.summary || manifest?.summary || '',
      license: verified.detail.license || manifest?.license || '',
      publisher: verified.detail.publisher || null,
      categories: Array.isArray(manifest?.categories) ? manifest.categories : [],
      capabilities: Array.isArray(manifest?.capabilities) ? manifest.capabilities : [],
      size_bytes: verified.detail.sizeBytes || null,
      origin: 'skill',
      suite: null,
      imported_at: new Date().toISOString(),
      verified_at: verified.verifiedAt,
      submission_id: null,
      submission_status: null,
    };

    const result = Skills.installFromMarket({
      userId: options.userId,
      scope: options.scope,
      projectId: options.projectId,
      sourceDir: skillRoot,
      desiredDirName: verified.detail.slug,
      conflict: options.conflict || 'skip',
      meta,
    });
    if (!result.ok) {
      throw new MarketError(result.code === 'exists' ? 409 : 422, result.code || 'install_failed', result.error);
    }
    return { skill: result.skill, market: result.market, detail: verified.detail };
  } finally {
    cleanupWorkDir(verified.workDir);
  }
}
