import { useState, useEffect, useRef, useMemo, lazy, Suspense } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import { closeMobileSheet } from '../services/mobile-sheet'
import { lazyWithRetry } from '../services/handle-stale-chunk'
import { warmCreateMenuListsOnIdle } from '../services/warm-create-lists'
import { safeSetCacheItem } from '../services/storage-budget'
import { useStore, api } from '../store'
import { GlobalCreateMenu, type CreateKind } from './global-create'
import { AimuxStatusBadge } from './aimux-status-badge'
import { ProjectPathBindGate } from './project-path-bind-gate'
import type { AdminPanelTab } from './panels'
import { MobiusLogo } from './mobius-logo'
import { Check, ChevronDown, ChevronRight, CircleDot, Feather, FlaskConical, History, LayoutGrid, Loader2, Menu, MessageSquare, Moon, Network, Palette, Plus, Search, Sliders, Sparkles, Sun, Type, UserRound, WavesHorizontal, createLucideIcon } from 'lucide-react'
import { THEME_OPTIONS, getThemeOption } from '../theme'
import { applyCustomThemeToRoot, customThemeSwatches, getBaseOption, loadActiveCustomThemeId, loadCustomThemes, saveActiveCustomThemeId, type CustomTheme } from '../services/custom-themes'
import { pollRecursive } from '../services/polling'
import { useIsMobile } from './resizable-panel'
import { useDesktopWindowDrag, WindowControls } from './window-controls'
import { WorkspaceLayoutToggle } from './workspace/workspace-layout-toggle'
import { TopNavActionElement } from './top-nav-action'
import { RecentSessionGroupList } from './recent-session-group-list'
import { buildNormalModeTargetUrl, setLayoutMode, useLayoutMode } from '../services/layout-mode'
import { assistantAllowedFor } from '../services/assistant-availability'
import { buildEasyModeUrlFromContext } from '../services/easy-route-state'
import { buildRecentSessionTreeGroups } from '../services/recent-session-tree'
import { projectHref } from '../services/project-url'

// 桌面端标题栏: Electron 窗口下顶栏充当可拖拽标题栏 (VSCode 风)。
// isDesktop 来自 window.mobiusDesktop (preload 注入)。三平台 (Win/Linux/mac) 统一: 顶栏右侧渲染
// 自绘窗口按钮 (mac 已改 frame:false 无原生交通灯), 操作区右让位。Web 端 IS_DESKTOP=false, 零影响。
const DESKTOP_BRIDGE = typeof window !== 'undefined' ? (window as { mobiusDesktop?: { isDesktop?: boolean } }).mobiusDesktop : undefined
const IS_DESKTOP = !!DESKTOP_BRIDGE?.isDesktop

export const GithubIcon = createLucideIcon('github', [
  ['path', { d: 'M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22', key: 'github' }],
])

// =====================================================================
// 主题辅助
// =====================================================================
export function tc(theme: string, darkClass: string, lightClass: string) {
  return theme !== 'light' ? darkClass : lightClass
}

// =====================================================================
// 时间相关工具
// =====================================================================
export function isRecentlyActive(date: string) {
  if (!date) return false
  return (Date.now() - new Date(date).getTime()) < 30000
}

export function timeAgo(date: string) {
  if (!date) return ''
  const diff = Date.now() - new Date(date).getTime()
  const days = Math.max(0, Math.floor(diff / (1000 * 60 * 60 * 24)))
  if (days === 0) return '今天'
  if (days === 1) return '昨天'
  if (days <= 7) return `${days}天前`
  return '更早'
}

// 精确到分钟的时间显示，用于黑板等需要精确时间的场景
export function timeAgoPrecise(date: string) {
  if (!date) return ''
  const d = new Date(date)
  if (isNaN(d.getTime())) return ''
  const now = new Date()
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  if (sameDay) {
    const diffMs = now.getTime() - d.getTime()
    if (diffMs < 60 * 1000) return '刚刚'
    const diffMin = Math.floor(diffMs / 60000)
    // 「N分钟前」已经足够精确, 不再尾随挂一个绝对时刻 (25分钟前 18:23 → 25分钟前)
    if (diffMin < 60) return `${diffMin}分钟前`
    return `今天 ${hhmm}`
  }
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (d.getFullYear() === yesterday.getFullYear() && d.getMonth() === yesterday.getMonth() && d.getDate() === yesterday.getDate()) {
    return `昨天 ${hhmm}`
  }
  const mmdd = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  if (d.getFullYear() === now.getFullYear()) return `${mmdd} ${hhmm}`
  return `${d.getFullYear()}-${mmdd} ${hhmm}`
}

function LinklessRouteButton({ to, className = '', children, onClick, onAuxClick, newTab = false, ...props }: any) {
  const navigate = useNavigate()
  const openTarget = (event: any) => {
    if (!to) return
    if (newTab || event?.metaKey || event?.ctrlKey || event?.shiftKey || event?.button === 1) {
      window.open(to, '_blank', 'noopener,noreferrer')
      return
    }
    navigate(to)
  }

  return (
    <button
      type="button"
      {...props}
      className={`appearance-none border-0 bg-transparent text-left cursor-pointer ${className}`}
      onClick={(event) => {
        onClick?.(event)
        if (event.defaultPrevented) return
        openTarget(event)
      }}
      onAuxClick={(event) => {
        onAuxClick?.(event)
        if (event.defaultPrevented) return
        if (event.button !== 1) return
        event.preventDefault()
        openTarget(event)
      }}
    >
      {children}
    </button>
  )
}

export function groupTasksByDate(tasks: any[]) {
  const groups: [string, any[]][] = [['今天', []], ['昨天', []], ['更早', []]]
  const now = Date.now()
  for (const t of tasks) {
    if (!t.last_active) continue
    const diff = now - new Date(t.last_active).getTime()
    const days = Math.max(0, Math.floor(diff / (1000 * 60 * 60 * 24)))
    if (days === 0) groups[0][1].push(t)
    else if (days === 1) groups[1][1].push(t)
    else groups[2][1].push(t)
  }
  return groups.filter(([_, items]) => items.length > 0)
}

// =====================================================================
// 系统资源指示器 — 位于主题切换按钮左侧
// 约束: 读取频率不得超过每分钟 1 次 (前端 60s 轮询 + 后端 60s 缓存双重保证)
// 低占用时不显示，避免顶栏长期展示无行动价值的状态噪音。
// 磁盘占用 > 85%、内存占用 > 70% 时整体显示红色。
// =====================================================================
const RESOURCE_USAGE_VISIBLE_THRESHOLD_PERCENT = 70
const VERSION_UPTIME_VISIBLE_MAX_MS = 2 * 60 * 60 * 1000

type MemInfo = { usedPercent: number; usedMb: number; totalMb: number }
type DiskInfo = {
  usedPercent: number
  usedGb: number
  totalGb: number
  availGb: number
  targetPath?: string
  mountPath?: string
}
type HealthInfo = {
  version?: string
  code_version?: string
  git_commit?: string | null
  git_commit_short?: string | null
  started_at?: string
  started_at_ms?: number
  uptime_ms?: number
  sampledAtMs?: number
}

type RecentSession = {
  session_id: string
  name?: string
  project_id?: string | null
  project_name?: string | null
  issue_id?: string | null
  issue_title?: string | null
  research_id?: string | null
  research_title?: string | null
  scope_type?: 'issue' | 'research'
  agent_status?: string
  status?: string
  message_count?: number
  last_active?: string
}

function compactUptime(ms: number | null | undefined) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '--'
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h${minutes % 60}m`
  const days = Math.floor(hours / 24)
  return `${days}d${hours % 24}h`
}

function healthVersionLabel(health: HealthInfo | null) {
  if (!health) return '--'
  return health.git_commit_short
    || health.git_commit?.slice(0, 7)
    || health.code_version?.split('+').pop()?.slice(0, 7)
    || health.version
    || '--'
}

function healthUptimeMs(health: HealthInfo | null) {
  if (!health) return null
  if (typeof health.started_at_ms === 'number') return Date.now() - health.started_at_ms
  if (typeof health.uptime_ms === 'number') {
    const elapsed = health.sampledAtMs ? Date.now() - health.sampledAtMs : 0
    return health.uptime_ms + elapsed
  }
  return null
}

function DiskIndicator() {
  const [disk, setDisk] = useState<DiskInfo | null>(null)

  useEffect(() => {
    let alive = true
    // 自递归轮询: 上一次返回(或超时放弃)后才排下一次, 10s 超时主动 abort, 卡顿时不堆积.
    const stop = pollRecursive(async (signal) => {
      const d = await api('/api/health/disk', { signal })
      if (alive) setDisk(d)
    }, 60 * 1000)
    return () => { alive = false; stop() }
  }, [])

  const pct = disk?.usedPercent
  if (pct == null || pct < RESOURCE_USAGE_VISIBLE_THRESHOLD_PERCENT) return null

  const danger = pct != null && pct > 85
  const color = danger ? '#ef4444' : 'var(--text-muted)'
  const location = disk?.mountPath || disk?.targetPath || '/'
  const title = disk
    ? `系统磁盘占用 ${pct}%（${disk.usedGb} / ${disk.totalGb} GB，可用 ${disk.availGb} GB，挂载点 ${location}）`
    : '系统磁盘占用'

  return (
    <TopNavActionElement
      as="div"
      interactive={false}
      className="select-none"
      title={title}
      style={{ color }}>
      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
          d="M5.25 4.5h13.5l1.5 8.25v4.5a2.25 2.25 0 01-2.25 2.25H6a2.25 2.25 0 01-2.25-2.25v-4.5L5.25 4.5zM3.75 14.25h16.5" />
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
          d="M7.5 17.25h.01M10.5 17.25h.01" />
      </svg>
      <span className="text-[length:var(--fs-md)] tabular-nums font-medium">
        {pct != null ? `${pct}%` : '--'}
      </span>
    </TopNavActionElement>
  )
}

function MemoryIndicator() {
  const [mem, setMem] = useState<MemInfo | null>(null)

  useEffect(() => {
    let alive = true
    const stop = pollRecursive(async (signal) => {
      const d = await api('/api/health/memory', { signal })
      if (alive) setMem(d)
    }, 60 * 1000)
    return () => { alive = false; stop() }
  }, [])

  const pct = mem?.usedPercent
  if (pct == null || pct < RESOURCE_USAGE_VISIBLE_THRESHOLD_PERCENT) return null

  const danger = pct != null && pct > RESOURCE_USAGE_VISIBLE_THRESHOLD_PERCENT
  const color = danger ? '#ef4444' : 'var(--text-muted)'

  return (
    <TopNavActionElement
      as="div"
      interactive={false}
      className="select-none"
      title={mem ? `服务器内存占用 ${pct}%（${mem.usedMb} / ${mem.totalMb} MB）` : '服务器内存占用'}
      style={{ color }}>
      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
          d="M8.25 3v1.5M4.5 8.25H3m18 0h-1.5M4.5 12H3m18 0h-1.5m-15 3.75H3m18 0h-1.5M8.25 19.5V21M12 3v1.5m0 15V21m3.75-18v1.5m0 15V21m-9-1.5h10.5a2.25 2.25 0 002.25-2.25V6.75a2.25 2.25 0 00-2.25-2.25H6.75A2.25 2.25 0 004.5 6.75v10.5a2.25 2.25 0 002.25 2.25zm.75-12h9v9h-9v-9z" />
      </svg>
      <span className="text-[length:var(--fs-md)] tabular-nums font-medium">
        {pct != null ? `${pct}%` : '--'}
      </span>
    </TopNavActionElement>
  )
}

function VersionIndicator() {
  const [health, setHealth] = useState<HealthInfo | null>(null)
  const [, setTick] = useState(0)

  useEffect(() => {
    let alive = true
    const stop = pollRecursive(async (signal) => {
      const d = await api('/api/v2/health', { signal })
      if (alive) setHealth({ ...d, sampledAtMs: Date.now() })
    }, 30 * 1000)
    // uptime 文案是纯前端按时间推进重算, 与网络无关, 保留独立 tick.
    const tick = setInterval(() => setTick(v => v + 1), 10 * 1000)
    return () => {
      alive = false
      stop()
      clearInterval(tick)
    }
  }, [])

  const version = healthVersionLabel(health)
  const uptimeMs = healthUptimeMs(health)
  if (uptimeMs == null || uptimeMs > VERSION_UPTIME_VISIBLE_MAX_MS) return null

  const uptime = compactUptime(uptimeMs)
  const title = health
    ? [
        `版本: ${health.version || '--'}`,
        `commit: ${health.git_commit || health.code_version || '--'}`,
        `启动: ${health.started_at || '--'}`,
        `uptime: ${uptime}`,
      ].join('\n')
    : 'Mobius 版本与启动时长'

  return (
    <TopNavActionElement
      as="div"
      interactive={false}
      className="max-w-[210px] select-none"
      title={title}
      style={{ color: 'var(--text-muted)' }}>
      {/* <span className="text-[length:var(--fs-sm)] font-medium tracking-wide" style={{ color: 'var(--text-muted)' }}>ver</span>
      <span className="text-[length:var(--fs-md)] tabular-nums truncate" style={{ color: 'var(--text-secondary)' }}>
        {version}
      </span> */}
      <span className="text-[length:var(--fs-sm)] font-medium tracking-wide" style={{ color: 'var(--text-muted)' }}>UP</span>
      <span className="text-[length:var(--fs-sm)] font-medium tracking-wide" style={{ color: 'var(--text-muted)' }}>
        {uptime}
      </span>
    </TopNavActionElement>
  )
}

// =====================================================================
// 面包屑下拉切换器 — 顶部导航栏的项目 / Issue / Research 快速切换
// 复用主题/用户菜单同款面板样式 (var(--menu-bg) + 点击外部关闭).
// 列表项不输出 href, 避免浏览器在悬浮时显示目标 URL; 中键/修饰键仍可新窗打开.
// =====================================================================
type SwitcherItem = {
  id: string
  label: string
  meta?: string
  status?: string
  active?: boolean
  to: string
}

function NavSwitcherPanel({
  items,
  loading,
  search,
  onSearchChange,
  onPick,
  emptyText,
}: {
  items: SwitcherItem[]
  loading: boolean
  search: string
  onSearchChange: (v: string) => void
  onPick: () => void
  emptyText: string
}) {
  const q = search.trim().toLowerCase()
  const filtered = q
    ? items.filter(it => it.label.toLowerCase().includes(q) || (it.meta || '').toLowerCase().includes(q))
    : items
  return (
    <div
      className="absolute left-0 top-9 z-50 flex max-h-[60vh] w-[300px] flex-col rounded-lg p-1.5 shadow-xl"
      style={{ background: 'var(--menu-bg)', border: '1px solid var(--border-color)' }}
      onClick={e => e.stopPropagation()}
    >
      <div className="relative mb-1.5">
        <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2" style={{ color: 'var(--text-muted)' }} />
        <input
          autoFocus
          value={search}
          onChange={e => onSearchChange(e.target.value)}
          placeholder="搜索..."
          className="h-7 w-full rounded-md pl-7 pr-2 text-[length:var(--fs-md)] focus:outline-none"
          style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }}
        />
      </div>
      <div className="overflow-y-auto">
        {loading ? (
          <div className="px-2 py-3 text-center text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>加载中...</div>
        ) : filtered.length === 0 ? (
          <div className="px-2 py-3 text-center text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>{emptyText}</div>
        ) : (
          filtered.map(item => (
            <LinklessRouteButton
              key={item.id}
              to={item.to}
              onClick={onPick}
              title={item.label}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
              style={{ background: item.active ? 'var(--bg-active)' : undefined }}
            >
              <span
                className="h-1.5 w-1.5 flex-shrink-0 rounded-full"
                style={{ background: item.status === 'completed' ? '#4ade80' : 'var(--accent-primary)' }}
                title={item.status === 'completed' ? '已完成' : '进行中'}
              />
              <span className="min-w-0 flex-1">
                <span
                  className="block truncate text-[length:var(--fs-md)] font-medium leading-5"
                  style={{
                    color: item.status === 'completed' ? 'var(--text-muted)' : 'var(--text-primary)',
                    textDecoration: item.status === 'completed' ? 'line-through' : undefined,
                  }}
                >
                  {item.label}
                </span>
                {item.meta && (
                  <span className="block truncate text-[length:var(--fs-xs)] leading-4" style={{ color: 'var(--text-muted)' }}>{item.meta}</span>
                )}
              </span>
              {item.active && <Check className="h-3.5 w-3.5 flex-shrink-0" style={{ color: 'var(--text-secondary)' }} />}
            </LinklessRouteButton>
          ))
        )}
      </div>
    </div>
  )
}

function recentSessionPath(userId: string | undefined, session: RecentSession) {
  if (!userId || !session.session_id || !session.project_id) return ''
  const base = `/u/${encodeURIComponent(userId)}/p/${encodeURIComponent(session.project_id)}`
  const qs = `?session=${encodeURIComponent(session.session_id)}`
  if (session.scope_type === 'research' && session.research_id) {
    return `${base}/r/${encodeURIComponent(session.research_id)}${qs}`
  }
  if (session.issue_id) {
    return `${base}/i/${encodeURIComponent(session.issue_id)}${qs}`
  }
  return ''
}

// 近期会话本地缓存 (stale-while-revalidate): 打开下拉先秒显本地缓存, 后台静默刷新。
// 缓存按用户隔离; TTL 内视为新鲜直接跳过网络; 写入的是已过滤排序后的列表。
const RECENT_CACHE_TTL_MS = 60_000
// 近期活跃会话下拉最多展示多少条 (与后端 GET /api/tasks/recent 的 limit 上限保持一致)。
const RECENT_SESSION_LIMIT = 50
function recentSessionsCacheKey(userId?: string) {
  return userId ? `mobius:recent-sessions:${userId}` : ''
}
function normalizeRecent(arr: unknown): RecentSession[] {
  return (Array.isArray(arr) ? (arr as any[]) : [])
    .filter((s: any) => s?.session_id && s?.status !== 'archived')
    .sort((a: any, b: any) => new Date(b.last_active || 0).getTime() - new Date(a.last_active || 0).getTime())
    .slice(0, RECENT_SESSION_LIMIT)
}
function readRecentCache(userId?: string): { list: RecentSession[]; ts: number } | null {
  const key = recentSessionsCacheKey(userId)
  if (!key) return null
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed.ts !== 'number' || !Array.isArray(parsed.list)) return null
    return { list: parsed.list, ts: parsed.ts }
  } catch {
    return null
  }
}
function writeRecentCache(userId: string | undefined, list: RecentSession[]) {
  const key = recentSessionsCacheKey(userId)
  if (!key) return
  // 配额满或隐私模式: 忽略, 不影响主流程 (safeSetCacheItem 内部会先清理可重建缓存).
  safeSetCacheItem(key, JSON.stringify({ ts: Date.now(), list }))
}

// 项目筛选 chip 样式: 选中态用 accent-primary 高亮 (主题自适应), 未选态中性描边 + hover。
function projectChipStyle(active: boolean): React.CSSProperties {
  return active
    ? {
        background: 'color-mix(in srgb, var(--accent-primary) 16%, transparent)',
        color: 'var(--accent-primary)',
        border: '1px solid color-mix(in srgb, var(--accent-primary) 40%, var(--border-color))',
      }
    : {
        background: 'transparent',
        color: 'var(--text-secondary)',
        border: '1px solid var(--border-color)',
      }
}

function recentSessionStatus(session: RecentSession) {
  if (session.agent_status === 'running') return { label: '执行中', color: '#f59e0b', bg: 'rgba(245,158,11,.10)' }
  if (session.agent_status === 'pending') return { label: '启动中', color: '#fbbf24', bg: 'rgba(251,191,36,.10)' }
  if (session.agent_status === 'waiting') return { label: '待命中', color: '#38bdf8', bg: 'rgba(56,189,248,.10)' }
  if (session.agent_status === 'completed' || session.status === 'completed') return { label: '完成', color: 'var(--text-muted)', bg: 'var(--bg-card)' }
  return { label: '空闲', color: 'var(--text-muted)', bg: 'var(--bg-card)' }
}

function RecentSessionsPanel({
  open,
  userId,
  userParam,
  activeSessionId,
  onPick,
}: {
  open: boolean
  userId?: string
  userParam?: string
  activeSessionId?: string
  onPick: () => void
}) {
  const [sessions, setSessions] = useState<RecentSession[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  // 按项目快速筛选: null = 全部。面板每次打开都是新挂载, 默认回到「全部」。
  const [selectedProject, setSelectedProject] = useState<string | null>(null)
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set())

  // 从已加载会话里聚合出可选项目 (按最近活跃排序, 带会话数), 仅用于筛选 chips。
  const projects = useMemo(() => {
    const map = new Map<string, { id: string; name: string; count: number; lastActive: number }>()
    for (const s of sessions) {
      if (!s.project_id) continue
      const la = new Date(s.last_active || 0).getTime()
      const existing = map.get(s.project_id)
      if (existing) {
        existing.count += 1
        if (la > existing.lastActive) existing.lastActive = la
      } else {
        map.set(s.project_id, { id: s.project_id, name: s.project_name || s.project_id, count: 1, lastActive: la })
      }
    }
    return Array.from(map.values()).sort((a, b) => b.lastActive - a.lastActive)
  }, [sessions])

  // 选中项可能在后台刷新后失效 (该项目已不在列表), 失效时退回「全部」。
  const effectiveProject = selectedProject && projects.some(p => p.id === selectedProject) ? selectedProject : null
  const visibleSessions = effectiveProject
    ? sessions.filter(s => s.project_id === effectiveProject)
    : sessions
  const visibleGroups = useMemo(() => buildRecentSessionTreeGroups(visibleSessions), [visibleSessions])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setError('')

    // 1) 先用本地缓存秒显 (stale), 避免每次打开都 loading 闪烁; 有缓存则不显示 loading
    const cached = readRecentCache(userId)
    if (cached) {
      setSessions(cached.list)
      setLoading(false)
    } else {
      setLoading(true)
    }

    // 2) 缓存仍在 TTL 内视为新鲜, 直接跳过网络请求
    if (cached && Date.now() - cached.ts < RECENT_CACHE_TTL_MS) {
      return () => { cancelled = true }
    }

    // 3) 后台静默刷新 (revalidate)
    api(`/api/tasks/recent?limit=${RECENT_SESSION_LIMIT}`)
      .then((arr: any) => {
        if (cancelled) return
        const list = normalizeRecent(arr)
        setSessions(list)
        writeRecentCache(userId, list)
      })
      .catch((e: any) => {
        if (cancelled) return
        // 有缓存时网络失败静默 (用户已看到旧数据); 无缓存才提示错误
        if (cached) return
        setError(e?.message || '最近会话加载失败')
        setSessions([])
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [open, userId])

  if (!open) return null

  const toggleGroup = (groupKey: string) => {
    setCollapsedGroups(current => {
      const next = new Set(current)
      if (next.has(groupKey)) next.delete(groupKey)
      else next.add(groupKey)
      return next
    })
  }

  return (
    <div
      className="absolute left-0 top-10 z-50 flex max-h-[calc(100vh-90px)] min-h-[240px] w-[360px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-lg p-1.5 shadow-xl"
      style={{ background: 'var(--menu-bg)', border: '1px solid var(--border-color)' }}
      onClick={event => event.stopPropagation()}
    >
      <div className="flex items-center justify-between gap-2 px-2.5 py-2" style={{ borderBottom: '1px solid var(--border-color)' }}>
        <div className="flex min-w-0 items-center gap-2">
          <History className="h-3.5 w-3.5 flex-shrink-0" style={{ color: 'var(--text-secondary)' }} />
          <span className="text-[length:var(--fs-md)] font-semibold" style={{ color: 'var(--text-primary)' }}>近期活跃会话</span>
        </div>
        <LinklessRouteButton
          to={`/u/${userParam}/mobius_overview_cluster`}
          onClick={onPick}
          title="系统可视化 · 查看全局会话集群图谱"
          className="inline-flex flex-shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[length:var(--fs-sm)] font-medium leading-none transition-colors hover:bg-[var(--bg-hover)]"
          style={{ color: 'var(--text-secondary)' }}
        >
          <Network className="h-3.5 w-3.5" />
          <span>系统可视化</span>
        </LinklessRouteButton>
      </div>
      {projects.length > 1 && (
        <div className="flex flex-wrap gap-1 px-2 py-1.5" style={{ borderBottom: '1px solid var(--border-color)' }}>
          <button
            type="button"
            onClick={() => setSelectedProject(null)}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[length:var(--fs-sm)] leading-none transition-colors"
            style={projectChipStyle(effectiveProject === null)}
          >
            <span>全部</span>
          </button>
          {projects.map(p => (
            <button
              key={p.id}
              type="button"
              onClick={() => setSelectedProject(p.id)}
              title={p.name}
              className="inline-flex max-w-[160px] items-center gap-1 rounded-md px-2 py-1 text-[length:var(--fs-sm)] leading-none transition-colors"
              style={projectChipStyle(effectiveProject === p.id)}
            >
              <span className="truncate">{p.name}</span>
              <span style={{ opacity: 0.7 }}>{p.count}</span>
            </button>
          ))}
        </div>
      )}
      <div className="flex-1 min-h-0 overflow-y-auto py-1">
        {loading ? (
          <div className="px-3 py-6 text-center text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>加载中...</div>
        ) : error ? (
          <div className="px-3 py-6 text-center text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>{error}</div>
        ) : visibleSessions.length === 0 ? (
          <div className="px-3 py-6 text-center text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>暂无近期会话</div>
        ) : (
          <div aria-label="按项目与任务分组的近期活跃会话" data-testid="normal-recent-session-tree">
            {visibleGroups.map(group => {
              const collapsed = collapsedGroups.has(group.key)
              const isResearch = group.scopeType === 'research'
              const groupContainsCurrent = group.sessions.some(session => session.session_id === activeSessionId)
              const groupDomId = `normal-recent-session-group-${encodeURIComponent(group.key).replace(/%/g, '-')}`
              return (
                <section key={group.key} className="mb-1" data-testid="normal-recent-session-group" data-project-id={group.projectId} data-subject-id={group.subjectId} data-scope-type={group.scopeType}>
                  <button
                    type="button"
                    aria-expanded={!collapsed}
                    aria-controls={groupDomId}
                    onClick={() => toggleGroup(group.key)}
                    className="flex min-h-9 w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-[var(--bg-hover)] focus-visible:ring-2 focus-visible:ring-blue-500/50"
                    style={{ background: groupContainsCurrent ? 'color-mix(in srgb, var(--bg-active) 58%, transparent)' : undefined }}
                    title={`${group.projectName} / ${group.subjectTitle}`}
                  >
                    {collapsed
                      ? <ChevronRight className="h-3 w-3 flex-shrink-0" style={{ color: 'var(--text-muted)' }} />
                      : <ChevronDown className="h-3 w-3 flex-shrink-0" style={{ color: 'var(--text-muted)' }} />}
                    <span className="inline-flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-md" style={{ background: isResearch ? 'rgba(168,85,247,0.12)' : 'rgba(59,130,246,0.12)', color: isResearch ? '#c084fc' : '#60a5fa' }}>
                      {isResearch ? <FlaskConical className="h-3 w-3" /> : <CircleDot className="h-3 w-3" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[length:var(--fs-xs)] leading-3" style={{ color: 'var(--text-muted)' }}>{group.projectName}</span>
                      <span className="block truncate text-[length:var(--fs-sm)] font-semibold leading-4" style={{ color: 'var(--text-primary)' }}>{group.subjectTitle}</span>
                    </span>
                    <span className="flex flex-shrink-0 flex-col items-end gap-0.5">
                      <span className="text-[length:var(--fs-xs)] font-medium" style={{ color: isResearch ? '#c084fc' : '#60a5fa' }}>{isResearch ? '研究' : '任务'}</span>
                      <span className="text-[length:var(--fs-xs)] tabular-nums" style={{ color: group.activeCount ? '#4ade80' : 'var(--text-muted)' }}>
                        {group.activeCount ? `${group.activeCount} 活跃` : `${group.sessions.length} ${isResearch ? '智能体' : '会话'}`}
                      </span>
                    </span>
                  </button>

                  <RecentSessionGroupList
                    id={groupDomId}
                    hidden={collapsed}
                    className="relative ml-[18px] border-l pl-1.5"
                    style={{ borderColor: groupContainsCurrent ? 'color-mix(in srgb, var(--accent-primary) 38%, var(--border-color))' : 'var(--border-color)' }}
                    groupLabel={group.subjectTitle}
                    itemLabel={isResearch ? '智能体' : '会话'}
                  >
                    {group.sessions.map(session => {
                      const to = recentSessionPath(userParam || userId, session)
                      const active = session.session_id === activeSessionId
                      const status = recentSessionStatus(session)
                      return (
                        <LinklessRouteButton
                          key={session.session_id}
                          to={to}
                          newTab
                          onClick={onPick}
                          title={session.name || session.session_id}
                          className={`relative mt-0.5 flex min-h-9 w-full items-center gap-1.5 rounded-md border px-1.5 py-1 text-left transition-colors ${to ? 'hover:bg-[var(--bg-hover)]' : 'cursor-default opacity-60'}`}
                          style={{ borderColor: active ? 'color-mix(in srgb, var(--accent-primary) 42%, var(--border-color))' : 'transparent', background: active ? 'var(--bg-active)' : undefined }}
                          data-session-id={session.session_id}
                          aria-current={active ? 'true' : undefined}
                        >
                          <span className="absolute -left-2 top-1/2 w-1.5 border-t" style={{ borderColor: 'var(--border-color)' }} aria-hidden="true" />
                          <span className="min-w-0 flex-1">
                            <span className="flex min-w-0 items-center gap-1">
                              <span className="flex-shrink-0 rounded px-1 py-0.5 text-[length:var(--fs-xs)] font-medium leading-3" style={{ color: 'var(--text-secondary)', background: 'var(--bg-card)' }}>{isResearch ? '智能体' : '会话'}</span>
                              <span className="min-w-0 flex-1 truncate text-[length:var(--fs-xs)] font-medium leading-4" style={{ color: 'var(--text-primary)' }}>{session.name || session.session_id}</span>
                            </span>
                            <span className="mt-0.5 flex items-center gap-1.5 text-[length:var(--fs-xs)] leading-3" style={{ color: 'var(--text-muted)' }}>
                              <span>{timeAgoPrecise(session.last_active || '')}</span>
                              <span className="inline-flex items-center gap-0.5"><MessageSquare className="h-2.5 w-2.5" />{session.message_count || 0}</span>
                            </span>
                          </span>
                          <span className="flex-shrink-0 rounded-full px-1 py-0.5 text-[length:var(--fs-xs)] font-medium leading-3" style={{ color: status.color, background: status.bg }}>{status.label}</span>
                          {active && <Check className="h-3 w-3 flex-shrink-0" style={{ color: 'var(--text-secondary)' }} />}
                        </LinklessRouteButton>
                      )
                    })}
                  </RecentSessionGroupList>
                </section>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

// =====================================================================
// 顶部导航 — 所有页面共享
// 包含：Mobius logo、面包屑（user/project/issue）、搜索、主题切换、用户菜单
// 管理员通过弹层（覆盖右侧主区域）
// =====================================================================
export function TopNav({ rightExtra }: { rightExtra?: React.ReactNode } = {}) {
  const {
    user,
    theme,
    toggleTheme,
    setTheme,
    backgroundFlowEnabled,
    toggleBackgroundFlow,
    assistantBubbleEnabled,
    toggleAssistantBubble,
    currentProject,
    currentIssue,
    currentResearch,
    currentSession,
    projects,
    setProjects,
    issuesMap,
    setIssuesMap,
    researchesMap,
    setResearchesMap,
    logout,
    branding,
    setMobileNavOpen,
  } = useStore()
  // 移动端才显示汉堡按钮 (断点与 ResizablePanel 抽屉态同源, 不会错位)
  const isMobile = useIsMobile()
  // 桌面端窗口拖拽: 整条顶栏空白区作拖拽热区 (pointerdown 命中交互元素则放行, 否则启动 IPC 拖窗)。
  const topnavDrag = useDesktopWindowDrag()
  // 点中交互元素时放行, 不抢点击、不拖窗。用 composedPath 跨 shadow DOM 检查:
  // 否则 Web Component (mobius-desktop-page-actions) 内的按钮在 light DOM 里 event.target 会被重定向到 host,
  // closest('button') 匹配不到, 整条顶栏拖拽会误启动 + setPointerCapture 吞掉点击 (mac 启用拖拽后的回归)。
  const isPointerOnInteractive = (event: { target: EventTarget | null; nativeEvent: Event }): boolean => {
    const sel = 'button, a, input, select, textarea, [role="button"], [role="menuitem"], mobius-desktop-page-actions'
    if ((event.target as Element | null)?.closest?.(sel)) return true
    return event.nativeEvent.composedPath().some((el) => el instanceof Element && !!el.matches?.(sel))
  }
  const onTopNavPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!topnavDrag.enabled) return
    if (isPointerOnInteractive(event)) return
    topnavDrag.startDrag(event)
  }
  // 双击非交互空白区切换最大化 (双击按钮/页面操作菜单不触发, 避免 + / 搜索 / 帮助 等被双击误最大化)。
  const onTopNavDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!topnavDrag.enabled) return
    if (isPointerOnInteractive(event)) return
    topnavDrag.toggleMaximize()
  }
  const params = useParams()
  const navigate = useNavigate()
  const location = useLocation()
  const layoutMode = useLayoutMode()
  const easyModeEnabled = layoutMode === 'easy_mode'
  // 顶栏右侧动作区是否收起。除了全局模式, 还要看当前路由: 直接深链进 /easy_mode 时
  // layout_mode 可能还没写进 localStorage (此时 useLayoutMode() 是 null), 但页面已经是简易模式,
  // 动作区必须一并收起, 否则同一个页面会出现两副顶栏。
  const easyTopNavCollapsed = easyModeEnabled || /\/easy_mode\/?$/.test(location.pathname)
  // 会话页内 (Issue/Research 且选中了会话) 的开关切换的是"呈现密度":
  // 原地换 ChatArea 的 layout, 不导航不卸载 → 代码对话编辑器等工作区状态全保留.
  // 非会话区域 (用户主页/项目页/easy_mode 页本身) 仍走全局 layout_mode 切换页面.
  const sessionEasyEnabled = easyModeEnabled
  const [showChangePw, setShowChangePw] = useState(false)
  const [showAimuxGuide, setShowAimuxGuide] = useState(false)
  const [showDesktopDownload, setShowDesktopDownload] = useState(false)
  const [showTerminalInstall, setShowTerminalInstall] = useState(false)
  const [showMobileDownload, setShowMobileDownload] = useState(false)
  const [showUserMenu, setShowUserMenu] = useState(false)
  const [showThemeMenu, setShowThemeMenu] = useState(false)
  const [showRecentSessions, setShowRecentSessions] = useState(false)
  const [showPalette, setShowPalette] = useState(false)
  const [showFontSettings, setShowFontSettings] = useState(false)
  // 调色盘里的主题列表与当前激活 id — 在下拉菜单和顶栏按钮里都用到.
  // 每次打开菜单 / 关闭调色盘 / 主题切换时刷新, 避免在下拉里看到陈旧数据.
  const [customThemes, setCustomThemes] = useState<CustomTheme[]>([])
  const [activeCustomId, setActiveCustomId] = useState<string | null>(null)
  // 面包屑下拉切换: 同时只能打开一个 (project / issue / research).
  // 列表数据来自 store (projects / issuesMap / researchesMap), 缺失时打开瞬间按需拉取.
  const [openSwitcher, setOpenSwitcher] = useState<'project' | 'issue' | 'research' | null>(null)
  const [switcherSearch, setSwitcherSearch] = useState('')
  const [projectSwitcherLoading, setProjectSwitcherLoading] = useState(false)
  const [issueSwitcherLoading, setIssueSwitcherLoading] = useState(false)
  const [researchSwitcherLoading, setResearchSwitcherLoading] = useState(false)
  const closeSwitcher = () => { setOpenSwitcher(null); setSwitcherSearch('') }
  // 防重发 + 防竞态 (修复: 切换 issue/research/project 偶发永久卡在"加载中...").
  // 旧实现: useEffect deps 含 issuesMap, 而成功路径 .then(setIssuesMap) 会更新 issuesMap
  // → 触发 effect 自身 cleanup(alive=false). 若请求的 .finally 落在 cleanup 之后, 其
  // `if(alive) setLoading(false)` 被吞, loading 永久卡 true (数据已入 store 但面板一直转圈,
  // 且因缓存命中后续点击不再发请求). 修法: ① fetchedRef 记录"已成功加载(含空结果)的 key",
  // 跨 effect 生命周期持久防重发; ② 请求结果不再 gate alive, 直接写入(用 projectParam 定位, 幂等);
  // ③ 单调递增 seq, 只有"最后一次请求"的 finally 才归零 loading, 杜绝快速切换 project 时的交叉;
  // ④ effect deps 移除 issuesMap/researchesMap, 从根上消除"成功写入触发自身 cleanup".
  const switcherSeqRef = useRef(0)
  const projectFetchedRef = useRef(false)
  const issueFetchedRef = useRef<Record<string, true>>({})
  const researchFetchedRef = useRef<Record<string, true>>({})
  // 顶部「新建」下拉: 项目 / Issue / Research 三入口. Issue/Research 需在项目上下文内.
  const [showNewMenu, setShowNewMenu] = useState(false)
  const [createKind, setCreateKind] = useState<CreateKind | null>(null)
  // 顶栏「搜索」弹窗: 使用历史数据库全文索引搜索会话内容.
  const [showSearch, setShowSearch] = useState(false)

  const refreshCustomThemes = () => {
    const map = loadCustomThemes()
    setCustomThemes(Object.values(map).sort((a, b) => b.updatedAt - a.updatedAt))
    setActiveCustomId(loadActiveCustomThemeId())
  }

  useEffect(() => { refreshCustomThemes() }, [showThemeMenu, showPalette, theme])

  const isDark = theme !== 'light'
  const currentTheme = getThemeOption(theme)
  const activeCustom = activeCustomId ? loadCustomThemes()[activeCustomId] : null
  // 顶栏按钮上要展示的"当前主题":
  // - 有自定义激活: 用自定义的名称, 用调色盘图标
  // - 否则回退到基础主题
  const headerLabel = activeCustom ? activeCustom.name : currentTheme.label
  const headerIconKey: 'light' | 'dark' | 'palette' = activeCustom
    ? 'palette'
    : (theme === 'light' ? 'light' : theme === 'dark' ? 'dark' : 'palette')

  // 关闭用户菜单
  useEffect(() => {
    if (!showUserMenu) return
    const close = () => setShowUserMenu(false)
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [showUserMenu])

  useEffect(() => {
    if (!showThemeMenu) return
    const close = () => setShowThemeMenu(false)
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [showThemeMenu])

  useEffect(() => {
    if (!showRecentSessions) return
    const close = () => setShowRecentSessions(false)
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [showRecentSessions])

  // 新建下拉: 点击外部关闭 (与主题/用户菜单同款机制).
  useEffect(() => {
    if (!showNewMenu) return
    const close = () => setShowNewMenu(false)
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [showNewMenu])

  const userParam = params.user || user?.username
  const projectParam = params.project
  const issueParam = params.issue
  const researchParam = params.research
  const activeSessionId = new URLSearchParams(location.search).get('session') || undefined

  const projectName = currentProject?.name || projectParam
  const issueTitle = currentIssue?.title || issueParam
  const researchTitle = currentResearch?.title || researchParam

  // 顶栏「新建」下拉的可用性: 项目恒可建; Issue/Research 需在项目内且满足权限/开关.
  const inProject = !!projectParam
  const canCreateIssue = inProject && currentProject?.can_create_issue !== false
  const researchEnabled = !!currentProject?.research_enabled
  const canCreateResearch = inProject && researchEnabled && currentProject?.can_create_research !== false

  // 下拉切换器: 打开时点击外部关闭 (与主题/用户菜单一致).
  useEffect(() => {
    if (!openSwitcher) return
    document.addEventListener('click', closeSwitcher)
    return () => document.removeEventListener('click', closeSwitcher)
  }, [openSwitcher])

  // 空闲时预热「+」新建菜单的项目/任务列表: 首次打开也能秒出下拉, 而不是转圈等接口.
  // Idle-time warm so the create menu's dropdowns are ready on the very first open.
  useEffect(() => warmCreateMenuListsOnIdle(user?.id, projectParam), [user?.id, projectParam])

  // Tab 标题: 项目内显示「<项目名> - 莫比乌斯AI」, 非项目内沿用 branding.systemNameZh.
  // projectName 未异步加载时 fallback 到 projectParam(项目 ID), 保证 tab 不闪空白.
  useEffect(() => {
    const baseName = branding.systemNameZh || ' '
    document.title = inProject ? `${projectName || projectParam} - ${baseName}` : baseName
  }, [branding.systemNameZh, inProject, projectName, projectParam])

  // 打开项目切换器时, 若 store 还没有项目列表则按需拉取.
  useEffect(() => {
    if (openSwitcher !== 'project' || projects.length) return
    if (projectFetchedRef.current) return
    projectFetchedRef.current = true
    const seq = ++switcherSeqRef.current
    setProjectSwitcherLoading(true)
    api('/api/projects')
      .then((arr: any) => { setProjects(arr || []) })
      .catch(() => { projectFetchedRef.current = false })
      .finally(() => { if (switcherSeqRef.current === seq) setProjectSwitcherLoading(false) })
  }, [openSwitcher, projects.length, setProjects])

  // 打开 Issue 切换器时, 若当前项目 issue 列表未缓存则拉取. (空数组也是有效缓存, 不会重复拉.)
  // 故意不把 issuesMap 放进 deps: 成功路径会写入 issuesMap, 若它在 deps 里会触发本 effect
  // 自身 cleanup, 旧 alive-flag 设计下会误杀 .finally 致 loading 永久卡 true (见上方注释).
  useEffect(() => {
    if (openSwitcher !== 'issue' || !projectParam) return
    if (issuesMap[projectParam] || issueFetchedRef.current[projectParam]) return
    issueFetchedRef.current[projectParam] = true
    const seq = ++switcherSeqRef.current
    setIssueSwitcherLoading(true)
    api(`/api/projects/${projectParam}/issues`)
      .then((arr: any) => { setIssuesMap(projectParam, arr || []) })
      .catch(() => { delete issueFetchedRef.current[projectParam] })
      .finally(() => { if (switcherSeqRef.current === seq) setIssueSwitcherLoading(false) })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openSwitcher, projectParam])

  // 打开 Research 切换器时, 若当前项目 research 列表未缓存则拉取. (同 issue, 不依赖 researchesMap.)
  useEffect(() => {
    if (openSwitcher !== 'research' || !projectParam) return
    if (researchesMap[projectParam] || researchFetchedRef.current[projectParam]) return
    researchFetchedRef.current[projectParam] = true
    const seq = ++switcherSeqRef.current
    setResearchSwitcherLoading(true)
    api(`/api/projects/${projectParam}/researches`)
      .then((arr: any) => { setResearchesMap(projectParam, arr || []) })
      .catch(() => { delete researchFetchedRef.current[projectParam] })
      .finally(() => { if (switcherSeqRef.current === seq) setResearchSwitcherLoading(false) })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openSwitcher, projectParam])

  const projectItems: SwitcherItem[] = (projects as any[])
    .filter(p => p && p.id)
    .map(p => ({
      id: p.id,
      label: p.name || p.id,
      meta: p.kind === 'extension' ? '拓展项目' : (p.is_self_develop ? '自迭代' : (p.created_by ? `@${p.created_by}` : undefined)),
      status: 'active',
      active: p.id === projectParam,
      to: projectHref(p, userParam),
    }))

  const issueItems: SwitcherItem[] = ((issuesMap[projectParam ?? ''] || []) as any[])
    .filter(i => i && i.id)
    .map(i => ({
      id: i.id,
      label: i.title || i.id,
      meta: i.session_count ? `${i.session_count} 会话` : undefined,
      status: i.status,
      active: i.id === issueParam,
      to: `/u/${userParam}/p/${projectParam}/i/${i.id}`,
    }))

  const researchItems: SwitcherItem[] = ((researchesMap[projectParam ?? ''] || []) as any[])
    .filter(r => r && r.id)
    .map(r => ({
      id: r.id,
      label: r.title || r.id,
      meta: r.session_count ? `${r.session_count} 会话` : undefined,
      status: r.status,
      active: r.id === researchParam,
      to: `/u/${userParam}/p/${projectParam}/r/${r.id}`,
    }))

  const toggleSwitcher = (which: 'project' | 'issue' | 'research') => {
    setSwitcherSearch('')
    const willOpen = openSwitcher === which ? null : which
    // 打开瞬间若无缓存, 立即置 loading=true (与 setOpenSwitcher 同批 render), 避免面板
    // 首帧因 loading 仍是 false + 无数据而闪现 emptyText ("该项目暂无 Issue" 一晃而过).
    if (willOpen === 'project' && !projects.length) setProjectSwitcherLoading(true)
    if (willOpen === 'issue' && projectParam && !issuesMap[projectParam]) setIssueSwitcherLoading(true)
    if (willOpen === 'research' && projectParam && !researchesMap[projectParam]) setResearchSwitcherLoading(true)
    setOpenSwitcher(willOpen)
  }

  return (
    <>
      <div className={`mobius-topnav h-9 flex items-center justify-between px-5 flex-shrink-0 select-none`}
        style={{ background: 'var(--bg-primary)' }}
        onPointerDown={onTopNavPointerDown}
        onDoubleClick={onTopNavDoubleClick}>
        {/* 桌面端拖拽: 整条顶栏空白区作拖拽热区 (pointerdown 命中 button/a/input 等交互元素则放行点击,
            否则启动 IPC 拖窗; 双击空白区切换最大化)。不再用 -webkit-app-region: drag。
            web/mac 下 topnavDrag.enabled=false → handler 直接 return, 零影响。 */}
        {/* 移动端: 汉堡按钮唤出左侧栏抽屉 */}
        {isMobile && (
          <button
            type="button"
            onClick={() => setMobileNavOpen(true)}
            aria-label="打开侧栏"
            title="项目列表"
            className="mobius-topnav-menu h-9 w-9 flex items-center justify-center rounded-lg border transition-colors hover:bg-[var(--bg-card-hover)] flex-shrink-0"
            style={{ color: 'var(--text-primary)', borderColor: 'var(--border-color)' }}>
            <Menu className="h-5 w-5" strokeWidth={2} />
          </button>
        )}
        {/* Logo + 面包屑。
            注意: 面包屑容器故意可缩放 (非 flex-shrink-0): 顶栏拥挤时面包屑先让步, 保护右侧
            操作按钮 (含工作区布局切换) 不被挤出屏幕。操作区 (.mobius-topnav-actions) 反过来是
            flex-shrink-0, 永不缩进。两者配合 = 再长的任务/研究标题也不会让顶栏按钮莫名消失。
            ⚠️ 切勿在此容器加 overflow-hidden! 品牌 logo (RecentSessionsPanel) / 项目 / 任务 /
            研究 (NavSwitcherPanel) 四个下拉都是 absolute 定位的子元素, 祖先 overflow-hidden 会把
            下拉面板整块裁掉 → 点 logo / 切换项目 / 切换任务"没反应" (按钮像点不动)。
            顶栏拥挤时的横向省略由各面包屑文本自带 truncate + 外层 min-w-0 负责, 不需要容器级裁剪。 */}
        <div className="mobius-topnav-crumb flex items-center gap-2 min-w-0">
          <div className="relative flex-shrink-0">
            <button
              type="button"
              data-tour="top-nav-brand"
              aria-label="打开近期活跃会话"
              aria-haspopup="menu"
              aria-expanded={showRecentSessions}
              title="近期活跃会话"
              onClick={(event: any) => {
                event.stopPropagation()
                setShowThemeMenu(false)
                setShowUserMenu(false)
                setShowNewMenu(false)
                closeSwitcher()
                setShowRecentSessions(v => !v)
              }}
              className="flex items-center gap-2 border-0 bg-transparent p-0 text-left flex-shrink-0 cursor-pointer"
            >
              {!branding.hideLogo && <MobiusLogo size={28} />}
              {/* {branding.systemNameEn && (
                <span className="mobius-topnav-brandtext font-semibold text-[length:var(--fs-xl)] tracking-tight" style={{ color: 'var(--text-primary)' }}>
                  {branding.systemNameEn}
                </span>
              )} */}
            </button>
            {showRecentSessions && (
              <RecentSessionsPanel
                open={showRecentSessions}
                userId={user?.id}
                userParam={userParam}
                activeSessionId={activeSessionId}
                onPick={() => setShowRecentSessions(false)}
              />
            )}
          </div>
          <span className="mobius-topnav-sep-pre text-[length:var(--fs-lg)]" style={{ color: 'var(--text-muted)' }}>/</span>
          <LinklessRouteButton
            to={userParam ? `/u/${userParam}` : '/'}
            newTab
            aria-label="回到主页"
            title="回到主页"
            className="mobius-topnav-userlink uppercase text-[length:var(--fs-lg)] hover:text-blue-400 truncate flex-shrink-0"
            style={{ color: 'var(--text-secondary)', maxWidth: 140 }}>
            {userParam}
          </LinklessRouteButton>
          {projectParam && (
            <>
              <span className="mobius-topnav-sep-post text-[length:var(--fs-lg)]" style={{ color: 'var(--text-muted)' }}>/</span>
              <div className="mobius-topnav-projectcrumb relative flex min-w-0 items-center">
                <LinklessRouteButton to={`/u/${userParam}/p/${projectParam}`}
                  className="uppercase text-[length:var(--fs-lg)] hover:text-blue-400 truncate"
                  style={{ color: 'var(--text-secondary)', maxWidth: 180 }}
                  title={projectName}>
                  {projectName}
                </LinklessRouteButton>
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); toggleSwitcher('project') }}
                  title="切换项目"
                  aria-label="切换项目"
                  aria-haspopup="menu"
                  aria-expanded={openSwitcher === 'project'}
                  className="ml-0.5 inline-flex h-6 w-4 items-center justify-center rounded transition-colors hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-muted)' }}>
                  <ChevronDown className={`h-3 w-3 transition-transform ${openSwitcher === 'project' ? 'rotate-180' : ''}`} />
                </button>
                {openSwitcher === 'project' && (
                  <NavSwitcherPanel
                    items={projectItems}
                    loading={projectSwitcherLoading}
                    search={switcherSearch}
                    onSearchChange={setSwitcherSearch}
                    onPick={closeSwitcher}
                    emptyText="暂无可切换的项目"
                  />
                )}
              </div>
            </>
          )}
          {issueParam && (
            <>
              <span className="text-[length:var(--fs-lg)]" style={{ color: 'var(--text-muted)' }}>/</span>
              <div className="relative flex min-w-0 items-center">
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); toggleSwitcher('issue') }}
                  title="切换任务"
                  aria-label="切换任务"
                  aria-haspopup="menu"
                  aria-expanded={openSwitcher === 'issue'}
                  className="flex min-w-0 items-center gap-0.5 text-[length:var(--fs-lg)] hover:text-blue-400"
                  style={{ color: 'var(--text-primary)' }}>
                  <span className="truncate" style={{ maxWidth: 270 }} title={issueTitle}>{issueTitle}</span>
                  <ChevronDown className={`h-3 w-3 flex-shrink-0 transition-transform ${openSwitcher === 'issue' ? 'rotate-180' : ''}`} style={{ color: 'var(--text-muted)' }} />
                </button>
                {openSwitcher === 'issue' && (
                  <NavSwitcherPanel
                    items={issueItems}
                    loading={issueSwitcherLoading}
                    search={switcherSearch}
                    onSearchChange={setSwitcherSearch}
                    onPick={closeSwitcher}
                    emptyText="该项目暂无任务"
                  />
                )}
              </div>
            </>
          )}
          {researchParam && (
            <>
              <span className="text-[length:var(--fs-lg)]" style={{ color: 'var(--text-muted)' }}>/</span>
              <div className="relative flex min-w-0 items-center">
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); toggleSwitcher('research') }}
                  title="切换研究"
                  aria-label="切换研究"
                  aria-haspopup="menu"
                  aria-expanded={openSwitcher === 'research'}
                  className="flex min-w-0 items-center gap-0.5 text-[length:var(--fs-lg)] hover:text-blue-400"
                  style={{ color: 'var(--text-primary)' }}>
                  <span className="truncate" style={{ maxWidth: 270 }} title={researchTitle}>{researchTitle}</span>
                  <ChevronDown className={`h-3 w-3 flex-shrink-0 transition-transform ${openSwitcher === 'research' ? 'rotate-180' : ''}`} style={{ color: 'var(--text-muted)' }} />
                </button>
                {openSwitcher === 'research' && (
                  <NavSwitcherPanel
                    items={researchItems}
                    loading={researchSwitcherLoading}
                    search={switcherSearch}
                    onSearchChange={setSwitcherSearch}
                    onPick={closeSwitcher}
                    emptyText="该项目暂无研究"
                  />
                )}
              </div>
            </>
          )}
        </div>

        {/* 中间弹性填充 spacer (整条顶栏已统一挂拖拽, 此处仅占位; 不再单独挂 DesktopDragHandle 以免重复触发)。 */}
        <div className="mobius-topnav-spacer flex-1 self-stretch" aria-hidden style={{ cursor: topnavDrag.enabled ? 'grab' : undefined }} />

        {/* 右侧操作: 普通模式全量呈现; 简易模式只保留"外观"入口, 新建/搜索/系统可视化/系统状态
            (磁盘·内存·版本) 一律不渲染 —— 简易模式有页面内自带的创建与检索入口, 顶栏再放一份
            纯属噪音。注意这里用条件渲染而非 CSS 隐藏: 磁盘/版本徽标内部有 30~60s 轮询, 不渲染
            就连带停掉请求 (见 DiskIndicator / VersionIndicator 内的 pollRecursive)。 */}
        <div className="mobius-topnav-actions flex min-w-0 flex-shrink-0 items-center gap-1.5 xl:gap-2">
          {rightExtra}
          {/* 桌面端 aimux 反向连接状态徽标 — 仅 Electron 检测到时渲染（搜索按钮左侧） */}
          <AimuxStatusBadge />
          {/* 桌面端项目本地路径绑定闸门 — 仅 Electron + 进入未绑定项目时弹窗（替代旧 Electron 注入 overlay） */}
          <ProjectPathBindGate projectId={projectParam} />
          {!easyTopNavCollapsed && (
            <>
              {/* 新建下拉 — 全局 4 类创建 (项目 / Issue / Session / Research Agent) */}
              <GlobalCreateMenu
                open={showNewMenu}
                onOpenChange={setShowNewMenu}
                onPick={setCreateKind}
                inProject={inProject}
                currentProject={currentProject}
              />
              {/* 工作区布局切换 (会话 ↔ 代码对话) — 仅 Issue/Research 路由渲染, 桌面端可见 */}
              <WorkspaceLayoutToggle />
              {/* 顶栏搜索 — 跨项目/Issue/Research 搜索所有会话内容 (紧邻 +新建) */}
              <TopNavActionElement
                type="button"
                onClick={() => setShowSearch(true)}
                title="搜索会话内容"
                aria-label="搜索会话内容"
                data-tour="top-search"
                className="mobius-search-trigger">
                <Search className="w-3.5 h-3.5 shrink-0" strokeWidth={2} />
                {/* {!isMobile && <span className="mobius-topnav-search-label text-[length:var(--fs-md)] font-medium">搜索</span>} */}
              </TopNavActionElement>
              {/* 系统可视化入口 — 固定在搜索按钮右侧，沿用当前用户路由上下文。 */}
              <TopNavActionElement
                type="button"
                onClick={() => navigate(`/u/${userParam}/mobius_overview_cluster`)}
                title="系统可视化"
                aria-label="前往系统可视化"
                data-tour="top-overview-cluster"
              >
                <Sparkles className="w-3.5 h-3.5 shrink-0" strokeWidth={2} />
              </TopNavActionElement>
            </>
          )}
          <TopNavActionElement
            as="a"
            href="https://github.com/mobius-system/mobius.git"
            target="_blank"
            rel="noopener noreferrer"
            title="GitHub"
            aria-label="GitHub"
            className="mobius-topnav-github"
          >
            <GithubIcon className="w-3.5 h-3.5 shrink-0" strokeWidth={2} />
          </TopNavActionElement>
          {/* GitHub 右侧的模式切换图标 — 两种模式都渲染, 图标与文案指向"点下去会切到的那个模式"。 */}
          {/* Mode toggle icon right of GitHub — rendered in both modes; icon and label point at the target mode. */}
          <TopNavActionElement
            type="button"
            onClick={() => {
              if (easyTopNavCollapsed) {
                // ✨ 只翻转全局 layout_mode; /easy_mode 页由 EasyModePage 的同步 effect 构造目标 URL。
                // ✨ Only flip the global mode; on /easy_mode the EasyModePage effect builds the target URL.
                setLayoutMode('normal_mode')
                // 停在非 easy_mode 路由 (如深链进来的项目页) 时没有那个 effect 兜底, 顶栏自己按当前会话跳转。
                // On other routes no such effect exists, so the top nav navigates from the current session.
                if (!/\/easy_mode\/?$/.test(location.pathname)) {
                  navigate(buildNormalModeTargetUrl({
                    user: userParam || '',
                    projectId: (currentSession as any)?.project_id,
                    issueId: (currentSession as any)?.issue_id,
                    researchId: (currentSession as any)?.research_id,
                    scopeType: (currentSession as any)?.scope_type ?? null,
                    sessionId: currentSession?.session_id,
                  }))
                }
                return
              }
              // ✨ 普通 → 精简: 与「外观」菜单里的开关同一条路径, 携带当前会话跳进 easy_mode。
              // ✨ Normal → easy: same path as the switch inside the appearance menu, carrying the session.
              setLayoutMode('easy_mode')
              navigate(buildEasyModeUrlFromContext({
                user: userParam || '',
                sessionId: currentSession?.session_id,
                researchId: (currentSession as any)?.research_id,
                scopeType: (currentSession as any)?.scope_type,
              }))
            }}
            title={easyTopNavCollapsed ? '切换到普通模式' : '切换到精简模式'}
            aria-label={easyTopNavCollapsed ? '切换到普通模式' : '切换到精简模式'}
            data-tour="top-mode-toggle"
          >
            {easyTopNavCollapsed
              ? <LayoutGrid className="w-3.5 h-3.5 shrink-0" strokeWidth={2} />
              : <Feather className="w-3.5 h-3.5 shrink-0" strokeWidth={2} />}
          </TopNavActionElement>
          {!IS_DESKTOP && !easyTopNavCollapsed && (
            <div data-tour="top-system-status" className="mobius-topnav-status flex shrink-0 items-center gap-2">
              <DiskIndicator />
              <MemoryIndicator />
              <VersionIndicator />
            </div>
          )}
          {/* 简易模式开关在「外观」菜单内，两种模式的入口和退出路径保持一致。 */}
          <div className="relative shrink-0" data-tour="top-theme-toggle">
            <TopNavActionElement
              type="button"
              onClick={(event: any) => {
                if (event.altKey) {
                  toggleTheme()
                  return
                }
                event.stopPropagation()
                setShowThemeMenu(v => !v)
              }}
              title={`外观与界面：主题色 / 简易·常规模式（当前 ${headerLabel}）。Alt+点击切换下一个主题色`}
              aria-label="外观与界面设置"
              aria-expanded={showThemeMenu}
              className="max-w-[128px] min-w-0 justify-center"
            >
              {headerIconKey === 'light' ? <Sun className="w-3.5 h-3.5 shrink-0" strokeWidth={2} /> : headerIconKey === 'dark' ? <Moon className="w-3.5 h-3.5 shrink-0" strokeWidth={2} /> : <Sliders className="w-3.5 h-3.5 shrink-0" strokeWidth={2} />}
              <span className="mobius-topnav-theme-label min-w-0 max-w-[80px] truncate text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-secondary)' }}>外观</span>
            </TopNavActionElement>
            {showThemeMenu && (
              <div
                className="absolute right-0 top-9 z-50 max-h-[calc(100vh-82px)] w-[260px] overflow-y-auto rounded-lg p-1.5 shadow-xl"
                style={{ background: 'var(--menu-bg)', border: '1px solid var(--border-color)' }}
                onClick={event => event.stopPropagation()}
              >
                {THEME_OPTIONS.map(option => {
                  const selected = !activeCustom && option.name === theme
                  return (
                    <button
                      key={option.name}
                      type="button"
                      onClick={() => {
                        setTheme(option.name)
                        setShowThemeMenu(false)
                      }}
                      className="w-full rounded-md px-2 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors flex items-center gap-2"
                      style={{ background: selected ? 'var(--bg-active)' : undefined }}
                    >
                      <span className="flex h-5 w-8 shrink-0 overflow-hidden rounded-md border" style={{ borderColor: 'var(--border-color-strong)' }}>
                        {option.swatches.map((color, index) => (
                          <span key={`${option.name}-${color}-${index}`} className="flex-1" style={{ background: color }} />
                        ))}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-[length:var(--fs-md)] font-semibold leading-4" style={{ color: 'var(--text-primary)' }}>{option.label}</span>
                        <span className="block truncate text-[length:var(--fs-sm)] leading-4" style={{ color: 'var(--text-muted)' }}>{option.description}</span>
                      </span>
                      {selected ? <Check className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} /> : null}
                    </button>
                  )
                })}
                <div className="my-1.5 border-t" style={{ borderColor: 'var(--border-color)' }} />
                <button
                  type="button"
                  role="switch"
                  aria-checked={backgroundFlowEnabled}
                  onClick={toggleBackgroundFlow}
                  className="w-full rounded-md px-2 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors flex items-center gap-2"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <WavesHorizontal className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent-primary)' }} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[length:var(--fs-md)] font-semibold leading-4">背景光流</span>
                    <span className="block truncate text-[length:var(--fs-sm)] leading-4" style={{ color: 'var(--text-muted)' }}>
                      缓慢色彩流动 · {backgroundFlowEnabled ? '已开启' : '已关闭'}
                    </span>
                  </span>
                  <span
                    className="relative h-5 w-9 shrink-0 rounded-full border transition-colors"
                    style={{
                      background: backgroundFlowEnabled ? 'color-mix(in srgb, var(--accent-primary) 28%, transparent)' : 'var(--input-bg)',
                      borderColor: backgroundFlowEnabled ? 'color-mix(in srgb, var(--accent-primary) 46%, var(--border-color))' : 'var(--border-color-strong)',
                    }}
                  >
                    <span
                      className="absolute top-1/2 h-3.5 w-3.5 -translate-y-1/2 rounded-full transition-transform"
                      style={{
                        left: 2,
                        background: backgroundFlowEnabled ? 'var(--accent-primary)' : 'var(--text-muted)',
                        transform: backgroundFlowEnabled ? 'translate(18px, -50%)' : 'translate(0, -50%)',
                        boxShadow: backgroundFlowEnabled ? '0 0 10px color-mix(in srgb, var(--accent-primary) 38%, transparent)' : 'none',
                      }}
                    />
                  </span>
                </button>
                {/* 小莫助手临时关闭期间不对普通用户展示这个入口 (见 assistant-availability). */}
                {assistantAllowedFor(user) && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={assistantBubbleEnabled}
                  onClick={toggleAssistantBubble}
                  className="w-full rounded-md px-2 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors flex items-center gap-2"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <CircleDot className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent-primary)' }} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[length:var(--fs-md)] font-semibold leading-4">小莫光点</span>
                    <span className="block truncate text-[length:var(--fs-sm)] leading-4" style={{ color: 'var(--text-muted)' }}>
                      浮动入口 · {assistantBubbleEnabled ? '已显示' : '已隐藏'}
                    </span>
                  </span>
                  <span
                    className="relative h-5 w-9 shrink-0 rounded-full border transition-colors"
                    style={{
                      background: assistantBubbleEnabled ? 'color-mix(in srgb, var(--accent-primary) 28%, transparent)' : 'var(--input-bg)',
                      borderColor: assistantBubbleEnabled ? 'color-mix(in srgb, var(--accent-primary) 46%, var(--border-color))' : 'var(--border-color-strong)',
                    }}
                  >
                    <span
                      className="absolute top-1/2 h-3.5 w-3.5 -translate-y-1/2 rounded-full transition-transform"
                      style={{
                        left: 2,
                        background: assistantBubbleEnabled ? 'var(--accent-primary)' : 'var(--text-muted)',
                        transform: assistantBubbleEnabled ? 'translate(18px, -50%)' : 'translate(0, -50%)',
                        boxShadow: assistantBubbleEnabled ? '0 0 10px color-mix(in srgb, var(--accent-primary) 38%, transparent)' : 'none',
                      }}
                    />
                  </span>
                </button>
                )}
                <button
                  type="button"
                  role="switch"
                  aria-label="简易模式"
                  aria-checked={sessionEasyEnabled}
                  data-testid="easy-mode-switch"
                  onClick={() => {
                    setShowThemeMenu(false)
                    const nextEnabled = !easyModeEnabled
                    setLayoutMode(nextEnabled ? 'easy_mode' : 'normal_mode')
                    if (nextEnabled) {
                      // 标准页切到简易模式时携带当前会话, 让 EasyModePage 直接选中同一会话;
                      // research 会话跳 research 区带 agent — 由统一 builder 构造。
                      navigate(buildEasyModeUrlFromContext({
                        user: userParam || '',
                        sessionId: currentSession?.session_id,
                        researchId: (currentSession as any)?.research_id,
                        scopeType: (currentSession as any)?.scope_type,
                      }))
                    }
                    // 关闭简易模式(简易→标准)时不在此导航: EasyModePage 的 layoutMode 同步 effect
                    // 持有完整上下文(currentSession + 已加载 sessions + URL ?session), 由它构造目标
                    // Issue/Research 页. 本 TopNav 闭包里的 currentSession 在会话刚进入未就绪时为 null,
                    // 在这里直接构造 URL 会粗暴回到用户首页.
                  }}
                  className="w-full rounded-md px-2 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors flex items-center gap-2"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <Feather className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent-primary)' }} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[length:var(--fs-md)] font-semibold leading-4">简易模式</span>
                    <span className="block truncate text-[length:var(--fs-sm)] leading-4" style={{ color: 'var(--text-muted)' }}>
                      {'精简会话界面 · '}{sessionEasyEnabled ? '已开启' : '已关闭'}
                    </span>
                  </span>
                  <span
                    className="relative h-5 w-9 shrink-0 rounded-full border transition-colors"
                    style={{
                      background: sessionEasyEnabled ? 'color-mix(in srgb, var(--accent-primary) 28%, transparent)' : 'var(--input-bg)',
                      borderColor: sessionEasyEnabled ? 'color-mix(in srgb, var(--accent-primary) 46%, var(--border-color))' : 'var(--border-color-strong)',
                    }}
                  >
                    <span
                      className="absolute top-1/2 h-3.5 w-3.5 -translate-y-1/2 rounded-full transition-transform"
                      style={{
                        left: 2,
                        background: sessionEasyEnabled ? 'var(--accent-primary)' : 'var(--text-muted)',
                        transform: sessionEasyEnabled ? 'translate(18px, -50%)' : 'translate(0, -50%)',
                        boxShadow: sessionEasyEnabled ? '0 0 10px color-mix(in srgb, var(--accent-primary) 38%, transparent)' : 'none',
                      }}
                    />
                  </span>
                </button>
                {customThemes.length > 0 && (
                  <>
                    <div className="my-1.5 border-t" style={{ borderColor: 'var(--border-color)' }} />
                    <div className="px-2 py-1 text-[length:var(--fs-xs)] uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                      自定义主题
                    </div>
                    {customThemes.map(t => {
                      const [bg, accent] = customThemeSwatches(t)
                      const selected = t.id === activeCustomId
                      return (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => {
                            setTheme(t.base)
                            saveActiveCustomThemeId(t.id)
                            // 同步把覆写挂到 :root.style, 让菜单没打开 / 调色盘没挂载时也能即时生效
                            applyCustomThemeToRoot(t)
                            setActiveCustomId(t.id)
                            setShowThemeMenu(false)
                          }}
                          className="w-full rounded-md px-2 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors flex items-center gap-2"
                          style={{ background: selected ? 'var(--bg-active)' : undefined }}
                        >
                          <span className="flex h-5 w-8 shrink-0 overflow-hidden rounded-md border" style={{ borderColor: 'var(--border-color-strong)' }}>
                            <span className="flex-1" style={{ background: bg }} />
                            <span className="flex-1" style={{ background: accent }} />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block text-[length:var(--fs-md)] font-semibold leading-4 truncate" style={{ color: 'var(--text-primary)' }}>{t.name}</span>
                            <span className="block truncate text-[length:var(--fs-sm)] leading-4" style={{ color: 'var(--text-muted)' }}>
                              基于「{getBaseOption(t.base).label}」· {Object.keys(t.overrides).length} 个覆写
                            </span>
                          </span>
                          {selected ? <Check className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} /> : null}
                        </button>
                      )
                    })}
                  </>
                )}
                <div className="my-1.5 border-t" style={{ borderColor: 'var(--border-color)' }} />
                <button
                  type="button"
                  onClick={() => { setShowThemeMenu(false); setShowPalette(true) }}
                  className="w-full rounded-md px-2 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors flex items-center gap-2"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <Palette className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent-primary)' }} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[length:var(--fs-md)] font-semibold leading-4">调色盘</span>
                    <span className="block truncate text-[length:var(--fs-sm)] leading-4" style={{ color: 'var(--text-muted)' }}>自由调节主题颜色 · 保存到浏览器</span>
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => { setShowThemeMenu(false); setShowFontSettings(true) }}
                  className="w-full rounded-md px-2 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors flex items-center gap-2"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <Type className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent-primary)' }} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[length:var(--fs-md)] font-semibold leading-4">字体设置</span>
                    <span className="block truncate text-[length:var(--fs-sm)] leading-4" style={{ color: 'var(--text-muted)' }}>七档字号统一调节 · 保存到浏览器</span>
                  </span>
                </button>
              </div>
            )}
          </div>

          {/* 用户菜单与普通模式一致，管理、下载和退出入口始终可用。 */}
          <div className="relative" data-tour="top-user-menu">
            <TopNavActionElement
              type="button"
              iconOnly={isMobile}
              title={user?.display_name ? `${user.display_name} · 用户菜单` : '用户菜单'}
              aria-label="用户菜单"
              aria-haspopup="menu"
              aria-expanded={showUserMenu}
              onClick={(e: any) => { e.stopPropagation(); setShowUserMenu((s) => !s) }}>
              {isMobile && <UserRound className="h-4 w-4" strokeWidth={2} />}
              {!isMobile && <span className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-secondary)' }}>{user?.display_name}</span>}
              {!isMobile && <svg className="w-3 h-3" style={{ color: 'var(--text-muted)' }} fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>}
            </TopNavActionElement>
            {showUserMenu && (
              <div className="absolute right-0 top-9 z-50 rounded-lg shadow-xl py-1 min-w-[180px]"
                style={{ background: 'var(--menu-bg)', border: '1px solid var(--border-color)' }}
                onClick={e => e.stopPropagation()}>
                {user && (
                  <button onClick={() => { setShowUserMenu(false); window.openAdminOverlay?.() }}
                    className="w-full px-3 py-1.5 text-left text-[length:var(--fs-md)] hover:bg-[var(--bg-hover)] flex items-center gap-2"
                    style={{ color: 'var(--text-primary)' }}>
                    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6m6 0h-6m6 0v-6a2 2 0 012-2h2a2 2 0 012 2v6m-6 0h6" /></svg>
                    管理中心
                  </button>
                )}
                <div className="border-t my-0.5" style={{ borderColor: 'var(--border-color)' }} />
                <button onClick={() => { setShowUserMenu(false); setShowAimuxGuide(true) }}
                  className="w-full px-3 py-1.5 text-left text-[length:var(--fs-md)] hover:bg-[var(--bg-hover)] flex items-center gap-2"
                  style={{ color: 'var(--text-primary)' }}>
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" /></svg>
                  AIMUX 连接指引
                </button>
                <button onClick={() => { setShowUserMenu(false); setShowDesktopDownload(true) }}
                  className="w-full px-3 py-1.5 text-left text-[length:var(--fs-md)] hover:bg-[var(--bg-hover)] flex items-center gap-2"
                  style={{ color: 'var(--text-primary)' }}>
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 10l5 5 5-5M12 15V3" /></svg>
                  下载桌面客户端
                </button>
                <button onClick={() => { setShowUserMenu(false); setShowTerminalInstall(true) }}
                  className="w-full px-3 py-1.5 text-left text-[length:var(--fs-md)] hover:bg-[var(--bg-hover)] flex items-center gap-2"
                  style={{ color: 'var(--text-primary)' }}>
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 17l6-6-6-6m8 12h8" /></svg>
                  下载命令行终端
                </button>
                <button onClick={() => { setShowUserMenu(false); setShowMobileDownload(true) }}
                  className="w-full px-3 py-1.5 text-left text-[length:var(--fs-md)] hover:bg-[var(--bg-hover)] flex items-center gap-2"
                  style={{ color: 'var(--text-primary)' }}>
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 10l5 5 5-5M12 15V3" /></svg>
                  下载移动端 App
                </button>
                <button onClick={() => { setShowUserMenu(false); setShowChangePw(true) }}
                  className="w-full px-3 py-1.5 text-left text-[length:var(--fs-md)] hover:bg-[var(--bg-hover)] flex items-center gap-2"
                  style={{ color: 'var(--text-primary)' }}>
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z" /></svg>
                  修改密码
                </button>
                <button onClick={() => { setShowUserMenu(false); toggleTheme() }}
                  className="w-full px-3 py-1.5 text-left text-[length:var(--fs-md)] hover:bg-[var(--bg-hover)] flex items-center gap-2 md:hidden"
                  style={{ color: 'var(--text-primary)' }}>
                  <Palette className="w-3.5 h-3.5" />
                  切换主题
                </button>
                <button onClick={() => { setShowUserMenu(false); logout(); navigate('/') }}
                  className="w-full px-3 py-1.5 text-left text-[length:var(--fs-md)] hover:bg-red-500/10 flex items-center gap-2"
                  style={{ color: '#ef4444' }}>
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" /></svg>
                  退出登录
                </button>
              </div>
            )}
          </div>
          {/* 桌面端自绘窗口控制按钮 (三平台统一自绘; macOS 已改 frame:false 无原生交通灯) */}
          {IS_DESKTOP && <WindowControls />}
        </div>
      </div>

      {/* 弹层全部按需下载: 它们都只在用户点开后才渲染, 静态引入等于把弹窗代码(含 markdown
          渲染栈与全局创建面板)算进每个页面的首屏体积. */}
      {/* Every overlay downloads on demand: each one renders only after a user action, so a
          static import would count dialog code (markdown stack, global create panel) as
          first-paint weight on every page. */}
      <Suspense fallback={null}>
        {showChangePw && <ChangePasswordModal onClose={() => closeMobileSheet(() => setShowChangePw(false))} />}
        {showAimuxGuide && <AimuxGuideModal onClose={() => closeMobileSheet(() => setShowAimuxGuide(false))} />}
        {showDesktopDownload && <DesktopDownloadModal onClose={() => closeMobileSheet(() => setShowDesktopDownload(false))} />}
        {showTerminalInstall && <TerminalInstallModal onClose={() => closeMobileSheet(() => setShowTerminalInstall(false))} />}
        {showMobileDownload && <MobileDownloadModal onClose={() => closeMobileSheet(() => setShowMobileDownload(false))} />}
        {showPalette && <CustomThemePalette onClose={() => closeMobileSheet(() => setShowPalette(false))} />}
        {showFontSettings && <FontSettingsModal onClose={() => closeMobileSheet(() => setShowFontSettings(false))} />}
        {showSearch && (
          <SearchModal onClose={() => closeMobileSheet(() => setShowSearch(false))} onNavigate={navigate} projectId={projectParam} />
        )}
        {createKind && (
          <GlobalCreateRoot
            kind={createKind}
            ctx={{ projectId: projectParam, issueId: issueParam, researchId: researchParam }}
            onClose={() => closeMobileSheet(() => setCreateKind(null))}
            onNavigate={navigate}
          />
        )}
      </Suspense>
      <OverlayPanels />
    </>
  )
}

// =====================================================================
// 全局弹层（Admin）
// 通过 store 上挂载的方法触发；这种"弹层"覆盖在主内容上
// =====================================================================
type OverlayKind = 'admin' | null

// 管理中心整包按需加载: 它是首屏无关的重弹层(panels.tsx 体积最大), 静态 import 会把它
// 拖进每个页面的首屏闭包; 这里跟随其它路由页一样走 lazyWithRetry, 打开弹层时才下载.
// The whole admin center loads on demand: it is the heaviest overlay and is irrelevant
// to first paint, so it uses lazyWithRetry like the routed pages instead of a static import.
const AdminPanel = lazyWithRetry(() => import('./panels').then(module => ({ default: module.AdminPanel })))
// 其余"点了才出现"的弹层同理: 首屏不渲染它们, 静默 import 只是替用户提前付流量.
// 新建下拉 (GlobalCreateMenu) 不在此列 —— 它在常规模式首屏就可见, 延后会出现按钮后到的跳动.
// The other click-to-open overlays load on demand for the same reason. The "+新建" dropdown
// is deliberately excluded: it is visible on the normal-mode first paint, and deferring it
// would make the top-bar button pop in late.
const ChangePasswordModal = lazyWithRetry(() => import('./modals').then(module => ({ default: module.ChangePasswordModal })))
const AimuxGuideModal = lazyWithRetry(() => import('./modals').then(module => ({ default: module.AimuxGuideModal })))
const DesktopDownloadModal = lazyWithRetry(() => import('./modals').then(module => ({ default: module.DesktopDownloadModal })))
const MobileDownloadModal = lazyWithRetry(() => import('./modals').then(module => ({ default: module.MobileDownloadModal })))
const TerminalInstallModal = lazyWithRetry(() => import('./modals').then(module => ({ default: module.TerminalInstallModal })))
const GlobalCreateRoot = lazyWithRetry(() => import('./global-create').then(module => ({ default: module.GlobalCreateRoot })))
const SearchModal = lazyWithRetry(() => import('./search/search-modal').then(module => ({ default: module.SearchModal })))
const CustomThemePalette = lazyWithRetry(() => import('./custom-theme-palette').then(module => ({ default: module.CustomThemePalette })))
// 字体设置弹窗 (外观菜单入口) — 同样懒加载, 打开时才下载
const FontSettingsModal = lazyWithRetry(() => import('./font-settings-modal').then(module => ({ default: module.FontSettingsModal })))

// 全局打开 overlay 的函数 (供外部按钮触发, 如「监控」「配置」入口直接落到对应 tab).
// 可选 tab: 传入即直接落到该 tab (例如「监控」按钮传 'runtime' = 运行监控), 不传则用管理中心默认 tab.
// 使用 pending 模式: OverlayPanels 在 useEffect 中赋值 _setOverlay 之前若被调用, 请求会留在 _pendingAdminTab
// 里, 下次 OverlayPanels 挂载 AdminPanel 时读取并清空, 避免「点按钮 overlay 没反应 / 落错 tab」.
let _pendingAdminTab: AdminPanelTab | null = null
window.openAdminOverlay = (tab?: AdminPanelTab) => {
  _pendingAdminTab = tab ?? null
  _setOverlay?.('admin')
  window.dispatchEvent(new CustomEvent('imac:admin-overlay-opened'))
}
let _setOverlay: ((kind: OverlayKind) => void) | null = null
function openOverlay(kind: OverlayKind) { _setOverlay?.(kind) }

function OverlayPanels() {
  const [overlay, setOverlay] = useState<OverlayKind>(null)
  useEffect(() => {
    _setOverlay = setOverlay
    return () => { _setOverlay = null }
  }, [])
  if (!overlay) return null
  // 取一次 pending tab 后立即清空, 避免下次无参 openAdminOverlay 时落错 tab.
  const initialTab = _pendingAdminTab
  _pendingAdminTab = null
  return (
    <div className="fixed inset-0 z-40 flex" style={{ background: 'var(--bg-secondary)' }}>
      {overlay === 'admin' && (
        <Suspense fallback={<Loading text="正在加载管理中心..." />}>
          <AdminPanel onClose={() => setOverlay(null)} initialTab={initialTab ?? undefined} />
        </Suspense>
      )}
    </div>
  )
}

// =====================================================================
// 简易"加载中"占位
// =====================================================================
export function Loading({ text = '加载中...' }: { text?: string } = {}) {
  return (
    <div className="flex-1 flex items-center justify-center" style={{ color: 'var(--text-muted)' }} role="status" aria-live="polite">
      {/* 转圈动效让"等待中"一眼可见, 静止文字容易被误判为卡死 */}
      <div className="flex items-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin flex-shrink-0" />
        <div className="text-[length:var(--fs-lg)]">{text}</div>
      </div>
    </div>
  )
}
