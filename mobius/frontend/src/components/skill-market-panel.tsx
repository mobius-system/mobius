import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  Package,
  RefreshCw,
  Search,
  ShieldCheck,
  Store,
  Trash2,
  X,
} from 'lucide-react'
import { closeMobileSheet } from '../services/mobile-sheet'
import {
  formatMarketBytes,
  getSkillMarketArtifact,
  getSkillMarketConfig,
  importSkillMarketArtifact,
  importSkillMarketSuite,
  listInstalledMarketSkills,
  listInstalledSkillMarketSuites,
  listSkillMarketItems,
  searchSkillMarketItems,
  uninstallSkillMarketSuite,
  type ImportConflict,
  type InstalledMarketSkill,
  type InstalledSuite,
  type MarketArtifact,
  type MarketConfig,
  type MarketKind,
} from '../services/skill-market'

const PAGE_SIZE = 20
const SEARCH_DEBOUNCE_MS = 300

function artifactKey(item: MarketArtifact) {
  return `${item.kind}:${item.slug}:${item.version}`
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 在搜索结果里高亮命中的关键词 (不区分大小写, 空格分词). */
function HighlightText({ text, query }: { text: string; query: string }) {
  const tokens = Array.from(new Set(query.trim().split(/\s+/).filter(Boolean)))
  if (tokens.length === 0 || !text) return <>{text}</>
  const pattern = new RegExp(`(${tokens.map(escapeRegex).join('|')})`, 'gi')
  const parts = String(text).split(pattern)
  return (
    <>
      {parts.map((part, index) => (
        index % 2 === 1
          ? <mark key={index} className="rounded px-0.5 font-semibold" style={{ background: 'rgba(250,204,21,.30)', color: 'inherit' }}>{part}</mark>
          : part
      ))}
    </>
  )
}

function PublisherLabel({ item }: { item: MarketArtifact }) {
  return (
    <span className="truncate text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
      {item.publisher?.alias || '未知发布者'}
    </span>
  )
}

function StatusChip({ installed, revoked }: { installed?: InstalledMarketSkill; revoked?: boolean }) {
  if (revoked) {
    return <span className="rounded px-1.5 py-0.5 text-[length:var(--fs-xs)]" style={{ background: 'rgba(239,68,68,.12)', color: 'var(--text-danger)' }}>版本已撤销</span>
  }
  if (installed) {
    return <span className="rounded px-1.5 py-0.5 text-[length:var(--fs-xs)]" style={{ background: 'rgba(16,185,129,.12)', color: 'var(--text-success)' }}>已导入 v{installed.market.version}</span>
  }
  return null
}

export function SkillMarketPanel() {
  const [config, setConfig] = useState<MarketConfig | null>(null)
  const [kind, setKind] = useState<MarketKind>('skill')
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [items, setItems] = useState<MarketArtifact[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  // 搜索态的目录 revision (v0.6): 翻页带上它, 目录变化时市场返回 409, 走回第 1 页.
  const [searchRevision, setSearchRevision] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [installed, setInstalled] = useState<Map<string, InstalledMarketSkill>>(new Map())
  const [installedSuites, setInstalledSuites] = useState<InstalledSuite[]>([])
  const [selected, setSelected] = useState<MarketArtifact | null>(null)
  const [uninstallTarget, setUninstallTarget] = useState<InstalledSuite | null>(null)
  const [uninstallingSuite, setUninstallingSuite] = useState(false)
  const [uninstallError, setUninstallError] = useState('')
  const [notice, setNotice] = useState('')
  const requestIdRef = useRef(0)

  const installedBySlug = useMemo(() => {
    const map = new Map<string, InstalledMarketSkill>()
    installed.forEach(item => map.set(item.market.slug, item))
    return map
  }, [installed])

  const installedSuitesBySlug = useMemo(() => {
    const map = new Map<string, InstalledSuite>()
    installedSuites.forEach(item => map.set(item.slug, item))
    return map
  }, [installedSuites])

  const refreshInstalled = useCallback(() => {
    listInstalledMarketSkills()
      .then(result => {
        const map = new Map<string, InstalledMarketSkill>()
        for (const item of result.items || []) map.set(item.id, item)
        setInstalled(map)
      })
      .catch(() => { /* 本地映射失败不阻塞市场浏览 */ })
  }, [])

  const refreshInstalledSuites = useCallback(() => {
    listInstalledSkillMarketSuites()
      .then(result => setInstalledSuites(result.items || []))
      .catch(() => { /* 套件记录失败不阻塞市场浏览 */ })
  }, [])

  useEffect(() => {
    getSkillMarketConfig()
      .then(setConfig)
      .catch(() => setConfig({
        configured: false,
        provider: 'nutshellai',
        display_name: 'NutshellAI 技能市场',
        api_base: '',
        client_id: '',
        market_url: 'https://live.nutshellai.cn/',
      }))
    refreshInstalled()
    refreshInstalledSuites()
  }, [refreshInstalled, refreshInstalledSuites])

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [query])

  // v0.6: 搜索走 Elasticsearch 相关性端点 (中文可命中, 带分数); 无关键词时浏览目录 (cursor 翻页).
  // 有词时翻页改用 page + revision; revision 变化 (409) 自动回第 1 页重查.
  const loadFirstPage = useCallback(async (nextKind: MarketKind, nextQuery: string) => {
    const requestId = requestIdRef.current + 1
    requestIdRef.current = requestId
    setLoading(true)
    setError('')
    try {
      if (nextQuery) {
        const page = await searchSkillMarketItems({ kind: nextKind, q: nextQuery, page: 1, page_size: PAGE_SIZE })
        if (requestIdRef.current !== requestId) return
        setItems(page.items || [])
        setSearchRevision(typeof page.revision === 'string' ? page.revision : null)
        // 搜索结果 total 可知, 有下一页 = page*page_size < total
        setCursor(page.total > PAGE_SIZE ? `page:2` : null)
      } else {
        const page = await listSkillMarketItems({ kind: nextKind, q: '', limit: PAGE_SIZE })
        if (requestIdRef.current !== requestId) return
        setItems(page.items || [])
        setSearchRevision(null)
        setCursor(page.next_cursor || null)
      }
    } catch (err: any) {
      if (requestIdRef.current !== requestId) return
      setItems([])
      setCursor(null)
      setSearchRevision(null)
      setError(err?.message || '技能市场加载失败')
    } finally {
      if (requestIdRef.current === requestId) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!config?.configured) return
    loadFirstPage(kind, debouncedQuery)
  }, [kind, debouncedQuery, config?.configured, loadFirstPage])

  const loadMore = async () => {
    if (!cursor || loadingMore) return
    setLoadingMore(true)
    setError('')
    try {
      if (debouncedQuery && cursor.startsWith('page:')) {
        const nextPage = Number(cursor.slice(5)) || 2
        const page = await searchSkillMarketItems({ kind, q: debouncedQuery, page: nextPage, page_size: PAGE_SIZE, revision: searchRevision })
        setItems(current => {
          const seen = new Set(current.map(artifactKey))
          return [...current, ...(page.items || []).filter(item => !seen.has(artifactKey(item)))]
        })
        const loaded = (nextPage - 1) * PAGE_SIZE + (page.items || []).length
        setCursor(loaded < page.total ? `page:${nextPage + 1}` : null)
      } else {
        const page = await listSkillMarketItems({ kind, q: '', cursor, limit: PAGE_SIZE })
        setItems(current => {
          const seen = new Set(current.map(artifactKey))
          return [...current, ...(page.items || []).filter(item => !seen.has(artifactKey(item)))]
        })
        setCursor(page.next_cursor || null)
      }
    } catch (err: any) {
      // 409 revision_changed: 目录变了, 清空翻页从第 1 页重查 (v0.6 手册第 4 节)
      if (/revision/i.test(String(err?.message || ''))) {
        setCursor(null)
        loadFirstPage(kind, debouncedQuery)
      } else {
        setError(err?.message || '加载更多失败')
      }
    } finally {
      setLoadingMore(false)
    }
  }

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 4000)
    return () => window.clearTimeout(timer)
  }, [notice])

  const openUninstallSuite = (suite: InstalledSuite) => {
    setUninstallError('')
    setUninstallTarget(suite)
  }

  const confirmUninstallSuite = async () => {
    if (!uninstallTarget) return
    const suite = uninstallTarget
    const label = suite.name || suite.slug
    setUninstallingSuite(true)
    setUninstallError('')
    try {
      await uninstallSkillMarketSuite(suite.slug, { scope: suite.scope, projectId: suite.project_id })
      refreshInstalledSuites()
      refreshInstalled()
      setNotice(`已卸载套件「${label}」，删除 ${suite.members.length} 个技能`)
      setUninstallTarget(null)
    } catch (err: any) {
      setUninstallError(err?.message || '卸载套件失败')
    } finally {
      setUninstallingSuite(false)
    }
  }

  if (!config) {
    return (
      <div data-testid="skill-market-panel" className="flex items-center justify-center gap-2 py-12 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
        <Loader2 className="h-4 w-4 animate-spin" /> 正在连接技能市场…
      </div>
    )
  }

  if (!config.configured) {
    return (
      <div data-testid="skill-market-panel" className="rounded-xl border p-6 text-center" style={{ borderColor: 'var(--border-color)', background: 'var(--bg-card)' }}>
        <Store className="mx-auto h-8 w-8" style={{ color: 'var(--text-muted)' }} />
        <strong className="mt-3 block text-[length:var(--fs-lg)]" style={{ color: 'var(--text-primary)' }}>技能市场尚未接入</strong>
        <p className="mt-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>请管理员在服务端配置 NutshellAI 技能市场应用密钥。</p>
      </div>
    )
  }

  return (
    <div data-testid="skill-market-panel" className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex rounded-lg border p-0.5" style={{ borderColor: 'var(--input-border)', background: 'var(--input-bg)' }}>
          {([['skill', '技能'], ['suite', '套件']] as const).map(([value, label]) => (
            <button
              key={value}
              type="button"
              onClick={() => { setKind(value); setItems([]); setCursor(null) }}
              className="rounded-md px-3 py-1 text-[length:var(--fs-sm)] transition-colors"
              style={kind === value ? { background: 'rgba(59,130,246,0.18)', color: '#60a5fa' } : { color: 'var(--text-muted)' }}
              data-testid={`skill-market-kind-${value}`}
            >{label}</button>
          ))}
        </div>
        <div className="relative min-w-[180px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2" style={{ color: 'var(--text-muted)' }} />
          <input
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder="搜索技能名称、摘要或标识"
            aria-label="搜索技能市场"
            data-testid="skill-market-search"
            className="h-8 w-full rounded-lg border pl-8 pr-2 text-[length:var(--fs-sm)] focus:outline-none"
            style={{ borderColor: 'var(--input-border)', background: 'var(--input-bg)', color: 'var(--text-primary)' }}
          />
        </div>
        <button
          type="button"
          onClick={() => { refreshInstalled(); refreshInstalledSuites(); loadFirstPage(kind, debouncedQuery) }}
          disabled={loading}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[length:var(--fs-sm)] transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-50"
          style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}
          title="刷新市场"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </button>
      </div>

      {notice && (
        <div className="flex items-center gap-1.5 rounded-lg border px-3 py-2 text-[length:var(--fs-sm)]" style={{ borderColor: 'rgba(16,185,129,.3)', background: 'rgba(16,185,129,.08)', color: 'var(--text-success)' }}>
          <CheckCircle2 className="h-4 w-4" /> {notice}
        </div>
      )}
      {error && (
        <div className="flex items-center gap-1.5 rounded-lg border px-3 py-2 text-[length:var(--fs-sm)]" style={{ borderColor: 'rgba(239,68,68,.3)', background: 'rgba(239,68,68,.08)', color: 'var(--text-danger)' }}>
          <AlertCircle className="h-4 w-4 flex-shrink-0" /> {error}
        </div>
      )}

      {kind === 'suite' && installedSuites.length > 0 && (
        <div className="rounded-xl border p-3" style={{ borderColor: 'var(--border-color)', background: 'var(--bg-card)' }} data-testid="installed-suites">
          <div className="mb-2 flex items-center justify-between">
            <strong className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-primary)' }}>已安装套件</strong>
            <span className="text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>{installedSuites.length}</span>
          </div>
          <div className="space-y-1">
            {installedSuites.map(suite => (
              <div key={`${suite.slug}:${suite.scope}:${suite.project_id || ''}`} className="flex items-center gap-2 rounded-lg border px-2 py-1.5" style={{ borderColor: 'var(--border-color)' }}>
                <Package className="h-3.5 w-3.5 flex-shrink-0" style={{ color: 'var(--accent-suite)' }} />
                <span className="min-w-0 flex-1 truncate text-[length:var(--fs-sm)]" style={{ color: 'var(--text-primary)' }}>
                  {suite.name || suite.slug}
                  <span className="ml-2 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
                    v{suite.version} · {suite.members.length} 个技能 · {suite.scope === 'user' ? '我的技能库' : `项目 ${String(suite.project_id || '').slice(0, 8)}`}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => openUninstallSuite(suite)}
                  title={`卸载套件：删除通过该套件安装的 ${suite.members.length} 个技能`}
                  className="inline-flex flex-shrink-0 items-center gap-1 rounded border px-2 py-0.5 text-[length:var(--fs-xs)] transition-colors hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-400"
                  style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}
                  data-testid={`uninstall-suite-${suite.slug}`}
                >
                  <Trash2 className="h-3 w-3" /> 卸载套件
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            <Loader2 className="h-4 w-4 animate-spin" /> 正在加载技能市场…
          </div>
        ) : items.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-12 text-center" style={{ color: 'var(--text-muted)' }}>
            <Package className="h-8 w-8" />
            <span className="text-[length:var(--fs-sm)]">{debouncedQuery ? '没有匹配的技能' : kind === 'suite' ? '暂无公开套件' : '暂无公开技能'}</span>
          </div>
        ) : items.map(item => {
          const installedItem = installedBySlug.get(item.slug)
          const installedSuite = installedSuitesBySlug.get(item.slug)
          const upToDate = installedItem && installedItem.market.version === item.version
          return (
            <button
              key={artifactKey(item)}
              type="button"
              onClick={() => setSelected(item)}
              data-testid={`skill-market-card-${item.slug}`}
              className="flex w-full items-start gap-3 rounded-xl border p-3 text-left transition-colors hover:bg-[var(--bg-card-hover)]"
              style={{ borderColor: 'var(--border-color)', background: 'var(--bg-card)' }}
            >
              {/* 套件封面插画 (市场端每个套件都带 coverUrl): 宽幅 16:9 横幅, 不是小方图;
                  单个技能没有封面, 保留图标位 */}
              {item.kind === 'suite' && item.coverUrl ? (
                <img
                  src={item.coverUrl}
                  alt=""
                  loading="lazy"
                  className="mt-0.5 h-14 w-[88px] flex-shrink-0 rounded-lg object-cover"
                  style={{ background: 'rgba(168,85,247,.12)' }}
                />
              ) : (
                <span className="mt-0.5 flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg" style={{ background: kind === 'suite' ? 'rgba(168,85,247,.12)' : 'rgba(59,130,246,.12)', color: kind === 'suite' ? 'var(--accent-suite)' : '#60a5fa' }}>
                  {kind === 'suite' ? <Package className="h-4 w-4" /> : <ShieldCheck className="h-4 w-4" />}
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <strong className="truncate text-[length:var(--fs-md)]" style={{ color: 'var(--text-primary)' }}>
                    <HighlightText text={item.name} query={debouncedQuery} />
                  </strong>
                  <span className="rounded px-1.5 py-0.5 text-[length:var(--fs-xs)]" style={{ background: 'rgba(255,255,255,.05)', color: 'var(--text-muted)' }}>v{item.version}</span>
                  <StatusChip installed={installedItem} />
                  {installedSuite && (
                    <span className="rounded px-1.5 py-0.5 text-[length:var(--fs-xs)]" style={{ background: 'rgba(168,85,247,.12)', color: 'var(--accent-suite)' }}>
                      已安装 v{installedSuite.version} · {installedSuite.members.length} 个技能
                    </span>
                  )}
                </span>
                <span className="mt-1 block line-clamp-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>
                  <HighlightText text={item.summary} query={debouncedQuery} />
                </span>
                <span className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
                  <PublisherLabel item={item} />
                  <span>{item.license || '未声明许可'}</span>
                  <span>{formatMarketBytes(item.sizeBytes)}</span>
                  {upToDate && <span style={{ color: 'var(--text-success)' }}>已是最新</span>}
                </span>
              </span>
              <ArrowUpRight className="mt-1 h-4 w-4 flex-shrink-0" style={{ color: 'var(--text-muted)' }} />
            </button>
          )
        })}
        {cursor && !loading && (
          <div className="flex justify-center py-2">
            <button
              type="button"
              onClick={loadMore}
              disabled={loadingMore}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[length:var(--fs-sm)] transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-50"
              style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}
              data-testid="skill-market-load-more"
            >
              {loadingMore ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
              加载更多
            </button>
          </div>
        )}
      </div>

      {uninstallTarget && (
        <SuiteUninstallDialog
          suite={uninstallTarget}
          busy={uninstallingSuite}
          error={uninstallError}
          onCancel={() => { if (!uninstallingSuite) setUninstallTarget(null) }}
          onConfirm={confirmUninstallSuite}
        />
      )}

      {selected && (
        <SkillMarketDetailModal
          artifact={selected}
          installed={installedBySlug.get(selected.slug)}
          installedSuite={installedSuitesBySlug.get(selected.slug)}
          installedSkillsBySlug={installedBySlug}
          highlightQuery={debouncedQuery}
          onClose={() => setSelected(null)}
          onMemberImported={() => { refreshInstalled(); refreshInstalledSuites() }}
          onImported={(name) => {
            refreshInstalled()
            setSelected(null)
            setNotice(`已导入「${name}」到我的技能`)
          }}
          onSuiteInstalled={(suite) => {
            refreshInstalled()
            refreshInstalledSuites()
            setSelected(null)
            setNotice(`已安装套件「${suite.name || suite.slug}」（${suite.members.length} 个技能）`)
          }}
          onRequestUninstallSuite={(suite) => {
            setSelected(null)
            openUninstallSuite(suite)
          }}
        />
      )}
    </div>
  )
}

function SkillMarketDetailModal({
  artifact,
  installed,
  installedSuite,
  installedSkillsBySlug,
  highlightQuery = '',
  onClose,
  onImported,
  onSuiteInstalled,
  onRequestUninstallSuite,
  onMemberImported,
}: {
  artifact: MarketArtifact
  installed?: InstalledMarketSkill
  installedSuite?: InstalledSuite
  installedSkillsBySlug: Map<string, InstalledMarketSkill>
  highlightQuery?: string
  onClose: () => void
  onMemberImported: () => void
  onImported: (name: string) => void
  onSuiteInstalled: (suite: InstalledSuite) => void
  onRequestUninstallSuite: (suite: InstalledSuite) => void
}) {
  const [detail, setDetail] = useState<MarketArtifact>(artifact)
  const [conflict, setConflict] = useState<ImportConflict>('skip')
  const [importing, setImporting] = useState(false)
  const [installingSuite, setInstallingSuite] = useState(false)
  const [importingMember, setImportingMember] = useState('')
  const [memberImported, setMemberImported] = useState<Set<string>>(new Set())
  const [memberNotice, setMemberNotice] = useState('')
  const [error, setError] = useState('')
  const [installing, setInstalling] = useState(false)

  useEffect(() => {
    setDetail(artifact)
    if (artifact.kind === 'suite') {
      getSkillMarketArtifact(artifact.kind, artifact.slug, artifact.version).then(setDetail).catch(() => {})
    }
  }, [artifact])

  // 下载 → 验签 → 解包 → 入库 的进度文案; 后端是单次请求, 这里按时间推进展示,
  // 不给用户一个「无反应」的按钮.
  useEffect(() => {
    if (!importing) { setInstalling(false); return }
    const timers = [
      window.setTimeout(() => setInstalling(true), 900),
    ]
    return () => timers.forEach(timer => window.clearTimeout(timer))
  }, [importing])

  const doImport = async () => {
    setImporting(true)
    setError('')
    try {
      const result = await importSkillMarketArtifact({
        kind: detail.kind,
        slug: detail.slug,
        version: detail.version,
        scope: 'user',
        conflict,
      })
      onImported(result?.skill?.name || detail.name)
    } catch (err: any) {
      const message = err?.message || '导入失败'
      setError(conflict === 'skip' && /已存在|exists/i.test(message)
        ? '同名技能已存在，请选择「重命名」或「覆盖同来源技能」后重试'
        : message)
    } finally {
      setImporting(false)
    }
  }

  const doInstallSuite = async () => {
    setInstallingSuite(true)
    setError('')
    try {
      const result = await importSkillMarketSuite({
        slug: detail.slug,
        version: detail.version,
        scope: 'user',
      })
      onSuiteInstalled(result.suite)
    } catch (err: any) {
      setError(err?.message || '套件安装失败')
    } finally {
      setInstallingSuite(false)
    }
  }

  const importMember = async (member: { slug?: string; version?: string }) => {
    if (!member.slug || !member.version || importingMember) return
    setImportingMember(member.slug)
    setError('')
    setMemberNotice('')
    try {
      await importSkillMarketArtifact({
        kind: 'skill',
        slug: member.slug,
        version: member.version,
        conflict: 'skip',
      })
      setMemberImported(previous => new Set(previous).add(member.slug!))
      setMemberNotice(`已单独导入「${member.slug}」，可在会话 Skill 选择中直接勾选使用`)
      onMemberImported()
    } catch (err: any) {
      setError(err?.message || '单独导入失败')
    } finally {
      setImportingMember('')
    }
  }

  const memberIsInstalled = (member: { slug?: string; version?: string }) => {
    if (member.slug && memberImported.has(member.slug)) return true
    const item = member.slug ? installedSkillsBySlug.get(member.slug) : undefined
    return !!item && String(item.market.version) === String(member.version)
  }

  // 传自己的遮罩根节点: closeMobileSheet 默认取全局首个 .mobius-sheet-panel,
  // 同页有别的弹层时退出动画会挂错元素 → 自己这层不淡出, 遮罩残留挡住页面.
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const close = () => closeMobileSheet(onClose, overlayRef.current)
  const members = (detail.entries || []).filter(entry => entry.kind === 'skill')
  const unavailableMembers = members.filter(member => member.available === false)
  // 已导入/已安装同版本时, 底部按钮必须反映真实状态, 不能继续显示「导入 / 安装」.
  const installedSameVersion = !!installed && String(installed.market.version || '') === String(detail.version)
  const installedSuiteSameVersion = !!installedSuite && String(installedSuite.version || '') === String(detail.version)

  return createPortal(
    <div ref={overlayRef} className="mobius-sheet-overlay easy-modal-overlay-in fixed inset-0 z-[100] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="技能详情" data-testid="skill-market-detail">
      <button type="button" className="absolute inset-0 bg-black/60 backdrop-blur-sm" aria-label="关闭技能详情" onClick={close} />
      <div className="mobius-sheet-panel easy-modal-panel-in relative flex max-h-[min(760px,calc(100vh-32px))] w-[min(660px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl shadow-2xl" style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)' }}>
        <header className="flex items-start justify-between gap-3 border-b px-5 py-3" style={{ borderColor: 'var(--border-color)' }}>
          {detail.kind === 'suite' && detail.coverUrl && (
            <img
              src={detail.coverUrl}
              alt=""
              className="h-16 w-[104px] flex-shrink-0 rounded-xl object-cover"
              style={{ background: 'rgba(168,85,247,.12)' }}
            />
          )}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="truncate text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}><HighlightText text={detail.name} query={highlightQuery} /></h3>
              <span className="rounded px-1.5 py-0.5 text-[length:var(--fs-xs)]" style={{ background: 'rgba(255,255,255,.05)', color: 'var(--text-muted)' }}>v{detail.version}</span>
              <StatusChip installed={installed} />
              {installedSuite && (
                <span className="rounded px-1.5 py-0.5 text-[length:var(--fs-xs)]" style={{ background: 'rgba(168,85,247,.12)', color: 'var(--accent-suite)' }}>
                  已安装 v{installedSuite.version} · {installedSuite.members.length} 个技能
                </span>
              )}
            </div>
            <p className="mt-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              <HighlightText text={detail.summary || '暂无摘要'} query={highlightQuery} />
            </p>
          </div>
          <button type="button" onClick={close} className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg border transition-colors hover:bg-[var(--bg-card-hover)]" style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }} aria-label="关闭">
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {/* 套件策展元数据 (presentation): 学科徽标 + 输入/产出 + 分阶段工作流.
              单个技能没有这些字段, 整块跳过. */}
          {detail.kind === 'suite' && detail.presentation && (
            <div className="mb-4 space-y-3" data-testid="suite-presentation">
              {(detail.presentation.discipline || (detail.presentation.tasks && detail.presentation.tasks.length > 0)) && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {detail.presentation.discipline && (
                    <span className="rounded px-1.5 py-0.5 text-[length:var(--fs-xs)]" style={{ background: 'rgba(168,85,247,.12)', color: 'var(--accent-suite)' }}>
                      {detail.presentation.discipline}
                    </span>
                  )}
                  {(detail.presentation.tasks || []).map(task => (
                    <span key={task} className="rounded px-1.5 py-0.5 text-[length:var(--fs-xs)]" style={{ background: 'var(--bg-card-hover)', color: 'var(--text-muted)' }}>
                      {task}
                    </span>
                  ))}
                </div>
              )}
              {(detail.presentation.inputs && detail.presentation.inputs.length > 0) && (
                <div className="rounded-lg border p-3" style={{ borderColor: 'var(--border-color)', background: 'var(--input-bg)' }}>
                  <div className="mb-1 text-[length:var(--fs-xs)] font-medium" style={{ color: 'var(--text-muted)' }}>你需要准备</div>
                  <ul className="list-disc space-y-0.5 pl-4 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>
                    {detail.presentation.inputs.map(input => <li key={input}>{input}</li>)}
                  </ul>
                </div>
              )}
              {(detail.presentation.outcomes && detail.presentation.outcomes.length > 0) && (
                <div className="rounded-lg border p-3" style={{ borderColor: 'var(--border-color)', background: 'var(--input-bg)' }}>
                  <div className="mb-1 text-[length:var(--fs-xs)] font-medium" style={{ color: 'var(--text-muted)' }}>你会得到</div>
                  <ul className="list-disc space-y-0.5 pl-4 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>
                    {detail.presentation.outcomes.map(outcome => <li key={outcome}>{outcome}</li>)}
                  </ul>
                </div>
              )}
              {(detail.presentation.workflow && detail.presentation.workflow.length > 0) && (
                <div className="rounded-lg border p-3" style={{ borderColor: 'var(--border-color)' }}>
                  <div className="mb-2 text-[length:var(--fs-xs)] font-medium" style={{ color: 'var(--text-muted)' }}>工作流（{detail.presentation.workflow.length} 个阶段）</div>
                  <ol className="space-y-2">
                    {detail.presentation.workflow.map((stage, index) => (
                      <li key={stage.title} className="flex gap-2.5">
                        <span className="mt-0.5 flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full text-[length:var(--fs-xs)] font-semibold" style={{ background: 'rgba(168,85,247,.14)', color: 'var(--accent-suite)' }}>
                          {index + 1}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="text-[length:var(--fs-sm)] font-medium" style={{ color: 'var(--text-primary)' }}>{stage.title}</div>
                          {stage.description && (
                            <div className="mt-0.5 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-secondary)' }}>{stage.description}</div>
                          )}
                          {(stage.paths && stage.paths.length > 0) && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {stage.paths.map(p => {
                                const member = members.find(m => m.path === p || p.endsWith(`/${m.path}`) || m.path === p.split('/').slice(-2).join('/'))
                                return (
                                  <span key={p} className="rounded px-1.5 py-px font-mono text-[length:var(--fs-xs)]" style={{ background: 'var(--bg-card-hover)', color: member && member.available === false ? 'var(--text-danger)' : 'var(--text-muted)' }} title={p}>
                                    {p.split('/').pop()}
                                  </span>
                                )
                              })}
                            </div>
                          )}
                        </div>
                      </li>
                    ))}
                  </ol>
                </div>
              )}
            </div>
          )}
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-[length:var(--fs-sm)]">
            <div><dt style={{ color: 'var(--text-muted)' }}>标识 (slug)</dt><dd className="font-mono break-all" style={{ color: 'var(--text-primary)' }}>{detail.slug}</dd></div>
            <div><dt style={{ color: 'var(--text-muted)' }}>发布者</dt><dd style={{ color: 'var(--text-primary)' }}>{detail.publisher?.alias || '未知'} · {detail.publisher?.channel || '-'}</dd></div>
            <div><dt style={{ color: 'var(--text-muted)' }}>许可证</dt><dd style={{ color: 'var(--text-primary)' }}>{detail.license || '未声明'}</dd></div>
            <div><dt style={{ color: 'var(--text-muted)' }}>大小</dt><dd style={{ color: 'var(--text-primary)' }}>{formatMarketBytes(detail.sizeBytes)}</dd></div>
            <div className="col-span-2"><dt style={{ color: 'var(--text-muted)' }}>SHA-256</dt><dd className="font-mono break-all text-[length:var(--fs-xs)]" style={{ color: 'var(--text-secondary)' }}>{detail.sha256}</dd></div>
            {detail.kind === 'suite' && (
              <div className="col-span-2"><dt style={{ color: 'var(--text-muted)' }}>套件成员</dt><dd style={{ color: 'var(--text-primary)' }}>{members.length} 个技能{members.some(member => member.available === false) ? '（含不可用成员）' : ''}</dd></div>
            )}
          </dl>

          {detail.kind === 'suite' && members.length > 0 && (
            <div className="mt-3 max-h-56 space-y-1 overflow-y-auto rounded-lg border p-2" style={{ borderColor: 'var(--border-color)' }} data-testid="suite-member-list">
              {members.map(member => {
                const available = member.available !== false
                const installedMember = memberIsInstalled(member)
                const importingThis = importingMember === member.slug
                return (
                  <div key={member.path} className="flex items-center gap-2 text-[length:var(--fs-xs)]">
                    <span className="min-w-0 flex-1 truncate font-mono" style={{ color: 'var(--text-secondary)' }} title={member.path}>{member.path}</span>
                    <span className="hidden flex-shrink-0 sm:inline" style={{ color: available ? 'var(--text-muted)' : 'var(--text-danger)' }}>{member.slug}@{member.version}</span>
                    {!available ? (
                      <span className="flex-shrink-0" style={{ color: 'var(--text-danger)' }}>不可用</span>
                    ) : installedMember ? (
                      <span className="flex-shrink-0 text-emerald-400">已导入</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => importMember(member)}
                        disabled={!!importingMember}
                        data-testid={`import-suite-member-${member.slug}`}
                        className="inline-flex flex-shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[length:var(--fs-xs)] transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-50"
                        style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}
                      >
                        {importingThis ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
                        单独导入
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          {detail.kind === 'skill' ? (
            <div className="mt-4 rounded-lg border p-3" style={{ borderColor: 'var(--border-color)', background: 'var(--input-bg)' }}>
              <label className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>同名技能处理</label>
              <select
                value={conflict}
                onChange={event => setConflict(event.target.value as ImportConflict)}
                disabled={importing}
                className="mt-1 h-8 w-full rounded-md border px-2 text-[length:var(--fs-sm)]"
                style={{ borderColor: 'var(--input-border)', background: 'var(--bg-primary)', color: 'var(--text-primary)' }}
                data-testid="skill-market-conflict"
              >
                <option value="skip">同名时跳过（默认）</option>
                <option value="rename">同名时自动重命名</option>
                <option value="overwrite">覆盖同一市场来源的旧版本</option>
              </select>
              <p className="mt-2 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
                {installedSameVersion
                  ? `已导入 v${installed.market.version}，同版本无需重复导入。`
                  : '导入会先校验市场签名与 SHA-256，通过后写入「我的技能」。内部编辑方式不变。'}
              </p>
            </div>
          ) : (
            <div className="mt-4 rounded-lg border p-3" style={{ borderColor: 'var(--border-color)', background: 'var(--input-bg)' }}>
              <p className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>
                {installedSuiteSameVersion
                  ? `已安装 v${installedSuite.version}（${installedSuite.members.length} 个技能），同版本无需重复安装。`
                  : `安装到「我的技能」：${members.length} 个成员技能会逐个下载并验签，全部成功后才写入；任一失败会自动回滚。`}
              </p>
              {unavailableMembers.length > 0 && (
                <p className="mt-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-danger)' }}>
                  有 {unavailableMembers.length} 个成员当前不可用，套件暂不能安装：{unavailableMembers.map(member => member.path || member.slug).join(', ')}
                </p>
              )}
            </div>
          )}

          {memberNotice && (
            <div className="mt-3 flex items-start gap-1.5 rounded-lg border px-3 py-2 text-[length:var(--fs-sm)]" style={{ borderColor: 'rgba(16,185,129,.3)', background: 'rgba(16,185,129,.08)', color: 'var(--text-success)' }}>
              <CheckCircle2 className="mt-0.5 h-4 w-4 flex-shrink-0" /> {memberNotice}
            </div>
          )}
          {error && (
            <div className="mt-3 flex items-start gap-1.5 rounded-lg border px-3 py-2 text-[length:var(--fs-sm)]" style={{ borderColor: 'rgba(239,68,68,.3)', background: 'rgba(239,68,68,.08)', color: 'var(--text-danger)' }}>
              <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" /> {error}
            </div>
          )}
        </div>

        <footer className="flex items-center justify-between gap-2 border-t px-5 py-3" style={{ borderColor: 'var(--border-color)' }}>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => window.open('https://live.nutshellai.cn/', '_blank', 'noopener,noreferrer')}
              className="inline-flex items-center gap-1.5 text-[length:var(--fs-sm)] hover:underline"
              style={{ color: 'var(--text-muted)' }}
            >
              <ExternalLink className="h-3.5 w-3.5" /> 在市场查看
            </button>
            {installedSuite && (
              <button
                type="button"
                onClick={() => onRequestUninstallSuite(installedSuite)}
                data-testid="detail-uninstall-suite"
                className="inline-flex items-center gap-1 text-[length:var(--fs-sm)] text-red-400 hover:underline"
              >
                <Trash2 className="h-3.5 w-3.5" /> 卸载套件（{installedSuite.members.length} 个技能）
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={close} disabled={importing || installingSuite} className="h-8 rounded-lg border px-3 text-[length:var(--fs-sm)] disabled:opacity-50" style={{ borderColor: 'var(--input-border)', color: 'var(--text-muted)' }}>取消</button>
            {detail.kind === 'suite' ? (
              <button
                type="button"
                onClick={doInstallSuite}
                disabled={installingSuite || installedSuiteSameVersion || members.length === 0 || unavailableMembers.length > 0}
                data-testid="skill-suite-import"
                className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[length:var(--fs-sm)] font-medium text-white transition-colors disabled:opacity-50"
                style={{ background: installedSuiteSameVersion ? '#059669' : '#7c3aed' }}
              >
                {installingSuite ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  : installedSuiteSameVersion ? <CheckCircle2 className="h-3.5 w-3.5" />
                    : <Download className="h-3.5 w-3.5" />}
                {installingSuite
                  ? `正在安装 ${members.length} 个成员技能…`
                  : installedSuiteSameVersion
                    ? `已安装 v${installedSuite.version}（${installedSuite.members.length} 个技能）`
                    : installedSuite
                      ? `更新套件到 v${detail.version}（${members.length} 个技能）`
                      : `安装套件（${members.length} 个技能）`}
              </button>
            ) : (
              <button
                type="button"
                onClick={doImport}
                disabled={importing || installedSameVersion}
                data-testid="skill-market-import"
                className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[length:var(--fs-sm)] font-medium text-white transition-colors disabled:opacity-50"
                style={{ background: installedSameVersion ? '#059669' : '#2563eb' }}
              >
                {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  : installedSameVersion ? <CheckCircle2 className="h-3.5 w-3.5" />
                    : <Download className="h-3.5 w-3.5" />}
                {importing
                  ? (installing ? '正在验签并解包…' : '正在下载…')
                  : installedSameVersion
                    ? `已导入 v${installed.market.version}`
                    : installed
                      ? `重新导入到 v${detail.version}`
                      : '导入到我的技能'}
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  )
}

function SuiteUninstallDialog({
  suite,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  suite: InstalledSuite
  busy: boolean
  error: string
  onCancel: () => void
  onConfirm: () => void
}) {
  const label = suite.name || suite.slug
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const close = () => { if (!busy) closeMobileSheet(onCancel, overlayRef.current) }
  return createPortal(
    <div ref={overlayRef} className="mobius-sheet-overlay easy-modal-overlay-in fixed inset-0 z-[110] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="卸载套件" data-testid="suite-uninstall-dialog">
      <button type="button" className="absolute inset-0 bg-black/60 backdrop-blur-sm" aria-label="关闭卸载套件" onClick={close} />
      <div className="mobius-sheet-panel easy-modal-panel-in relative flex max-h-[min(720px,calc(100vh-32px))] w-[min(560px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl shadow-2xl" style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)' }}>
        <header className="flex items-start justify-between gap-3 border-b px-5 py-3" style={{ borderColor: 'var(--border-color)' }}>
          <div className="min-w-0">
            <h3 className="flex items-center gap-1.5 text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>
              <Trash2 className="h-4 w-4 text-red-400" /> 卸载套件
            </h3>
            <p className="mt-0.5 truncate text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{label} · v{suite.version}</p>
          </div>
          <button type="button" onClick={close} disabled={busy} className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg border transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-50" style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }} aria-label="关闭">
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <p className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>
            将删除通过该套件安装的 <strong style={{ color: 'var(--text-primary)' }}>{suite.members.length} 个技能</strong>。
            如果某个技能仍被其他套件引用，会保留该技能，只移除本套件关系。
          </p>
          <div className="mt-3 max-h-64 space-y-1 overflow-y-auto rounded-lg border p-2" style={{ borderColor: 'var(--border-color)' }}>
            {suite.members.map(member => (
              <div key={member.skill_id} className="flex items-center justify-between gap-2 text-[length:var(--fs-xs)]">
                <span className="truncate font-mono" style={{ color: 'var(--text-secondary)' }}>{member.path || member.slug}</span>
                <span className="flex-shrink-0" style={{ color: 'var(--text-muted)' }}>{member.slug}@{member.version}</span>
              </div>
            ))}
          </div>
          <p className="mt-3 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
            删除后不能恢复；需要重新从市场安装。
          </p>
          {error && (
            <div className="mt-3 flex items-start gap-1.5 rounded-lg border px-3 py-2 text-[length:var(--fs-sm)]" style={{ borderColor: 'rgba(239,68,68,.3)', background: 'rgba(239,68,68,.08)', color: 'var(--text-danger)' }}>
              <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" /> {error}
            </div>
          )}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t px-5 py-3" style={{ borderColor: 'var(--border-color)' }}>
          <button type="button" onClick={close} disabled={busy} className="h-8 rounded-lg border px-3 text-[length:var(--fs-sm)] disabled:opacity-50" style={{ borderColor: 'var(--input-border)', color: 'var(--text-muted)' }}>取消</button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            data-testid="suite-uninstall-confirm"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[length:var(--fs-sm)] font-medium text-white transition-colors disabled:opacity-50"
            style={{ background: '#dc2626' }}
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
            {busy ? '正在卸载…' : `卸载套件（${suite.members.length} 个技能）`}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  )
}

/** 常规模式/技能管理弹窗里使用的市场模态框. */
export function SkillMarketModal({ onClose }: { onClose: () => void }) {
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const close = () => closeMobileSheet(onClose, overlayRef.current)
  return createPortal(
    <div ref={overlayRef} className="mobius-sheet-overlay easy-modal-overlay-in fixed inset-0 z-[100] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="技能市场">
      <button type="button" className="absolute inset-0 bg-black/60 backdrop-blur-sm" aria-label="关闭技能市场" onClick={close} />
      <div className="mobius-sheet-panel easy-modal-panel-in relative flex h-[min(760px,calc(100vh-32px))] w-[min(920px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl shadow-2xl" style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)' }}>
        <header className="flex items-center justify-between gap-3 border-b px-5 py-3" style={{ borderColor: 'var(--border-color)' }}>
          <div className="flex items-center gap-2">
            <Store className="h-4 w-4 text-blue-400" />
            <h3 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>技能市场</h3>
          </div>
          <button type="button" onClick={close} className="flex h-8 w-8 items-center justify-center rounded-lg border transition-colors hover:bg-[var(--bg-card-hover)]" style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }} aria-label="关闭技能市场">
            <X className="h-4 w-4" />
          </button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col p-4">
          <SkillMarketPanel />
        </div>
      </div>
    </div>,
    document.body,
  )
}
