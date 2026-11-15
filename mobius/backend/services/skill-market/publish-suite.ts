/**
 * skill-market/publish-suite.ts — 本地组套件 + 投稿到市场 (v0.6, 2026-11-15).
 *
 * 流程 (完善自用户需求):
 *   1. 创建套件: 用户从自己的技能里挑成员, 指定 slug/名称/摘要/许可证/目录结构 →
 *      写入本地 SuiteRecord (与市场安装的套件同一份记录, 管理中心/分组展示直接复用).
 *   2. 投稿: 校验每个成员都已发布过市场 (拿到市场 slug/version/sha256), 组装
 *      SuiteSubmission { manifest, folders, presentation } POST /suites/submissions,
 *      带 Idempotency-Key (内容哈希派生, 重试同键), 202 = 等待审核.
 *
 * 市场端约束 (v0.6 手册): 成员必须引用**已发布**技能的精确版本; available/facets
 * 等只读字段不可回传; 幂等键重试时内容必须一致.
 */
import crypto from 'crypto';
import { Skills } from '../../repositories/skills';
import { MarketError } from './errors';
import { marketFetch } from './http';
import {
  saveSuiteRecord,
  listSuiteRecords,
  findSuiteRecord,
  type SuiteRecord,
} from './suites';

export type SuiteMemberInput = { skill_id: string; path?: string };

export type CreateSuiteInput = {
  userId: string;
  slug: string;
  name: string;
  summary: string;
  license?: string;
  members: SuiteMemberInput[];
  folders?: Record<string, string>;
  presentation?: Record<string, unknown>;
};

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$/;

function cleanSlug(value: unknown): string {
  const slug = String(value || '').trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    throw new MarketError(400, 'invalid_slug', '套件 slug 需为 3-80 位小写字母数字与短横线');
  }
  return slug;
}

function cleanText(value: unknown, field: string, max: number, required = true): string {
  const text = String(value || '').trim();
  if (required && !text) throw new MarketError(400, 'invalid_request', `${field} 不能为空`);
  if (text.length > max) throw new MarketError(400, 'invalid_request', `${field} 过长 (≤${max})`);
  return text;
}

/** 成员路径: 相对目录, 不允许跳出套件根 / 重复. */
function memberPath(index: number, raw: unknown, dirName: string): string {
  let p = String(raw || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!p) p = dirName || `member-${index + 1}`;
  if (p.split('/').some(seg => seg === '.' || seg === '..')) {
    throw new MarketError(400, 'invalid_path', `成员路径不合法: ${p}`);
  }
  if (p.length > 200) throw new MarketError(400, 'invalid_path', '成员路径过长');
  return p;
}

/** 创建套件 (本地记录; 不投稿). 成员必须是自己的用户级技能. */
export function createLocalSuite(input: CreateSuiteInput): SuiteRecord {
  const slug = cleanSlug(input.slug);
  const name = cleanText(input.name, '套件名称', 120);
  const summary = cleanText(input.summary, '套件摘要', 2000);
  if (!Array.isArray(input.members) || input.members.length === 0) {
    throw new MarketError(400, 'invalid_request', '套件至少需要一个成员技能');
  }
  if (input.members.length > 500) {
    throw new MarketError(400, 'invalid_request', '套件成员最多 500 个');
  }

  const seenPaths = new Set<string>();
  const members: SuiteRecord['members'] = [];
  for (let i = 0; i < input.members.length; i++) {
    const m = input.members[i];
    const skill = Skills.findById(String(m.skill_id || ''));
    if (!skill) throw new MarketError(404, 'skill_not_found', `成员技能不存在: ${m.skill_id}`);
    if (skill.scope !== 'user' || String(skill.owner_id) !== String(input.userId)) {
      throw new MarketError(403, 'skill_forbidden', `只能把自己的用户级技能加入套件: ${skill.name || m.skill_id}`);
    }
    const dirName = String((skill as any).dir_name || skill.name || '').trim() || `skill-${i + 1}`;
    const path = memberPath(i, m.path, dirName);
    if (seenPaths.has(path)) throw new MarketError(400, 'invalid_request', `成员路径重复: ${path}`);
    seenPaths.add(path);
    members.push({
      path,
      slug: String((skill as any).slug || '').trim(),
      version: '',
      sha256: '',
      skill_id: String(skill.id),
      dir_name: dirName,
    });
  }

  const folders: Record<string, string> = {};
  for (const [folder, content] of Object.entries(input.folders || {})) {
    const key = String(folder || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || '.';
    if (key.split('/').some(seg => seg === '.' || seg === '..' && key !== '.')) continue;
    folders[key] = String(content || '').slice(0, 8000);
  }

  const existing = findSuiteRecord(input.userId, slug, 'user');
  if (existing) throw new MarketError(409, 'suite_exists', '同名套件已存在, 请换一个 slug');

  const record: SuiteRecord = {
    provider: 'medbuddy',
    slug,
    version: '0.0.0-local', // 本地未投稿版本; 投稿通过后由市场审核版本覆盖
    name,
    summary,
    license: String(input.license || 'MIT').trim() || 'MIT',
    publisher: undefined,
    sha256: '', // 本地组包没有市场签名, 投稿时按成员 pins 计算
    scope: 'user',
    installed_at: new Date().toISOString(),
    members,
    folders,
    ...(input.presentation ? { presentation: input.presentation } as any : {}),
  } as SuiteRecord;
  saveSuiteRecord(input.userId, record);
  return record;
}

export type SubmitSuiteInput = {
  userId: string;
  slug: string;
  version: string;
};

/** 投稿套件到市场. 每个成员必须是已发布技能 (有市场 slug/version/sha256). */
export async function submitSuite(input: SubmitSuiteInput) {
  const slug = cleanSlug(input.slug);
  const version = String(input.version || '').trim();
  if (!/^\d+\.\d+\.\d+(-[a-z0-9.-]+)?$/i.test(version)) {
    throw new MarketError(400, 'invalid_version', '版本号需为 semver (如 1.0.0)');
  }
  const record = findSuiteRecord(input.userId, slug, 'user');
  if (!record) throw new MarketError(404, 'suite_not_found', '未找到该本地套件');

  // 校验成员都已发布, 并从成员的市场元数据取精确 slug/version/sha256 (v0.6: 引用已发布技能).
  // readMarketMeta 直接返回 .mobius-market.json 的内容 (即 meta 本身就是市场元数据,
  // 没有 meta.market 嵌套); "已发布" = 有市场 slug+version+sha256 ——
  // 无论它是投稿通过的 (submission_status=approved) 还是从市场导入的 (imported), 市场上都存在该版本.
  const entries: Array<Record<string, string>> = [];
  const notPublished: string[] = [];
  for (const member of record.members) {
    const bundle = Skills.readSkillBundle(member.skill_id);
    const market = bundle?.meta;
    const published = !!(market && market.slug && market.version && market.sha256);
    if (!published) { notPublished.push(member.dir_name || member.skill_id); continue }
    entries.push({
      kind: 'skill',
      path: member.path,
      slug: String(market.slug),
      version: String(market.version),
      sha256: String(market.sha256),
    });
  }
  if (notPublished.length > 0) {
    throw new MarketError(
      409,
      'member_not_published',
      `以下成员尚未发布到市场, 请先发布再投稿套件: ${notPublished.join('、')}`,
    );
  }
  if (entries.length === 0) throw new MarketError(400, 'invalid_request', '套件没有可投稿的成员');

  const manifest: Record<string, unknown> = {
    slug,
    version,
    name: record.name || slug,
    summary: record.summary || '',
    license: record.license || 'MIT',
    entries,
  };
  const payload: Record<string, unknown> = {
    manifest,
    folders: record.folders || {},
  };
  if ((record as any).presentation && Object.keys((record as any).presentation).length > 0) {
    payload.presentation = (record as any).presentation;
  }

  // 幂等键 = 内容哈希: 同一份清单重试共用一个键 (v0.6 手册: 超时重试保留同键).
  const idempotencyKey = crypto
    .createHash('sha256')
    .update(`${slug}:${version}:${JSON.stringify(payload)}`)
    .digest('hex')
    .slice(0, 48);

  let response: Response;
  try {
    response = await marketFetch('/suites/submissions', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (error: any) {
    if (error instanceof MarketError) throw error;
    throw new MarketError(502, 'market_unreachable', `套件投稿失败: ${error?.message || error}`);
  }

  const text = await response.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
  if (!response.ok) {
    const code = data?.error?.code || `http_${response.status}`;
    const message = data?.error?.message || text.slice(0, 200) || '套件投稿失败';
    throw new MarketError(response.status >= 500 ? 502 : response.status, code, message);
  }

  // 202 = 等待审核. 投稿后把记录版本对齐到投稿版本, 并记投稿状态.
  record.version = version;
  record.installed_at = new Date().toISOString();
  (record as any).submission = {
    id: String(data?.submissionId || ''),
    status: String(data?.status || 'pending_review'),
    submitted_at: new Date().toISOString(),
    idempotency_key: idempotencyKey,
  };
  saveSuiteRecord(input.userId, record);

  return { submission: data, suite: record, idempotency_key: idempotencyKey };
}

/** 列出本地套件 (含投稿状态), 供管理中心/套件管理页显示. */
export function listLocalSuites(userId: string) {
  return listSuiteRecords(userId).filter(record => record.scope === 'user');
}
