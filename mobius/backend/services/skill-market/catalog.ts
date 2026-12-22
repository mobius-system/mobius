/** 技能市场目录: 游标翻页 / 精确版本. 只读, 不落盘. */
import { marketJson } from './http';
import { MarketError } from './errors';

export type MarketKind = 'skill' | 'suite';

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const VERSION_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function normalizeKind(value: unknown): MarketKind {
  return value === 'suite' ? 'suite' : 'skill';
}

export function assertSlug(slug: unknown): string {
  const value = String(slug || '');
  if (!SLUG_RE.test(value)) throw new MarketError(400, 'invalid_slug', '技能标识 (slug) 不合法');
  return value;
}

export function assertVersion(version: unknown): string {
  const value = String(version || '');
  if (!VERSION_RE.test(value)) throw new MarketError(400, 'invalid_version', '版本号必须是 SemVer 2.0.0');
  return value;
}

export type CatalogQuery = {
  kind: MarketKind;
  q?: string;
  publisher?: string;
  cursor?: string;
  limit?: number;
};

export async function listCatalog({ kind, q, publisher, cursor, limit }: CatalogQuery) {
  const params = new URLSearchParams();
  params.set('limit', String(Math.min(100, Math.max(1, Number(limit) || 20))));
  if (q && String(q).trim()) params.set('q', String(q).trim().slice(0, 128));
  if (publisher && String(publisher).trim()) params.set('publisher', String(publisher).trim().slice(0, 120));
  if (cursor) params.set('cursor', String(cursor).slice(0, 2048));
  const data = await marketJson(`${kind === 'suite' ? '/suites' : '/skills'}?${params.toString()}`);
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    next_cursor: data?.nextCursor || null,
  };
}

export async function getArtifact(kind: MarketKind, slugInput: unknown, versionInput: unknown) {
  const slug = assertSlug(slugInput);
  const version = assertVersion(versionInput);
  const base = kind === 'suite' ? '/suites' : '/skills';
  return marketJson(`${base}/${encodeURIComponent(slug)}/versions/${encodeURIComponent(version)}`);
}
