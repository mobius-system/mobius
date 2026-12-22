/**
 * Skill / Memory Quick Picker —— 欢迎页「记忆和技能」入口的快路径.
 *
 * 定位: 与执行页的 SkillQuickPalette 对称 —— 打字即过滤, 行内勾选/取消、查看正文,
 * 不必打开 720px 的 SkillMemoryPicker 完整弹窗去翻列表.
 *
 * 与执行页 Quick Palette 的关键差异 (语义不同, 别混用):
 *   - 执行页: 会话已存在, 动作是「注入/强调」, 数据来自 session selection snapshot;
 *   - 欢迎页: 会话未创建, 动作是「包含/排除」, 数据来自父级已拉取的 PickItem 列表,
 *             选择随创建会话一次性生效 (与 SkillMemoryPicker 的排除集是同一份).
 *
 * 完整面板 (套件分组 / scope 筛选 / 只看已选 / 批量) 仍走 SkillMemoryPicker,
 * 本面板只保留快路径, 底部给「打开完整面板」兜底.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { BrainCircuit, Check, ChevronDown, ChevronRight, Eye, FileText, Package, Search } from 'lucide-react'
import type { PickItem } from './global-create'
import { SkillPreviewModal } from './skill-preview-modal'
import { SkillMetaBadges } from './skill-meta-badges'
import { skillMarketBadge, MARKET_TONE_STYLE } from '../services/skill-market'

const PALETTE_WIDTH = 400
const PALETTE_MAX_HEIGHT = 460
const VIEWPORT_MARGIN = 8

const SCOPE_LABEL: Record<string, string> = {
  user: '用户级',
  project: '项目级',
  builtin: '内置',
  issue: '任务级',
}

type Kind = 'skill' | 'memory'

type Props = {
  skills: PickItem[]
  memories: PickItem[]
  excludedSkills: Set<string>
  excludedMemories: Set<string>
  onToggleSkill: (id: string) => void
  onToggleMemory: (id: string) => void
  /** 触发按钮 (用于锚定位置 + 关闭后归还焦点) */
  anchorRef: RefObject<HTMLElement | null>
  onClose: () => void
  /** 打开完整面板 (按当前 tab) */
  onOpenFullPanel: (kind: Kind) => void
}

export function SkillMemoryQuickPicker({
  skills, memories, excludedSkills, excludedMemories,
  onToggleSkill, onToggleMemory, anchorRef, onClose, onOpenFullPanel,
}: Props) {
  const [kind, setKind] = useState<Kind>('skill')
  const [query, setQuery] = useState('')
  const [preview, setPreview] = useState<PickItem | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const popupRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [pos, setPos] = useState<{ left: number; bottom: number; width: number } | null>(null)

  // ── 定位: 贴触发按钮上沿, 与执行页 Quick Palette 同一套算法 ──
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
  const close = useCallback(() => {
    const opener = anchorRef.current
    onClose()
    window.setTimeout(() => opener?.focus?.(), 0)
  }, [anchorRef, onClose])
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      close()
    }
    const onClickOutside = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (anchorRef.current?.contains(target)) return
      if (popupRef.current?.contains(target)) return
      close()
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onClickOutside)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onClickOutside)
    }
  }, [anchorRef, close])

  // 打开后聚焦搜索框
  useEffect(() => {
    const timer = window.setTimeout(() => inputRef.current?.focus(), 30)
    return () => window.clearTimeout(timer)
  }, [])

  const allItems = kind === 'skill' ? skills : memories
  const isExcluded = kind === 'skill'
    ? (id: string) => excludedSkills.has(id)
    : (id: string) => excludedMemories.has(id)
  const onToggle = kind === 'skill' ? onToggleSkill : onToggleMemory

  const matches = useMemo(() => {
    const kw = query.trim().toLowerCase()
    if (!kw) return allItems
    return allItems.filter(it =>
      `${it.name} ${it.description || ''} ${SCOPE_LABEL[it.scope || ''] || ''}`.toLowerCase().includes(kw),
    )
  }, [allItems, query])

  // 列表顺序: 保持父级传入的稳定顺序 (scope 再名称). 点复选框只改状态、不重排,
  // 免得用户勾选/取消时条目在眼皮底下跳动.
  const rows = query.trim() ? matches : allItems

  const KindIcon = kind === 'skill' ? FileText : BrainCircuit

  return createPortal(
    <>
      <div
        ref={popupRef}
        role="dialog"
        aria-modal="false"
        aria-label="记忆和技能快捷面板"
        data-testid="skill-memory-quick-picker"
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
              placeholder={`搜索${kind === 'skill' ? '技能' : '记忆'}名称或描述…`}
              aria-label={`搜索${kind === 'skill' ? '技能' : '记忆'}`}
              className="min-w-0 flex-1 bg-transparent text-[length:var(--fs-sm)] focus:outline-none"
              style={{ color: 'var(--text-primary)' }}
              data-testid="skill-memory-quick-search"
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
        <div className="min-h-0 flex-1 overflow-y-auto p-1.5" role="listbox" aria-label={`${kind === 'skill' ? '技能' : '记忆'}列表`}>
          {rows.length === 0 ? (
            <div className="px-2 py-6 text-center text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              {query.trim() ? `没有匹配「${query.trim()}」的${kind === 'skill' ? '技能' : '记忆'}` : `当前范围没有${kind === 'skill' ? '技能' : '记忆'}`}
            </div>
          ) : (
            rows.map(item => (
              <PickerRow
                key={item.id}
                item={item}
                kind={kind}
                included={!isExcluded(item.id)}
                expanded={expandedId === item.id}
                onToggle={() => onToggle(item.id)}
                onToggleExpand={() => setExpandedId(prev => (prev === item.id ? null : item.id))}
                onView={() => setPreview(item)}
              />
            ))
          )}
        </div>

        {/* 底部: 摘要 + 打开完整面板 */}
        <div className="flex flex-shrink-0 items-center justify-between gap-2 border-t px-3 py-2" style={{ borderColor: 'var(--border-color)' }}>
          <span className="min-w-0 truncate text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
            <span className="tabular-nums">↑↓</span> 选择 · Enter 切换 · Esc 关闭
          </span>
          <button
            type="button"
            onClick={() => onOpenFullPanel(kind)}
            className="inline-flex flex-shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-[length:var(--fs-xs)] transition-colors hover:bg-[var(--bg-card-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}
            data-testid="skill-memory-quick-open-full"
          >
            <Package className="h-3.5 w-3.5" /> 打开完整面板
          </button>
        </div>
      </div>

      {preview && <SkillPreviewModal item={preview} onClose={() => setPreview(null)} />}
    </>,
    document.body,
  )
}

/** 单行: 整行可点击切换包含/排除; 右侧「查看」只读预览 (stopPropagation). 可展开看实现细则. */
function PickerRow({
  item, kind, included, expanded, onToggle, onToggleExpand, onView,
}: {
  item: PickItem
  kind: Kind
  included: boolean
  expanded: boolean
  onToggle: () => void
  onToggleExpand: () => void
  onView: () => void
}) {
  const isSkill = kind === 'skill'
  const marketBadge = isSkill ? skillMarketBadge(item.market) : null
  return (
    <div>
      <div
        role="option"
        aria-selected={included}
        data-testid={`skill-memory-quick-row-${item.id}`}
        className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-[var(--bg-card-hover)] focus-within:bg-[var(--bg-card-hover)]"
        style={{
          background: included ? 'color-mix(in srgb, var(--accent-primary) 5%, transparent)' : 'transparent',
          borderLeft: included ? '2px solid var(--accent-primary)' : '2px solid transparent',
        }}
        onClick={event => {
          // 点右侧按钮 (展开/查看) 由按钮自己处理 (stopPropagation)
          if ((event.target as HTMLElement).closest('button')) return
          onToggle()
        }}
      >
        {/* 勾选标记: 用实心方块 + 对勾表达「已包含」, 与执行页「注入」的语义区分开 */}
        <span
          aria-hidden
          className="flex h-4 w-4 flex-shrink-0 items-center justify-center rounded border"
          style={{
            borderColor: included ? 'var(--accent-primary)' : 'var(--border-color-strong)',
            background: included ? 'color-mix(in srgb, var(--accent-primary) 22%, transparent)' : 'transparent',
            color: 'var(--text-on-accent)',
          }}
        >
          {included && <Check className="h-3 w-3" strokeWidth={3} />}
        </span>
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
                className="max-w-[11rem] shrink-0 truncate rounded px-1 py-px text-[length:var(--fs-2xs)]"
                style={MARKET_TONE_STYLE[marketBadge.tone]}
                title={marketBadge.label}
              >
                {marketBadge.label}
              </span>
            )}
          </div>
          {/* 实现细则徽标: 用什么工具/依赖, 一眼可见 (只列工具, 依赖在展开区) */}
          {isSkill && <SkillMetaBadges meta={item.meta} compat={false} />}
          {item.description && (
            <div className="line-clamp-2 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }} title={item.description}>
              {item.description}
            </div>
          )}
        </div>
        {isSkill && (
          <button
            type="button"
            onClick={event => { event.stopPropagation(); onToggleExpand() }}
            aria-label={expanded ? '收起实现细则' : '展开实现细则'}
            aria-expanded={expanded}
            title={expanded ? '收起' : '实现细则'}
            className="inline-flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-card-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            style={{ color: 'var(--text-muted)' }}
          >
            {expanded ? <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.9} /> : <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.9} />}
          </button>
        )}
        {isSkill && item.description && (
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
        )}
      </div>
      {/* 展开区: 完整描述 + 依赖/许可证徽标 + 查看全文 */}
      {expanded && isSkill && (
        <div
          className="mx-2 mb-1.5 mt-0.5 rounded-lg border px-2 py-2"
          style={{ borderColor: 'var(--border-color)', background: 'var(--bg-secondary)' }}
        >
          {item.description && (
            <p className="text-[length:var(--fs-sm)] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>{item.description}</p>
          )}
          <SkillMetaBadges meta={item.meta} className="mt-1.5" />
          <button
            type="button"
            onClick={onView}
            className="mt-2 inline-flex items-center gap-1 text-[length:var(--fs-xs)] underline decoration-dotted underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            style={{ color: 'var(--accent-primary)' }}
          >
            <FileText className="h-3 w-3" strokeWidth={1.9} /> 查看全文 (SKILL.md)
          </button>
        </div>
      )}
    </div>
  )
}
