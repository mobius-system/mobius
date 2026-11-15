/**
 * skill-market/search.ts — v0.6 新增的 Elasticsearch 相关性搜索与分类目录.
 *
 * 与目录 (/skills, /suites) 的区别:
 *   目录   = 全量浏览, cursor 翻页, q 只是简单子串过滤 (中文常常 0 命中);
 *   搜索   = 受控词法相关性检索, page/page_size 翻页, revision 目录版本,
 *            命中带 score/concepts, 空结果/引擎故障有明确语义.
 * 前端搜索框应改走这里; 「加载更多」翻页沿用 page, 409 revision_changed 时回到第 1 页.
 */
import { marketJson } from './http';
import { MarketError } from './errors';

export type SearchKind = 'skills' | 'suites';

export type SearchFilters = {
  q?: string;
  discipline?: string[];
  task?: string[];
  method?: string[];
  output?: string[];
  platform?: string;
  architecture?: string;
  review_status?: string;
  page?: number;
  page_size?: number;
  revision?: string;
};

const MAX_ARRAY_FILTER = 16;

function cleanFilterArray(value: unknown, name: string): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(item => String(item || '').trim())
    .filter(Boolean)
    .slice(0, MAX_ARRAY_FILTER)
    .map(item => {
      if (item.length > 128) throw new MarketError(400, 'invalid_request', `${name} 筛选值过长`);
      return item;
    });
}

export async function searchCatalog(kind: SearchKind, filters: SearchFilters): Promise<any> {
  const params = new URLSearchParams();
  if (filters.q && filters.q.trim()) params.set('q', filters.q.trim().slice(0, 512));
  for (const [name, values] of [
    ['discipline', filters.discipline],
    ['task', filters.task],
    ['method', filters.method],
    ['output', filters.output],
  ] as const) {
    // 同类 OR、跨类 AND; explode=form → discipline=a&discipline=b
    for (const v of cleanFilterArray(values, name)) params.append(name, v);
  }
  if (filters.platform && ['darwin', 'linux', 'windows'].includes(filters.platform)) {
    params.set('platform', filters.platform);
  }
  if (filters.architecture && ['arm64', 'amd64'].includes(filters.architecture)) {
    params.set('architecture', filters.architecture);
  }
  if (filters.review_status && ['reviewed', 'needs-review'].includes(filters.review_status)) {
    params.set('review_status', filters.review_status);
  }
  const page = Math.min(50, Math.max(1, Number(filters.page) || 1));
  const pageSize = Math.min(50, Math.max(1, Number(filters.page_size) || 20));
  params.set('page', String(page));
  params.set('page_size', String(pageSize));
  if (filters.revision && String(filters.revision).trim()) {
    params.set('revision', String(filters.revision).trim().slice(0, 128));
  }
  return marketJson(`/search/${kind}?${params.toString()}`);
}

let taxonomyCache: { data: any; fetchedAt: number } | null = null;
const TAXONOMY_TTL_MS = 10 * 60 * 1000;

/** 分类目录 (discipline/task/method/output 的 id 与中文标签); 变化缓慢, 缓存 10 分钟. */
export async function getTaxonomy(force = false): Promise<any> {
  if (!force && taxonomyCache && Date.now() - taxonomyCache.fetchedAt < TAXONOMY_TTL_MS) {
    return taxonomyCache.data;
  }
  const data = await marketJson('/taxonomy');
  taxonomyCache = { data, fetchedAt: Date.now() };
  return data;
}
