import { api } from '../store'

export type MarketKind = 'skill' | 'suite'

export type MarketPublisher = { alias: string; channel: string }

export type MarketArtifact = {
  kind: MarketKind
  slug: string
  version: string
  name: string
  summary: string
  license: string
  publisher: MarketPublisher
  sha256: string
  sizeBytes: number
  downloadPath: string
  /** 套件封面插画 (市场端每个套件都有; 单个技能没有) */
  coverUrl?: string
  /** 套件的策展元数据: 学科 / 任务 / 输入产出 / 分阶段工作流 */
  presentation?: {
    discipline?: string
    tasks?: string[]
    artwork?: string
    inputs?: string[]
    outcomes?: string[]
    workflow?: Array<{
      title: string
      description?: string
      paths?: string[]
    }>
  }
  entries?: Array<{
    kind: 'folder' | 'skill'
    path: string
    slug?: string
    version?: string
    sha256?: string
    available?: boolean
  }>
}

export type MarketPage = {
  kind: MarketKind
  items: MarketArtifact[]
  next_cursor: string | null
}

export type MarketConfig = {
  configured: boolean
  provider: string
  display_name: string
  api_base: string
  client_id: string
  market_url: string
}

export type InstalledMarketSkill = {
  id: string
  dirName: string
  name: string
  market: {
    provider: string
    slug: string
    version: string
    sha256?: string
    imported_at?: string
    submission_id?: string | null
    submission_status?: string | null
    [key: string]: unknown
  }
}

export type ImportConflict = 'skip' | 'overwrite' | 'rename'

export function getSkillMarketConfig() {
  return api('/api/skill-market/config') as Promise<MarketConfig>
}

export function listSkillMarketItems(params: {
  kind: MarketKind
  q?: string
  publisher?: string
  cursor?: string | null
  limit?: number
}) {
  const query = new URLSearchParams()
  query.set('kind', params.kind)
  if (params.q) query.set('q', params.q)
  if (params.publisher) query.set('publisher', params.publisher)
  if (params.cursor) query.set('cursor', params.cursor)
  query.set('limit', String(params.limit || 20))
  return api(`/api/skill-market/items?${query.toString()}`) as Promise<MarketPage>
}

export function getSkillMarketArtifact(kind: MarketKind, slug: string, version: string) {
  return api(`/api/skill-market/items/${kind}/${encodeURIComponent(slug)}/versions/${encodeURIComponent(version)}`) as Promise<MarketArtifact>
}

/**
 * v0.6 相关性搜索 (Elasticsearch): 中文可命中, 带分数与分类面.
 * 与 listSkillMarketItems (目录 cursor 翻页) 是两套分页 —— 这里 page/page_size + revision;
 * revisionChanged=true 时目录变了, 应清空翻页从第 1 页重查 (对应 HTTP 409 revision_changed).
 * 搜索结果只是候选; 安装前详情仍走 getSkillMarketArtifact 查精确版本.
 */
export type MarketSearchPage = {
  schema?: string
  revision?: string
  taxonomyVersion?: string
  total: number
  page: number
  pageSize: number
  revisionChanged?: boolean
  items: MarketArtifact[]
  facets?: Record<string, unknown>
}

export function searchSkillMarketItems(params: {
  kind: MarketKind
  q?: string
  page?: number
  page_size?: number
  revision?: string | null
}) {
  const query = new URLSearchParams()
  // 后端代理接收 kind=skill|suite (目录口径), 转成搜索端点的 skills|suites
  query.set('kind', params.kind === 'suite' ? 'suites' : 'skills')
  if (params.q) query.set('q', params.q)
  query.set('page', String(params.page || 1))
  query.set('page_size', String(params.page_size || 20))
  if (params.revision) query.set('revision', params.revision)
  return api(`/api/skill-market/search/${params.kind === 'suite' ? 'suites' : 'skills'}?${query.toString()}`) as Promise<MarketSearchPage>
}

export function importSkillMarketArtifact(params: {
  kind: MarketKind
  slug: string
  version: string
  scope?: 'user' | 'project'
  projectId?: string
  conflict?: ImportConflict
}) {
  return api('/api/skill-market/import', {
    method: 'POST',
    body: JSON.stringify({
      kind: params.kind,
      slug: params.slug,
      version: params.version,
      scope: params.scope || 'user',
      project_id: params.projectId,
      conflict: params.conflict || 'skip',
    }),
  }) as Promise<{ skill: any; market: any; detail: MarketArtifact }>
}

export function listInstalledMarketSkills() {
  return api('/api/skill-market/installed') as Promise<{ items: InstalledMarketSkill[] }>
}

export type MarketSubmission = {
  submissionId: string
  kind: 'skill' | 'suite'
  slug: string
  version: string
  publisher: MarketPublisher
  status: 'pending_review' | 'published' | 'rejected'
  artifact?: MarketArtifact
  rejection?: { code: string; message: string }
}

export function publishSkillToMarket(params: {
  skillId: string
  slug: string
  version: string
  license: string
  name?: string
  summary?: string
  categories?: string[]
}) {
  return api('/api/skill-market/publish', {
    method: 'POST',
    body: JSON.stringify({
      skill_id: params.skillId,
      slug: params.slug,
      version: params.version,
      license: params.license,
      name: params.name,
      summary: params.summary,
      categories: params.categories,
    }),
  }) as Promise<{ submission: MarketSubmission; manifest: any; sha256: string; idempotency_key: string }>
}

export function getMarketSubmission(submissionId: string) {
  return api(`/api/skill-market/submissions/${encodeURIComponent(submissionId)}`) as Promise<MarketSubmission>
}

export function refreshSkillMarketSubmission(skillId: string) {
  return api('/api/skill-market/publish/status', {
    method: 'POST',
    body: JSON.stringify({ skill_id: skillId }),
  }) as Promise<{ submission: MarketSubmission | null; market: any }>
}

export type InstalledSuite = {
  provider: 'nutshellai'
  slug: string
  version: string
  name?: string
  summary?: string
  license?: string
  installed_at: string
  scope: 'user' | 'project'
  project_id?: string
  members: Array<{
    path: string
    slug: string
    version: string
    sha256: string
    skill_id: string
    dir_name: string
    reused?: boolean
  }>
  folders?: Record<string, string>
}

export function importSkillMarketSuite(params: {
  slug: string
  version: string
  scope?: 'user' | 'project'
  projectId?: string
}) {
  return api('/api/skill-market/import-suite', {
    method: 'POST',
    body: JSON.stringify({
      slug: params.slug,
      version: params.version,
      scope: params.scope || 'user',
      project_id: params.projectId,
    }),
  }) as Promise<{
    suite: InstalledSuite
    members: InstalledSuite['members']
    installed: InstalledSuite['members']
    reused: InstalledSuite['members']
  }>
}

export function listInstalledSkillMarketSuites() {
  return api('/api/skill-market/suites/installed') as Promise<{ items: InstalledSuite[] }>
}

export function uninstallSkillMarketSuite(slug: string, location?: { scope?: 'user' | 'project'; projectId?: string }) {
  const query = new URLSearchParams()
  if (location?.scope) query.set('scope', location.scope)
  if (location?.projectId) query.set('project_id', location.projectId)
  const suffix = query.toString() ? `?${query.toString()}` : ''
  return api(`/api/skill-market/suites/${encodeURIComponent(slug)}${suffix}`, { method: 'DELETE' }) as Promise<{
    removed: number
    skipped: string[]
  }>
}

export function copyInstalledSuite(params: {
  slug: string
  sourceScope?: 'user' | 'project'
  sourceProjectId?: string
  targetScope: 'user' | 'project'
  targetProjectId?: string
}) {
  return api(`/api/skill-market/suites/${encodeURIComponent(params.slug)}/copy`, {
    method: 'POST',
    body: JSON.stringify({
      source_scope: params.sourceScope,
      source_project_id: params.sourceProjectId,
      target_scope: params.targetScope,
      target_project_id: params.targetProjectId,
    }),
  }) as Promise<{ suite: InstalledSuite; copied: number; reused: number }>
}

export function updateInstalledSuiteAccess(params: {
  slug: string
  scope?: 'user' | 'project'
  projectId?: string
  visibility: string
  allowUserIds?: string[]
}) {
  return api(`/api/skill-market/suites/${encodeURIComponent(params.slug)}/access`, {
    method: 'POST',
    body: JSON.stringify({
      scope: params.scope,
      project_id: params.projectId,
      visibility: params.visibility,
      allow_user_ids: params.allowUserIds,
    }),
  }) as Promise<{ updated: number; skipped: string[]; total: number }>
}

export async function exportInstalledSuite(params: {
  slug: string
  scope?: 'user' | 'project'
  projectId?: string
}) {
  const token = localStorage.getItem('cc-token')
  const query = new URLSearchParams()
  if (params.scope) query.set('scope', params.scope)
  if (params.projectId) query.set('project_id', params.projectId)
  const suffix = query.toString() ? `?${query.toString()}` : ''
  const response = await fetch(`/api/skill-market/suites/${encodeURIComponent(params.slug)}/export${suffix}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  })
  if (!response.ok) {
    let message = `导出失败 (${response.status})`
    try {
      const data = await response.json()
      message = data?.error?.message || data?.error || message
    } catch { /* binary/empty */ }
    throw new Error(message)
  }
  const blob = await response.blob()
  const disposition = response.headers.get('content-disposition') || ''
  const nameMatch = disposition.match(/filename\*?=(?:UTF-8''|")?([^";]+)"?/i)
  const filename = nameMatch ? decodeURIComponent(nameMatch[1]) : `${params.slug}.zip`
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  URL.revokeObjectURL(url)
}

export type SkillMarketBadge = {
  label: string
  tone: 'green' | 'amber' | 'red' | 'purple' | 'muted'
}

/** 技能列表统一分组: 套件作为一级分组, 其余技能平铺. */
export type SkillSuiteGroup<T> = {
  key: string
  suite: any | null
  skills: T[]
}

export function groupSkillsBySuite<T extends { market?: any }>(skills: T[]): SkillSuiteGroup<T>[] {
  const groups: SkillSuiteGroup<T>[] = []
  const suiteMap = new Map<string, SkillSuiteGroup<T>>()
  for (const skill of skills) {
    const market = skill?.market
    const suite = market?.suite
      || (Array.isArray(market?.suites) && market.suites.length > 0 ? market.suites[0] : null)
    if (suite?.slug) {
      let group = suiteMap.get(suite.slug)
      if (!group) {
        group = { key: `suite:${suite.slug}`, suite, skills: [] }
        suiteMap.set(suite.slug, group)
        groups.push(group)
      }
      group.skills.push(skill)
    } else {
      groups.push({ key: `skill:${(skill as any).id}`, suite: null, skills: [skill] })
    }
  }
  return groups
}

/** 套件成员在分组内显示的目录 (例如 01-故事与提纲). */
export function suiteMemberFolder(market: any): string {
  const path = String(market?.suite?.path || '')
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
}

export const MARKET_TONE_STYLE: Record<SkillMarketBadge['tone'], { color: string; background: string }> = {
  green: { color: '#10b981', background: 'rgba(16,185,129,.12)' },
  amber: { color: '#f59e0b', background: 'rgba(245,158,11,.12)' },
  red: { color: '#ef4444', background: 'rgba(239,68,68,.12)' },
  purple: { color: '#a855f7', background: 'rgba(168,85,247,.12)' },
  muted: { color: 'var(--text-muted)', background: 'rgba(148,163,184,.12)' },
}

/**
 * 技能列表/会话 Skill 面板统一来源徽标:
 *   待审核 / 已发布 / 已驳回 / 提交失败
 *   来自套件 · 名称
 *   来自市场 vX (仅导入技能, 必须有 origin/imported_at, 避免投稿失败被误判)
 * 本地技能返回 null, 由调用方显示「未发布」.
 */
export function skillMarketBadge(market: any): SkillMarketBadge | null {
  if (!market) return null
  const status = String(market.submission_status || '')
  if (status === 'pending_review' || status === 'submitting') return { label: '待审核', tone: 'amber' }
  if (status === 'published') return { label: '已发布', tone: 'green' }
  if (status === 'rejected') return { label: '已驳回', tone: 'red' }
  if (status === 'error') return { label: '提交失败', tone: 'red' }
  if (market.suite) return { label: `来自套件 · ${market.suite.name || market.suite.slug || '套件'}`, tone: 'purple' }
  if (market.origin === 'skill' || market.imported_at) return { label: `来自市场 v${market.version || ''}`.trim(), tone: 'green' }
  return null
}

export function formatMarketBytes(bytes?: number) {
  const value = Number(bytes) || 0
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`
  if (value >= 1024) return `${Math.round(value / 1024)} KB`
  return `${value} B`
}
