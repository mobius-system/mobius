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
import { importMarketSkill } from '../services/skill-market/install';
import { publishSkill, getSubmission, refreshSkillSubmission } from '../services/skill-market/publish';
import { importSuite, uninstallSuite } from '../services/skill-market/install-suite';
import { listSuiteRecords } from '../services/skill-market/suites';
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
router.get('/suites/installed', auth, (req, res) => {
  const user = (req as any).user;
  res.json({ items: listSuiteRecords(String(user.id)) });
});

/** 卸载套件安装的成员技能. */
router.delete('/suites/:slug', auth, (req, res) => {
  try {
    const user = (req as any).user;
    const result = uninstallSuite({ userId: String(user.id), slug: String(req.params.slug) });
    res.json(result);
  } catch (error) {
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
