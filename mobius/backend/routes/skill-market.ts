/**
 * skill-market.ts — MedBuddy 技能市场 (公开目录 + 导入).
 *
 * 凭据只在服务端; 前端通过本路由访问市场, 不直连 MedBuddy.
 * 发布/投稿状态见后续 M2, 这里先提供浏览与导入.
 */
import express from 'express';
import { auth } from '../middleware/auth';
import { Projects } from '../repositories/projects';
import { Skills } from '../repositories/skills';
import { canContributeProjectContext } from '../services/access-control';
import { getPublicMarketConfig } from '../services/skill-market/config';
import { listCatalog, normalizeKind, getArtifact } from '../services/skill-market/catalog';
import { searchCatalog, getTaxonomy, type SearchKind } from '../services/skill-market/search';
import { createLocalSuite, submitSuite, listLocalSuites } from '../services/skill-market/publish-suite';
import { importMarketSkill } from '../services/skill-market/install';
import { publishSkill, getSubmission, refreshSkillSubmission } from '../services/skill-market/publish';
import { importSuite, uninstallSuite } from '../services/skill-market/install-suite';
import { listSuiteRecords } from '../services/skill-market/suites';
import { copySuite, updateSuiteAccess, exportSuite } from '../services/skill-market/suite-actions';
import { errorPayload } from '../services/skill-market/errors';

export const router = express.Router();

function sendError(res: express.Response, error: unknown): void {
  const { status, ...body } = errorPayload(error);
  if (status >= 500) {
    console.error('[skill-market]', (error as any)?.stack || error);
  }
  res.status(status).json(body);
}

router.get('/config', auth, (_req, res) => {
  res.json(getPublicMarketConfig());
});

router.get('/items', auth, async (req, res) => {
  try {
    const kind = normalizeKind(req.query.kind);
    const data = await listCatalog({
      kind,
      q: req.query.q ? String(req.query.q) : '',
      publisher: req.query.publisher ? String(req.query.publisher) : '',
      cursor: req.query.cursor ? String(req.query.cursor) : '',
      limit: Number(req.query.limit) || 20,
    });
    res.json({ kind, items: data.items, next_cursor: data.next_cursor });
  } catch (error) {
    sendError(res, error);
  }
});

// v0.6 (2026-11-15): Elasticsearch 相关性搜索 —— 中文可命中, 带分数/分类面.
// 与 /items (目录 cursor 翻页) 是两套分页, 不要混用: 这里 page/page_size + revision,
// 409 revision_changed 表示目录变了, 前端应清空翻页从第 1 页重查.
const SEARCH_KINDS: SearchKind[] = ['skills', 'suites'];
router.get('/search/:kind', auth, async (req, res) => {
  try {
    const kind = String(req.query.kind || req.params.kind || '') === 'suite'
      || String(req.params.kind) === 'suites' ? 'suites' : 'skills';
    if (!SEARCH_KINDS.includes(kind as SearchKind)) {
      res.status(400).json({ error: 'kind 只能是 skills / suites' });
      return;
    }
    const asArray = (value: unknown) => (Array.isArray(value) ? value : (value == null || value === '' ? [] : [value]));
    const data = await searchCatalog(kind as SearchKind, {
      q: req.query.q ? String(req.query.q) : '',
      discipline: asArray(req.query.discipline).map(String),
      task: asArray(req.query.task).map(String),
      method: asArray(req.query.method).map(String),
      output: asArray(req.query.output).map(String),
      platform: req.query.platform ? String(req.query.platform) : undefined,
      architecture: req.query.architecture ? String(req.query.architecture) : undefined,
      review_status: req.query.review_status ? String(req.query.review_status) : undefined,
      page: Number(req.query.page) || 1,
      page_size: Number(req.query.page_size) || 20,
      revision: req.query.revision ? String(req.query.revision) : undefined,
    });
    res.json(data);
  } catch (error) {
    sendError(res, error);
  }
});

// v0.6: 分类目录 (discipline/task/method/output 的 id + 中文标签), 前端筛选器用.
router.get('/taxonomy', auth, async (_req, res) => {
  try {
    res.json(await getTaxonomy());
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/items/:kind/:slug/versions/:version', auth, async (req, res) => {
  try {
    const kind = normalizeKind(req.params.kind);
    const detail = await getArtifact(kind, req.params.slug, req.params.version);
    res.json(detail);
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/import', auth, async (req, res) => {
  try {
    const user = (req as any).user;
    const body = (req.body || {}) as any;
    const kind = normalizeKind(body.kind);
    if (kind !== 'skill') {
      res.status(400).json({ error: { code: 'suite_not_supported', message: '套件导入将在下一阶段支持' } });
      return;
    }
    const scope = body.scope === 'project' ? 'project' : 'user';
    const projectId = scope === 'project' ? String(body.project_id || '').trim() : '';
    if (scope === 'project') {
      const project = projectId ? Projects.findById(projectId) : null;
      if (!project || !canContributeProjectContext(user, project)) {
        res.status(403).json({ error: { code: 'project_forbidden', message: '无权向该项目导入技能' } });
        return;
      }
    }
    const conflict = ['skip', 'overwrite', 'rename'].includes(body.conflict) ? body.conflict : 'skip';
    const result = await importMarketSkill({
      userId: String(user.id),
      scope,
      projectId,
      slug: String(body.slug || ''),
      version: String(body.version || ''),
      conflict,
    });
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});

/** 安装整套技能 (套件 ZIP + 逐个成员技能). */
router.post('/import-suite', auth, async (req, res) => {
  try {
    const user = (req as any).user;
    const body = (req.body || {}) as any;
    const scope = body.scope === 'project' ? 'project' : 'user';
    const projectId = scope === 'project' ? String(body.project_id || '').trim() : '';
    if (scope === 'project') {
      const project = projectId ? Projects.findById(projectId) : null;
      if (!project || !canContributeProjectContext(user, project)) {
        res.status(403).json({ error: { code: 'project_forbidden', message: '无权向该项目安装套件' } });
        return;
      }
    }
    const result = await importSuite({
      userId: String(user.id),
      scope,
      projectId,
      slug: String(body.slug || ''),
      version: String(body.version || ''),
    });
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});

/** 当前用户已安装的套件. */
// ===== 套件创建 + 投稿 (v0.6, 2026-11-15) =====
// 本地组套件 (从自己的技能挑成员) → 投稿 POST /suites/submissions (成员须已发布).

/** 列出本地套件 (含投稿状态). */
router.get('/suites/local', auth, (req, res) => {
  try {
    const user = (req as any).user;
    res.json({ suites: listLocalSuites(String(user.id)) });
  } catch (error) {
    sendError(res, error);
  }
});

/** 创建本地套件: 成员 = 自己的用户级技能, 路径 = 套件内相对目录. */
router.post('/suites/local', auth, async (req, res) => {
  try {
    const user = (req as any).user;
    const body = (req.body || {}) as any;
    const suite = createLocalSuite({
      userId: String(user.id),
      slug: String(body.slug || ''),
      name: String(body.name || ''),
      summary: String(body.summary || ''),
      license: body.license ? String(body.license) : undefined,
      members: Array.isArray(body.members) ? body.members : [],
      folders: body.folders && typeof body.folders === 'object' ? body.folders : undefined,
      presentation: body.presentation && typeof body.presentation === 'object' ? body.presentation : undefined,
    });
    res.json({ suite });
  } catch (error) {
    sendError(res, error);
  }
});

/** 投稿套件到市场 (202 = 等待审核; 幂等键由内容哈希派生, 重试同键). */
router.post('/suites/submit', auth, async (req, res) => {
  try {
    const user = (req as any).user;
    const body = (req.body || {}) as any;
    const result = await submitSuite({
      userId: String(user.id),
      slug: String(body.slug || ''),
      version: String(body.version || ''),
    });
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/suites/installed', auth, (req, res) => {
  const user = (req as any).user;
  res.json({ items: listSuiteRecords(String(user.id)) });
});

/** 卸载套件安装的成员技能. */
router.delete('/suites/:slug', auth, (req, res) => {
  try {
    const user = (req as any).user;
    const scope = req.query.scope === 'project' ? 'project' : req.query.scope === 'user' ? 'user' : undefined;
    const projectId = req.query.project_id ? String(req.query.project_id) : undefined;
    const result = uninstallSuite({ userId: String(user.id), slug: String(req.params.slug), scope, projectId });
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});

/** 整体复制套件到用户级或另一个项目. */
router.post('/suites/:slug/copy', auth, async (req, res) => {
  try {
    const user = (req as any).user;
    const body = (req.body || {}) as any;
    const targetScope = body.target_scope === 'project' ? 'project' : 'user';
    const targetProjectId = targetScope === 'project' ? String(body.target_project_id || '').trim() : '';
    if (targetScope === 'project') {
      const project = targetProjectId ? Projects.findById(targetProjectId) : null;
      if (!project || !canContributeProjectContext(user, project)) {
        res.status(403).json({ error: { code: 'project_forbidden', message: '无权向该项目复制套件' } });
        return;
      }
    }
    const result = copySuite({
      userId: String(user.id),
      slug: String(req.params.slug),
      sourceScope: body.source_scope === 'project' ? 'project' : body.source_scope === 'user' ? 'user' : undefined,
      sourceProjectId: body.source_project_id ? String(body.source_project_id) : undefined,
      targetScope,
      targetProjectId: targetScope === 'project' ? targetProjectId : undefined,
    });
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});

/** 批量修改套件成员权限/访客. */
router.post('/suites/:slug/access', auth, (req, res) => {
  try {
    const user = (req as any).user;
    const body = (req.body || {}) as any;
    const result = updateSuiteAccess({
      userId: String(user.id),
      user,
      slug: String(req.params.slug),
      scope: body.scope === 'project' ? 'project' : body.scope === 'user' ? 'user' : undefined,
      projectId: body.project_id ? String(body.project_id) : undefined,
      visibility: body.visibility,
      allowUserIds: Array.isArray(body.allow_user_ids) ? body.allow_user_ids.map(String) : undefined,
    });
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});

/** 导出整套套件为 ZIP. */
router.get('/suites/:slug/export', auth, async (req, res) => {
  let workDir = '';
  try {
    const user = (req as any).user;
    const scope = req.query.scope === 'project' ? 'project' : req.query.scope === 'user' ? 'user' : undefined;
    const projectId = req.query.project_id ? String(req.query.project_id) : undefined;
    const exported = exportSuite({
      userId: String(user.id),
      slug: String(req.params.slug),
      scope,
      projectId,
    });
    workDir = exported.workDir;
    res.download(exported.zipPath, exported.filename, () => {
      try { require('fs').rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
    });
  } catch (error) {
    if (workDir) {
      try { require('fs').rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    sendError(res, error);
  }
});

/** 当前用户已从市场导入的技能 (skillId → 来源/版本). */
router.get('/installed', auth, (req, res) => {
  const user = (req as any).user;
  res.json({ items: Skills.listMarketMetaForUser(user.id) });
});

/** 把本地用户级技能投稿到市场 (进入审核). */
router.post('/publish', auth, async (req, res) => {
  try {
    const user = (req as any).user;
    const body = (req.body || {}) as any;
    const result = await publishSkill({
      userId: String(user.id),
      skillId: String(body.skill_id || ''),
      slug: String(body.slug || ''),
      version: String(body.version || ''),
      license: String(body.license || ''),
      name: body.name ? String(body.name) : undefined,
      summary: body.summary ? String(body.summary) : undefined,
      categories: Array.isArray(body.categories) ? body.categories.map(String) : undefined,
    });
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});

/** 查询投稿状态 (Mobius 侧透传). */
router.get('/submissions/:id', auth, async (req, res) => {
  try {
    const submission = await getSubmission(String(req.params.id));
    res.json(submission);
  } catch (error) {
    sendError(res, error);
  }
});

/** 刷新某个技能的最新投稿状态并写回来源旁路文件. */
router.post('/publish/status', auth, async (req, res) => {
  try {
    const user = (req as any).user;
    const body = (req.body || {}) as any;
    const result = await refreshSkillSubmission({
      userId: String(user.id),
      skillId: String(body.skill_id || ''),
    });
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});
