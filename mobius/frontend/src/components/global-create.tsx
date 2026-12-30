// =====================================================================
// 全局「+」统一新建菜单 — 单页弹窗创建 (Project / Issue / Session)
//
// 设计目标 (需求任务1):
//   - 顶栏 [+] 下拉入口; 每类创建均为**单页弹窗**, 无分步跳转.
//   - Skill / Memory 用**二级浮层 (popover)** 选择, 不新开页面.
//   - Session 弹窗内置附件上传 (拖拽 / Ctrl+V 粘贴 / 按钮).
//   - 表单记忆持久化 (localStorage 草稿, 关闭后回填).
//   - 动态数据刷新: 中途新建的 project/issue 可被下拉重新读到.
//   - 创建成功 → 标准模式保留次级确认弹窗；简易模式可由页面接管为 Toast.
//
// 新建项目统一走 NewProjectModal (见 new-project-modal.tsx, 含压缩包导入).
// =====================================================================
import { Suspense, lazy, useCallback, useEffect, useId, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { createPortal } from 'react-dom'
import { useStore, api } from '../store'
import { useIsMobile } from './resizable-panel'
import { draftLoad, draftSave, draftClear } from '../services/input-drafts'
import { readListCache, writeListCache } from '../services/list-swr-cache'
import { PROJECTS_SCOPE, issuesScope, researchesScope } from '../services/warm-create-lists'
import { fetchGlobalDefaultModel, resolveDefaultModelKey } from '../services/global-default-model'
import { ErrBanner } from './error-banner'
import { MARKET_TONE_STYLE, skillMarketBadge, groupSkillsBySuite, suiteMemberFolder, getSkillMarketArtifact, type MarketArtifact } from '../services/skill-market'
import { PcTaskModeSection } from './pc-task-mode-section'
import { formatDefaultSessionName } from '../services/session-naming'
import { projectHref } from '../services/project-url'

import { ToggleSwitch } from './toggle-switch'
import { SkillPreviewModal } from './skill-preview-modal'
import { SkillMetaBadges, type SkillMeta } from './skill-meta-badges'
import { SessionModelPicker } from './session-model-picker'
import { ExpandableTextarea } from './expandable-textarea'
import { type Attachment, newAttId, formatFileSize, uploadAttachmentFile, appendAttachmentsToDesc } from './attachments'
import { TopNavActionElement } from './top-nav-action'
import {
  SessionMentionPicker,
  sessionMentionPayload,
  type SessionMentionSelection,
} from './session-mention-picker'
import {
  Plus, ChevronDown, ChevronRight, Package, FolderPlus, CircleDot, MessagesSquare,
  X, Eye, Sparkles, RefreshCw, Paperclip, Image as ImageIcon, Trash2,
  CheckCircle2, ExternalLink, Lock, Ban, Search, BrainCircuit, Loader2,
} from 'lucide-react'
// 「新建快捷会话」表单已独立成文件 (含 取消/预览/创建 三键与传统菜单第 2 步预览的衔接)
import { CreateSessionForm } from './quick-create-session'
// 新建项目已统一到 NewProjectModal (独立文件, 含压缩包导入)
import { NewProjectModal } from './new-project-modal'

// ---------------------------------------------------------------------
// 类型 & 常量
// ---------------------------------------------------------------------
export type CreateKind = 'project' | 'issue' | 'session' | 'research'


type Visibility = 'private' | 'public'

// Issue 可见性: inherit 跟随项目, 其余档位不能比父项目更宽 (反向放大禁止)
type IssueVisibility = 'inherit' | Visibility
const ISSUE_VISIBILITY_OPTIONS: { value: IssueVisibility; label: string; desc: string }[] = [
  { value: 'inherit', label: '继承项目', desc: '跟随所属项目的可见性' },
  { value: 'private', label: '仅自己', desc: '仅创建者与项目 owner / 管理员可见' },
  { value: 'public', label: '项目成员', desc: '按项目成员角色判断访问权限' },
]

type SessionLanguage = 'zh' | 'en'
const LANGUAGE_CHOICES: { key: SessionLanguage; title: string }[] = [
  { key: 'zh', title: '中文' },
  { key: 'en', title: 'English' },
]

// 全局默认模型 (项目无 default_model 且用户未手动改时回落). 与 modals.tsx 的 DEFAULT_SESSION_MODEL 同值 'codex'.
// 模型选择 UI + 配额/超额禁用统一走共享组件 SessionModelPicker (复刻 NewSessionModal 的 grid 卡片).
const GLOBAL_DEFAULT_MODEL = 'codex'

type PickItem = {
  id: string
  name: string
  description?: string
  scope: string
  research_role?: string
  dirName?: string | null
  /** 技能市场来源/投稿状态 */
  market?: any
  /** 实现细则元数据 (allowed_tools/compatibility/license), 供徽标渲染 */
  meta?: SkillMeta | null
}
export type { PickItem, SessionLanguage }
const SCOPE_LABEL: Record<string, string> = { user: '用户级', project: '项目级', builtin: '内置', issue: '任务级' }

// ---------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------
function modalShellStyle(isDark: boolean): React.CSSProperties {
  return { background: 'var(--modal-bg)', border: '1px solid var(--border-color)' }
}

// ---------------------------------------------------------------------
// 通用小组件 (quick-create-session.tsx 等表单文件共用)
// ---------------------------------------------------------------------
export function SectionLabel({ children, hint }: { children: React.ReactNode; hint?: string }) {
  return (
    <div className="flex items-baseline justify-between mb-1.5">
      <label className="block text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-secondary)' }}>{children}</label>
      {hint && <span className="text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>{hint}</span>}
    </div>
  )
}

export function TextInput(props: { value: string; onChange: (v: string) => void; placeholder?: string; autoFocus?: boolean; onEnter?: () => void; dark: boolean }) {
  const { value, onChange, placeholder, autoFocus, onEnter, dark } = props
  return (
    <input
      value={value}
      autoFocus={autoFocus}
      onChange={e => onChange(e.target.value)}
      onKeyDown={e => { if (e.key === 'Enter' && onEnter) onEnter() }}
      placeholder={placeholder}
      className="w-full h-10 px-3 rounded-xl text-[length:var(--fs-lg)] placeholder:!text-[var(--placeholder-color)] focus:outline-none focus:border-blue-500/40"
      style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }}
    />
  )
}

// 语言选择: 下拉形态 (与项目/任务/模型下拉同构, 便于并排紧凑摆放)
// Language is a dropdown like the other selects so it can sit on one compact row
export function LanguageSelect({ value, onChange, dark }: { value: SessionLanguage; onChange: (v: SessionLanguage) => void; dark: boolean }) {
  return (
    <DropdownSelect
      value={value}
      onChange={v => onChange(v as SessionLanguage)}
      dark={dark}
      placeholder="— 选择语言 —"
      options={LANGUAGE_CHOICES.map(opt => ({ value: opt.key, label: opt.title }))}
    />
  )
}

// 会话模型下拉 (紧凑形态) 已随「新建快捷会话」菜单迁至 quick-create-session.tsx 的 SessionModelDropdown;
// grid 版 SessionModelPicker 仍在 session-model-picker.tsx 供 Welcome / 研究智能体表单使用.

// 列表级 SWR 缓存约定: scope 走 services/list-swr-cache 的 key 命名 (按用户隔离), 与页面级列表共用同一份 localStorage 缓存.
// 命中缓存时下拉首帧就有数据可选, 网络回来后无感覆盖 —— 不再"打开新建菜单必须先等接口加载完".
export type ListCacheSpec = { scope: string; userId?: string }

// 通用项目/issue/research 下拉选择 — 支持动态刷新 (需求: 中途新建的数据可被读到) + 本地缓存秒开
export function useAsyncList<T>(fetcher: () => Promise<T[]>, deps: any[], cache?: ListCacheSpec): { list: T[]; loading: boolean; refresh: () => void } {
  const scope = cache?.scope
  const userId = cache?.userId
  // 同一份缓存的标识: scope 或用户变化都要重新取种 (未登录时 userId 为空 → 登录后 key 变更)
  const cacheKey = scope ? `${scope}|${userId || ''}` : ''
  // 首帧同步读缓存, 避免"先空列表再跳变"
  // Seed from the cache synchronously so options exist on the first paint
  const [list, setList] = useState<T[]>(() => (scope ? (readListCache<T>(scope, userId)?.list || []) : []))
  const [loading, setLoading] = useState(false)
  const lastKeyRef = useRef(cacheKey)
  const load = useCallback(() => {
    setLoading(true)
    fetcher()
      .then(next => {
        setList(next)
        if (scope) writeListCache(scope, userId, next)
      })
      // 刷新失败保留缓存旧列表 (清空会让本来可选的瞬时清空)
      // Keep the cached list when the refresh fails instead of clearing the dropdown
      .catch(() => { if (!scope) setList([]) })
      .finally(() => setLoading(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey, ...deps])
  useEffect(() => {
    // 缓存标识变化 (如切换项目): 先用新 key 的缓存顶替上一份列表, 再后台刷新
    // Cache key change: swap in the new key's cache before the refresh lands
    if (lastKeyRef.current !== cacheKey) {
      lastKeyRef.current = cacheKey
      setList(scope ? (readListCache<T>(scope, userId)?.list || []) : [])
    }
    load()
  }, [load, cacheKey, scope, userId])
  return { list, loading, refresh: load }
}

// 下拉标题 + 刷新按钮 (加载中图标转圈): 项目/任务/协作设备三处共用同一形态.
// Label with a refresh button whose icon spins while the list reloads; shared by all three selects
export function LabelWithRefresh({ label, loading, onRefresh }: { label: React.ReactNode; loading?: boolean; onRefresh?: () => void }) {
  return (
    <span className="flex items-center gap-1.5">
      {label}
      {onRefresh && (
        <button type="button" onClick={onRefresh} title="刷新列表" className="inline-flex items-center justify-center rounded hover:bg-[var(--bg-card-hover)]">
          <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} style={{ color: 'var(--text-muted)' }} />
        </button>
      )}
    </span>
  )
}

export function SelectShell({ label, hint, current, placeholder, loading, onRefresh, children, dark }: {
  label: string; hint?: string; current?: string; placeholder?: string; loading?: boolean
  onRefresh?: () => void; children: React.ReactNode; dark: boolean
}) {
  return (
    <div>
      <SectionLabel hint={hint}>
        <LabelWithRefresh label={label} loading={loading} onRefresh={onRefresh} />
      </SectionLabel>
      {children}
      {current && <p className="mt-1 text-[length:var(--fs-xs)] truncate" style={{ color: 'var(--text-muted)' }}>当前: {current}</p>}
    </div>
  )
}

// 自定义下拉 (portal) — 替代 native <select>, 解决:
//   1. native 下拉被 modal overflow-y-auto 裁切 (portal 渲染到 body, 逃出裁切)
//   2. 长列表无搜索 (内置 Search 过滤, 列表 ≥ 7 项自动出现搜索框)
//   3. native 下拉用 OS 主题, dark 下变白底 (本组件完全跟随主题)
//   4. 列表项只能纯文本 (本组件支持 description / badge / disabled)
// 自动反向展开: 若下方空间不足且上方足够, 自动向上展开.
export type DropdownOption = {
  value: string
  label: string
  description?: string
  disabled?: boolean
  badge?: { text: string; color: string; bg: string }
}
export function DropdownSelect({
  value, onChange, options, placeholder, dark, disabled, emptyText, forceSearch, panelAction, icon, size = 'md', iconOnly = false, selectedAccent = false,
}: {
  value: string
  onChange: (v: string) => void
  options: DropdownOption[]
  placeholder?: string
  dark: boolean
  disabled?: boolean
  emptyText?: string
  forceSearch?: boolean
  panelAction?: { label: string; onClick: () => void; disabled?: boolean; icon?: React.ReactNode }
  /** 触发器前置图标: 紧凑态下选项名很短, 图标用来指明这一项选的是什么 */
  icon?: React.ReactNode
  /** sm = 简易模式欢迎页配置条上的紧凑触发器 (高度 28px, 宽度跟随内容) */
  size?: 'md' | 'sm'
  /** 仅显示前置图标；有有效选项时用高亮边框与图标表示已经选择 */
  iconOnly?: boolean
  /** 选中后文字/边框变蓝 (与「技能和记忆」同一套「选中变蓝」语义, 欢迎页配置条用) */
  selectedAccent?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number; width: number } | null>(null)

  const selected = options.find(o => o.value === value)
  const hasValidValue = !!selected
  const showSearch = !!forceSearch || options.length > 6

  // 计算 panel 位置 (开/关/滚动/resize 时刷新), 自动判断反向展开
  useEffect(() => {
    if (!open) return
    const update = () => {
      const el = triggerRef.current; if (!el) return
      const r = el.getBoundingClientRect()
      // 顶部操作行 (panelAction) 与空态文案都要算进高度, 否则向上展开时会压到触发器
      // The top action row and the empty-state text both add height; miss them and an
      // upward-opening panel lands on top of its trigger.
      const panelH = Math.min(340, Math.max(options.length * 48, 48) + (showSearch ? 56 : 0) + (panelAction ? 44 : 0) + 16)
      const openUp = r.bottom + panelH + 12 > window.innerHeight && r.top - panelH > 8
      // 紧凑触发器宽度随内容收缩, 面板按需加宽, 避免长项目/任务名被挤成一列窄条.
      setPos({ top: openUp ? Math.max(8, r.top - panelH - 4) : r.bottom + 4, left: r.left, width: size === 'sm' ? Math.max(r.width, 200) : r.width })
    }
    update()
    const onScroll = () => update()
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onScroll)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onScroll)
    }
  }, [open, options.length, showSearch, size, !!panelAction])

  // 外部点击 / Escape 关闭
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (triggerRef.current?.contains(t) || panelRef.current?.contains(t)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  useEffect(() => { if (!open) setQ('') }, [open])

  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase()
    if (!kw) return options
    return options.filter(o => `${o.label} ${o.description || ''}`.toLowerCase().includes(kw))
  }, [options, q])

  const onPick = (opt: DropdownOption) => {
    if (opt.disabled) return
    onChange(opt.value); setOpen(false)
  }

  return (
    <>
      <button ref={triggerRef} type="button" disabled={disabled} onClick={() => setOpen(v => !v)}
        title={size === 'sm' ? (selected ? selected.label : (placeholder || '')) : undefined}
        aria-label={iconOnly ? `${placeholder || '选择'}${selected ? `：${selected.label}` : ''}` : undefined}
        data-has-value={hasValidValue ? 'true' : 'false'}
        className={`${size === 'sm' ? (iconOnly ? 'h-7 w-7 flex-shrink-0 rounded-lg p-0 text-[length:var(--fs-sm)]' : 'max-w-[168px] h-7 px-2 gap-1 rounded-lg text-[length:var(--fs-sm)]') : 'w-full h-10 px-2.5 gap-2 rounded-xl text-[length:var(--fs-lg)]'} text-left flex items-center justify-between focus:outline-none focus:border-blue-500/40 disabled:opacity-50 disabled:cursor-not-allowed transition-colors hover:border-[var(--border-color-strong,#475569)]`}
        style={{
          background: 'var(--input-bg)',
          border: open || (iconOnly && hasValidValue) || (selectedAccent && hasValidValue) ? '1px solid rgba(59,130,246,0.72)' : '1px solid var(--input-border)',
          color: (selectedAccent && hasValidValue) ? 'var(--accent-primary)' : ('var(--text-primary)'),
          boxShadow: (iconOnly || selectedAccent) && hasValidValue ? '0 0 0 1px rgba(59,130,246,0.08)' : undefined,
        }}>
        <span className={`flex min-w-0 flex-1 items-center gap-1.5 ${iconOnly ? 'justify-center' : ''}`}>
          {icon && <span className="flex-shrink-0" style={{ color: (iconOnly || selectedAccent) && hasValidValue ? 'var(--accent-primary)' : 'var(--text-muted)' }}>{icon}</span>}
          {!iconOnly && <span className={`truncate ${selected ? '' : 'opacity-60'}`}>
            {selected ? selected.label : (placeholder || '— 请选择 —')}
          </span>}
        </span>
        {!iconOnly && <ChevronDown className={`w-3.5 h-3.5 flex-shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} style={{ color: 'var(--text-muted)' }} />}
      </button>
      {open && pos && createPortal(
        <div ref={panelRef} className="fixed z-[100]" style={{ top: pos.top, left: pos.left, width: pos.width }}>
          <div className="rounded-xl shadow-2xl overflow-hidden flex flex-col"
            style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)', maxHeight: 340, boxShadow: '0 12px 32px -8px rgba(0,0,0,0.45)' }}>
            {showSearch && (
              <div className="p-2 border-b" style={{ borderColor: 'var(--border-color)' }}>
                <div className="flex items-center gap-1.5 rounded-lg px-2 h-8" style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)' }}>
                  <Search className="w-3.5 h-3.5 flex-shrink-0" style={{ color: 'var(--text-muted)' }} />
                  <input value={q} onChange={e => setQ(e.target.value)} placeholder="搜索…" autoFocus
                    className="min-w-0 flex-1 bg-transparent text-[length:var(--fs-md)] focus:outline-none placeholder:!text-[var(--placeholder-color)]"
                    style={{ color: 'var(--text-primary)' }} />
                  {q && (
                    <button type="button" onClick={() => setQ('')} className="flex-shrink-0 rounded hover:bg-[var(--bg-card-hover)]" style={{ color: 'var(--text-muted)' }}>
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              </div>
            )}
            {panelAction && (
              <div className="border-b p-1.5" style={{ borderColor: 'var(--border-color)' }}>
                <button
                  type="button"
                  disabled={panelAction.disabled}
                  onClick={() => {
                    if (panelAction.disabled) return
                    setOpen(false)
                    panelAction.onClick()
                  }}
                  className="flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[length:var(--fs-md)] font-medium transition-colors hover:bg-blue-500/10 disabled:cursor-not-allowed disabled:opacity-40"
                  style={{ color: 'var(--accent-primary)' }}
                >
                  {panelAction.icon || <FolderPlus className="h-3.5 w-3.5 flex-shrink-0" />}
                  <span className="truncate">{panelAction.label}</span>
                </button>
              </div>
            )}
            <div className="flex-1 min-h-0 overflow-y-auto py-1">
              {filtered.length === 0 ? (
                <p className="text-[length:var(--fs-sm)] italic px-3 py-4 text-center" style={{ color: 'var(--text-muted)' }}>{emptyText || '无匹配项'}</p>
              ) : filtered.map(opt => {
                const active = opt.value === value
                return (
                  <button key={opt.value} type="button" disabled={opt.disabled} onClick={() => onPick(opt)}
                    className="w-full px-2.5 py-1.5 text-left flex items-start gap-2 transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                    style={{ background: active ? 'rgba(59,130,246,0.10)' : 'transparent' }}>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="truncate text-[length:var(--fs-md)]" style={{ color: 'var(--text-primary)' }}>{opt.label}</span>
                        {opt.badge && (
                          <span className="text-[length:var(--fs-xs)] px-1 py-0.5 rounded shrink-0" style={{ background: opt.badge.bg, color: opt.badge.color }}>{opt.badge.text}</span>
                        )}
                      </div>
                      {opt.description && <div className="text-[length:var(--fs-xs)] truncate mt-0.5" style={{ color: 'var(--text-muted)' }}>{opt.description}</div>}
                    </div>
                    {active && <CheckCircle2 className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" style={{ color: 'var(--accent-primary)' }} />}
                  </button>
                )
              })}
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  )
}

// 目的/描述 + 附件 融合输入框 — 对标系统原生 chat composer (单一边框容器内:
// 附件芯片 + textarea + 上传工具条), 附件不再单独成块, 视觉与交互统一.
export function DescriptionWithAttachments({ value, onValueChange, placeholder, attachments, setAttachments, projectId, dark }: {
  value: string
  onValueChange: (v: string) => void
  placeholder?: string
  attachments: Attachment[]
  setAttachments: React.Dispatch<React.SetStateAction<Attachment[]>>
  projectId?: string
  dark: boolean
}) {
  const fileRef = useRef<HTMLInputElement>(null)
  const [dragOver, setDragOver] = useState(false)

  const addFiles = useCallback((files: FileList | File[]) => {
    const arr = Array.from(files)
    arr.forEach(file => {
      const isImg = file.type.startsWith('image/')
      const att: Attachment = {
        id: newAttId(), name: file.name, size: file.size,
        previewUrl: isImg ? URL.createObjectURL(file) : undefined,
        kind: isImg ? 'image' : 'file', status: 'uploading',
      }
      setAttachments(prev => [...prev, att])
      uploadAttachmentFile(file, projectId)
        .then(res => setAttachments(prev => prev.map(a => a.id === att.id ? { ...a, status: 'done', path: res.path } : a)))
        .catch(e => setAttachments(prev => prev.map(a => a.id === att.id ? { ...a, status: 'error', error: e?.message || '上传失败' } : a)))
    })
  }, [projectId, setAttachments])

  // 全局粘贴: 仅图片 (与 attachments.tsx 的 AttachmentComposer 行为一致)
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items
      if (!items) return
      const imgs: File[] = []
      for (let i = 0; i < items.length; i += 1) {
        const f = items[i].getAsFile()
        if (f && f.type.startsWith('image/')) imgs.push(f)
      }
      if (imgs.length > 0) { e.preventDefault(); addFiles(imgs) }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [addFiles])

  const remove = (id: string) => setAttachments(prev => {
    const target = prev.find(a => a.id === id)
    if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
    return prev.filter(a => a.id !== id)
  })

  return (
    <div>
      <SectionLabel hint="Ctrl+V 粘贴 / 拖拽 / 点附件">目的 / 问题描述</SectionLabel>
      <div
        onDragOver={e => { e.preventDefault(); setDragOver(true) }}
        onDragLeave={() => setDragOver(false)}
        onDrop={e => { e.preventDefault(); setDragOver(false); if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files) }}
        className="relative rounded-xl transition-colors focus-within:border-blue-500/40"
        style={{ background: 'var(--input-bg)', border: `1px solid ${dragOver ? 'rgba(59,130,246,0.6)' : 'var(--input-border)'}` }}>
        <input ref={fileRef} type="file" multiple className="hidden" onChange={e => { if (e.target.files?.length) addFiles(e.target.files); e.target.value = '' }} />
        {attachments.length > 0 && (
          <div className="flex flex-wrap items-start gap-1.5 px-3 pt-2.5">
            {attachments.map(a => (
              <div key={a.id} className="relative group flex-shrink-0" title={`${a.name}${a.size ? ` · ${formatFileSize(a.size)}` : ''}`}>
                {a.kind === 'image' && a.previewUrl ? (
                  <div className="w-9 h-9 rounded-md overflow-hidden relative" style={{ background: 'var(--modal-bg)', border: '1px solid var(--input-border)' }}>
                    <img src={a.previewUrl} alt={a.name} className="w-full h-full object-cover" />
                    {a.status === 'uploading' && <div className="absolute inset-0 bg-black/40" />}
                    {a.status === 'error' && <div className="absolute inset-0 bg-red-500/60 text-white text-[length:var(--fs-xs)] flex items-center justify-center">失败</div>}
                  </div>
                ) : (
                  <div className="h-9 px-2 rounded-md flex items-center gap-1 text-[length:var(--fs-xs)]"
                    style={{ background: 'var(--modal-bg)', border: '1px solid var(--input-border)', color: 'var(--text-secondary)' }}>
                    <Paperclip className="w-3 h-3" /><span className="max-w-[80px] truncate">{a.name}</span>
                  </div>
                )}
                <button type="button" onClick={() => remove(a.id)}
                  className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-red-500 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                  <X className="w-2.5 h-2.5" strokeWidth={3} />
                </button>
              </div>
            ))}
          </div>
        )}
        <ExpandableTextarea value={value} onValueChange={onValueChange} placeholder={placeholder}
          overlayTitle="编辑目的 / 问题描述"
          className="w-full bg-transparent resize-none border-0 px-3 py-2 text-[length:var(--fs-lg)] leading-relaxed placeholder:!text-[var(--placeholder-color)] focus:outline-none"
          style={{ minHeight: 72, color: 'var(--text-primary)' }} />
        <div className="flex items-center gap-2 px-3 pb-2">
          <button type="button" onClick={() => fileRef.current?.click()}
            className="inline-flex items-center gap-1.5 h-7 px-2 rounded-lg text-[length:var(--fs-md)] transition-colors hover:bg-[var(--bg-card-hover)]"
            style={{ color: 'var(--text-secondary)' }}>
            <Paperclip className="w-3.5 h-3.5" /> 附件
          </button>
          <span className="text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>{attachments.length > 0 ? `${attachments.filter(a => a.status === 'done').length}/${attachments.length} 已上传` : '可粘贴截图或拖入文件'}</span>
        </div>
      </div>
    </div>
  )
}

// Skill / Memory 选择器 (学习 research-agent-team-modal 的 selectionPanel 模式):
// 主表单内只放 2 个紧凑按钮 (Skill N/M / Memory N/M), 点击打开二级 modal;
// modal 内是滚动 checkbox 列表 + 搜索 + 主Skill/互斥角标. 默认全集启用, 取消勾选 = excluded.
//
// lockedOf(id) → 主Skill 关联锁定, 强制勾选不可取消
// mutexOf(id)  → 冲突类, 置灰不可选 (互斥禁用)
// accentOf(id) → 返回 '主Skill' | '互斥' 等角标文字 (仅 Research 用, Session 不传)

// 全选 / 全不选的一次性写回: 调用方的 onToggleX 是「按闭包里那一份集合取反」的写法,
// 循环里连调多次会被 React 批处理成只生效最后一次, 所以批量必须走这里用函数式更新.
// Bulk write-back for select-all / select-none: callers' onToggleX flips a captured set,
// so a loop of calls collapses into the last one; functional update avoids that.
export function bulkExclude(setter: Dispatch<SetStateAction<Set<string>>>, ids: string[], excluded: boolean) {
  setter(prev => {
    const next = new Set(prev)
    for (const id of ids) { if (excluded) next.add(id); else next.delete(id) }
    return next
  })
}

const SkillGraphPanel = lazy(() => import('./skill-graph-panel').then(module => ({ default: module.SkillGraphPanel })))

export function SkillMemoryPicker({
  skills, memories,
  excludedSkills, excludedMemories,
  onToggleSkill, onToggleMemory, onBulkToggle,
  skillLockedOf, skillMutexOf, skillAccentOf,
  disabled, dark,
  singleTrigger = false,
  iconOnlyTrigger = false,
  emptySkillText = '暂无 Skill',
  emptyMemoryText = '暂无 Memory',
  onOpenMarket,
  compact = false,
  triggerless = false,
  openRequest = null,
}: {
  skills: PickItem[]
  memories: PickItem[]
  excludedSkills: Set<string>
  excludedMemories: Set<string>
  onToggleSkill: (id: string) => void
  onToggleMemory: (id: string) => void
  /** 批量勾选/取消 (全选 / 全不选); 未传则不显示这两个按钮. excluded=true 表示移出勾选 */
  onBulkToggle?: (kind: 'skill' | 'memory', ids: string[], excluded: boolean) => void
  skillLockedOf?: (id: string) => boolean
  skillMutexOf?: (id: string) => boolean
  skillAccentOf?: (id: string) => string | undefined
  disabled?: boolean
  dark: boolean
  /** 单按钮形态 (简易模式欢迎页): 一个入口开弹窗, 弹窗内用 tab 切换 Skill / Memory */
  singleTrigger?: boolean
  /** 单按钮仅显示图标；存在至少一个已启用项时高亮边框与图标 */
  iconOnlyTrigger?: boolean
  emptySkillText?: string
  emptyMemoryText?: string
  /** 打开技能市场 (Skill 弹窗右上角入口) */
  onOpenMarket?: () => void
  /** 紧凑高度: 用于极简模式欢迎页配置条 */
  compact?: boolean
  /** 不渲染自身触发按钮 (由外部提供触发入口, 仅保留弹窗) */
  triggerless?: boolean
  /** 由外部控制打开到哪个 tab (欢迎页 Quick Picker 的「打开完整面板」). seq 变化即打开 */
  openRequest?: { kind: 'skill' | 'memory'; seq: number } | null
}) {
  const [panel, setPanel] = useState<null | 'skill' | 'memory'>(null)
  const [graphOpen, setGraphOpen] = useState(false)
  const [q, setQ] = useState('')
  // 预览 (技能正文) + 列表筛选 (scope / 已选)
  const [previewItem, setPreviewItem] = useState<PickItem | null>(null)
  const [scopeFilter, setScopeFilter] = useState<'all' | 'user' | 'project' | 'builtin'>('all')
  const [onlySelected, setOnlySelected] = useState(false)
  // 主从双栏: 当前在右侧详情面板展示的条目 (默认第一项)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // 左栏套件两级导航: 当前套件筛选 ('all' | '__standalone__' | 套件 slug)
  const [selectedSuite, setSelectedSuite] = useState('all')
  const [suiteMenuOpen, setSuiteMenuOpen] = useState(false)

  const enabledSkillCount = skills.filter(it => (skillLockedOf?.(it.id) || (!skillMutexOf?.(it.id) && !excludedSkills.has(it.id)))).length
  const enabledMemoryCount = memories.filter(it => !excludedMemories.has(it.id)).length
  const enabledTotal = enabledSkillCount + enabledMemoryCount
  const availableTotal = skills.length + memories.length
  const hasValidValue = !disabled && enabledTotal > 0

  const items = panel === 'skill' ? skills : memories
  // 右侧详情面板的选中项: 点行选中, 无选中/失效时回落第一项
  const selectedItem = items.find(it => it.id === selectedId) ?? items[0] ?? null
  const detailIsSkill = panel === 'skill'
  const detailChecked = !!selectedItem && (detailIsSkill
    ? (!!skillLockedOf?.(selectedItem.id) || (!skillMutexOf?.(selectedItem.id) && !excludedSkills.has(selectedItem.id)))
    : !excludedMemories.has(selectedItem.id))
  const detailLocked = detailIsSkill && !!selectedItem && !!skillLockedOf?.(selectedItem.id)
  const detailMutex = detailIsSkill && !!selectedItem && !!skillMutexOf?.(selectedItem.id)
  const detailMarket = selectedItem && detailIsSkill ? skillMarketBadge(selectedItem.market) : null
  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase()
    return items.filter(it => {
      if (kw && !`${it.name} ${it.description || ''}`.toLowerCase().includes(kw)) return false
      // scope 筛选 (仅技能有意义; Memory 全是用户级)
      if (panel === 'skill' && scopeFilter !== 'all' && it.scope !== scopeFilter) return false
      // 只看已选
      if (onlySelected) {
        const on = panel === 'skill'
          ? (skillLockedOf?.(it.id) || (!skillMutexOf?.(it.id) && !excludedSkills.has(it.id)))
          : !excludedMemories.has(it.id)
        if (!on) return false
      }
      return true
    })
  }, [items, q, panel, scopeFilter, onlySelected, skillLockedOf, skillMutexOf, excludedSkills, excludedMemories])

  // scope 筛选的可用项 (只列真正存在的 scope, 避免出现空的筛选按钮)
  const scopeOptions = useMemo(() => {
    const set = new Set(skills.map(it => it.scope))
    return (['all', 'user', 'project', 'builtin'] as const).filter(key => key === 'all' || set.has(key))
  }, [skills])

  const groupedItems = useMemo(() => (
    panel === 'skill'
      ? groupSkillsBySuite(filtered)
      : filtered.map(it => ({ key: `item:${it.id}`, suite: null, skills: [it] }))
  ), [filtered, panel])

  // 套件两级导航: 顶部套件筛选 chips + 下方所选套件的扁平技能列表
  const suiteOptions = useMemo(() => (
    panel === 'skill'
      ? groupedItems.filter(g => g.suite).map(g => ({ slug: g.suite.slug, name: g.suite.name || g.suite.slug, count: g.skills.length }))
      : []
  ), [groupedItems, panel])
  const hasStandalone = panel === 'skill' && groupedItems.some(g => !g.suite)
  const suiteMenuOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [{ value: 'all', label: '全部' }]
    for (const s of suiteOptions) opts.push({ value: s.slug, label: `${s.name} (${s.count})` })
    if (hasStandalone) opts.push({ value: '__standalone__', label: '非套件' })
    return opts
  }, [suiteOptions, hasStandalone])
  const currentSuiteLabel = selectedSuite === 'all' ? '全部'
    : selectedSuite === '__standalone__' ? '非套件'
    : (suiteOptions.find(s => s.slug === selectedSuite)?.name || '全部')
  // 选中具体套件时, 右侧详情面板展示套件整体介绍 (而非单个技能)
  const selectedSuiteGroup = selectedSuite !== 'all' && selectedSuite !== '__standalone__'
    ? (groupedItems.find(g => g.suite?.slug === selectedSuite) ?? null)
    : null
  // 套件说明来自 market.suite.folder_md (frontmatter: name/description/order + markdown 正文)
  let suiteDescription = ''
  let suiteBody = ''
  if (selectedSuiteGroup?.suite?.folder_md) {
    const md = String(selectedSuiteGroup.suite.folder_md)
    const match = md.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?/)
    if (match) {
      const dm = match[1].match(/^description\s*:\s*(.*)$/m)
      if (dm) suiteDescription = dm[1].trim().replace(/^["']|["']$/g, '')
      suiteBody = md.slice(match[0].length)
    } else {
      suiteBody = md
    }
  }
  // 套件流程图: 按 market.suite.path 的第一段(阶段目录)把成员分阶段, 供「流程」横向流程图渲染
  const suiteStages: { key: string; num: string; name: string; skills: PickItem[] }[] = []
  if (selectedSuiteGroup) {
    const map = new Map<string, { num: string; name: string; skills: PickItem[] }>()
    for (const sk of selectedSuiteGroup.skills) {
      const seg = String(sk.market?.suite?.path || '').split('/')[0] || ''
      const m = seg.match(/^(\d+)[-—_]?(.*)$/)
      const num = m ? m[1] : ''
      const name = m ? (m[2] || seg) : seg
      const key = seg || '其他'
      if (!map.has(key)) map.set(key, { num, name, skills: [] })
      map.get(key)!.skills.push(sk)
    }
    for (const [key, v] of map) suiteStages.push({ key, ...v })
    suiteStages.sort((a, b) => a.num.localeCompare(b.num, undefined, { numeric: true }))
  }
  // 套件封面/市场元数据 (coverUrl + presentation.workflow): 按需从市场拉取, 失败静默回落
  const [suiteArtifact, setSuiteArtifact] = useState<MarketArtifact | null>(null)
  useEffect(() => {
    setSuiteArtifact(null)
    const suite = selectedSuiteGroup?.suite
    if (suite?.slug && suite?.version) {
      let alive = true
      getSkillMarketArtifact('suite', suite.slug, suite.version)
        .then(art => { if (alive) setSuiteArtifact(art) })
        .catch(() => {})
      return () => { alive = false }
    }
  }, [selectedSuiteGroup?.suite?.slug, selectedSuiteGroup?.suite?.version])
  const displayedItems = useMemo(() => {
    const rows: PickItem[] = []
    for (const g of groupedItems) {
      const matches = selectedSuite === 'all'
        || (g.suite ? g.suite.slug === selectedSuite : selectedSuite === '__standalone__')
      if (!matches) continue
      rows.push(...g.skills)
    }
    return rows
  }, [groupedItems, selectedSuite])

  // 切面板时重置套件筛选 (记忆面板无套件概念)
  useEffect(() => { setSelectedSuite('all') }, [panel])

  // 全选 / 全不选: 只作用于当前列表 (搜索过滤后看到的那批), 锁定(主Skill)与互斥项不参与.
  // Select-all / select-none acts on the visible (filtered) rows; locked and mutex rows are skipped.
  const bulkSet = (enable: boolean) => {
    const isSkill = panel === 'skill'
    // 作用于当前显示的那批 (含套件筛选后的结果), 所以「选套件 → 全选」= 一键注入整个套件.
    const ids = displayedItems
      .filter(it => !(isSkill && (skillLockedOf?.(it.id) || skillMutexOf?.(it.id))))
      .map(it => it.id)
    if (ids.length === 0) return
    onBulkToggle?.(isSkill ? 'skill' : 'memory', ids, !enable)
  }

  const close = useCallback(() => { setPanel(null); setQ('') }, [])
  const pickerTitleId = useId()
  const panelRef = useRef<HTMLDivElement | null>(null)
  // 打开弹窗的入口按钮: 关闭时把焦点还给它 (搜索框 autoFocus 会抢走焦点,
  // 不能用 effect 里当时的 activeElement 当「之前焦点」).
  const openerRef = useRef<HTMLElement | null>(null)
  const openPanel = useCallback((next: 'skill' | 'memory') => {
    openerRef.current = document.activeElement as HTMLElement | null
    setPanel(next)
  }, [])
  // 外部打开控制 (欢迎页 Quick Picker 的「打开完整面板」): seq 变化即打开对应 tab.
  const openRequestRef = useRef(openRequest)
  openRequestRef.current = openRequest
  useEffect(() => {
    if (openRequest == null) return
    const req = openRequestRef.current
    if (!req) return
    setPanel(req.kind)
    setQ('')
    setOnlySelected(false)
    setScopeFilter('all')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest?.seq])
  const graphOpenRef = useRef(graphOpen)
  graphOpenRef.current = graphOpen
  // 只在「打开/关闭」时跑焦点管理; Tab 切换 (skill⇄memory) 不重跑,
  // 否则 previouslyFocused 会被记成面板里的 Tab 按钮, 关闭时无处归还.
  const isPickerOpen = panel !== null

  // 模态无障碍 (critique P1): 聚焦搜索框、Tab 焦点困在面板内、Esc 关闭、
  // 关闭后把焦点还给打开它的入口按钮。图谱浮层打开时暂停本面板的 Esc/陷阱,
  // 避免一次 Esc 同时关掉两层。
  useEffect(() => {
    if (!isPickerOpen) return
    const root = panelRef.current
    const focusables = () => Array.from(root?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    ) || []).filter(el => el.offsetParent !== null)

    const focusTimer = window.setTimeout(() => {
      if (graphOpenRef.current) return
      root?.querySelector<HTMLInputElement>('input[type="text"], input:not([type])')?.focus()
    }, 0)

    const onKeyDown = (event: KeyboardEvent) => {
      if (graphOpenRef.current) return
      if (event.key === 'Escape') {
        event.preventDefault()
        close()
        return
      }
      if (event.key !== 'Tab') return
      const list = focusables()
      if (list.length === 0) return
      const first = list[0]
      const last = list[list.length - 1]
      const active = document.activeElement as HTMLElement | null
      if (event.shiftKey) {
        if (active === first || !root?.contains(active)) { event.preventDefault(); last.focus() }
      } else if (active === last || !root?.contains(active)) {
        event.preventDefault(); first.focus()
      }
    }

    document.addEventListener('keydown', onKeyDown)
    return () => {
      window.clearTimeout(focusTimer)
      document.removeEventListener('keydown', onKeyDown)
      const opener = openerRef.current
      if (opener && opener.isConnected && typeof opener.focus === 'function') {
        opener.focus()
      }
    }
  }, [isPickerOpen, close])

  const btnCls = compact
    ? "h-7 min-w-0 rounded-lg border px-1.5 text-[length:var(--fs-xs)] flex items-center justify-between gap-1.5 transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-50 disabled:cursor-not-allowed sm:px-2 sm:text-[length:var(--fs-sm)]"
    : "h-9 min-w-0 rounded-lg border px-2 text-[length:var(--fs-md)] flex items-center justify-between gap-2 transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-50 disabled:cursor-not-allowed"

  const renderItem = (it: PickItem, nested = false) => {
    const isSkill = panel === 'skill'
    const locked = isSkill && !!skillLockedOf?.(it.id)
    const mutex = isSkill && !!skillMutexOf?.(it.id)
    const checked = isSkill ? (locked || (!mutex && !excludedSkills.has(it.id))) : !excludedMemories.has(it.id)
    const accent = isSkill ? skillAccentOf?.(it.id) : undefined
    const onToggle = isSkill ? onToggleSkill : onToggleMemory
    const marketBadge = isSkill ? skillMarketBadge(it.market) : null
    const folder = nested ? suiteMemberFolder(it.market) : ''
    const showBadge = isSkill && (!nested || marketBadge?.tone !== 'purple')
    return (
      <div
        key={it.id}
        onClick={() => setSelectedId(it.id)}
        className={`flex cursor-pointer items-start gap-2 rounded-md py-2.5 pl-2.5 pr-1.5 transition-colors hover:bg-[var(--bg-card-hover)] ${nested ? 'ml-3 border-l pl-3' : ''}`}
        style={{
          // 状态用左侧色条 + 浅底表达 (不用 opacity 压文字);
          // 互斥项仍可读, 只是明确不可选; 选中项(右侧详情展示)再叠一层强调.
          ...(nested ? { borderColor: 'var(--border-color)' } : {}),
          ...(it.id === selectedId
            ? { borderLeft: '2px solid var(--accent-primary)', background: 'color-mix(in srgb, var(--accent-primary) 7%, transparent)' }
            : mutex
              ? { borderLeft: '2px solid var(--border-color-strong)' }
              : checked
                ? { borderLeft: '2px solid var(--accent-primary)', background: 'color-mix(in srgb, var(--accent-primary) 5%, transparent)' }
                : { borderLeft: '2px solid transparent' }),
        }}
      >
        <input type="checkbox" checked={checked} disabled={locked || mutex}
          onChange={() => !locked && !mutex && onToggle(it.id)}
          onClick={event => event.stopPropagation()}
          aria-label={`${checked ? '排除' : '包含'} ${it.name}`}
          className="mt-1 h-4 w-4 flex-shrink-0 accent-blue-500" />
        {/* 文字保持满对比度: 未选/互斥用状态表达 (勾选框 + 浅底 + 左侧状态条),
            不用 opacity 压正文 —— 压过的描述只有 ~2.7:1, 恰恰是用户最需要读的。 */}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="truncate text-[length:var(--fs-md)]" style={{ color: 'var(--text-primary)' }}>{it.name}</span>
            {nested && folder && (
              <span className="shrink-0 rounded px-1 py-0.5 text-[length:var(--fs-xs)]" style={MARKET_TONE_STYLE.muted} title={it.market?.suite?.path}>{folder}</span>
            )}
            {it.research_role && <span className="px-1 py-0.5 rounded text-[length:var(--fs-xs)] shrink-0" style={{ background: 'rgba(16,185,129,0.15)', color: 'var(--text-success)' }}>{it.research_role}</span>}
            <span className="px-1 py-0.5 rounded text-[length:var(--fs-xs)] shrink-0" style={{ background: 'rgba(168,85,247,0.15)', color: 'var(--accent-suite)' }}>{SCOPE_LABEL[it.scope] || it.scope}</span>
            {/* 选择场景只保留有决策价值的市场徽标 (来自市场/套件);
                "未发布" 是投稿状态, 对"选择上下文"无意义, 移到预览里。 */}
            {showBadge && marketBadge && marketBadge.tone !== 'muted' && (
              <span
                className="max-w-[12rem] shrink-0 truncate rounded px-1 py-0.5 text-[length:var(--fs-xs)]"
                style={MARKET_TONE_STYLE[marketBadge.tone]}
                title={it.market?.submission_error || undefined}
              >{marketBadge.label}</span>
            )}
          </div>
          {it.description && (
            <div className="text-[length:var(--fs-sm)] truncate" style={{ color: 'var(--text-secondary)' }} title={it.description}>
              {it.description}
            </div>
          )}
        </div>
        {/* 正文预览: 截断的描述不足以判断技能用途, 允许就地查看 */}
        {isSkill && it.description ? (
          <button
            type="button"
            onClick={event => { event.stopPropagation(); setPreviewItem(it) }}
            aria-label={`预览 ${it.name} 的正文`}
            title="查看技能正文"
            data-testid={`skill-preview-entry-${it.id}`}
            className="inline-flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-card-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <Eye className="h-4 w-4" strokeWidth={1.8} />
          </button>
        ) : null}
        {accent && (
          <span className="shrink-0 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[length:var(--fs-xs)]"
            style={{ background: 'rgba(59,130,246,0.15)', color: 'var(--accent-primary)' }}>
            {accent === '互斥' ? <Ban className="w-2.5 h-2.5" /> : <Lock className="w-2.5 h-2.5" />}{accent}
          </span>
        )}
      </div>
    )
  }

  return (
    <>
      {!triggerless && (
        <div className={singleTrigger ? '' : 'grid grid-cols-2 gap-1 sm:gap-2'}>
          {singleTrigger ? (
          <button type="button" onClick={() => openPanel('skill')} disabled={disabled}
            title="选择注入本次会话的 Skill 与 Memory"
            aria-label={`记忆和技能：${enabledTotal}/${availableTotal} 已启用`}
            data-has-value={hasValidValue ? 'true' : 'false'}
            className={iconOnlyTrigger
              ? 'easy-icon-btn h-7 w-7 flex-shrink-0 justify-center rounded-full text-[length:var(--fs-sm)] flex items-center transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-50 disabled:cursor-not-allowed'
              : 'h-7 min-w-0 max-w-[168px] justify-between gap-1 px-2 rounded-lg border text-[length:var(--fs-sm)] flex items-center transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-50 disabled:cursor-not-allowed'}
            style={iconOnlyTrigger
              ? {
                  /* 图标形态与输入框按钮同款: 无边框圆形, 与左邻右舍图标恒同色 (issue 2026-10-20 统一).
                     启用状态不再变色 (邻居可合作计算机无此状态, 变蓝会显得一个蓝一个白),
                     已启用数量保留在 tooltip / aria-label 里。 */
                  color: dark ? 'var(--text-secondary)' : '#374151',
                }
              : {
                  borderColor: hasValidValue ? 'rgba(59,130,246,0.72)' : 'var(--input-border)',
                  color: hasValidValue ? 'var(--accent-primary)' : 'var(--text-secondary)',
                  boxShadow: hasValidValue ? '0 0 0 1px rgba(59,130,246,0.08)' : undefined,
                }}>
            <span className={`flex min-w-0 items-center gap-1.5 truncate ${iconOnlyTrigger ? 'justify-center' : ''}`}>
              <BrainCircuit className="h-[16px] w-[16px] flex-shrink-0" strokeWidth={2} />
              {!iconOnlyTrigger && '记忆和技能'}
            </span>
            {/* 与执行页一致: 入口直接显示启用数, 不用先点开才知道当前有多少项会注入. */}
            {!iconOnlyTrigger && (
              <span className="shrink-0 tabular-nums text-[length:var(--fs-xs)]" style={{ color: hasValidValue ? 'var(--accent-primary)' : 'var(--text-muted)' }}>
                {enabledTotal}/{availableTotal}
              </span>
            )}
          </button>
        ) : (
          <>
            <button type="button" onClick={() => openPanel('skill')} disabled={disabled} className={btnCls}
              style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}>
              <span className="flex items-center gap-1 whitespace-nowrap">
                <span className="hidden sm:inline" style={{ color: 'var(--accent-primary)' }}><Lock className="w-3 h-3" /></span>
                Skill
              </span>
              <span className="hidden text-[length:var(--fs-sm)] tabular-nums sm:inline" style={{ color: 'var(--text-muted)' }}>{enabledSkillCount}/{skills.length}</span>
            </button>
            <button type="button" onClick={() => openPanel('memory')} disabled={disabled} className={btnCls}
              style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}>
              <span className="flex items-center gap-1 whitespace-nowrap">
                <span className="hidden sm:inline" style={{ color: 'var(--accent-suite)' }}><Eye className="w-3 h-3" /></span>
                Memory
              </span>
              <span className="hidden text-[length:var(--fs-sm)] tabular-nums sm:inline" style={{ color: 'var(--text-muted)' }}>{enabledMemoryCount}/{memories.length}</span>
            </button>
          </>
        )}
        </div>
      )}

      {/* 走 portal: 调用方可能位于 backdrop-filter/overflow:hidden 的容器内 (简易模式输入框),
          那种祖先会成为 fixed 定位的包含块并把浮层裁掉. */}
      {panel === 'skill' && graphOpen && createPortal(
        <Suspense fallback={null}>
          {/* 新建会话流程: 把「本次将启用的技能」传给图谱, 「本次会话」模式就有意义了 */}
          <SkillGraphPanel
            onClose={() => setGraphOpen(false)}
            focusSkillIds={skills
              .filter(it => skillLockedOf?.(it.id) || (!skillMutexOf?.(it.id) && !excludedSkills.has(it.id)))
              .map(it => it.id)
              .filter(Boolean)}
          />
        </Suspense>,
        document.body,
      )}
      {panel && createPortal(
        <div data-testid="skill-memory-overlay" className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4" onClick={close}>
          <div
            ref={panelRef}
            data-testid="skill-memory-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby={pickerTitleId}
            className="flex max-h-[min(720px,calc(100vh-64px))] w-[min(920px,calc(100vw-32px))] flex-col rounded-2xl shadow-2xl"
            onClick={e => e.stopPropagation()} style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)' }}>
            <div className="border-b" style={{ borderColor: 'var(--border-color)' }}>
              <div className="flex items-start justify-between gap-2 px-4 pt-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h3 id={pickerTitleId} className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>记忆和技能</h3>
                  </div>
                  <p className="mt-0.5 hidden text-[length:var(--fs-sm)] sm:block" style={{ color: 'var(--text-secondary)' }}>选择本次会话启用的 Skill 与 Memory</p>
                </div>
                <button type="button" onClick={close} className="w-9 h-9 flex-shrink-0 rounded-lg flex items-center justify-center hover:bg-[var(--bg-card-hover)] sm:w-7 sm:h-7" style={{ color: 'var(--text-muted)' }} aria-label="关闭记忆和技能弹窗">
                  <X className="w-4 h-4" />
                </button>
              </div>
              {/* 模式条: 明确"这里在做什么、什么时候生效" —— 与执行页的"即时注入"区分开 */}
              <div className="mx-4 mb-2 flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[length:var(--fs-xs)]" style={{ background: 'color-mix(in srgb, var(--accent-primary) 8%, transparent)', color: 'var(--text-secondary)' }}>
                <Sparkles className="h-3 w-3 flex-shrink-0" style={{ color: 'var(--accent-primary)' }} />
                <span>创建会话前选择 · 创建时生效</span>
              </div>
              <div className="flex flex-wrap items-center gap-2 px-4 pb-3 pt-0">
                {singleTrigger ? (
                  <div className="inline-flex items-center gap-1 rounded-lg p-0.5" style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)' }}>
                    {(['skill', 'memory'] as const).map(kind => (
                      <button key={kind} type="button" onClick={() => { setPanel(kind); setQ(''); setOnlySelected(false); setScopeFilter('all') }}
                        className="h-9 rounded-md px-2.5 text-[length:var(--fs-md)] transition-colors sm:h-7"
                        title={kind === 'skill'
                          ? `本次会话将启用 ${enabledSkillCount}/${skills.length} 个 Skill`
                          : `本次会话将启用 ${enabledMemoryCount}/${memories.length} 个 Memory`}
                        style={panel === kind
                          ? (kind === 'memory'
                            ? { background: 'rgba(34,211,238,0.16)', color: 'var(--accent-secondary)' }
                            : { background: 'rgba(59,130,246,0.18)', color: 'var(--accent-primary)' })
                          : { color: 'var(--text-muted)' }}>
                        {kind === 'skill' ? `Skill ${enabledSkillCount}/${skills.length}` : `Memory ${enabledMemoryCount}/${memories.length}`}
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {panel === 'skill' ? 'Skill 选择' : 'Memory 选择'}
                  </div>
                )}
                {/* 筛选: scope + 只看已选 (20+ 项时定位"已选了什么") */}
                {panel === 'skill' && (
                  <div className="flex items-center gap-1">
                    {scopeOptions.map(key => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setScopeFilter(key)}
                        aria-pressed={scopeFilter === key}
                        className="h-7 rounded-full px-2 text-[length:var(--fs-xs)] transition-colors"
                        style={scopeFilter === key
                          ? { background: 'color-mix(in srgb, var(--accent-primary) 16%, transparent)', color: 'var(--accent-primary)' }
                          : { color: 'var(--text-muted)' }}
                      >
                        {key === 'all' ? '全部' : SCOPE_LABEL[key] || key}
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => setOnlySelected(v => !v)}
                      aria-pressed={onlySelected}
                      className="h-7 rounded-full px-2 text-[length:var(--fs-xs)] transition-colors"
                      style={onlySelected
                        ? { background: 'color-mix(in srgb, var(--accent-primary) 16%, transparent)', color: 'var(--accent-primary)' }
                        : { color: 'var(--text-muted)' }}
                    >
                      只看已选
                    </button>
                  </div>
                )}
                <div className="ml-auto flex flex-shrink-0 items-center gap-1">
                  {/* 图谱与市场都只属于 Skill: Memory 面板两者都不出现 */}
                  {panel === 'skill' && (
                  <button
                    type="button"
                    onClick={() => setGraphOpen(true)}
                    className="h-7 rounded-lg border px-2 text-[length:var(--fs-sm)] text-violet-400 transition-colors hover:bg-violet-500/10"
                    style={{ borderColor: 'rgba(168,85,247,.3)' }}
                    data-testid="skill-memory-graph-entry"
                    title="查看技能之间的关系: 目录归属 / 套件成员 / 市场来源"
                  >
                    技能图谱
                  </button>
                  )}
                  {/* 市场只属于 Skill: Memory 面板不出现任何市场入口 */}
                  {onOpenMarket && panel === 'skill' && (
                    <button type="button" onClick={() => { close(); onOpenMarket() }}
                      className="h-7 rounded-lg border px-2 text-[length:var(--fs-sm)] text-emerald-400 transition-colors hover:bg-emerald-500/10"
                      style={{ borderColor: 'rgba(16,185,129,.3)' }}
                      data-testid="skill-picker-market-entry">
                      技能市场
                    </button>
                  )}
                </div>
              </div>
            </div>
            <div className="px-3 pt-3 flex items-center gap-2">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 h-8 focus-within:outline focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-[var(--accent-primary)]" style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)' }}>
                <Search className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                <input
                  value={q}
                  onChange={e => setQ(e.target.value)}
                  placeholder="搜索名称或描述…"
                  autoFocus
                  aria-label={panel === 'skill' ? '搜索 Skill 名称或描述' : '搜索 Memory 名称或描述'}
                  // 键盘效率: Esc 清空搜索, Cmd/Ctrl+A 全选当前结果, ↓ 进入列表第一行.
                  onKeyDown={e => {
                    if (e.key === 'Escape' && q) { e.preventDefault(); setQ(''); return }
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a' && onBulkToggle) {
                      e.preventDefault()
                      bulkSet(true)
                      return
                    }
                    if (e.key === 'ArrowDown') {
                      e.preventDefault()
                      const first = panelRef.current?.querySelector<HTMLElement>('input[type="checkbox"]:not([disabled])')
                      first?.focus()
                    }
                  }}
                  className="flex-1 bg-transparent text-[length:var(--fs-md)] focus:outline-none" style={{ color: 'var(--text-primary)' }}
                />
              </div>
            </div>
            <div className="flex min-h-0 flex-1">
              <div className="w-[320px] flex-shrink-0 overflow-y-auto border-r p-3" style={{ borderColor: 'var(--border-color)', background: 'var(--bg-secondary)' }}>
              {filtered.length === 0 ? (
                <div className="flex flex-col items-center gap-1 px-2 py-8 text-center">
                  <p className="text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
                    {panel === 'skill' ? emptySkillText : emptyMemoryText}
                  </p>
                  {(scopeFilter !== 'all' || onlySelected || q.trim()) && (
                    <button
                      type="button"
                      onClick={() => { setScopeFilter('all'); setOnlySelected(false); setQ('') }}
                      className="text-[length:var(--fs-sm)] underline"
                      style={{ color: 'var(--accent-primary)' }}
                    >
                      清除筛选条件
                    </button>
                  )}
                </div>
              ) : (
                <>
                  {panel === 'skill' && suiteOptions.length > 0 && (
                    <div className="relative mb-2">
                      <button
                        type="button"
                        onClick={() => setSuiteMenuOpen(v => !v)}
                        aria-haspopup="listbox"
                        aria-expanded={suiteMenuOpen}
                        className="flex h-8 w-full items-center justify-between gap-1 rounded-lg border px-2 text-[length:var(--fs-sm)]"
                        style={{ borderColor: 'var(--input-border)', color: 'var(--text-primary)', background: 'var(--input-bg)' }}
                      >
                        <span className="truncate">套件: {currentSuiteLabel}</span>
                        <ChevronDown className="h-3.5 w-3.5 flex-shrink-0" style={{ color: 'var(--text-muted)' }} />
                      </button>
                      {suiteMenuOpen && (
                        <>
                          <div className="fixed inset-0 z-[5]" onClick={() => setSuiteMenuOpen(false)} />
                          <div
                            role="listbox"
                            className="absolute left-0 right-0 top-full z-[6] mt-1 max-h-56 overflow-y-auto rounded-lg border p-1 shadow-xl"
                            style={{ background: 'var(--modal-bg)', borderColor: 'var(--border-color)' }}
                          >
                            {suiteMenuOptions.map(opt => (
                              <button
                                key={opt.value}
                                type="button"
                                role="option"
                                aria-selected={selectedSuite === opt.value}
                                onClick={() => { setSelectedSuite(opt.value); setSuiteMenuOpen(false); setSelectedId(null) }}
                                className="flex w-full items-center justify-between gap-1 rounded-md px-2 py-1.5 text-left text-[length:var(--fs-sm)] transition-colors hover:bg-[var(--bg-card-hover)]"
                                style={{ color: selectedSuite === opt.value ? 'var(--accent-primary)' : 'var(--text-primary)' }}
                              >
                                <span className="truncate">{opt.label}</span>
                                {selectedSuite === opt.value && <CheckCircle2 className="h-3.5 w-3.5 flex-shrink-0" style={{ color: 'var(--accent-primary)' }} />}
                              </button>
                            ))}
                          </div>
                        </>
                      )}
                    </div>
                  )}
                  {onBulkToggle && displayedItems.length > 0 && (
                    <div className="mb-2 flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => bulkSet(true)}
                        data-bulk-select="all"
                        title={selectedSuite === 'all' ? `全选全部 ${displayedItems.length} 项` : `全选本套件 ${displayedItems.length} 项`}
                        className="inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[length:var(--fs-xs)] transition-colors hover:bg-[var(--bg-card-hover)]"
                        style={{ borderColor: 'var(--input-border)', color: 'var(--text-primary)' }}
                      >
                        <CheckCircle2 className="h-3 w-3" style={{ color: 'var(--accent-primary)' }} />
                        全选{selectedSuite === 'all' ? '' : '本套件'} {displayedItems.length}
                      </button>
                      <button
                        type="button"
                        onClick={() => bulkSet(false)}
                        data-bulk-select="none"
                        title={`取消选择当前 ${displayedItems.length} 项`}
                        className="inline-flex h-7 items-center rounded-lg border px-2 text-[length:var(--fs-xs)] transition-colors hover:bg-[var(--bg-card-hover)]"
                        style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}
                      >
                        全不选
                      </button>
                    </div>
                  )}
                  {displayedItems.map(item => renderItem(item, false))}
                </>
              )}
            </div>
              <div className="min-w-0 flex-1 overflow-y-auto p-4">
                {selectedSuiteGroup && !selectedId ? (
                  <div>
                    <div className="flex items-start gap-2">
                      <Package className="mt-0.5 h-4 w-4 flex-shrink-0" style={{ color: 'var(--accent-suite)' }} />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h4 className="text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>{selectedSuiteGroup.suite.name || selectedSuiteGroup.suite.slug}</h4>
                          <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[length:var(--fs-2xs)] font-medium" style={{ color: 'var(--accent-suite)', background: 'color-mix(in srgb, var(--accent-suite) 22%, transparent)' }}>套件</span>
                        </div>
                        <div className="mt-0.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                          {selectedSuiteGroup.suite.version ? `v${selectedSuiteGroup.suite.version} · ` : ''}{selectedSuiteGroup.skills.length} 个成员
                        </div>
                      </div>
                    </div>

                    {suiteArtifact?.coverUrl && (
                      <img
                        src={suiteArtifact.coverUrl}
                        alt=""
                        className="mt-4 w-full rounded-xl object-cover"
                        style={{ aspectRatio: '16 / 9', maxHeight: '200px' }}
                      />
                    )}

                    {suiteStages.length > 1 && (
                      <div className="mt-4">
                        <div className="text-[length:var(--fs-xs)] font-medium tracking-wide" style={{ color: 'var(--text-muted)' }}>流程</div>
                        <div className="mt-2 flex items-stretch gap-1.5">
                          {suiteStages.map((stage, i) => (
                            <div key={stage.key} className="flex min-w-0 flex-1 items-center gap-1.5">
                              <div className="min-w-0 flex-1 rounded-lg border p-2" style={{ borderColor: 'var(--border-color)', background: 'var(--bg-card-hover)' }}>
                                <div className="flex items-center gap-1 text-[length:var(--fs-xs)] font-semibold" style={{ color: 'var(--accent-suite)' }}>
                                  {stage.num && <span className="rounded px-1 text-[length:var(--fs-2xs)]" style={{ background: 'color-mix(in srgb, var(--accent-suite) 18%, transparent)', color: 'var(--accent-suite)' }}>{stage.num}</span>}
                                  <span className="truncate">{stage.name}</span>
                                </div>
                                <div className="mt-1.5 space-y-1">
                                  {stage.skills.map(sk => (
                                    <div key={sk.id} className="truncate text-[length:var(--fs-2xs)]" style={{ color: 'var(--text-secondary)' }} title={sk.name}>{sk.name}</div>
                                  ))}
                                </div>
                              </div>
                              {i < suiteStages.length - 1 && <ChevronRight className="h-4 w-4 flex-shrink-0" style={{ color: 'var(--text-muted)' }} />}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {suiteDescription && (
                      <div className="mt-4">
                        <div className="text-[length:var(--fs-xs)] font-medium tracking-wide" style={{ color: 'var(--text-muted)' }}>说明</div>
                        <p className="mt-1 whitespace-pre-wrap text-[length:var(--fs-sm)] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>{suiteDescription}</p>
                      </div>
                    )}

                    <div className="mt-4">
                      <div className="text-[length:var(--fs-xs)] font-medium tracking-wide" style={{ color: 'var(--text-muted)' }}>成员 ({selectedSuiteGroup.skills.length})</div>
                      <ul className="mt-1.5 space-y-1">
                        {selectedSuiteGroup.skills.map(it => (
                          <li key={it.id}>
                            <button
                              type="button"
                              onClick={() => setSelectedId(it.id)}
                              className="w-full rounded-md px-2 py-1.5 text-left transition-colors hover:bg-[var(--bg-card-hover)]"
                            >
                              <div className="flex items-center gap-1.5">
                                <span className="truncate text-[length:var(--fs-sm)] font-medium" style={{ color: 'var(--text-primary)' }}>{it.name}</span>
                                {it.scope && <span className="shrink-0 rounded px-1 py-px text-[length:var(--fs-2xs)]" style={{ background: 'var(--bg-card-hover)', color: 'var(--text-muted)' }}>{SCOPE_LABEL[it.scope] || it.scope}</span>}
                              </div>
                              {it.description && <div className="truncate text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>{it.description}</div>}
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>

                    {suiteBody && (
                      <div className="mt-4">
                        <div className="text-[length:var(--fs-xs)] font-medium tracking-wide" style={{ color: 'var(--text-muted)' }}>套件说明</div>
                        <pre className="mt-1.5 whitespace-pre-wrap break-words rounded-lg p-3 text-[length:var(--fs-sm)] leading-relaxed" style={{ color: 'var(--text-primary)', background: 'var(--bg-secondary)', border: '1px solid var(--border-color)' }}>
                          {suiteBody}
                        </pre>
                      </div>
                    )}
                  </div>
                ) : selectedItem ? (
                  <div>
                    {selectedItem?.market?.suite?.slug && (
                      <button
                        type="button"
                        onClick={() => { setSelectedSuite(selectedItem.market?.suite?.slug || 'all'); setSelectedId(null) }}
                        className="mb-3 inline-flex items-center gap-1 text-[length:var(--fs-sm)] transition-colors hover:underline"
                        style={{ color: 'var(--accent-suite)' }}
                      >
                        ← 返回套件介绍
                      </button>
                    )}
                    <div className="flex items-start gap-2">
                      <BrainCircuit className="mt-0.5 h-4 w-4 flex-shrink-0" strokeWidth={1.8} style={{ color: 'var(--accent-primary)' }} />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h4 className="text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>{selectedItem.name}</h4>
                          {detailMarket && detailMarket.tone !== 'muted' && (
                            <span className="rounded px-1.5 py-0.5 text-[length:var(--fs-xs)]" style={MARKET_TONE_STYLE[detailMarket.tone]}>{detailMarket.label}</span>
                          )}
                        </div>
                        <div className="mt-0.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                          {selectedItem.scope ? `${SCOPE_LABEL[selectedItem.scope] || selectedItem.scope}` : ''}
                          {selectedItem.meta?.license ? ` · ${selectedItem.meta.license}` : ''}
                        </div>
                      </div>
                    </div>

                    <div className="mt-4">
                      <div className="text-[length:var(--fs-xs)] font-medium tracking-wide" style={{ color: 'var(--text-muted)' }}>作用</div>
                      <p className="mt-1 whitespace-pre-wrap text-[length:var(--fs-sm)] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                        {selectedItem.description || '未填写描述'}
                      </p>
                    </div>

                    {detailIsSkill && (
                      <div className="mt-4">
                        <div className="text-[length:var(--fs-xs)] font-medium tracking-wide" style={{ color: 'var(--text-muted)' }}>实现细则</div>
                        <div className="mt-1.5">
                          <SkillMetaBadges meta={selectedItem.meta} />
                        </div>
                        {selectedItem.meta?.compatibility && (
                          <p className="mt-1.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>{selectedItem.meta.compatibility}</p>
                        )}
                      </div>
                    )}

                    <div className="mt-5 flex items-center gap-2">
                      {detailIsSkill && selectedItem.description && (
                        <button type="button" onClick={() => setPreviewItem(selectedItem)}
                          className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[length:var(--fs-sm)] transition-colors hover:bg-[var(--bg-card-hover)]"
                          style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}>
                          <Eye className="h-3.5 w-3.5" strokeWidth={1.8} /> 查看全文
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={detailLocked || detailMutex}
                        onClick={() => { if (!detailLocked && !detailMutex && selectedItem) (detailIsSkill ? onToggleSkill : onToggleMemory)(selectedItem.id) }}
                        className="inline-flex h-8 items-center rounded-lg px-2.5 text-[length:var(--fs-sm)] font-medium transition-colors disabled:opacity-50"
                        style={{
                          background: detailChecked ? 'color-mix(in srgb, var(--text-danger) 12%, transparent)' : 'color-mix(in srgb, var(--accent-primary) 14%, transparent)',
                          color: detailChecked ? 'var(--text-danger)' : 'var(--accent-primary)',
                        }}
                      >
                        {detailChecked ? '排除此项' : '包含此项'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex h-full items-center justify-center text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                    从左侧列表选择一个条目查看详情
                  </div>
                )}
              </div>
            </div>
            {/* 欢迎页是「暂存选择、创建会话时生效」, 与执行页的「注入即时生效」不同 ——
                在底部把语义讲出来, 而不是让同一个「完成」在两处含义不同. */}
            <div className="px-4 py-2.5 border-t flex items-center justify-between gap-3" style={{ borderColor: 'var(--border-color)' }}>
              {/* 摘要拆成技能/记忆两项, 决策更直观; 同时说清"何时生效". */}
              <span className="text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
                将启用 {enabledSkillCount} 技能 · {enabledMemoryCount} 记忆 · 创建会话时生效
              </span>
              <button type="button" onClick={close} title="保存选择, 创建会话时生效" className="h-11 px-4 rounded-lg text-[length:var(--fs-md)] btn-primary sm:h-8">完成选择</button>
            </div>
          </div>
        </div>,
        document.body
      )}
      {previewItem && (
        <SkillPreviewModal item={previewItem} onClose={() => setPreviewItem(null)} />
      )}
    </>
  )
}

// 创建成功 — 次级确认弹窗 (需求: 跳转详情 → 新开 Tab; 否 → 仅关闭)
function CreateSuccessDialog({ kind, name, detailUrl, onClose }: { kind: CreateKind; name: string; detailUrl?: string; onClose: () => void }) {
  const isDark = useStore(s => s.theme) !== 'light'
  const labelMap: Record<CreateKind, string> = { project: '项目', issue: '任务', session: '会话', research: '研究智能体' }
  return (
    <div className="mobius-sheet-overlay fixed inset-0 z-[90] flex items-center justify-center px-4">
      <div className="absolute inset-0 bg-black/55 backdrop-blur-sm" />
      <div className="mobius-sheet-panel relative w-[400px] max-w-[calc(100vw-32px)] rounded-2xl p-6 shadow-2xl flex flex-col items-center text-center"
        style={modalShellStyle(isDark)}>
        <div className="w-12 h-12 rounded-full flex items-center justify-center mb-3" style={{ background: 'rgba(34,197,94,0.15)' }}>
          <CheckCircle2 className="w-7 h-7" style={{ color: 'var(--text-success)' }} />
        </div>
        <h3 className="text-[length:var(--fs-2xl)] font-semibold mb-1" style={{ color: 'var(--text-primary)' }}>创建成功</h3>
        <p className="text-[length:var(--fs-md)] mb-5 leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          {labelMap[kind]}「<span style={{ color: 'var(--text-primary)' }}>{name || '(未命名)'}</span>」已创建。是否跳转详情？
        </p>
        <div className="flex gap-2 w-full">
          <button type="button" onClick={onClose}
            className="flex-1 h-9 rounded-xl text-[length:var(--fs-lg)] border transition-colors hover:bg-[var(--bg-card-hover)]"
            style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}>留在当前页</button>
          <button type="button"
            onClick={() => { if (detailUrl) window.open(detailUrl, '_blank', 'noopener,noreferrer'); onClose() }}
            className="flex-1 h-9 rounded-xl text-[length:var(--fs-lg)] btn-primary transition-colors flex items-center justify-center gap-1.5">
            <ExternalLink className="w-3.5 h-3.5" /> 跳转详情
          </button>
        </div>
      </div>
    </div>
  )
}

// 弹窗外壳 — 统一容器 (响应式: 窄屏顶部对齐可滚动)
export function CreateModalShell({ title, onClose, children, footer, dark, width = 560, headerExtra }: {
  title: string; onClose: () => void; children: React.ReactNode; footer: React.ReactNode; dark: boolean; width?: number; headerExtra?: React.ReactNode
}) {
  return (
    <div className="mobius-sheet-overlay fixed inset-0 z-[60] flex items-center justify-center p-3 sm:p-4">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <div className="mobius-sheet-panel global-create-modal relative w-full flex flex-col rounded-2xl shadow-2xl max-h-[calc(100vh-24px)]"
        style={{ ...modalShellStyle(dark), maxWidth: `min(${width}px, calc(100vw - 24px))` }}>
        <div className="flex items-center justify-between px-5 py-3.5 border-b shrink-0 gap-2" style={{ borderColor: 'var(--border-color)' }}>
          <div className="flex items-center gap-2 min-w-0">
            <h3 className="text-[length:var(--fs-2xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>{title}</h3>
            {headerExtra}
          </div>
          <button type="button" onClick={onClose} className="w-7 h-7 rounded-lg flex items-center justify-center hover:bg-[var(--bg-card-hover)] flex-shrink-0" style={{ color: 'var(--text-muted)' }}>
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3.5">{children}</div>
        <div className="gc-modal-footer shrink-0 px-5 py-3 border-t" style={{ borderColor: 'var(--border-color)' }}>{footer}</div>
      </div>
    </div>
  )
}

export function Footer({ loading, submitText, onClose, onSubmit, disabled, preview, hint }: { loading: boolean; submitText: string; onClose: () => void; onSubmit: () => void; disabled?: boolean; preview?: { onClick: () => void; disabled?: boolean; label?: string }; hint?: string }) {
  return (
    <div className="space-y-2">
      {/* 提交中的进度提示: 创建请求可能耗时数秒, 用转圈 + 文案明确告知"正在进行", 避免像卡死.
          Loading hint: the create request can take seconds, so show a spinner + copy instead of a frozen-looking dialog. */}
      {loading && hint && (
        <div role="status" aria-live="polite" className="flex items-center gap-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
          <Loader2 className="w-3.5 h-3.5 animate-spin flex-shrink-0" style={{ color: 'var(--accent-primary)' }} />
          <span className="min-w-0">{hint}</span>
        </div>
      )}
      <div className="flex gap-2">
        <button onClick={onClose} disabled={loading}
          className="flex-1 h-9 rounded-xl text-[length:var(--fs-lg)] border transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-40 disabled:cursor-not-allowed"
          style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}>取消</button>
        {/* 预览: 取消与创建之间的第三键, 进入传统菜单第 2 步 (Skill/Memory 勾选 + 注入文本预览); label 可覆盖文案 (continue 模式复用为「全新会话」) */}
        {preview && (
          <button onClick={preview.onClick} disabled={loading || preview.disabled}
            className="flex-1 h-9 rounded-xl text-[length:var(--fs-lg)] border transition-colors hover:bg-blue-500/10 disabled:opacity-40 disabled:cursor-not-allowed"
            style={{ borderColor: 'rgba(59,130,246,0.4)', color: 'var(--accent-primary)', background: 'rgba(59,130,246,0.08)' }}>{preview.label || '预览'}</button>
        )}
        <button onClick={onSubmit} disabled={loading || disabled} aria-busy={loading}
          className="flex-1 h-9 rounded-xl text-[length:var(--fs-lg)] btn-primary transition-colors disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-1.5">
          {loading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          {loading ? '创建中...' : submitText}
        </button>
      </div>
    </div>
  )
}

// =====================================================================
// 表单 2: 创建 Issue (单页: 目标项目 + 标题 + 描述 + 可见性 + worktree + 规划)
// 替代旧 TargetPicker(选项目) → NewIssueModal(填字段) 两步流程.
// =====================================================================
export function CreateIssueForm({ onClose, onDone, defaultProjectId }: { onClose: () => void; onDone: (entity: any, detailUrl?: string) => void; defaultProjectId?: string }) {
  const { theme, user, projects: storeProjects } = useStore()
  const dark = theme !== 'light'
  const userParam = user?.username
  const DRAFT_KEY = 'gc:new-issue'
  const d = draftLoad<any>(DRAFT_KEY) || {}
  const [projectId, setProjectId] = useState(defaultProjectId || d.projectId || '')
  const [title, setTitle] = useState(d.title || '')
  const [desc, setDesc] = useState(d.desc || '')
  const [descTouched, setDescTouched] = useState(!!d.descTouched)
  const [useWorktree, setUseWorktree] = useState(typeof d.useWorktree === 'boolean' ? d.useWorktree : true)
  const [branch, setBranch] = useState(d.branch || '')
  const [isPlanning, setIsPlanning] = useState(!!d.isPlanning)
  const [visibility, setVisibility] = useState<IssueVisibility>(d.visibility || 'inherit')
  const [permissionOpen, setPermissionOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState('')

  const projects = useAsyncList<any>(() => api('/api/projects').then((r: any) => Array.isArray(r) ? r : (r?.projects || [])), [], { scope: PROJECTS_SCOPE, userId: user?.id })
  const selectedProject = projects.list.find((p: any) => p.id === projectId) || (storeProjects || []).find((p: any) => p.id === projectId)
  const parentVisibility: Visibility = selectedProject?.visibility === 'public' ? 'public' : 'private'
  // 反向放大: 仅当父项目允许时才显示对应档位
  const allowedVisibilities: IssueVisibility[] = ['inherit']
  if (parentVisibility === 'private') allowedVisibilities.push('private')
  if (parentVisibility === 'public') allowedVisibilities.push('private', 'public')

  // 切换项目时: 重置 visibility 到 inherit (新项目可能档位不同), 重置 worktree 默认值跟随项目
  useEffect(() => {
    if (!selectedProject) return
    if (!allowedVisibilities.includes(visibility)) setVisibility('inherit')
    if (typeof d.useWorktree !== 'boolean') setUseWorktree(!!selectedProject.default_use_worktree)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])

  useEffect(() => {
    draftSave(DRAFT_KEY, { projectId, title, desc: descTouched ? desc : '', descTouched, useWorktree, branch, isPlanning, visibility }, { minChars: 0 })
  }, [projectId, title, desc, descTouched, useWorktree, branch, isPlanning, visibility])

  const effectiveDesc = descTouched ? desc : title
  const issueVisibilityOptions = ISSUE_VISIBILITY_OPTIONS.filter(opt => allowedVisibilities.includes(opt.value))
  const visibilityOption = issueVisibilityOptions.find(opt => opt.value === visibility) || ISSUE_VISIBILITY_OPTIONS[0]
  const parentVisibilityLabel = parentVisibility === 'public' ? '公开' : '私有'

  const submit = async () => {
    if (!projectId) { setErr('请选择目标项目'); return }
    if (!title.trim()) { setErr('请填写任务标题'); return }
    // 描述留空时按提示「默认同标题」回落, 不再报错.
    const submittedDesc = effectiveDesc.trim() || title.trim()
    setLoading(true); setErr('')
    try {
      const iss = await api(`/api/projects/${projectId}/issues`, { method: 'POST', body: JSON.stringify({
        title, description: submittedDesc,
        use_worktree: isPlanning ? false : useWorktree,
        worktree_branch: (!isPlanning && useWorktree) ? branch.trim() : '',
        visibility, is_planning: isPlanning,
      }) })
      if (iss?.error) { setErr(iss.error); return }
      draftClear(DRAFT_KEY)
      onDone(iss, iss?.id && userParam ? `/u/${userParam}/p/${projectId}/i/${iss.id}` : undefined)
    } catch (e: any) { setErr(e?.message || '创建失败') } finally { setLoading(false) }
  }

  const issuePermissionModal = permissionOpen ? (
    <div className="mobius-sheet-overlay fixed inset-0 z-[80] flex items-center justify-center">
      <div className="absolute inset-0 bg-black/55 backdrop-blur-sm" onClick={() => setPermissionOpen(false)} />
      <div className="mobius-sheet-panel relative w-[420px] max-w-[calc(100vw-32px)] rounded-2xl p-5 shadow-2xl"
        onClick={e => e.stopPropagation()} style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)' }}>
        <h4 className="text-[length:var(--fs-2xl)] font-semibold mb-1" style={{ color: 'var(--text-primary)' }}>修改任务权限</h4>
        <p className="mb-4 text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>设置谁能看到这个任务。可选范围受所属项目权限限制。</p>
        <div>
          <div className="grid grid-cols-2 gap-1.5">
            {issueVisibilityOptions.map(opt => {
              const active = visibility === opt.value
              return (
                <button key={opt.value} type="button" onClick={() => { setVisibility(opt.value); setErr('') }} title={opt.desc}
                  className="h-8 rounded-lg border text-[length:var(--fs-md)] transition-colors"
                  style={active ? { background: 'rgba(59,130,246,0.18)', borderColor: 'rgba(59,130,246,0.48)', color: 'var(--accent-primary)' } : { background: 'var(--input-bg)', borderColor: 'var(--input-border)', color: 'var(--text-muted)' }}>
                  {opt.label}
                </button>
              )
            })}
          </div>
          <p className="text-[length:var(--fs-sm)] mt-1" style={{ color: 'var(--text-muted)' }}>父项目可见性为「{parentVisibilityLabel}」，本任务单可选范围已自动收窄。</p>
        </div>
        <div className="mt-5 flex gap-2">
          <button type="button" onClick={() => setPermissionOpen(false)} className="flex-1 h-9 rounded-xl text-[length:var(--fs-lg)] btn-primary transition-colors">完成</button>
        </div>
      </div>
    </div>
  ) : null

  return (
    <CreateModalShell title="新建任务" onClose={onClose} dark={dark} width={600}
      footer={<Footer loading={loading} submitText="创建" onClose={onClose} onSubmit={submit} disabled={!projectId} />}>
      <SelectShell label="目标项目" current={selectedProject?.name} loading={projects.loading} onRefresh={projects.refresh} dark={dark}
        hint={!defaultProjectId ? '可在任意项目下创建' : undefined}>
        <DropdownSelect
          value={projectId}
          onChange={v => { setProjectId(v); setErr('') }}
          dark={dark}
          placeholder="— 选择项目 —"
          emptyText="暂无可用项目"
          options={[
            { value: '', label: '— 选择项目 —', description: '取消选择' },
            ...projects.list.map((p: any) => ({
              value: String(p.id),
              label: String(p.name),
              description: p.description ? String(p.description) : undefined,
              badge: p.research_enabled ? { text: '研究', color: 'var(--text-success)', bg: 'rgba(16,185,129,0.15)' } : undefined,
            })),
          ]}
        />
      </SelectShell>
      <div>
        <SectionLabel>任务标题</SectionLabel>
        <TextInput value={title} onChange={v => { setTitle(v); setErr('') }} placeholder="一句话说清这次任务" autoFocus dark={dark} />
      </div>
      <div>
        <SectionLabel hint="默认同标题, 选填">任务描述</SectionLabel>
        <ExpandableTextarea value={effectiveDesc} onValueChange={v => { setDesc(v); setDescTouched(true); setErr('') }} placeholder="详细说明任务目标与约束" overlayTitle="编辑任务描述"
          className="w-full h-24 px-3 py-2 rounded-xl text-[length:var(--fs-lg)] placeholder:!text-[var(--placeholder-color)] focus:outline-none focus:border-blue-500/40 resize-none"
          style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }} />
      </div>
      <button type="button" onClick={() => projectId && setPermissionOpen(true)} disabled={!projectId}
        className="flex w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-50 disabled:cursor-not-allowed"
        style={{ background: 'var(--input-bg)', borderColor: 'var(--input-border)' }}>
        <Eye className="w-4 h-4 flex-shrink-0 text-blue-400" strokeWidth={1.75} />
        <span className="min-w-0 flex-1">
          <span className="block text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-secondary)' }}>修改任务权限</span>
          <span className="mt-0.5 block truncate text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            {visibilityOption.label} · 项目为{parentVisibilityLabel}，可选范围已收窄
          </span>
        </span>
        <span className="flex-shrink-0 text-[length:var(--fs-sm)]" style={{ color: 'var(--accent-primary)' }}>修改</span>
      </button>
      <ToggleSwitch
        checked={isPlanning}
        onChange={v => { setIsPlanning(v); setErr('') }}
        className="flex items-start gap-3 text-[length:var(--fs-lg)]"
        style={{ color: 'var(--text-secondary)' }}>
        <span>
          <span className="font-medium">系统宏观规划模式</span>
        </span>
      </ToggleSwitch>
      {!isPlanning && (
        <>
          <ToggleSwitch
            checked={useWorktree}
            onChange={v => { setUseWorktree(v); setErr('') }}
            className="flex items-center gap-3 text-[length:var(--fs-lg)]"
            style={{ color: 'var(--text-secondary)' }}>
            使用 git worktree（在绑定路径下为本任务开独立工作区）
          </ToggleSwitch>
          {useWorktree && (
            <div>
              <SectionLabel hint="留空则用任务标识">分支名称</SectionLabel>
              <TextInput value={branch} onChange={v => { setBranch(v); setErr('') }} placeholder="例如：feature/login" dark={dark} />
            </div>
          )}
        </>
      )}
      {err && <ErrBanner>{err}</ErrBanner>}
      {issuePermissionModal}
    </CreateModalShell>
  )
}

// =====================================================================
// 表单 4: 创建 Research Agent (前置校验 + Project→Research 联动 + 主Skill强制联动 + Memory + 附件)
// =====================================================================
export function CreateResearchForm({ onClose, onDone, defaultProjectId }: { onClose: () => void; onDone: (entity: any, detailUrl?: string) => void; defaultProjectId?: string }) {
  const { theme, user } = useStore()
  const dark = theme !== 'light'
  const userParam = user?.username
  const isDesktop = typeof window !== 'undefined' && !!(window as any).mobiusDesktop?.isDesktop
  const DRAFT_KEY = 'gc:new-research-agent'
  const d = draftLoad<any>(DRAFT_KEY) || {}
  const [projectId, setProjectId] = useState(defaultProjectId || d.projectId || '')
  const [researchId, setResearchId] = useState(d.researchId || '')
  const [name, setName] = useState(d.name || '')
  const [desc, setDesc] = useState(d.desc || '')
  const [selectedMentions, setSelectedMentions] = useState<SessionMentionSelection[]>(
    Array.isArray(d.mentions) ? d.mentions : [],
  )
  const [role, setRole] = useState<'chief_researcher' | 'research_assistant'>(d.role || 'research_assistant')
  // 角色默认值 (对齐 NewSessionModal): 若该 Research 尚无 chief_researcher 且用户未手动选过角色(也无草稿) → 默认首席.
  const roleUserTouchedRef = useRef(!!d.role)
  // 模型默认值: 仅由 (当前 research 上次所选 > 项目默认 > 全局默认) 三级决定 (同 CreateSessionForm).
  // 不从全局草稿 (gc:new-research-agent) 读/写 model, 避免泄漏到其他 research/项目/新项目.
  const [model, setModel] = useState<string>(GLOBAL_DEFAULT_MODEL)
  const modelUserTouchedRef = useRef(false)
  const [scopeLastModel, setScopeLastModel] = useState('')
  const [language, setLanguage] = useState<SessionLanguage>(d.language || 'zh')
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState('')
  const [workMode, setWorkMode] = useState<'hub' | 'pc' | 'dual' | null>(isDesktop ? 'dual' : null)
  const [aimuxId, setAimuxId] = useState<string | null>(null)
  const [pcPath, setPcPath] = useState('')

  useEffect(() => {
    if (!isDesktop) return
    const md: any = (window as any).mobiusDesktop
    md.getBootData?.().then?.((boot: any) => {
      setAimuxId(typeof boot?.aimuxIdentifier === 'string' && boot.aimuxIdentifier.trim()
        ? boot.aimuxIdentifier.trim()
        : null)
    }).catch(() => setAimuxId(null))
  }, [isDesktop])

  // 主 Skill 强制联动
  const [agentSkills, setAgentSkills] = useState<PickItem[]>([])         // research-agent-skills (可作主skill)
  const [chosenMainSkill, setChosenMainSkill] = useState<PickItem | null>(null)
  const [availSkills, setAvailSkills] = useState<PickItem[]>([])         // context-preview 全集
  const [availMemories, setAvailMemories] = useState<PickItem[]>([])
  const [excludedSkills, setExcludedSkills] = useState<Set<string>>(new Set())
  const [excludedMemories, setExcludedMemories] = useState<Set<string>>(new Set())

  const projects = useAsyncList<any>(() => api('/api/projects').then((r: any) => Array.isArray(r) ? r : (r?.projects || [])), [], { scope: PROJECTS_SCOPE, userId: user?.id })
  const selectedProject = projects.list.find((p: any) => p.id === projectId)
  const researchEnabled = !!selectedProject?.research_enabled
  // 项目级默认模型偏好 (default_model).
  const projectDefaultModel = selectedProject?.default_model
  // 全局默认模型偏好 (管理中心-系统设置): 末级兜底之前的一级.
  const [globalDefaultModel, setGlobalDefaultModel] = useState('')
  useEffect(() => {
    let alive = true
    fetchGlobalDefaultModel().then(v => { if (alive) setGlobalDefaultModel(v) })
    return () => { alive = false }
  }, [])
  // 模型三级默认: 当前 research 上次所选 > 项目默认 > 全局默认 > 内置 codex.
  useEffect(() => {
    if (modelUserTouchedRef.current) return
    setModel(resolveDefaultModelKey({ scopeLastModel, projectDefaultModel, globalDefaultModel, fallback: GLOBAL_DEFAULT_MODEL }))
  }, [scopeLastModel, projectDefaultModel, globalDefaultModel])
  const researches = useAsyncList<any>(() => projectId ? api(`/api/projects/${projectId}/researches?status=active`).then((r: any) => Array.isArray(r) ? r : (r?.researches || [])) : Promise.resolve([]), [projectId], projectId ? { scope: researchesScope(projectId), userId: user?.id } : undefined)
  const selectedResearch = researches.list.find((r: any) => r.id === researchId)

  // 选 project 后, 若未启用 Research → 置灰提交 + 提示
  useEffect(() => {
    if (projectId && selectedProject && !researchEnabled) {
      // 保留选择, 仅靠 disabled + hint 拦截
    }
  }, [projectId, selectedProject, researchEnabled])

  // 选 research 后拉 agent-skills + 一次 context-preview 全集 (sources + defaults).
  // 默认排除集沿用后端"同 Research 最新 Session 继承 + 内置 Skill 默认排除"机制, 与 NewSessionModal 一致.
  useEffect(() => {
    if (!researchId) { setAgentSkills([]); setAvailSkills([]); setAvailMemories([]); setChosenMainSkill(null); setExcludedSkills(new Set()); setExcludedMemories(new Set()); setScopeLastModel(''); return }
    let alive = true
    Promise.all([
      api(`/api/researches/${researchId}/research-agent-skills`).catch(() => []),
      api(`/api/researches/${researchId}/context-preview`, { method: 'POST', body: JSON.stringify({ name: name || ' ', description: desc || ' ', role, excluded_skill_ids: [], excluded_memory_ids: [], include_defaults: true, include_body: false, include_item_bodies: false }) }).catch(() => null),
    ]).then(([ask, prev]: any) => {
      if (!alive) return
      const defaults = prev?.defaults || null
      const agentSkillList = (Array.isArray(ask) ? ask : []).map((s: any) => ({ id: s.id, name: s.name, description: s.description, scope: s.scope || 'project', research_role: s.research_role }))
      const previewSkills = (prev?.sources?.skills || []).map((s: any) => ({ id: s.id, name: s.name, description: s.description, scope: s.scope || 'project', research_role: s.research_role }))
      const previewMemories = (prev?.sources?.memories || []).map((m: any) => ({ id: m.id, name: m.name, description: m.description, scope: m.scope || 'project' }))
      setAgentSkills(agentSkillList)
      setAvailSkills(previewSkills)
      setAvailMemories(previewMemories)
      // 当前 research 上次所选模型 (该 research 最近一次 Session 的 model); 无历史则空 → 三级默认回落.
      setScopeLastModel(typeof defaults?.model === 'string' ? defaults.model : '')
      const skillIds = new Set(previewSkills.map((s: any) => s.id))
      const memIds = new Set(previewMemories.map((m: any) => m.id))
      setExcludedSkills(new Set((defaults?.excluded_skill_ids || []).filter((id: string) => skillIds.has(id))))
      setExcludedMemories(new Set((defaults?.excluded_memory_ids || []).filter((id: string) => memIds.has(id))))
      setChosenMainSkill(null)
    })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [researchId, role])

  // 切换 research: 清除用户上一次的手动模型选择, 让模型按该 research 的三级默认重算.
  useEffect(() => { modelUserTouchedRef.current = false }, [researchId])

  // 选 research 后: 拉现有 sessions 判断是否已有 chief_researcher, 若无且用户未手动选过角色 → 默认首席 (对齐 NewSessionModal).
  // 后端创建时若已有 chief 会 409; 这里前端预判, 避免提交才报错. 不依赖 role, 避免与上面 effect 循环.
  useEffect(() => {
    if (!researchId) return
    let alive = true
    api(`/api/researches/${researchId}/sessions`).then((list: any) => {
      if (!alive || roleUserTouchedRef.current) return
      const chiefExists = Array.isArray(list) && list.some((s: any) => s.research_role === 'chief_researcher')
      setRole(chiefExists ? 'research_assistant' : 'chief_researcher')
    }).catch(() => {})
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [researchId])

  useEffect(() => {
    // 刻意不持久化 model (全局草稿会泄漏, 详见 CreateSessionForm). 模型默认即时按三级链路计算.
    draftSave(DRAFT_KEY, { projectId, researchId, name, desc, mentions: selectedMentions, role, language }, { minChars: 0 })
  }, [projectId, researchId, name, desc, selectedMentions, role, language])

  // 主 Skill 关联锁定 / 冲突互斥 (复用 NewSessionModal 的 normalizeSkillExclusions 思路)
  const isMainSkill = useCallback((id: string) => !!chosenMainSkill && chosenMainSkill.id === id, [chosenMainSkill])
  const isMutexSkill = useCallback((id: string) => !!chosenMainSkill && agentSkills.some(sk => sk.id === id && sk.id !== chosenMainSkill.id), [chosenMainSkill, agentSkills])
  // 选中主 Skill → 其他 agent skill 自动 excluded; 取消主 skill → 释放
  const chooseMainSkill = (sk: PickItem | null) => {
    setChosenMainSkill(sk)
    setExcludedSkills(prev => {
      const next = new Set(prev)
      if (sk) {
        agentSkills.forEach(s => { if (s.id !== sk.id) next.add(s.id) })
        next.delete(sk.id)
      }
      return next
    })
  }
  const toggleSkill = (id: string) => {
    if (isMainSkill(id) || isMutexSkill(id)) return
    setExcludedSkills(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
  }
  const toggleMemory = (id: string) => setExcludedMemories(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })

  const accentSkill = useCallback((id: string) => {
    if (isMainSkill(id)) return '主Skill'
    if (isMutexSkill(id)) return '互斥'
    return undefined
  }, [isMainSkill, isMutexSkill])

  const blockedReason = !projectId ? null : !researchEnabled ? '当前项目未启用研究系统，请前往项目设置开启' : null

  const submit = async () => {
    if (blockedReason) { setErr(blockedReason); return }
    if (!researchId) { setErr('请选择目标研究'); return }
    if (!name.trim()) { setErr('请填写 Agent 名称'); return }
    if (isDesktop && !aimuxId) { setErr('AIMUX 连接异常，请检查连接后重试'); return }
    setLoading(true); setErr('')
    try {
      const finalDesc = appendAttachmentsToDesc(desc.trim() || name, attachments)
      const pcClientMetadata = isDesktop ? {
        work_mode: workMode || 'dual',
        aimux_id: aimuxId,
        local_path: pcPath || undefined,
        is_tui: false,
        add_remote_aimux_mcp: true,
      } : null
      const s = await api(`/api/researches/${researchId}/sessions`, { method: 'POST', body: JSON.stringify({
        name, description: finalDesc, role, model, language,
        mentions: sessionMentionPayload(selectedMentions),
        excluded_skill_ids: Array.from(excludedSkills), excluded_memory_ids: Array.from(excludedMemories),
        suppress_join_notice: true,
        ...(pcClientMetadata ? { pc_client_metadata: pcClientMetadata } : {}),
      }) })
      if (s?.error) { setErr(s.error); return }
      draftClear(DRAFT_KEY)
      onDone(s, s?.session_id && userParam ? `/u/${userParam}/p/${projectId}/r/${researchId}?session=${s.session_id}` : undefined)
    } catch (e: any) { setErr(e?.message || '创建失败') } finally { setLoading(false) }
  }

  return (
    <CreateModalShell title="新建研究智能体" onClose={onClose} dark={dark} width={600}
      footer={<Footer loading={loading} submitText="创建" onClose={onClose} onSubmit={submit} disabled={!!blockedReason || !researchId} />}>
      <SelectShell label="目标项目" current={selectedProject?.name} loading={projects.loading} onRefresh={projects.refresh} dark={dark}>
        <DropdownSelect
          value={projectId}
          onChange={v => { setProjectId(v); setResearchId(''); setErr('') }}
          dark={dark}
          placeholder="— 选择项目 —"
          emptyText="暂无可用项目"
          options={[
            { value: '', label: '— 选择项目 —', description: '取消选择' },
            ...projects.list.map((p: any) => ({
              value: String(p.id),
              label: String(p.name),
              description: p.research_enabled
                ? (p.description ? String(p.description) : undefined)
                : (p.description ? `${String(p.description)} · 未启用研究` : '未启用研究'),
              badge: p.research_enabled ? { text: '研究', color: 'var(--text-success)', bg: 'rgba(16,185,129,0.15)' } : { text: '未启用', color: 'var(--text-danger)', bg: 'rgba(239,68,68,0.12)' },
            })),
          ]}
        />
      </SelectShell>
      {projectId && !researchEnabled && (
        <div className="rounded-xl px-3 py-2 text-[length:var(--fs-md)] flex items-center gap-2" style={{ background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.35)', color: 'var(--text-danger)' }}>
          <Ban className="w-3.5 h-3.5" /> 当前项目未启用研究系统，请前往项目设置开启后再创建研究智能体。
        </div>
      )}
      <SelectShell label="目标研究" current={selectedResearch?.title} loading={researches.loading} onRefresh={researches.refresh} dark={dark} hint={researchEnabled ? '已激活的研究' : ''}>
        <DropdownSelect
          value={researchId}
          onChange={v => { setResearchId(v); setErr('') }}
          disabled={!researchEnabled}
          dark={dark}
          placeholder={researchEnabled ? '— 选择研究 —' : '请先选择已启用研究的项目'}
          emptyText={researchEnabled ? '该项目下暂无激活的研究' : '请先选择已启用研究的项目'}
          options={[
            { value: '', label: researchEnabled ? '— 选择研究 —' : '请先选择已启用研究的项目', description: '取消选择' },
            ...researches.list.map((r: any) => ({
              value: String(r.id),
              label: String(r.title),
              description: r.description ? String(r.description) : undefined,
            })),
          ]}
        />
      </SelectShell>
      <div>
        <SectionLabel>Agent 名称</SectionLabel>
        <TextInput value={name} onChange={v => { setName(v); setErr('') }} placeholder="给这个 Agent 起个名字" autoFocus dark={dark} />
      </div>
      <DescriptionWithAttachments value={desc} onValueChange={v => { setDesc(v); setErr('') }} placeholder="希望这个 Agent 研究什么" attachments={attachments} setAttachments={setAttachments} projectId={projectId || undefined} dark={dark} />
      <SessionMentionPicker
        value={desc}
        onValueChange={v => { setDesc(v); setErr('') }}
        selected={selectedMentions}
        onSelectedChange={setSelectedMentions}
        projectId={projectId || undefined}
        researchId={researchId || undefined}
        disabled={!researchId}
      />
      {isDesktop && (
        <PcTaskModeSection projectId={projectId || undefined} isDark={dark} onModeChange={setWorkMode} onPathChange={setPcPath} />
      )}
      <SessionModelPicker value={model} onChange={v => { setModel(v); modelUserTouchedRef.current = true }} dark={dark} />
      <div>
        <SectionLabel hint="注入上下文语言">语言</SectionLabel>
        <LanguageSelect value={language} onChange={setLanguage} dark={dark} />
      </div>
      <div>
        <SectionLabel hint="创建后不可更改">角色</SectionLabel>
        <DropdownSelect
          value={role}
          onChange={v => { setRole(v as 'research_assistant' | 'chief_researcher'); roleUserTouchedRef.current = true }}
          disabled={!researchId}
          dark={dark}
          options={[
            { value: 'research_assistant', label: '研究助理' },
            { value: 'chief_researcher', label: '首席研究员' },
          ]}
        />
      </div>
      <div>
        <SectionLabel hint={researchId ? '选定后关联 Skill 自动锁定、冲突 Skill 自动互斥' : '选择研究后可配置'}>主 Skill</SectionLabel>
        <DropdownSelect
          value={chosenMainSkill?.id || ''}
          onChange={v => {
            const sk = agentSkills.find(s => s.id === v) || null
            chooseMainSkill(sk)
          }}
          disabled={!researchId || agentSkills.length === 0}
          dark={dark}
          placeholder={agentSkills.length === 0 ? '该研究无可用 Agent Skill' : '不选择主 Skill（完全自定义）'}
          emptyText="该研究无可用 Agent Skill"
          options={[
            { value: '', label: agentSkills.length === 0 ? '该研究无可用 Agent Skill' : '不选择主 Skill（完全自定义）', description: '完全自定义' },
            ...agentSkills.map(sk => ({
              value: String(sk.id),
              label: String(sk.name),
              description: sk.description ? String(sk.description) : undefined,
              badge: sk.research_role ? { text: sk.research_role, color: 'var(--text-success)', bg: 'rgba(16,185,129,0.15)' } : undefined,
            })),
          ]}
        />
      </div>
      <div>
        <SectionLabel hint={researchId ? '主 Skill 关联锁定 / 冲突互斥, 点击展开选择' : '选择研究后可配置'}>Skill / Memory</SectionLabel>
        <SkillMemoryPicker
          skills={availSkills}
          memories={availMemories}
          excludedSkills={excludedSkills}
          excludedMemories={excludedMemories}
          onToggleSkill={toggleSkill}
          onToggleMemory={toggleMemory}
          onBulkToggle={(kind, ids, excluded) => bulkExclude(kind === 'skill' ? setExcludedSkills : setExcludedMemories, ids, excluded)}
          skillLockedOf={isMainSkill}
          skillMutexOf={isMutexSkill}
          skillAccentOf={accentSkill}
          disabled={!researchId}
          dark={dark}
        />
      </div>
      {err && <ErrBanner>{err}</ErrBanner>}
    </CreateModalShell>
  )
}

// =====================================================================
// 顶栏触发器 + 根调度
// =====================================================================
const MENU_ITEMS: { kind: CreateKind; label: string; icon: any }[] = [
  { kind: 'project', label: '新建项目', icon: FolderPlus },
  { kind: 'issue', label: '新建任务', icon: CircleDot },
  { kind: 'session', label: '新建快捷会话', icon: MessagesSquare },
]

export function GlobalCreateMenu({ open, onOpenChange, onPick, inProject, currentProject }: {
  open: boolean; onOpenChange: (v: boolean) => void; onPick: (kind: CreateKind) => void
  inProject: boolean; currentProject: any
}) {
  // 移动端 (≤ 断点): 触发按钮只留 [+] 图标, 隐藏「新建」文字与下拉箭头, 极简化顶栏.
  const isMobile = useIsMobile()
  useEffect(() => {
    if (!open) return
    const close = () => onOpenChange(false)
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [open, onOpenChange])

  // Research Agent 入口始终可点 — 表单内由用户自行选择 Project + Research,
  // 即使当前所在项目未启用 Research, 也可在表单里切换到其他项目.
  const canPick = (kind: CreateKind): boolean => {
    if (kind === 'issue') return inProject ? currentProject?.can_create_issue !== false : true
    return true
  }

  return (
    <div className="relative" data-tour="top-create">
      <TopNavActionElement
        type="button"
        onClick={(e: any) => { e.stopPropagation(); onOpenChange(!open) }}
        title="新建" aria-label="新建" aria-haspopup="menu" aria-expanded={open}
        className="mobius-create-trigger gap-1">
        <Plus className="w-3.5 h-3.5" strokeWidth={2} />
        {/* {!isMobile && <span className="text-[length:var(--fs-md)] font-medium">新建</span>} */}
        {!isMobile && <ChevronDown className={`w-3 h-3 transition-transform ${open ? 'rotate-180' : ''}`} />}
      </TopNavActionElement>
      {open && (
        <div className="absolute right-0 top-9 z-50 min-w-[200px] rounded-lg shadow-xl py-1"
          style={{ background: 'var(--menu-bg)', border: '1px solid var(--border-color)' }}
          onClick={e => e.stopPropagation()}>
          {MENU_ITEMS.map(item => {
            const Icon = item.icon
            const ok = canPick(item.kind)
            return (
              <button key={item.kind} type="button"
                disabled={!ok}
                onClick={() => { if (ok) { onOpenChange(false); onPick(item.kind) } }}
                className="w-full px-3 py-1.5 text-left text-[length:var(--fs-md)] hover:bg-[var(--bg-hover)] flex items-center gap-2 transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                style={{ color: 'var(--text-primary)' }}>
                <Icon className="w-3.5 h-3.5 flex-shrink-0" />
                <span>{item.label}</span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

// 根调度: project 走 NewProjectModal; 其余走自定义单页表单 (CreateIssueForm / CreateSessionForm / CreateResearchForm).
// session: 标准模式由表单显示“查看 / 再创建一个 / 关闭”；简易模式由页面显示 Toast.
// research agent 创建成功 → 经 onNavigate 在 SPA 内直接进入该 Session.
// project / issue 创建成功 → 仍走次级确认弹窗, 「跳转详情」新开浏览器 Tab.
// CreateSessionForm 现独立于 quick-create-session.tsx; 传统「新建 Session · 第 1 步」表单已被其取代,
// 第 2 步 (预览配置) 经表单的「预览」按钮按需加载复用.
export function GlobalCreateRoot({ kind, ctx, onClose, onNavigate, initialPrompt = '', sessionSuccessMode = 'dialog', onSessionCreated, onEntityCreated, entitySuccessMode = 'dialog' }: {
  kind: CreateKind | null
  ctx: { projectId?: string; issueId?: string; researchId?: string }
  onClose: () => void
  onNavigate?: (path: string) => void
  initialPrompt?: string
  sessionSuccessMode?: 'dialog' | 'toast'
  onSessionCreated?: (entity: any, detailUrl?: string) => void
  onEntityCreated?: (kind: CreateKind, entity: any, detailUrl?: string) => void
  entitySuccessMode?: 'dialog' | 'external'
}) {
  const [success, setSuccess] = useState<{ entity: any; detailUrl?: string; name: string } | null>(null)

  if (success) {
    return <CreateSuccessDialog kind={kind || 'project'} name={success.name} detailUrl={success.detailUrl} onClose={() => { setSuccess(null); onClose() }} />
  }
  const handleDone = (entity: any, detailUrl?: string) => {
    if (kind) onEntityCreated?.(kind, entity, detailUrl)
    if (kind === 'session' && sessionSuccessMode === 'toast') {
      onSessionCreated?.(entity, detailUrl)
      onClose()
      return
    }
    if (entitySuccessMode === 'external') {
      onClose()
      return
    }
    // session / research agent: SPA 内进入新建的 Session, 让既有自动启动机制接管 (跳过成功弹窗 + 新开 Tab).
    if ((kind === 'session' || kind === 'research') && detailUrl && onNavigate) {
      onNavigate(detailUrl)
      onClose()
      return
    }
    setSuccess({ entity, detailUrl, name: entity?.name || entity?.title || '' })
  }

  // project 统一走 NewProjectModal (原 CreateProjectForm 已并入该组件并独立成文件)
  // Projects now always go through NewProjectModal, the single create-project implementation
  if (kind === 'project') return (
    <NewProjectModal
      onClose={onClose}
      onCreated={(p: any) => handleDone(p, p?.id ? projectHref(p) : undefined)}
    />
  )
  if (kind === 'issue') return <CreateIssueForm onClose={onClose} onDone={handleDone} defaultProjectId={ctx.projectId} />
  if (kind === 'session') return <CreateSessionForm onClose={onClose} onDone={handleDone} onNavigate={onNavigate} defaultProjectId={ctx.projectId} defaultIssueId={ctx.issueId} initialPrompt={initialPrompt} successMode={sessionSuccessMode === 'toast' ? 'external' : 'dialog'} />
  if (kind === 'research') return <CreateResearchForm onClose={onClose} onDone={handleDone} defaultProjectId={ctx.projectId} />
  return null
}
