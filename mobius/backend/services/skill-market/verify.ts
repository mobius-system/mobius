/**
 * skill-market/verify.ts — 市场签名校验.
 *
 * 接入说明要求:
 *   技能: schema, slug, version, sha256 (固定字段顺序, UTF-8, 无空格换行)
 *   套件: 同上 + members[] (path, slug, version, sha256), 按 path 的 UTF-8 字节升序
 * 签名算法 Ed25519, 公钥为 base64 原始 32 字节.
 */
import crypto from 'crypto';
import { findSigningKey } from './config';
import { MarketError } from './errors';

export const SKILL_SIGNATURE_SCHEMA = 'nutshell.skill-signature.v1';
export const COLLECTION_SIGNATURE_SCHEMA = 'nutshell.skill-collection-signature.v1';

// Ed25519 SubjectPublicKeyInfo DER 前缀: 0x302a300506032b6570032100 + 32 字节公钥
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export type SkillSignatureInput = { slug: string; version: string; sha256: string };
export type CollectionMember = { path: string; slug: string; version: string; sha256: string };

export function sha256Hex(input: Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function compactJson(value: Record<string, unknown>): string {
  return JSON.stringify(value);
}

export function buildSkillSignaturePayload({ slug, version, sha256 }: SkillSignatureInput): string {
  return compactJson({ schema: SKILL_SIGNATURE_SCHEMA, slug, version, sha256 });
}

/** members 按 path 的 UTF-8 字节升序; 字段顺序固定 path, slug, version, sha256. */
export function buildCollectionSignaturePayload(
  { slug, version, sha256 }: SkillSignatureInput,
  members: CollectionMember[],
): string {
  const normalized = members
    .map(member => ({ path: member.path, slug: member.slug, version: member.version, sha256: member.sha256 }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
  return compactJson({
    schema: COLLECTION_SIGNATURE_SCHEMA,
    slug,
    version,
    sha256,
    members: normalized,
  });
}

function loadPublicKey(keyId: string) {
  const trusted = findSigningKey(keyId);
  if (!trusted) {
    throw new MarketError(422, 'unknown_signing_key', `未知的签名密钥: ${keyId}`);
  }
  const raw = Buffer.from(trusted.publicKey, 'base64');
  if (raw.length !== 32) {
    throw new MarketError(500, 'invalid_signing_key', `签名公钥长度不正确: ${keyId}`);
  }
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

export function verifyEd25519Signature({
  keyId,
  signatureBase64,
  payload,
}: {
  keyId: string;
  signatureBase64: string;
  payload: string;
}): boolean {
  const key = loadPublicKey(keyId);
  let signature: Buffer;
  try {
    signature = Buffer.from(signatureBase64, 'base64');
  } catch {
    return false;
  }
  if (signature.length === 0) return false;
  return crypto.verify(null, Buffer.from(payload, 'utf8'), key, signature);
}

export type ArtifactSignatureCheck = {
  schema: string;
  keyId: string;
  signatureBase64: string;
  detail: { slug: string; version: string; sha256: string };
  members?: CollectionMember[];
};

export function assertSignature({ schema, keyId, signatureBase64, detail, members }: ArtifactSignatureCheck): void {
  let payload: string;
  if (schema === SKILL_SIGNATURE_SCHEMA) {
    payload = buildSkillSignaturePayload(detail);
  } else if (schema === COLLECTION_SIGNATURE_SCHEMA) {
    payload = buildCollectionSignaturePayload(detail, members || []);
  } else {
    throw new MarketError(422, 'unsupported_signature_schema', `不支持的签名格式: ${schema}`);
  }
  if (!verifyEd25519Signature({ keyId, signatureBase64, payload })) {
    throw new MarketError(422, 'signature_mismatch', '技能包签名校验失败');
  }
}
