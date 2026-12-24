/**
 * skill-market/publish.ts — 把本地技能投稿到 NutshellAI 技能市场.
 *
 * 流程:
 *   本地技能目录 → 生成 manifest.json → 打包 ZIP → SHA-256 →
 *   POST /skills/submissions (multipart + Idempotency-Key) → 保存投稿状态.
 * 市场侧是「提交审核」模型, 审核通过后才进入公开目录.
 */
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { Skills } from '../../repositories/skills';
import { getMarketConfig } from './config';
import { marketFetch, marketJson } from './http';
import { assertSlug, assertVersion } from './catalog';
import { sha256Hex } from './verify';
import { MarketError } from './errors';

const TMP_ROOT = path.join('/data', 'protected_data', 'skill-market', 'tmp');
const ZIP_SCRIPT = path.join(__dirname, 'zip_dir.py');
const PYTHON = process.env.MOBIUS_PYTHON_BIN || process.env.PYTHON_BIN || 'python3';
const MANIFEST_SCHEMA = 'nutshell.skill-manifest.v2';

export type PublishInput = {
  userId: string;
  skillId: string;
  slug: string;
  version: string;
  license: string;
  name?: string;
  summary?: string;
  categories?: string[];
};

function makeWorkDir(): string {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_ROOT, 'publish-'));
}

function buildManifest(input: {
  slug: string;
  name: string;
  version: string;
  summary: string;
  license: string;
  categories: string[];
  capabilities: string[];
}): Record<string, unknown> {
  return {
    schema: MANIFEST_SCHEMA,
    slug: input.slug,
    name: input.name,
    version: input.version,
    summary: input.summary,
    localizations: {
      en: { name: input.name, summary: input.summary },
      'zh-CN': { name: input.name, summary: input.summary },
    },
    categories: input.categories,
    capabilities: input.capabilities,
    permissions: [],
    // 与市场现有样例 (academic-figure-generator) 保持同构; 审核侧可再调整.
    riskLevel: 'moderate',
    publisher: 'mobius',
    license: input.license,
    compatibility: {
      nutshell: '>=1.0.0',
      platforms: ['darwin', 'linux', 'windows'],
      architectures: ['amd64', 'arm64'],
    },
  };
}

function zipDirectory(sourceDir: string, outZip: string): void {
  const result = spawnSync(PYTHON, [ZIP_SCRIPT, sourceDir, outZip, '[]'], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
    timeout: 120_000,
  });
  if (result.error) throw new MarketError(500, 'zip_failed', `打包失败: ${result.error.message}`);
  if (result.status !== 0) {
    throw new MarketError(422, 'invalid_package', String(result.stderr || '技能打包失败').slice(0, 500));
  }
}

function idempotencyKey(slug: string, version: string, sha256: string): string {
  const key = `mobius-${slug}-${version}-${sha256.slice(0, 16)}`
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .slice(0, 128);
  return /^[A-Za-z0-9]/.test(key) ? key : `mobius-${key}`.slice(0, 128);
}

function readSubmissionError(data: any, status: number): MarketError {
  const code = data?.error?.code || `http_${status}`;
  const message = data?.error?.message || '技能投稿失败';
  return new MarketError(status, String(code), String(message));
}

export async function publishSkill(input: PublishInput) {
  const config = getMarketConfig();
  if (!config.configured) {
    throw new MarketError(503, 'market_not_configured', '技能市场未配置应用密钥');
  }

  const skill = Skills.findById(input.skillId);
  if (!skill) throw new MarketError(404, 'skill_not_found', '技能不存在');
  if (skill.scope !== 'user' || String(skill.owner_id) !== String(input.userId)) {
    throw new MarketError(403, 'skill_forbidden', '只能发布你自己的用户级技能');
  }
  const bundle = Skills.readSkillBundle(input.skillId);
  if (!bundle) throw new MarketError(404, 'skill_not_found', '技能目录不存在');

  const slug = assertSlug(input.slug);
  const version = assertVersion(input.version);
  const license = String(input.license || '').trim();
  if (!license) throw new MarketError(400, 'license_required', '请填写许可证');
  const name = String(input.name || skill.name || '').trim() || slug;
  const summary = String(input.summary || skill.description || name).trim().slice(0, 2000);
  const existingMeta = bundle.meta || {};
  // 市场要求 categories 必填 1-16 个; 未提供时给一个合法默认值, 避免 422.
  const categories = (Array.isArray(input.categories) ? input.categories : [])
    .map(value => String(value || '').trim())
    .filter(Boolean)
    .slice(0, 16);
  if (categories.length === 0) categories.push('research');
  // 市场要求 capabilities 必填 1-32 个; 导入技能沿用原能力, 本地技能至少用 slug 占位.
  const capabilities = (Array.isArray(existingMeta.capabilities) ? existingMeta.capabilities : [])
    .map((value: any) => String(value || '').trim())
    .filter(Boolean)
    .slice(0, 32);
  if (capabilities.length === 0) capabilities.push(slug);
  const manifest = buildManifest({
    slug,
    name,
    version,
    summary,
    license,
    categories,
    capabilities,
  });

  const workDir = makeWorkDir();
  try {
    const stageDir = path.join(workDir, 'skill');
    fs.mkdirSync(stageDir, { recursive: true });
    fs.cpSync(bundle.dir, stageDir, {
      recursive: true,
      dereference: false,
      filter: source => {
        const base = path.basename(source);
        return base !== '.mobius-market.json'
          && base !== 'manifest.json'
          && base !== '__pycache__';
      },
    });
    if (!fs.existsSync(path.join(stageDir, 'SKILL.md'))) {
      throw new MarketError(422, 'invalid_package', '技能目录缺少 SKILL.md');
    }
    fs.writeFileSync(path.join(stageDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    const zipPath = path.join(workDir, 'skill.zip');
    zipDirectory(stageDir, zipPath);
    const zipBuffer = fs.readFileSync(zipPath);
    const sha256 = sha256Hex(zipBuffer);

    // 同一 slug/version/内容复用幂等键; 内容变化则生成新键.
    const key = existingMeta?.submission_key && existingMeta?.submission_sha256 === sha256
      ? String(existingMeta.submission_key)
      : idempotencyKey(slug, version, sha256);

    // 发送前先持久化, 进程中断后重试仍沿用同一幂等键.
    // 注意: 不要把投稿 slug/version/sha256 写到顶层的市场来源字段 —— 本地技能
    // 投稿失败时会被误判为「来自市场」。来源身份只用导入时写入的 origin/slug/version.
    Skills.updateMarketMeta(input.skillId, {
      categories,
      submission_provider: 'nutshellai',
      submission_slug: slug,
      submission_version: version,
      submission_sha256: sha256,
      submission_key: key,
      submission_status: 'submitting',
      submission_submitted_at: new Date().toISOString(),
    });

    const form = new FormData();
    form.append(
      'metadata',
      new Blob([JSON.stringify({ slug, version, sha256 })], { type: 'application/json' }),
      'metadata.json',
    );
    form.append('package', new Blob([zipBuffer], { type: 'application/zip' }), 'package.zip');

    let response: Response;
    try {
      response = await marketFetch('/skills/submissions', {
        method: 'POST',
        headers: { 'Idempotency-Key': key, Accept: 'application/json' },
        body: form as any,
      });
    } catch (error: any) {
      if (error instanceof MarketError) {
        Skills.updateMarketMeta(input.skillId, { submission_status: 'error', submission_error: error.message });
        throw error;
      }
      throw new MarketError(502, 'market_unreachable', `技能投稿失败: ${error?.message || error}`);
    }

    const text = await response.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
    if (!response.ok) {
      const error = readSubmissionError(data, response.status);
      Skills.updateMarketMeta(input.skillId, {
        submission_status: 'error',
        submission_error: `${error.code}: ${error.message}`,
      });
      throw error;
    }

    const submissionId = String(data?.submissionId || '');
    const status = String(data?.status || 'pending_review');
    Skills.updateMarketMeta(input.skillId, {
      // 投稿即登记本次提交的 slug/version/sha256: 套件流程以这三者判"已发布",
      // 审核通过前是"审核中"而非"未发布" —— 否则成员行永远停在「发布」按钮.
      slug,
      version,
      sha256,
      submission_id: submissionId || existingMeta?.submission_id || null,
      submission_status: status,
      submission_error: null,
      submission_rejection: data?.rejection || null,
      submission_artifact: data?.artifact || null,
      submission_updated_at: new Date().toISOString(),
    });

    return {
      submission: data,
      manifest,
      sha256,
      idempotency_key: key,
    };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

export async function getSubmission(submissionId: string) {
  const id = String(submissionId || '').trim();
  if (!id) throw new MarketError(400, 'submission_id_required', '缺少投稿 id');
  return marketJson(`/submissions/${encodeURIComponent(id)}`);
}

/** 拉取某个技能的最新投稿状态, 并写回来源旁路文件. */
export async function refreshSkillSubmission(input: { userId: string; skillId: string }) {
  const skill = Skills.findById(input.skillId);
  if (!skill || skill.scope !== 'user' || String(skill.owner_id) !== String(input.userId)) {
    throw new MarketError(403, 'skill_forbidden', '只能查看你自己技能的投稿');
  }
  const bundle = Skills.readSkillBundle(input.skillId);
  const submissionId = bundle?.meta?.submission_id;
  if (!submissionId) return { submission: null, market: bundle?.meta || null };
  const submission = await getSubmission(String(submissionId));
  Skills.updateMarketMeta(input.skillId, {
    submission_status: submission?.status || bundle?.meta?.submission_status || null,
    submission_rejection: submission?.rejection || null,
    submission_artifact: submission?.artifact || null,
    submission_updated_at: new Date().toISOString(),
  });
  return { submission, market: Skills.readMarketMeta(bundle!.dir) };
}
