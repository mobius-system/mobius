/**
 * Skill / Memory Quick Palette —— 执行页的快路径.
 *
 * 定位: "我记得要哪个技能, 现在就注入" —— 打字即过滤, 行内注入/强调/查看,
 * 不必打开 720px 的完整面板去翻 25 行.
 *
 * 与完整面板 (SessionSkillMemoryModal) 的分工:
 *   - 本面板: 单条技能的 注入 / 强调 / 查看 / 搜索, 桌面端;
 *   - 完整面板: 批量选择、全选、scope 筛选、已注入复核, 两个端都有.
 *
 * 移动端不用本面板 (底部弹层才是对的形态), 由调用方决定。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { BrainCircuit, CheckCircle2, ChevronDown, ChevronRight, Eye, FileText, Loader2, Package, Search, X } from 'lucide-react'
import {
  fetchSessionItemBody,
  fetchSessionSkills,
  injectSessionItem,
  SCOPE_LABEL,
  type SessionSkillBundle,
  type SessionSkillItem,
} from '../services/session-skills'
import { skillMarketBadge, MARKET_TONE_STYLE } from '../services/skill-market'

const PALETTE_WIDTH = 400
const PALETTE_MAX_HEIGHT = 460
const VIEWPORT_MARGIN = 8

type Kind = 'skill' | 'memory'

type Props = {
  sessionId: string
  /** 触发按钮 (用于锚定位置 + 关闭后归还焦点) */
  anchorRef: RefObject<HTMLElement | null>
  onClose: () => void
  /** 打开完整面板 (按当前 tab) */
  onOpenFullPanel: (kind: Kind) => void
}

export function SkillQuickPalette({ sessionId, anchorRef, onClose, onOpenFullPanel }: Props) {
  const [kind, setKind] = useState<Kind>('skill')
  const [query, setQuery] = useState('')
  const [bundle, setBundle] = useState<SessionSkillBundle | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<Set<string>>(new Set())
  const [activeIndex, setActiveIndex] = useState(0)
  const [preview, setPreview] = useState<{ item: SessionSkillItem; body: string } | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState('')
  // 分区折叠: 「本会话已注入」/「全部技能」标题可点击折叠展开
  const [collapsed, setCollapsed] = useState<Set<'injected' | 'all'>>(new Set())
  const toggleSection = useCallback((key: 'injected' | 'all') => {
    setCollapsed(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key); else next.add(key)
      return next
    })
  }, [])
  const popupRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; bottom: number; width: number } | null>(null)

  // ── 定位: 贴触发按钮上沿, 与会话工具菜单同一套算法 ──
  useLayoutEffect(() => {
    const update = () => {
      const el = anchorRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const width = Math.min(PALETTE_WIDTH, Math.max(300, window.innerWidth - VIEWPORT_MARGIN * 2))
      setPos({
        left: Math.min(
          Math.max(VIEWPORT_MARGIN, rect.left),
          Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN),
        ),
        bottom: Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.top + VIEWPORT_MARGIN),
        width,
      })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [anchorRef])

  // ── 关闭: 外部点击 / Esc, 焦点归还触发按钮 ──
  // Esc 有层级: 正文预览开着时, Esc 只关预览 (先关最上层), 再按一次才关面板.
  const previewOpenRef = useRef(false)
  useEffect(() => { previewOpenRef.current = !!preview }, [preview])
  const closePalette = useCallback(() => {
    const opener = anchorRef.current
    onClose()
    // 焦点归还触发按钮 (键盘用户关闭后不丢位置)
    window.setTimeout(() => opener?.focus?.(), 0)
  }, [anchorRef, onClose])
  useLayoutEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (previewOpenRef.current) { setPreview(null); return }
      closePalette()
    }
    const onClickOutside = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (anchorRef.current?.contains(target)) return
      if (popupRef.current?.contains(target)) return
      closePalette()
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onClickOutside)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onClickOutside)
    }
  }, [anchorRef, closePalette])

  // ── 取数: 打开即拉, 切 tab 也拉一次 (目录可能变了) ──
  const load = useCallback(async () => {
    if (!sessionId) return
    setLoading(true)
    setError('')
    try {
      setBundle(await fetchSessionSkills(sessionId))
    } catch (e: any) {
      setError(e?.message || '加载技能失败')
    } finally {
      setLoading(false)
    }
  }, [sessionId])

  useEffect(() => { void load() }, [load])
  useEffect(() => { setActiveIndex(0) }, [kind, query])

  // 打开后聚焦搜索框
  useEffect(() => {
    const timer = window.setTimeout(() => inputRef.current?.focus(), 30)
    return () => window.clearTimeout(timer)
  }, [])

  const allItems = kind === 'skill' ? (bundle?.skills || []) : (bundle?.memories || [])
  const injected = useMemo(() => allItems.filter(item => item.enabled), [allItems])
  const matches = useMemo(() => {
    const kw = query.trim().toLowerCase()
    if (!kw) return allItems
    return allItems.filter(item =>
      `${item.name} ${item.description || ''} ${SCOPE_LABEL[item.scope || ''] || ''}`.toLowerCase().includes(kw),
    )
  }, [allItems, query])

  const notInjected = useMemo(() => allItems.filter(item => !item.enabled), [allItems])

  // 列表顺序: 已注入在前 (与完整面板一致), 便于键盘连续操作.
  // 折叠某个分区后, 该区的条目不进列表 (键盘 ↑↓ 也不会跳到看不见的行).
  const rows = useMemo(() => {
    if (query.trim()) return matches
    const out: SessionSkillItem[] = []
    if (!collapsed.has('injected')) out.push(...injected)
    if (!collapsed.has('all')) out.push(...notInjected)
    return out
  }, [injected, notInjected, matches, query, collapsed])

  const runAction = useCallback(async (item: SessionSkillItem, action: 'toggle' | 'view') => {
    if (action === 'view') {
      setPreviewLoading(true)
      setPreviewError('')
      setPreview({ item, body: '' })
      try {
        const body = await fetchSessionItemBody(sessionId, kind, item.id)
        setPreview({ item, body })
      } catch (e: any) {
        setPreviewError(e?.message || '读取正文失败')
      } finally {
        setPreviewLoading(false)
      }
      return
    }
    const key = `${kind}:${item.id}`
    setBusy(prev => new Set(prev).add(key))
    try {
      await injectSessionItem(sessionId, kind, item.id)
      // 广播: 入口按钮的计数 / 完整面板都要跟着刷新, 避免两处显示不一致
      window.dispatchEvent(new CustomEvent('mobius:session-skills-changed', { detail: { sessionId, kind } }))
      // 本地立即翻转, 免得等下一轮刷新
      setBundle(prev => {
        if (!prev) return prev
        const patch = (list: SessionSkillItem[]) => list.map(it =>
          it.id === item.id ? { ...it, enabled: !it.enabled } : it,
        )
        return kind === 'skill'
          ? { ...prev, skills: patch(prev.skills) }
          : { ...prev, memories: patch(prev.memories) }
      })
    } catch (e: any) {
      setError(e?.message || '操作失败')
    } finally {
      setBusy(prev => {
        const next = new Set(prev)
        next.delete(key)
        return next
      })
    }
  }, [sessionId, kind])

  // 键盘: ↑↓ 选行, Enter 注入/强调, Esc 关闭
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex(prev => {
        const next = prev + (event.key === 'ArrowDown' ? 1 : -1)
        return Math.max(0, Math.min(rows.length - 1, next))
      })
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const item = rows[activeIndex]
      if (item && !busy.has(`${kind}:${item.id}`)) void runAction(item, 'toggle')
    }
  }

  // 键盘选中行跟随滚动
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])

  const KindIcon = kind === 'skill' ? FileText : BrainCircuit

  return createPortal(
    <>
      <div
        ref={popupRef}
        role="dialog"
        aria-modal="false"
        aria-label="技能与记忆快捷面板"
        data-testid="skill-quick-palette"
        className="easy-popover-in fixed z-[95] flex flex-col overflow-hidden rounded-xl shadow-2xl"
        style={{
          left: pos?.left ?? 8,
          bottom: pos?.bottom ?? 8,
          width: pos?.width ?? PALETTE_WIDTH,
          maxHeight: PALETTE_MAX_HEIGHT,
          background: 'var(--modal-bg)',
          border: '1px solid var(--border-color)',
        }}
        onMouseDown={event => event.stopPropagation()}
      >
        {/* 搜索 + 类型切换 */}
        <div className="flex flex-shrink-0 items-center gap-2 border-b px-3 py-2" style={{ borderColor: 'var(--border-color)' }}>
          <div className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg border px-2 focus-within:outline focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-[var(--accent-primary)]" style={{ borderColor: 'var(--input-border)', background: 'var(--input-bg)' }}>
            <Search className="h-3.5 w-3.5 flex-shrink-0" style={{ color: 'var(--text-muted)' }} />
            <input
              ref={inputRef}
              value={query}
              onChange={event => setQuery(event.target.value)}
              onKeyDown={onKeyDown}
              placeholder={`搜索${kind === 'skill' ? '技能' : '记忆'}名称或描述…`}
              aria-label={`搜索${kind === 'skill' ? '技能' : '记忆'}`}
              className="min-w-0 flex-1 bg-transparent text-[length:var(--fs-sm)] focus:outline-none"
              style={{ color: 'var(--text-primary)' }}
              data-testid="skill-quick-search"
            />
            {query && (
              <button type="button" onClick={() => setQuery('')} aria-label="清空搜索" className="flex-shrink-0 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>清除</button>
            )}
          </div>
          <div className="flex flex-shrink-0 items-center gap-0.5 rounded-lg p-0.5" style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)' }}>
            {(['skill', 'memory'] as Kind[]).map(item => (
              <button
                key={item}
                type="button"
                onClick={() => setKind(item)}
                aria-pressed={kind === item}
                className="rounded-md px-2 py-1 text-[length:var(--fs-xs)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                style={kind === item
                  ? { background: 'color-mix(in srgb, var(--accent-primary) 18%, transparent)', color: 'var(--accent-primary)' }
                  : { color: 'var(--text-muted)' }}
              >
                {item === 'skill' ? '技能' : '记忆'}
              </button>
            ))}
          </div>
        </div>

        {/* 列表 */}
        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-1.5" role="listbox" aria-label={`${kind === 'skill' ? '技能' : '记忆'}列表`}>
          {loading ? (
            <div className="flex items-center gap-2 px-2 py-6 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              <Loader2 className="h-4 w-4 animate-spin" /> 正在加载…
            </div>
          ) : error ? (
            <div className="px-2 py-6 text-center">
              <p className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-danger)' }}>{error}</p>
              <button type="button" onClick={() => void load()} className="mt-1 text-[length:var(--fs-sm)] underline" style={{ color: 'var(--accent-primary)' }}>重试</button>
            </div>
          ) : rows.length === 0 ? (
            <div className="px-2 py-6 text-center text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              {query.trim() ? `没有匹配「${query.trim()}」的${kind === 'skill' ? '技能' : '记忆'}` : `当前范围没有${kind === 'skill' ? '技能' : '记忆'}`}
            </div>
          ) : query.trim() ? (
            // 搜索态: 平铺结果, 不分��
            rows.map(item => (
              <PaletteRow
                key={item.id}
                item={item}
                kind={kind}
                index={rows.indexOf(item)}
                active={rows.indexOf(item) === activeIndex}
                busy={busy.has(`${kind}:${item.id}`)}
                onActivate={() => void runAction(item, 'toggle')}
                onView={() => void runAction(item, 'view')}
              />
            ))
          ) : (
            <>
              {/* 本会话已注入 —— 兼作"最近使用"快捷区. 标题可点击折叠 */}
              {injected.length > 0 && (
                <section className="mb-1.5">
                  <SectionHeader
                    label={`本会话已注入 (${injected.length})`}
                    collapsed={collapsed.has('injected')}
                    onToggle={() => toggleSection('injected')}
                    testId="skill-quick-section-injected"
                  />
                  {!collapsed.has('injected') && injected.map(item => (
                    <PaletteRow
                      key={item.id}
                      item={item}
                      kind={kind}
                      index={rows.indexOf(item)}
                      active={rows.indexOf(item) === activeIndex}
                      busy={busy.has(`${kind}:${item.id}`)}
                      onActivate={() => void runAction(item, 'toggle')}
                      onView={() => void runAction(item, 'view')}
                    />
                  ))}
                </section>
              )}
              {/* 全部技能 —— 标题可点击折叠; 未注入的条目在这里列出 (之前漏渲染) */}
              {notInjected.length > 0 && (
                <section>
                  <SectionHeader
                    label={`全部${kind === 'skill' ? '技能' : '记忆'} (${allItems.length})`}
                    collapsed={collapsed.has('all')}
                    onToggle={() => toggleSection('all')}
                    testId="skill-quick-section-all"
                  />
                  {!collapsed.has('all') && notInjected.map(item => (
                    <PaletteRow
                      key={item.id}
                      item={item}
                      kind={kind}
                      index={rows.indexOf(item)}
                      active={rows.indexOf(item) === activeIndex}
                      busy={busy.has(`${kind}:${item.id}`)}
                      onActivate={() => void runAction(item, 'toggle')}
                      onView={() => void runAction(item, 'view')}
                    />
                  ))}
                </section>
              )}
              {injected.length === 0 && notInjected.length === 0 && (
                <div className="px-2 py-6 text-center text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                  当前范围没有{kind === 'skill' ? '技能' : '记忆'}
                </div>
              )}
            </>
          )}
        </div>

        {/* 底部: 去完整面板 */}
        <div className="flex flex-shrink-0 items-center justify-between gap-2 border-t px-3 py-2" style={{ borderColor: 'var(--border-color)' }}>
          <span className="text-[length:var(--fs-2xs)]" style={{ color: 'var(--text-muted)' }}>
            ↑↓ 选择 · Enter 注入/强调 · Esc 关闭
          </span>
          <button
            type="button"
            onClick={() => { onOpenFullPanel(kind) }}
            className="inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[length:var(--fs-xs)] transition-colors hover:bg-[var(--bg-card-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}
            data-testid="skill-quick-open-full"
          >
            <Package className="h-3.5 w-3.5" /> 打开完整面板
          </button>
        </div>
      </div>

      {/* 查看正文 */}
      {preview && (
        <div
          className="fixed inset-0 z-[96] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label={`${preview.item.name} 正文`}
          data-testid="skill-quick-preview"
        >
          <button type="button" className="absolute inset-0 bg-black/60 backdrop-blur-sm" aria-label="关闭预览" onClick={() => setPreview(null)} />
          <div className="absolute inset-0" onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); setPreview(null) } }} />
          <div
            className="relative flex h-[min(680px,calc(100vh-32px))] w-[min(680px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl shadow-2xl"
            style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)' }}
            onMouseDown={event => event.stopPropagation()}
          >
            <header className="flex flex-shrink-0 items-start gap-2 border-b px-4 py-3" style={{ borderColor: 'var(--border-color)' }}>
              <KindIcon className="mt-0.5 h-4 w-4 flex-shrink-0" style={{ color: 'var(--accent-primary)' }} />
              <div className="min-w-0 flex-1">
                <h3 className="truncate text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>{preview.item.name}</h3>
                <p className="mt-0.5 truncate text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>
                  {preview.item.scope ? `${SCOPE_LABEL[preview.item.scope] || preview.item.scope} · ` : ''}
                  {preview.item.description || '未填写描述'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPreview(null)}
                aria-label="关闭预览"
                className="inline-flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg border transition-colors hover:bg-[var(--bg-card-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}
              >
                <X className="h-4 w-4" />
              </button>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              {previewLoading ? (
                <div className="flex items-center gap-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                  <Loader2 className="h-4 w-4 animate-spin" /> 正在读取正文…
                </div>
              ) : previewError ? (
                <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-danger)' }}>{previewError}</div>
              ) : (
                <pre className="whitespace-pre-wrap break-words font-mono text-[length:var(--fs-sm)] leading-relaxed" style={{ color: 'var(--text-primary)' }}>
                  {preview.body}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}
    </>,
    document.body,
  )
}

/** 分区标题: 可点击折叠/展开 (aria-expanded 告知状态). */
function SectionHeader({
  label,
  collapsed,
  onToggle,
  testId,
}: {
  label: string
  collapsed: boolean
  onToggle: () => void
  testId: string
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      data-testid={testId}
      className="flex w-full items-center gap-1 rounded px-1.5 py-1 text-left text-[length:var(--fs-2xs)] transition-colors hover:bg-[var(--bg-card-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
      style={{ color: 'var(--text-muted)' }}
    >
      {collapsed
        ? <ChevronRight className="h-3 w-3 flex-shrink-0" strokeWidth={2} />
        : <ChevronDown className="h-3 w-3 flex-shrink-0" strokeWidth={2} />}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {collapsed && <span className="flex-shrink-0">展开</span>}
    </button>
  )
}

function PaletteRow({
  item,
  kind,
  index,
  active,
  busy,
  onActivate,
  onView,
}: {
  item: SessionSkillItem
  kind: Kind
  index: number
  active: boolean
  busy: boolean
  onActivate: () => void
  onView: () => void
}) {
  const marketBadge = kind === 'skill' && item.market ? skillMarketBadge(item.market) : null
  return (
    <div
      role="option"
      aria-selected={active}
      data-index={index}
      data-testid={`skill-quick-row-${item.id}`}
      className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-[var(--bg-card-hover)] focus-within:bg-[var(--bg-card-hover)]"
      style={{
        background: active ? 'var(--bg-card-hover)' : 'transparent',
        borderLeft: item.enabled ? '2px solid var(--text-success)' : '2px solid transparent',
      }}
      onClick={event => {
        // 点行内文字 = 注入/强调; 点右侧按钮时由按钮自己处理 (stopPropagation)
        if ((event.target as HTMLElement).closest('button')) return
        onActivate()
      }}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-[length:var(--fs-sm)] font-medium" style={{ color: 'var(--text-primary)' }}>{item.name}</span>
          {item.scope && (
            <span
              className="shrink-0 rounded px-1 py-px text-[length:var(--fs-2xs)]"
              style={{ background: 'var(--bg-card-hover)', color: 'var(--text-muted)' }}
            >
              {SCOPE_LABEL[item.scope] || item.scope}
            </span>
          )}
          {marketBadge && marketBadge.tone !== 'muted' && (
            <span
              className="max-w-[10rem] shrink-0 truncate rounded px-1 py-px text-[length:var(--fs-2xs)]"
              style={MARKET_TONE_STYLE[marketBadge.tone]}
              title={marketBadge.label}
            >
              {marketBadge.label}
            </span>
          )}
          {item.enabled && <CheckCircle2 className="h-3 w-3 flex-shrink-0" style={{ color: 'var(--text-success)' }} />}
        </div>
        {item.description && (
          <div className="truncate text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }} title={item.description}>
            {item.description}
          </div>
        )}
      </div>
      <button
        type="button"
        onClick={event => { event.stopPropagation(); onView() }}
        aria-label={`查看 ${item.name} 的正文`}
        title="查看正文"
        className="inline-flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-card-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
        style={{ color: 'var(--text-muted)' }}
      >
        <Eye className="h-3.5 w-3.5" strokeWidth={1.9} />
      </button>
      <button
        type="button"
        onClick={event => { event.stopPropagation(); onActivate() }}
        disabled={busy}
        aria-label={`${item.enabled ? '强调' : '注入'} ${item.name}`}
        title={item.enabled ? '已在当前会话中，强调可再次提示' : '注入到当前会话上下文'}
        className="flex-shrink-0 rounded-md border px-2 py-1 text-[length:var(--fs-xs)] transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
        style={{
          color: item.enabled ? 'var(--text-success)' : 'var(--text-primary)',
          borderColor: item.enabled ? 'color-mix(in srgb, var(--text-success) 30%, transparent)' : 'var(--border-color-strong)',
          background: item.enabled ? 'color-mix(in srgb, var(--text-success) 8%, transparent)' : 'var(--bg-card-hover)',
        }}
      >
        {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : item.enabled ? '强调' : '注入'}
      </button>
    </div>
  )
}
