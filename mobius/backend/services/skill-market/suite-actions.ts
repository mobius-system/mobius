/** 套件级操作: 整体复制 / 批量权限 / 导出. */
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { Skills } from '../../repositories/skills';
import { setResourcePolicy, canManageContextItem } from '../access-control';
import { findSuiteRecord, saveSuiteRecord, type SuiteRecord } from './suites';
import { MarketError } from './errors';

const TMP_ROOT = path.join('/data', 'protected_data', 'skill-market', 'tmp');
const ZIP_SCRIPT = path.join(__dirname, 'zip_dir.py');
const PYTHON = process.env.MOBIUS_PYTHON_BIN || process.env.PYTHON_BIN || 'python3';

export type SuiteLocation = { scope?: 'user' | 'project'; projectId?: string };

function requireRecord(userId: string, slug: string, location: SuiteLocation): SuiteRecord {
  const record = findSuiteRecord(userId, slug, location.scope, location.projectId);
  if (!record) throw new MarketError(404, 'suite_not_installed', '该套件未安装');
  return record;
}

function scopeSkillDir(id: string): string {
  const parts = String(id).split(':');
  return parts[parts.length - 1] || '';
}

function findExistingSkill(userId: string, scope: 'user' | 'project', projectId: string | undefined, member: SuiteRecord['members'][number]) {
  const list = scope === 'project' && projectId
    ? Skills.listForProject(projectId).filter((skill: any) => String(skill.id).startsWith(`project:${userId}:${projectId}:`))
    : Skills.listForUser(userId);
  return list.find((skill: any) => (
    skill.market
    && skill.market.slug === member.slug
    && skill.market.version === member.version
    && (!member.sha256 || !skill.market.sha256 || skill.market.sha256 === member.sha256)
  )) || null;
}

/** 整体复制套件到用户级或另一个项目. */
export function copySuite(input: {
  userId: string;
  slug: string;
  sourceScope?: 'user' | 'project';
  sourceProjectId?: string;
  targetScope: 'user' | 'project';
  targetProjectId?: string;
}) {
  const record = requireRecord(input.userId, input.slug, { scope: input.sourceScope, projectId: input.sourceProjectId });
  const sameLocation = record.scope === input.targetScope
    && (input.targetScope === 'user' ? !record.project_id : record.project_id === input.targetProjectId);
  if (sameLocation) throw new MarketError(400, 'same_location', '目标位置与当前相同');
  if (input.targetScope === 'project' && !input.targetProjectId) {
    throw new MarketError(400, 'project_required', '复制到项目时必须指定项目');
  }
  if (findSuiteRecord(input.userId, input.slug, input.targetScope, input.targetProjectId)) {
    throw new MarketError(409, 'suite_exists', '目标位置已有同名套件');
  }

  const created: string[] = [];
  const members: SuiteRecord['members'] = [];
  try {
    for (const member of record.members) {
      const existing = findExistingSkill(input.userId, input.targetScope, input.targetProjectId, member);
      if (existing) {
        members.push({ ...member, skill_id: existing.id, dir_name: scopeSkillDir(existing.id), reused: true });
        continue;
      }
      const result = Skills.copyToScope({
        sourceId: member.skill_id,
        targetUserId: input.userId,
        targetProjectId: input.targetScope === 'project' ? input.targetProjectId : undefined,
      });
      if (!result.ok) {
        throw new MarketError(409, 'copy_failed', `复制 ${member.slug} 失败: ${result.error}`);
      }
      created.push(result.skill.id);
      members.push({ ...member, skill_id: result.skill.id, dir_name: scopeSkillDir(result.skill.id), reused: false });
    }
    const next: SuiteRecord = {
      ...record,
      scope: input.targetScope,
      project_id: input.targetScope === 'project' ? input.targetProjectId : undefined,
      installed_at: new Date().toISOString(),
      members,
    };
    saveSuiteRecord(input.userId, next);
    return { suite: next, copied: created.length, reused: members.length - created.length };
  } catch (error) {
    for (const id of created) {
      try { Skills.delete(id); } catch { /* best effort */ }
    }
    throw error;
  }
}

/** 批量修改套件成员的可见性/访客. */
export function updateSuiteAccess(input: {
  userId: string;
  user: any;
  slug: string;
  scope?: 'user' | 'project';
  projectId?: string;
  visibility?: unknown;
  allowUserIds?: string[];
}) {
  const record = requireRecord(input.userId, input.slug, { scope: input.scope, projectId: input.projectId });
  let updated = 0;
  const skipped: string[] = [];
  for (const member of record.members) {
    const skill = Skills.findById(member.skill_id);
    if (!skill) continue;
    if (!canManageContextItem(input.user, 'skill', skill)) {
      skipped.push(member.slug);
      continue;
    }
    setResourcePolicy('skill', skill.id, {
      visibility: input.visibility,
      createdBy: skill.created_by,
      allowUserIds: input.allowUserIds,
    });
    updated += 1;
  }
  return { updated, skipped, total: record.members.length };
}

function safeStagePath(root: string, relative: string): string {
  const normalized = String(relative || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const target = path.resolve(root, normalized);
  if (target !== root && !target.startsWith(path.resolve(root) + path.sep)) {
    throw new MarketError(400, 'invalid_path', '套件成员路径不合法');
  }
  return target;
}

/** 导出整套套件为 ZIP. 调用方负责发送后清理 workDir. */
export function exportSuite(input: { userId: string; slug: string; scope?: 'user' | 'project'; projectId?: string }) {
  const record = requireRecord(input.userId, input.slug, { scope: input.scope, projectId: input.projectId });
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(TMP_ROOT, 'suite-export-'));
  const stage = path.join(workDir, 'suite');
  fs.mkdirSync(stage, { recursive: true });

  for (const member of record.members) {
    const bundle = Skills.readSkillBundle(member.skill_id);
    if (!bundle) continue;
    const target = safeStagePath(stage, member.path || member.dir_name);
    fs.mkdirSync(target, { recursive: true });
    fs.cpSync(bundle.dir, target, { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(stage, 'suite.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  for (const [folder, content] of Object.entries(record.folders || {})) {
    const target = safeStagePath(stage, folder || '.');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'FOLDER.md'), content, 'utf8');
  }

  const zipPath = path.join(workDir, 'suite.zip');
  const result = spawnSync(PYTHON, [ZIP_SCRIPT, stage, zipPath, '[]'], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
    timeout: 120_000,
  });
  if (result.error || result.status !== 0) {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw new MarketError(500, 'export_failed', String(result.stderr || result.error?.message || '套件导出失败').slice(0, 500));
  }
  return {
    zipPath,
    workDir,
    filename: `${record.slug}-${record.version}.zip`,
  };
}
