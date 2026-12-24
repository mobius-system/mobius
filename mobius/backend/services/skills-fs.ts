/**
 * skills-fs.js — 文件系统驱动的 skill 存取.
 *
 * 路径布局:
 *   CORE_DATA_PATH/skills/
 *     user=${userId}/
 *       default_project/.claude/skills/<skill-dir>/SKILL.md         # 用户级
 *       project=${projectId}/.claude/skills/<skill-dir>/SKILL.md    # 项目级
 *
 * 安装: 在目标目录下执行 `npx --yes skills add <package>`, npm 包 `skills` (CLI 'skills')
 * 会按 Claude Code 约定把 skill 写到当前 cwd 的 `.claude/skills/<name>/SKILL.md`.
 * <package> 形如 `owner/repo` 或 `owner/repo@skill-name` (来源是 git 仓库).
 *
 * Skill ID 编码 (含所有上下文, 可逆解析, 不依赖 DB):
 *   user:${userId}:${dirName}
 *   project:${userId}:${projectId}:${dirName}
 *
 * 跨用户 / 跨项目复制: listAll() 枚举全平台 user/project 级 skill 作为可复制目录,
 * copyToScope() 把任意一条整目录快照复制到调用者的用户级或某项目级.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { parseFrontmatter } from './skill-loader';
import { isWithin } from './file-access';
import { CORE_DATA_PATH } from '../config';
import {
  MAX_SKILL_UPLOAD_BYTES,
  checkFileSize,
  detectArchiveKind,
  detectMarkdownFile,
  extractArchiveFile,
  inspectExtractedTree,
  removeIfExists,
  safeResolveUnder,
  stripArchiveOrMarkdownExtension,
} from './context-import-utils';

// CORE_DATA_PATH/skills/ stores user-installed skills outside application code.
const ROOT = path.join(CORE_DATA_PATH, 'skills');
// <repo-root>/skills/ — 莫比乌斯 AI 项目内置 skill, 与用户安装目录分离.
const BUILTIN_ROOT = path.resolve(__dirname, '..', '..', '..', 'skills');

// npx skills CLI 把 skill 安装到 cwd 的 .claude/skills/ 下 (Claude Code 约定).
const SKILL_SUBDIR = path.join('.claude', 'skills');
const skillFileCache = new Map<string, { mtimeMs: number; size: number; value: any }>();

// `cwd` = 跑 npx 的目录; `skillsHome` = 该 cwd 下实际容纳 SKILL.md 的目录.
function userDefaultCwd(userId: any): string { return path.join(ROOT, `user=${userId}`, 'default_project'); }
function userProjectCwd(userId: any, projectId: any): string { return path.join(ROOT, `user=${userId}`, `project=${projectId}`); }
function userDefaultDir(userId: any): string { return path.join(userDefaultCwd(userId), SKILL_SUBDIR); }
function userProjectDir(userId: any, projectId: any): string { return path.join(userProjectCwd(userId, projectId), SKILL_SUBDIR); }

function ensureDir(p: string): void { fs.mkdirSync(p, { recursive: true }); }

function listSkillDirs(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => path.join(dir, e.name));
}

function readSkillFromDir(dir: string): any {
  const skillMd = path.join(dir, 'SKILL.md');
  if (!fs.existsSync(skillMd)) return null;
  let stat: fs.Stats;
  try { stat = fs.statSync(skillMd); } catch { return null; }
  const cached = skillFileCache.get(skillMd);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return { ...cached.value };
  }
  let body = '';
  try { body = fs.readFileSync(skillMd, 'utf8'); } catch { return null; }
  const { meta } = parseFrontmatter(body);
  const dirName = path.basename(dir);
  const name = (meta.name || dirName || '').trim();
  if (!name) return null;
  const value = {
    name,
    description: (meta.description || '').trim(),
    research_role: (meta.research_role || '').trim(),
    allowed_tools: (meta['allowed-tools'] || '').trim(),
    compatibility: (meta.compatibility || '').trim(),
    license: (meta.license || '').trim(),
    body,
    dirName,
    created_at: stat.birthtime.toISOString(),
    updated_at: stat.mtime.toISOString(),
  };
  skillFileCache.set(skillMd, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  return { ...value };
}

function encodeUserId(userId: any, dirName: string): string { return `user:${userId}:${dirName}`; }
function encodeProjectId(userId: any, projectId: any, dirName: string): string { return `project:${userId}:${projectId}:${dirName}`; }
function encodeBuiltinId(dirName: string): string { return `builtin:${dirName}`; }

function parseSkillId(id: any): any {
  if (typeof id !== 'string') return null;
  const parts = id.split(':');
  if (parts[0] === 'builtin' && parts.length >= 2) {
    return { scope: 'builtin', dirName: parts.slice(1).join(':') };
  }
  if (parts[0] === 'user' && parts.length >= 3) {
    return { scope: 'user', userId: parts[1], dirName: parts.slice(2).join(':') };
  }
  if (parts[0] === 'project' && parts.length >= 4) {
    return { scope: 'project', userId: parts[1], projectId: parts[2], dirName: parts.slice(3).join(':') };
  }
  return null;
}

function shapeUser(sk: any, userId: any): any {
  return {
    id: encodeUserId(userId, sk.dirName),
    scope: 'user',
    owner_id: userId,
    name: sk.name,
    description: sk.description,
    research_role: sk.research_role || '',
    allowed_tools: sk.allowed_tools || '',
    compatibility: sk.compatibility || '',
    license: sk.license || '',
    body: sk.body,
    created_by: userId,
    created_at: sk.created_at,
    updated_at: sk.updated_at,
    market: readMarketMeta(path.join(userDefaultDir(userId), sk.dirName)),
  };
}
function shapeProject(sk: any, userId: any, projectId: any): any {
  return {
    id: encodeProjectId(userId, projectId, sk.dirName),
    scope: 'project',
    owner_id: projectId,
    name: sk.name,
    description: sk.description,
    research_role: sk.research_role || '',
    allowed_tools: sk.allowed_tools || '',
    compatibility: sk.compatibility || '',
    license: sk.license || '',
    body: sk.body,
    created_by: userId,
    created_at: sk.created_at,
    updated_at: sk.updated_at,
    market: readMarketMeta(path.join(userProjectDir(userId, projectId), sk.dirName)),
  };
}
function shapeBuiltin(sk: any): any {
  return {
    id: encodeBuiltinId(sk.dirName),
    scope: 'builtin',
    owner_id: 'builtin',
    name: sk.name,
    description: sk.description,
    research_role: sk.research_role || '',
    allowed_tools: sk.allowed_tools || '',
    compatibility: sk.compatibility || '',
    license: sk.license || '',
    body: sk.body,
    dirName: sk.dirName,
    created_by: 'system',
    created_at: sk.created_at,
    updated_at: sk.updated_at,
  };
}

function listForUser(userId: any): any[] {
  return listSkillDirs(userDefaultDir(userId))
    .map(d => readSkillFromDir(d))
    .filter(Boolean)
    .map(sk => shapeUser(sk, userId))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

function listForProject(projectId: any): any[] {
  if (!fs.existsSync(ROOT)) return [];
  const userDirs = fs.readdirSync(ROOT, { withFileTypes: true })
    .filter(e => e.isDirectory() && e.name.startsWith('user='));
  const out = [];
  for (const ud of userDirs) {
    const userId = ud.name.slice(5);
    const projDir = path.join(ROOT, ud.name, `project=${projectId}`, SKILL_SUBDIR);
    for (const d of listSkillDirs(projDir)) {
      const sk = readSkillFromDir(d);
      if (sk) out.push(shapeProject(sk, userId, projectId));
    }
  }
  return out.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

// resolver 期望按 scope DESC 排序 (user 在前, 同名时保留 user 版本).
// 两层注入: user (个人优先) → project (项目专属).
function listForIssue(userId: any, projectId: any): any[] {
  return [...listForUser(userId), ...listForProject(projectId)];
}

function listBuiltin(): any[] {
  return listSkillDirs(BUILTIN_ROOT)
    .map(d => readSkillFromDir(d))
    .filter(Boolean)
    .map(shapeBuiltin)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

// 全平台所有用户级 + 项目级 skill, 用于「从其他用户/项目复制」目录浏览.
// 不做去重 / 不做权限过滤 — 调用方(路由)决定展示与排除规则.
function listAll(): any[] {
  if (!fs.existsSync(ROOT)) return [];
  const out = [];
  for (const ud of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (!ud.isDirectory() || !ud.name.startsWith('user=')) continue;
    const userId = ud.name.slice(5);
    const userBase = path.join(ROOT, ud.name);
    for (const d of listSkillDirs(userDefaultDir(userId))) {
      const sk = readSkillFromDir(d);
      if (sk) out.push(shapeUser(sk, userId));
    }
    for (const sub of fs.readdirSync(userBase, { withFileTypes: true })) {
      if (!sub.isDirectory() || !sub.name.startsWith('project=')) continue;
      const projectId = sub.name.slice(8);
      for (const d of listSkillDirs(userProjectDir(userId, projectId))) {
        const sk = readSkillFromDir(d);
        if (sk) out.push(shapeProject(sk, userId, projectId));
      }
    }
  }
  return out.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

function findById(id: any): any {
  const parsed = parseSkillId(id);
  if (!parsed) return null;
  if (parsed.scope === 'builtin') {
    const sk = readSkillFromDir(path.join(BUILTIN_ROOT, parsed.dirName));
    return sk ? shapeBuiltin(sk) : null;
  }
  if (parsed.scope === 'user') {
    const sk = readSkillFromDir(path.join(userDefaultDir(parsed.userId), parsed.dirName));
    return sk ? shapeUser(sk, parsed.userId) : null;
  }
  if (parsed.scope === 'project') {
    const sk = readSkillFromDir(path.join(userProjectDir(parsed.userId, parsed.projectId), parsed.dirName));
    return sk ? shapeProject(sk, parsed.userId, parsed.projectId) : null;
  }
  return null;
}

// 反推一个 skill id 对应的源目录 (含 SKILL.md 与资源文件).
// 不校验目录是否存在, 调用方按需 fs.existsSync 检查.
function getSourceDir(id: any): string | null {
  const parsed = parseSkillId(id);
  if (!parsed) return null;
  if (parsed.scope === 'builtin') {
    const dir = path.resolve(BUILTIN_ROOT, parsed.dirName);
    const root = path.resolve(BUILTIN_ROOT);
    // dir === root 时不是某个 skill 的目录; 越界判断统一走 file-access.isWithin
    if (dir !== root && isWithin(root, dir)) return dir;
    return null;
  }
  if (parsed.scope === 'user') return path.join(userDefaultDir(parsed.userId), parsed.dirName);
  if (parsed.scope === 'project') return path.join(userProjectDir(parsed.userId, parsed.projectId), parsed.dirName);
  return null;
}

// 跨 scope 复制 skill 目录: 用户级 ↔ 项目级.
// 保留旧的 moveSkill 名称以兼容现有 API; Skill 的“移动”操作现在是快照复制,
// 源位置继续保留, 目标副本与源目录相互独立.
// 约束:
//   - 只有 skill 的安装者本人 (id 里的 userId) 能调用; admin 由路由层放行.
//   - 目标位置已有同 dirName 直接拒绝, 不静默覆盖.
//   - 路径必须在 ROOT 下, 防 ../ 越权.
// 返回 { ok, skill?: 新 shape (含新 id), error? }.
function moveSkill({ id, requesterUserId, isAdmin, targetScope, targetProjectId }: any): any {
  const parsed = parseSkillId(id);
  if (!parsed) return { ok: false, error: 'id 非法' };
  if (!isAdmin && parsed.userId !== requesterUserId) {
    return { ok: false, error: '只能移动你自己安装的 skill' };
  }
  if (targetScope !== 'user' && targetScope !== 'project') {
    return { ok: false, error: 'targetScope 必须是 user 或 project' };
  }
  if (targetScope === 'project' && !targetProjectId) {
    return { ok: false, error: '迁移到项目级时必须提供 projectId' };
  }
  if (parsed.scope === targetScope &&
      (parsed.scope !== 'project' || parsed.projectId === targetProjectId)) {
    return { ok: false, error: '目标位置与当前相同' };
  }

  const srcDir = parsed.scope === 'user'
    ? path.join(userDefaultDir(parsed.userId), parsed.dirName)
    : path.join(userProjectDir(parsed.userId, parsed.projectId), parsed.dirName);
  const destParent = targetScope === 'user'
    ? userDefaultDir(parsed.userId)
    : userProjectDir(parsed.userId, targetProjectId);
  const destDir = path.join(destParent, parsed.dirName);

  const rootResolved = path.resolve(ROOT) + path.sep;
  const srcResolved = path.resolve(srcDir);
  const destResolved = path.resolve(destDir);
  if (!srcResolved.startsWith(rootResolved)) return { ok: false, error: '源路径非法' };
  if (!destResolved.startsWith(rootResolved)) return { ok: false, error: '目标路径非法' };
  if (!fs.existsSync(srcResolved)) return { ok: false, error: '源目录不存在' };
  if (fs.existsSync(destResolved)) return { ok: false, error: '目标位置已存在同名 skill' };

  ensureDir(destParent);
  try {
    fs.cpSync(srcResolved, destResolved, { recursive: true });
  } catch (e) {
    return { ok: false, error: `复制失败: ${e.message}` };
  }
  const sk = readSkillFromDir(destResolved);
  if (!sk) return { ok: false, error: '复制后读取失败' };
  return {
    ok: true,
    skill: targetScope === 'user'
      ? shapeUser(sk, parsed.userId)
      : shapeProject(sk, parsed.userId, targetProjectId),
  };
}

// 把任意一条 user/project 级 skill 整目录快照复制到调用者的用户级或某项目级.
// 快照模式: 复制后两边独立, 源后续修改不影响副本.
// 约束: 目标已有同 dirName 直接拒绝; 路径必须在 ROOT 下.
function copyToScope({ sourceId, targetUserId, targetProjectId }: any): any {
  const parsed = parseSkillId(sourceId);
  if (!parsed) return { ok: false, error: 'source id 非法' };
  const srcDir = getSourceDir(sourceId);
  if (!srcDir || !fs.existsSync(srcDir)) return { ok: false, error: '源 skill 不存在' };

  const destParent = targetProjectId
    ? userProjectDir(targetUserId, targetProjectId)
    : userDefaultDir(targetUserId);
  const destDir = path.join(destParent, parsed.dirName);

  const rootResolved = path.resolve(ROOT) + path.sep;
  if (!path.resolve(srcDir).startsWith(rootResolved)) return { ok: false, error: '源路径非法' };
  if (!path.resolve(destDir).startsWith(rootResolved)) return { ok: false, error: '目标路径非法' };
  if (fs.existsSync(destDir)) return { ok: false, error: '目标位置已有同名 skill, 请先删掉再复制' };

  ensureDir(destParent);
  try {
    fs.cpSync(srcDir, destDir, { recursive: true });
    // 清理可能遗留的旧版元数据 sidecar (历史 shared 池产物)
    const metaPath = path.join(destDir, '.imac.meta.json');
    if (fs.existsSync(metaPath)) fs.rmSync(metaPath, { force: true });
  } catch (e) {
    return { ok: false, error: `复制失败: ${e.message}` };
  }
  const sk = readSkillFromDir(destDir);
  if (!sk) return { ok: false, error: '复制后读取失败' };
  return {
    ok: true,
    skill: targetProjectId
      ? shapeProject(sk, targetUserId, targetProjectId)
      : shapeUser(sk, targetUserId),
  };
}

// 目录名安全化: 去掉路径分隔符与 .. , 仅保留常见文件名字符.
function sanitizeDirName(name: any): string {
  return String(name || '')
    .trim()
    .replace(/[/\\]/g, '')
    .replace(/\.\./g, '')
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/^-+|-+$/g, '');
}

function listChildDirs(dir: string): string[] {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(dir, entry.name));
}

function hasSkillMd(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'SKILL.md'));
}

function directSkillChildDirs(dir: string): string[] {
  return listChildDirs(dir).filter((child) => hasSkillMd(child));
}

function preferredSkillImportSource(root: string): string {
  if (hasSkillMd(root) || directSkillChildDirs(root).length > 0) return root;

  const skillsDir = path.join(root, 'skills');
  if (directSkillChildDirs(skillsDir).length > 0) return skillsDir;

  const childDirs = listChildDirs(root).filter((child) => {
    const name = path.basename(child);
    return name !== '__MACOSX' && !name.startsWith('.');
  });
  if (childDirs.length === 1) {
    const child = childDirs[0];
    if (hasSkillMd(child) || directSkillChildDirs(child).length > 0) return child;
    const nestedSkillsDir = path.join(child, 'skills');
    if (directSkillChildDirs(nestedSkillsDir).length > 0) return nestedSkillsDir;
  }

  return root;
}

function materializeMarkdownSkillSource(filePath: string, stagingRoot: string): any {
  const content = fs.readFileSync(filePath, 'utf8');
  const parsed = parseFrontmatter(content);
  const dirName = sanitizeDirName(parsed.meta?.name || stripArchiveOrMarkdownExtension(filePath) || 'local-skill');
  if (!dirName) return { ok: false, error: '无法从 Markdown 文件中确定合法的 skill 名称' };
  const sourceDir = safeResolveUnder(stagingRoot, dirName);
  if (!sourceDir) return { ok: false, error: 'skill 名称非法' };
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'SKILL.md'), content, 'utf8');
  return { ok: true, sourceDir };
}

function importFromResolvedSource({ userId, projectId, sourcePath }: any): any {
  let src = path.resolve(sourcePath);
  let stat;
  try { stat = fs.statSync(src); } catch (e) { return { ok: false, error: `无法访问该路径: ${e.message}` }; }

  // 收集候选 skill 源目录.
  let skillDirs;
  if (stat.isFile()) {
    if (path.basename(src) !== 'SKILL.md') {
      return { ok: false, error: '文件路径必须指向 .md/SKILL.md 或 skill 压缩包' };
    }
    skillDirs = [path.dirname(src)];
  } else if (stat.isDirectory()) {
    if (fs.existsSync(path.join(src, 'SKILL.md'))) {
      skillDirs = [src];
    } else {
      skillDirs = listSkillDirs(src).filter(d => fs.existsSync(path.join(d, 'SKILL.md')));
      if (skillDirs.length === 0) {
        return { ok: false, error: '该目录下未找到 SKILL.md (它既不是 skill 目录, 也不含 skill 子目录)' };
      }
    }
  } else {
    return { ok: false, error: '路径既不是文件也不是目录' };
  }

  const destParent = projectId ? userProjectDir(userId, projectId) : userDefaultDir(userId);
  const rootResolved = path.resolve(ROOT) + path.sep;
  ensureDir(destParent);

  const imported = [];
  const skipped = [];
  for (const srcDir of skillDirs) {
    const base = path.basename(srcDir);
    const meta = readSkillFromDir(srcDir);
    if (!meta) { skipped.push({ name: base, reason: 'SKILL.md 缺失或没有 name 字段' }); continue; }
    try {
      inspectExtractedTree(srcDir);
    } catch (e) {
      skipped.push({ name: base, reason: e.message || 'skill 目录超过限制' });
      continue;
    }
    const dirName = sanitizeDirName(base) || sanitizeDirName(meta.name);
    if (!dirName) { skipped.push({ name: base, reason: '无法确定合法目录名' }); continue; }
    const destDir = path.join(destParent, dirName);
    if (!path.resolve(destDir).startsWith(rootResolved)) { skipped.push({ name: dirName, reason: '目标路径非法' }); continue; }
    if (path.resolve(srcDir) === path.resolve(destDir)) { skipped.push({ name: dirName, reason: '源与目标是同一目录' }); continue; }
    if (fs.existsSync(destDir)) { skipped.push({ name: dirName, reason: '目标已存在同名 skill, 请先删除再导入' }); continue; }
    try {
      fs.cpSync(srcDir, destDir, { recursive: true });
      // 清理可能携带的旧版元数据 sidecar (历史 shared 池产物)
      const metaPath = path.join(destDir, '.imac.meta.json');
      if (fs.existsSync(metaPath)) fs.rmSync(metaPath, { force: true });
    } catch (e) {
      skipped.push({ name: dirName, reason: `复制失败: ${e.message}` });
      continue;
    }
    const sk = readSkillFromDir(destDir);
    if (!sk) { skipped.push({ name: dirName, reason: '复制后读取失败 (SKILL.md 不可解析)' }); continue; }
    imported.push(projectId ? shapeProject(sk, userId, projectId) : shapeUser(sk, userId));
  }

  if (imported.length === 0) {
    const detail = skipped.map(s => `${s.name} (${s.reason})`).join('; ');
    return { ok: false, error: `没有导入任何 skill: ${detail || '无可导入项'}` };
  }
  return { ok: true, skills: imported, skipped };
}

// 从「服务器本地绝对路径」导入 skill (开发者自制 skill, 不走 Github/npx).
// sourcePath 可以是:
//   - 直接含 SKILL.md 的目录                → 视为单个 skill
//   - 指向某个 .md/SKILL.md 文件的路径      → 视为单文件 skill
//   - 指向 .zip/.tar/.tar.gz 等压缩包        → 解压后导入 skill 目录
//   - 含多个 <子目录>/SKILL.md 的父目录     → 批量导入其下全部 skill
// 复制为快照 (与源解耦, 源后续改动不影响副本), 落到调用者用户级或某项目级.
// 目标已存在同名 dirName 的逐个跳过 (不静默覆盖), 返回 { ok, skills, skipped }.
function importFromLocalPath({ userId, projectId, sourcePath }: any): any {
  if (typeof sourcePath !== 'string' || !sourcePath.trim()) {
    return { ok: false, error: '请输入 skill 的服务器绝对路径' };
  }
  let src = sourcePath.trim();
  if (!path.isAbsolute(src)) {
    return { ok: false, error: '必须是绝对路径 (以 / 开头)' };
  }
  src = path.resolve(src);
  if (!fs.existsSync(src)) {
    return { ok: false, error: `路径不存在: ${src}` };
  }
  let stat;
  try { stat = fs.statSync(src); } catch (e) { return { ok: false, error: `无法访问该路径: ${e.message}` }; }

  if (!stat.isFile()) return importFromResolvedSource({ userId, projectId, sourcePath: src });

  const archiveKind = detectArchiveKind(src);
  const markdown = detectMarkdownFile(src);
  if (!archiveKind && !markdown && path.basename(src) !== 'SKILL.md') {
    return { ok: false, error: '文件路径必须指向 .md/SKILL.md、skill 压缩包，或改为传 skill 所在目录' };
  }

  if (path.basename(src) === 'SKILL.md') {
    const sizeCheck = checkFileSize(src, MAX_SKILL_UPLOAD_BYTES, 'SKILL.md');
    if (!sizeCheck.ok) return { ok: false, error: sizeCheck.error };
    return importFromResolvedSource({ userId, projectId, sourcePath: src });
  }

  if (markdown) {
    const sizeCheck = checkFileSize(src, MAX_SKILL_UPLOAD_BYTES, 'Skill Markdown 文件');
    if (!sizeCheck.ok) return { ok: false, error: sizeCheck.error };
  }

  ensureDir(ROOT);
  const tempRoot = fs.mkdtempSync(path.join(ROOT, '.local-import-'));
  try {
    let preparedSource = '';
    if (archiveKind) {
      extractArchiveFile(src, tempRoot, { kind: archiveKind });
      preparedSource = preferredSkillImportSource(tempRoot);
    } else {
      const prepared = materializeMarkdownSkillSource(src, tempRoot);
      if (!prepared.ok) return prepared;
      preparedSource = prepared.sourceDir;
    }
    return importFromResolvedSource({ userId, projectId, sourcePath: preparedSource });
  } catch (e) {
    return { ok: false, error: e.message || '导入本地 skill 失败' };
  } finally {
    removeIfExists(tempRoot);
  }
}

function deleteById(id: any): boolean {
  const parsed = parseSkillId(id);
  if (!parsed) return false;
  let dir;
  if (parsed.scope === 'user') dir = path.join(userDefaultDir(parsed.userId), parsed.dirName);
  else if (parsed.scope === 'project') dir = path.join(userProjectDir(parsed.userId, parsed.projectId), parsed.dirName);
  else return false;
  const resolved = path.resolve(dir);
  // 安全护栏: 必须落在 ROOT 之下, 防止 ../ 之类
  if (!resolved.startsWith(path.resolve(ROOT) + path.sep)) return false;
  if (!fs.existsSync(resolved)) return false;
  fs.rmSync(resolved, { recursive: true, force: true });
  return true;
}

// 覆盖 SKILL.md 正文 (不动目录内其它资源文件). 用于前端「编辑 Skill Markdown」.
// 权限由路由层把关; 这里只做路径安全 + 写文件 + 缓存失效.
// 内置 skill 不可编辑.
function updateBody(id: any, body: any): { ok: boolean; skill?: any; error?: string } {
  const parsed = parseSkillId(id);
  if (!parsed) return { ok: false, error: 'id 非法' };
  if (parsed.scope === 'builtin') return { ok: false, error: '内置 skill 不可编辑' };
  let dir: string | null = null;
  if (parsed.scope === 'user') dir = path.join(userDefaultDir(parsed.userId), parsed.dirName);
  else if (parsed.scope === 'project') dir = path.join(userProjectDir(parsed.userId, parsed.projectId), parsed.dirName);
  if (!dir) return { ok: false, error: '无法定位 skill 目录' };
  const resolved = path.resolve(dir);
  // 安全护栏: 必须落在 ROOT 之下, 防止 ../ 越权.
  if (!resolved.startsWith(path.resolve(ROOT) + path.sep)) return { ok: false, error: '路径越界' };
  const skillMd = path.join(resolved, 'SKILL.md');
  if (!fs.existsSync(skillMd)) return { ok: false, error: 'SKILL.md 不存在' };
  const content = typeof body === 'string' ? body : '';
  fs.writeFileSync(skillMd, content, 'utf8');
  skillFileCache.delete(skillMd);
  const sk = readSkillFromDir(resolved);
  if (!sk) return { ok: false, error: '写入后无法读取 skill' };
  const shaped = parsed.scope === 'user'
    ? shapeUser(sk, parsed.userId)
    : shapeProject(sk, parsed.userId, parsed.projectId);
  return { ok: true, skill: shaped };
}

function deleteForProject(projectId: any): number {
  if (!projectId || !fs.existsSync(ROOT)) return 0;
  let count = 0;
  const rootResolved = path.resolve(ROOT) + path.sep;
  for (const ud of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (!ud.isDirectory() || !ud.name.startsWith('user=')) continue;
    const dir = path.join(ROOT, ud.name, `project=${projectId}`);
    const resolved = path.resolve(dir);
    if (resolved.startsWith(rootResolved) && fs.existsSync(resolved)) {
      fs.rmSync(resolved, { recursive: true, force: true });
      count += 1;
    }
  }
  return count;
}

// 把用户粘贴的"安装命令"或"仓库 URL"净化成 skills CLI 能接受的 package 标识
// (owner/repo 或 owner/repo@skill-name). 与前端 skills.tsx 的 normalizeGithubSkillInput 同逻辑,
// 作为 API 直调 / 旧客户端的兜底 (前端已实时净化, 这里再保险一次).
// 例: `npx skills add https://github.com/anthropics/skills --skill frontend-design` -> `anthropics/skills@frontend-design`
function normalizeSkillPackage(raw: any): string {
  let s = String(raw || '').trim();
  if (!s) return '';
  // 1. 提取 --skill <name>
  let skillFlag = '';
  const mSkill = s.match(/(?:^|\s)--skill[=\s]+([A-Za-z0-9][\w.-]*)/);
  if (mSkill) skillFlag = mSkill[1];
  // 2. 剥离所有 --xxx[=yyy] 参数
  s = s.replace(/(\s|^)--[A-Za-z][\w-]*(=\S+)?/g, ' ').trim();
  // 3. 取第一个非命令关键词的 token 作为 source
  const CMD = new Set(['npx', 'npm', 'yarn', 'pnpm', 'bun', 'dlx', 'skills', 'add', 'install', 'i', 'git', 'clone', 'run', '--yes']);
  let pkg = '';
  for (const t of s.split(/\s+/).filter(Boolean)) {
    if (CMD.has(t.toLowerCase())) continue;
    pkg = t; break;
  }
  if (!pkg) pkg = s;
  if (!pkg) return '';
  // 4. 去 scheme / git@host: / github host / query / .git / 尾斜杠
  pkg = pkg.replace(/^(https?:\/\/|git:\/\/|ssh:\/\/|file:\/\/)/i, '');
  pkg = pkg.replace(/^git@[^:/]+:/i, '');
  pkg = pkg.replace(/^(www\.)?github\.com\//i, '');
  pkg = pkg.replace(/^(raw|codeload)\.githubusercontent\.com\//i, '');
  pkg = pkg.split(/[?#]/)[0];
  pkg = pkg.replace(/\.git$/i, '');
  pkg = pkg.replace(/\/+$/, '');
  // 5. /tree/<branch>/<path> 子路径 -> owner/repo, 末段作 skill 名
  const mTree = pkg.match(/^([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/tree\/[^/]+\/(.+)$/);
  if (mTree) {
    pkg = mTree[1];
    if (!skillFlag) {
      const last = (mTree[2].split('/').filter(Boolean).pop() || '').replace(/\.\w+$/, '');
      if (last) skillFlag = last;
    }
  } else {
    // 6. 只保留 owner/repo (前两段)
    const segs = pkg.split('/');
    if (segs.length > 2) pkg = segs[0] + '/' + segs[1];
  }
  // 7. 拼 --skill -> @skill
  if (skillFlag) pkg = pkg.split('@')[0] + '@' + skillFlag;
  // 8. 终检 + 兜底
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?$/.test(pkg)) {
    const m = String(raw || '').match(/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)(?:@([A-Za-z0-9._-]+))?/);
    return m ? (m[2] ? (m[1] + '@' + m[2]) : m[1]) : '';
  }
  return pkg;
}

// npx 包名/标识符放宽到常见 npm 字符集. 不允许 .. 或前导斜杠.
function isSafeSkillName(name: any): boolean {
  if (typeof name !== 'string') return false;
  if (!name || name.includes('..')) return false;
  return /^[A-Za-z0-9._@/-]+$/.test(name);
}

// skills CLI 从 1.5.19 起要求 Node >= 22.20 (依赖 util.styleText), 而本机常跑 Node 18
// → 直接 `npx skills` 拉最新会在启动时崩 (SyntaxError: styleText).
// 这里按运行时 Node 版本选择: Node >= 22 用最新, 否则固定到兼容 Node 18 的 1.4.0.
function skillsCliPackage(): string {
  try {
    const major = Number(String(process.versions?.node || '').split('.')[0])
    if (Number.isFinite(major) && major >= 22) return 'skills'
  } catch { /* fallthrough */ }
  return 'skills@1.4.0'
}

function runNpxSkillsAdd(targetDir: string, skillName: string): Promise<any> {
  // --agent claude-code 指定只装到 .claude/skills/, --yes 跳过交互确认.
  // 不带 --agent 时 CLI 默认走 Universal (.agents/skills/), 不符合我们的扫描位置.
  // MOBIUS_SKILLS_PROXY 存在时为 npx 子进程注入 http(s)_proxy.
  // 通过 NO_PROXY 让 npm registry (npmmirror / npmjs.org) 直连, 只让 git clone github.com 走代理.
  const childEnv: any = { ...process.env };
  const proxyRaw = process.env.MOBIUS_SKILLS_PROXY;
  const proxy = proxyRaw && !/^(disabled|off|none|false)$/i.test(proxyRaw) ? proxyRaw : '';
  if (proxy) {
    childEnv.http_proxy = proxy;
    childEnv.https_proxy = proxy;
    childEnv.HTTP_PROXY = proxy;
    childEnv.HTTPS_PROXY = proxy;
    const noProxy = process.env.MOBIUS_SKILLS_NO_PROXY
      || 'registry.npmmirror.com,registry.npmjs.org,npmmirror.com,localhost,127.0.0.1';
    childEnv.no_proxy = noProxy;
    childEnv.NO_PROXY = noProxy;
  }
  return new Promise((resolve) => {
    const proc: any = spawn('npx', ['--yes', skillsCliPackage(), 'add', skillName, '--agent', 'claude-code', '--yes'], {
      cwd: targetDir, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'],
      // detached: true 让超时时能杀掉整个进程树 (npx 会 spawn git/node 子进程).
      detached: true,
    });
    let stdout = '', stderr = '';
    let settled = false;
    const finish = (r: any) => {
      if (settled) return; settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    proc.stdout.on('data', (d: any) => { stdout += d.toString(); });
    proc.stderr.on('data', (d: any) => { stderr += d.toString(); });
    proc.on('error', (err: any) => finish({ ok: false, code: -1, stdout, stderr: stderr + '\n' + err.message, timedOut: false }));
    proc.on('close', (code: any) => finish({ ok: code === 0, code, stdout, stderr, timedOut: false }));
    // 超时: 杀整个进程树 (-pid), 防止 npx / git clone 残留继续占用 & 后端 handler 永久挂起.
    const timer = setTimeout(() => {
      try { process.kill(-proc.pid); } catch {
        try { proc.kill('SIGKILL'); } catch {}
      }
      finish({
        ok: false, code: -1, stdout, timedOut: true,
        stderr: stderr + '\n[超时] npx skills add 超过 ' + Math.round(NPX_SKILLS_TIMEOUT_MS / 1000) + 's, 已终止. 多半是 git clone github.com 不通 (本机 GitHub 直连受限), 请在 .env 配置 MOBIUS_SKILLS_PROXY, 或改用"粘贴/上传 SKILL.md"方式安装.',
      });
    }, NPX_SKILLS_TIMEOUT_MS);
  });
}

// 把 URL 中的 user:pass@ 抹掉, 防止代理凭据被回写到 UI 错误信息.
function redactCreds(s: any): any {
  if (typeof s !== 'string') return s;
  return s.replace(/(https?:\/\/)[^:\s/@]+:[^@\s/]+@/g, '$1***:***@');
}

// 净化 npx skills CLI 的输出: 它用 ANSI 转义序列反复刷新 spinner 进度条
// (如 "Cloning repository..." 配合 ◑◒◐◓), 直接回写到 UI 是乱码且无意义.
// 剥离 ANSI 转义 + 压缩重复 spinner 行, 只保留有意义的错误文本.
function cleanNpxOutput(s: any): string {
  if (typeof s !== 'string') return '';
  let out = s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b[=>]/g, '');
  const lines = out.split(/\r?\n/).map((l: string) => l.trim()).filter(Boolean);
  const meaningful = lines.filter((l: string) =>
    !/[◑◒◐◓◜◝◞◟↻]/.test(l) && !/^Cloning repository\.+$/i.test(l));
  if (meaningful.length > 0) return meaningful.join('\n');
  return /Cloning/i.test(out) ? '正在克隆 GitHub 仓库 (耗时较长, 可能因网络卡住)' : '';
}

// npx skills add 超时 (毫秒). 本机无代理时 git clone github.com 可能永久挂起,
// 必须有上限, 否则后端 handler 永久阻塞 -> 前端 fetch 超时 -> "安装失败" 无明确原因.
const NPX_SKILLS_TIMEOUT_MS = Number(process.env.MOBIUS_SKILLS_TIMEOUT_MS) || 120000;

// 下载/解压 GitHub skill tarball 的超时上限.
const TARBALL_DOWNLOAD_TIMEOUT_MS = Number(process.env.MOBIUS_SKILLS_TARBALL_TIMEOUT_MS) || 60000;

// 用 curl 下载到本地文件 (跟随重定向, codeload.github.com 会 302 到 objects.githubusercontent.com).
function curlDownload(url: string, dest: string, timeoutMs: number): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const proc = spawn('curl', ['-sL', '--max-time', String(Math.max(1, Math.floor(timeoutMs / 1000))), '-o', dest, url], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (d: any) => { stderr += d.toString(); });
    proc.on('error', (err: any) => resolve({ ok: false, error: err.message }));
    proc.on('close', (code: any) => resolve(code === 0 ? { ok: true } : { ok: false, error: stderr.trim().slice(-500) || `curl exit ${code}` }));
  });
}

// 解析 owner/repo[@skill] → { owner, repo, skill }
function parseGithubPackage(skillName: string): { owner: string; repo: string; skill: string } | null {
  const m = String(skillName || '').trim().match(/^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)(?:@([A-Za-z0-9._-]+))?$/);
  if (!m) return null;
  return { owner: m[1], repo: m[2], skill: m[3] || m[2] };
}

// 从解压树里定位 skill 目录 (含 SKILL.md), 优先匹配 @skill 指定的名字.
function locateSkillDir(extractRoot: string, wantedSkill: string): string | null {
  const candidates: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const abs = path.join(dir, e.name);
      if (fs.existsSync(path.join(abs, 'SKILL.md'))) candidates.push(abs);
      walk(abs, depth + 1);
    }
  };
  walk(extractRoot, 0);
  if (candidates.length === 0) return null;
  // 优先目录名 === wantedSkill (或想去掉前缀), 其次第一个.
  const exact = candidates.find(d => path.basename(d).toLowerCase() === wantedSkill.toLowerCase());
  return exact || candidates[0];
}

// 从 GitHub 仓库 tarball 安装 (绕过 git clone github.com 被墙的问题).
// 依赖 api.github.com + codeload.github.com (这两个域名在受限网络下通常可达).
async function installViaTarball(skillsDir: string, skillName: string): Promise<{ ok: boolean; skill?: any; error?: string; source?: string }> {
  const pkg = parseGithubPackage(skillName);
  if (!pkg) return { ok: false, error: '无法解析 GitHub 包名 (应为 owner/repo 或 owner/repo@skill-name)' };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-tarball-'));
  try {
    // 1. 拿 default_branch (先试 main/master 各一次, 走 codeload; 失败再用 api.github.com)
    let branch = '';
    for (const guess of ['main', 'master']) {
      const probe = await curlDownload(`https://codeload.github.com/${pkg.owner}/${pkg.repo}/tar.gz/refs/heads/${guess}`, path.join(tmp, `probe-${guess}.tar.gz`), 20000);
      if (probe.ok) { branch = guess; break; }
      try { fs.unlinkSync(path.join(tmp, `probe-${guess}.tar.gz`)); } catch {}
    }
    if (!branch) {
      // codeload 探测失败, 退回 api.github.com 读 default_branch
      const apiUrl = `https://api.github.com/repos/${pkg.owner}/${pkg.repo}`;
      const apiFile = path.join(tmp, 'repo.json');
      const api = await curlDownload(apiUrl, apiFile, 15000);
      if (api.ok && fs.existsSync(apiFile)) {
        try {
          const j = JSON.parse(fs.readFileSync(apiFile, 'utf8'));
          branch = String(j?.default_branch || '');
        } catch {}
      }
    }
    if (!branch) branch = 'main';
    // 2. 下载 tarball
    const tarFile = path.join(tmp, 'repo.tar.gz');
    const dl = await curlDownload(`https://codeload.github.com/${pkg.owner}/${pkg.repo}/tar.gz/refs/heads/${branch}`, tarFile, TARBALL_DOWNLOAD_TIMEOUT_MS);
    if (!dl.ok) return { ok: false, error: `下载 GitHub 仓库失败: ${dl.error || '网络不可达'}` };
    // 3. 解压
    const extractDir = path.join(tmp, 'extract');
    fs.mkdirSync(extractDir, { recursive: true });
    try {
      extractArchiveFile(tarFile, extractDir, { maxBytes: 1024 * 1024 * 1024, maxFiles: 50000 });
    } catch (e: any) {
      return { ok: false, error: `解压失败: ${e?.message || e}` };
    }
    // 4. 定位 skill 目录 (解压后通常有单个顶层目录 <repo>-<branch>/)
    let base = extractDir;
    const topEntries = fs.readdirSync(extractDir, { withFileTypes: true });
    const topDirs = topEntries.filter(e => e.isDirectory());
    if (topDirs.length === 1) base = path.join(extractDir, topDirs[0].name);
    const srcDir = locateSkillDir(base, pkg.skill);
    if (!srcDir) return { ok: false, error: '未在仓库中找到 SKILL.md (该包可能不是 skill 仓库, 或 skill 名不匹配)' };
    const destDirName = path.basename(srcDir);
    const destDir = path.join(skillsDir, destDirName);
    // 5. 复制整个 skill 目录
    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    fs.cpSync(srcDir, destDir, { recursive: true });
    const skill = readSkillFromDir(destDir);
    if (!skill) return { ok: false, error: '已复制但读取 SKILL.md 失败' };
    return { ok: true, skill, source: `tarball@${pkg.owner}/${pkg.repo}@${branch}` };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

async function install({ userId, projectId, skillName }: any): Promise<any> {
  // 兜底净化: 用户可能粘贴完整命令 / GitHub URL (前端已实时净化, 这里对 API 直调再保险一次).
  skillName = normalizeSkillPackage(skillName) || String(skillName || '').trim();
  if (!isSafeSkillName(skillName)) {
    return { ok: false, error: 'skill 包名包含非法字符 (允许字符: A-Z a-z 0-9 . _ - @ /). 提示: 可直接粘贴 npx 安装命令或 GitHub URL, 系统会自动提取 owner/repo' };
  }
  let cwd, skillsDir;
  if (projectId) {
    cwd = userProjectCwd(userId, projectId);
    skillsDir = userProjectDir(userId, projectId);
  } else {
    cwd = userDefaultCwd(userId);
    skillsDir = userDefaultDir(userId);
  }
  ensureDir(cwd);
  const before = new Set(listSkillDirs(skillsDir).map(d => path.basename(d)));
  const result = await runNpxSkillsAdd(cwd, skillName);
  if (!result.ok) {
    // git clone github.com 常被墙/超时 → 尝试 tarball 降级 (api.github.com + codeload.github.com 通常可达).
    const looksLikeNetwork = /clone|github|fetch|ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|unable to access|Connection|timed out/i.test(result.stderr || result.stdout || '');
    if (looksLikeNetwork || result.timedOut) {
      const fallback = await installViaTarball(skillsDir, skillName);
      if (fallback.ok && fallback.skill) {
        const shaped = projectId ? shapeProject(fallback.skill, userId, projectId) : shapeUser(fallback.skill, userId);
        return { ok: true, skill: shaped, source: fallback.source, fallback: true };
      }
      // 降级也失败: 合并两个错误, 给用户最完整的诊断.
      const npxErr = result.timedOut
        ? (redactCreds(cleanNpxOutput(result.stderr) || '安装超时'))
        : redactCreds(('npx skills add 失败: ' + cleanNpxOutput(result.stderr || result.stdout || '').trim())).slice(-1200);
      return { ok: false, error: `${npxErr}\n(tarball 降级也失败: ${fallback.error || '未知原因'})`.slice(-2000), code: result.code };
    }
    // 非网络失败 (包名错误等): 保留原有提示.
    const cleaned = cleanNpxOutput(result.stderr || result.stdout || '').trim();
    const hint = 'npx skills add 失败' + (cleaned ? `: ${cleaned}` : '');
    return { ok: false, error: redactCreds(hint).slice(-2000), code: result.code };
  }
  const afterDirs = listSkillDirs(skillsDir);
  const newDirs = afterDirs.filter(d => !before.has(path.basename(d)));
  let skill = null;
  for (const d of newDirs) {
    const sk = readSkillFromDir(d);
    if (sk) { skill = sk; break; }
  }
  if (!skill) {
    // 更新场景: dirName 已存在, 用 basename(skillName) 兜底定位 (兼容 owner/repo@name 形式)
    const baseName = skillName.split('@').pop().split('/').pop();
    const guessed = path.join(skillsDir, baseName);
    if (fs.existsSync(guessed)) skill = readSkillFromDir(guessed);
  }
  if (!skill) {
    const dump = [
      `npx 执行成功 (exit=0), 但未在 ${skillsDir} 找到 SKILL.md.`,
      `提示: <package> 一般是 'owner/repo' 或 'owner/repo@skill-name' (例: vercel-labs/agent-skills).`,
      `--- npx stdout ---`, (result.stdout || '(empty)').trim(),
      `--- npx stderr ---`, (result.stderr || '(empty)').trim(),
    ].join('\n');
    return { ok: false, error: redactCreds(dump).slice(-4000), stdout: result.stdout, stderr: result.stderr };
  }
  const shaped = projectId ? shapeProject(skill, userId, projectId) : shapeUser(skill, userId);
  return { ok: true, skill: shaped, stdout: result.stdout };
}

// =====================================================================
// 技能市场 (NutshellAI) 接入: 本地来源旁路文件与导入.
// 只新增出入口, 不改 SKILL.md 存储/编辑方式; .mobius-market.json 不被 loader 读取.
// =====================================================================
const MARKET_META_FILE = '.mobius-market.json';

function readMarketMeta(dir: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, MARKET_META_FILE), 'utf8'));
  } catch {
    return null;
  }
}

function marketDirName(value: any, fallback: string): string {
  const cleaned = String(value || '')
    .trim()
    .replace(/[^\w一-鿿.-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return (cleaned || fallback || 'market-skill').slice(0, 80);
}

/**
 * 把市场解包后的技能目录安装到用户级/项目级.
 * 冲突策略:
 *   skip      默认, 已存在同名 → 返回 code=exists
 *   overwrite 仅覆盖同一市场来源 (sidecar provider/slug 相同), 不覆盖手写技能
 *   rename    自动追加 -2, -3 …
 */
function installFromMarket({
  userId, scope = 'user', projectId, sourceDir, desiredDirName, conflict = 'skip', meta = {},
}: any): any {
  if (!userId) return { ok: false, error: '缺少用户' };
  if (!sourceDir || !fs.existsSync(path.join(sourceDir, 'SKILL.md'))) {
    return { ok: false, error: '技能包缺少 SKILL.md' };
  }
  if (scope === 'project' && !projectId) return { ok: false, error: '缺少项目 id' };
  const parent = scope === 'project' ? userProjectDir(userId, projectId) : userDefaultDir(userId);
  ensureDir(parent);

  let dirName = marketDirName(desiredDirName || meta?.slug || meta?.name, 'market-skill');
  let destDir = path.join(parent, dirName);
  if (fs.existsSync(destDir)) {
    const existingMeta = readMarketMeta(destDir);
    const sameSource = existingMeta?.provider === 'nutshellai'
      && !!meta?.slug
      && existingMeta?.slug === meta.slug;
    if (conflict === 'overwrite' && sameSource) {
      fs.rmSync(destDir, { recursive: true, force: true });
    } else if (conflict === 'rename') {
      let index = 2;
      while (fs.existsSync(path.join(parent, `${dirName}-${index}`)) && index < 1000) index += 1;
      dirName = `${dirName}-${index}`;
      destDir = path.join(parent, dirName);
    } else {
      return { ok: false, code: 'exists', error: '同名技能已存在' };
    }
  }

  try {
    fs.cpSync(sourceDir, destDir, { recursive: true, force: true, dereference: false });
    fs.writeFileSync(
      path.join(destDir, MARKET_META_FILE),
      `${JSON.stringify(meta, null, 2)}\n`,
      'utf8',
    );
  } catch (error: any) {
    try { fs.rmSync(destDir, { recursive: true, force: true }); } catch { /* best effort */ }
    return { ok: false, error: `安装失败: ${error?.message || error}` };
  }

  const skill = readSkillFromDir(destDir);
  if (!skill) {
    try { fs.rmSync(destDir, { recursive: true, force: true }); } catch { /* best effort */ }
    return { ok: false, error: 'SKILL.md 解析失败' };
  }
  return {
    ok: true,
    dirName,
    market: readMarketMeta(destDir),
    skill: scope === 'project'
      ? shapeProject(skill, userId, projectId)
      : shapeUser(skill, userId),
  };
}

/** 用户级技能的市场来源映射: skillId → sidecar. */
function listMarketMetaForUser(userId: any): any[] {
  return listSkillDirs(userDefaultDir(userId))
    .map(dir => {
      const meta = readMarketMeta(dir);
      if (!meta) return null;
      const skill = readSkillFromDir(dir);
      return {
        id: encodeUserId(userId, path.basename(dir)),
        dirName: path.basename(dir),
        name: skill?.name || path.basename(dir),
        market: meta,
      };
    })
    .filter(Boolean);
}

/** 更新市场来源旁路文件 (导入记录 / 投稿幂等键 / 审核状态). */
function updateMarketMeta(id: any, patch: any): any {
  const dir = getSourceDir(id);
  if (!dir || !fs.existsSync(dir)) return { ok: false, error: '技能目录不存在' };
  const resolved = path.resolve(dir);
  const rootResolved = path.resolve(ROOT) + path.sep;
  if (!resolved.startsWith(rootResolved)) return { ok: false, error: '技能路径非法' };
  const current = readMarketMeta(resolved) || {};
  const next = { ...current, ...(patch || {}), updated_at: new Date().toISOString() };
  try {
    fs.writeFileSync(path.join(resolved, MARKET_META_FILE), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  } catch (error: any) {
    return { ok: false, error: `写入来源信息失败: ${error?.message || error}` };
  }
  return { ok: true, market: next };
}

/** 读取任意 skill 的源目录 (发布打包用); 越界/符号链接由调用方校验. */
function readSkillBundle(id: any): any | null {
  const sourceDir = getSourceDir(id);
  if (!sourceDir) return null;
  const resolved = path.resolve(sourceDir);
  const rootResolved = path.resolve(ROOT) + path.sep;
  if (!resolved.startsWith(rootResolved)) return null;
  if (!fs.existsSync(resolved)) return null;
  if (!fs.existsSync(path.join(resolved, 'SKILL.md'))) return null;
  return { dir: resolved, meta: readMarketMeta(resolved) };
}

export {
  ROOT,
  BUILTIN_ROOT,
  listForUser,
  listForProject,
  listForIssue,
  listBuiltin,
  listAll,
  findById,
  deleteById,
  deleteForProject,
  updateBody,
  install,
  importFromLocalPath,
  copyToScope,
  parseSkillId,
  getSourceDir,
  moveSkill,
  installFromMarket,
  listMarketMetaForUser,
  readSkillBundle,
  readMarketMeta,
  updateMarketMeta,
};
