/**
 * skill-market/download.ts — 下载 + SHA-256 + Ed25519 验签.
 *
 * 顺序严格按市场接入说明:
 *   1. 下载到暂存位置, 校验原始 ZIP 字节 SHA-256 (响应头 + 详情双重比对)
 *   2. 校验 keyId / signature / signature schema
 *   3. 技能直接验签; 套件先只读 COLLECTION.json 构造 members 再验签
 * 验签通过才把 ZIP 交给解包/安装流程.
 */
import fs from 'fs';
import path from 'path';
import { getArtifact, type MarketKind } from './catalog';
import { getMarketConfig } from './config';
import { marketFetch } from './http';
import { MarketError } from './errors';
import { readCollectionFromZip } from './archive';
import {
  assertSignature,
  sha256Hex,
  SKILL_SIGNATURE_SCHEMA,
  COLLECTION_SIGNATURE_SCHEMA,
  type CollectionMember,
} from './verify';

const TMP_ROOT = path.join('/data', 'protected_data', 'skill-market', 'tmp');

export type VerifiedArtifact = {
  kind: MarketKind;
  detail: any;
  sha256: string;
  zipPath: string;
  workDir: string;
  verifiedAt: string;
};

function makeWorkDir(): string {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_ROOT, 'artifact-'));
}

function header(response: Response, name: string): string {
  return String(response.headers.get(name) || '').trim();
}

function normalizeMembers(entries: any[]): CollectionMember[] {
  return (Array.isArray(entries) ? entries : [])
    .filter(entry => entry?.kind === 'skill')
    .map(entry => ({
      path: String(entry.path || ''),
      slug: String(entry.slug || ''),
      version: String(entry.version || ''),
      sha256: String(entry.sha256 || '').toLowerCase(),
    }));
}

export async function downloadVerifiedArtifact({
  kind,
  slug,
  version,
}: {
  kind: MarketKind;
  slug: string;
  version: string;
}): Promise<VerifiedArtifact> {
  const config = getMarketConfig();
  const detail = await getArtifact(kind, slug, version);
  const downloadPath = String(detail?.downloadPath || '');
  if (!downloadPath.startsWith('/open/v1/')) {
    throw new MarketError(502, 'invalid_download_path', '市场返回的下载地址不合法');
  }

  let response: Response;
  try {
    response = await marketFetch(downloadPath, { headers: { Accept: 'application/zip, application/json' } });
  } catch (error: any) {
    if (error instanceof MarketError) throw error;
    throw new MarketError(502, 'download_failed', `下载技能包失败: ${error?.message || error}`);
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let code = `http_${response.status}`;
    try { code = JSON.parse(text)?.error?.code || code; } catch { /* ignore */ }
    throw new MarketError(response.status, code, `下载技能包失败 (${response.status})`);
  }

  const declaredSize = Number(response.headers.get('content-length') || 0);
  if (declaredSize > config.maxDownloadBytes) {
    throw new MarketError(413, 'payload_too_large', '技能包超过大小限制');
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > config.maxDownloadBytes) {
    throw new MarketError(413, 'payload_too_large', '技能包超过大小限制');
  }

  const sha256 = sha256Hex(buffer);
  const detailSha = String(detail?.sha256 || '').toLowerCase();
  const headerSha = header(response, 'x-content-sha256').toLowerCase();
  if (!detailSha || sha256 !== detailSha || (headerSha && sha256 !== headerSha)) {
    throw new MarketError(422, 'digest_mismatch', '技能包 SHA-256 校验失败');
  }

  const keyId = header(response, 'x-nutshell-key-id');
  const signatureBase64 = header(response, 'x-nutshell-signature');
  const signatureSchema = header(response, 'x-nutshell-signature-schema');
  if (!keyId || !signatureBase64 || !signatureSchema) {
    throw new MarketError(422, 'missing_signature', '技能包缺少市场签名');
  }

  const workDir = makeWorkDir();
  const zipPath = path.join(workDir, 'artifact.zip');
  fs.writeFileSync(zipPath, buffer);

  try {
    if (kind === 'suite') {
      if (signatureSchema !== COLLECTION_SIGNATURE_SCHEMA) {
        throw new MarketError(422, 'unsupported_signature_schema', '套件签名格式不正确');
      }
      const collection = readCollectionFromZip(zipPath);
      const members = normalizeMembers(collection?.entries);
      assertSignature({
        schema: signatureSchema,
        keyId,
        signatureBase64,
        detail: { slug: String(detail.slug), version: String(detail.version), sha256 },
        members,
      });
      // 复核详情 entries 与包内 COLLECTION.json 的固定成员一致
      const detailMembers = normalizeMembers(detail?.entries);
      const sortKey = (list: CollectionMember[]) => list
        .map(item => `${item.path}\n${item.slug}\n${item.version}\n${item.sha256}`)
        .sort()
        .join('\n');
      if (sortKey(detailMembers) !== sortKey(members)) {
        throw new MarketError(422, 'manifest_mismatch', '套件成员与详情不一致');
      }
    } else {
      if (signatureSchema !== SKILL_SIGNATURE_SCHEMA) {
        throw new MarketError(422, 'unsupported_signature_schema', '技能签名格式不正确');
      }
      assertSignature({
        schema: signatureSchema,
        keyId,
        signatureBase64,
        detail: { slug: String(detail.slug), version: String(detail.version), sha256 },
      });
    }
  } catch (error) {
    fs.rmSync(workDir, { recursive: true, force: true });
    throw error;
  }

  return {
    kind,
    detail,
    sha256,
    zipPath,
    workDir,
    verifiedAt: new Date().toISOString(),
  };
}

export function cleanupWorkDir(workDir: string): void {
  if (!workDir) return;
  try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
}

/** 当前实现的临时根目录 (测试/排障用). */
export function marketplaceTempRoot(): string {
  return TMP_ROOT;
}
