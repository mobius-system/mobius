import { Fragment, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  BarChart3,
  Building2,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  CircleQuestionMark,
  Clock,
  Copy,
  Cpu,
  Download,
  Eye,
  EyeOff,
  FileText,
  FolderInput,
  FolderOpen,
  Globe,
  GripVertical,
  ImagePlus,
  KeyRound,
  LayoutDashboard,
  Loader2,
  MessageSquare,
  Package,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  Settings,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  Type,
  Upload,
  UserPlus,
  Users as UsersIcon,
  WandSparkles,
  Container,
} from 'lucide-react'
import { SERVER_BRAND_NAME, api, friendlyApiError, useStore } from '../store'
import {
  TEXT_REDACTION_ENABLED_EVENT,
  TEXT_REDACTION_ENABLED_STORAGE_KEY,
  TEXT_REDACTION_RULES_EVENT,
  TEXT_REDACTION_STORAGE_KEY,
  createTextRedactionRuleId,
  exportTextRedactionRulesCsv,
  exportTextRedactionRulesJson,
  mergeTextRedactionRules,
  parseTextRedactionImport,
  pushTextRedactionRulesToBackend,
  readTextRedactionEnabled,
  readTextRedactionRules,
  syncTextRedactionGlobalOnStartup,
  writeTextRedactionEnabled,
  writeTextRedactionRules,
  type TextRedactionRule,
} from '../services/text-redaction'
import {
  CUSTOM_LOGO_MAX_FILE_BYTES,
  importCustomLogoFile,
  useBrandNameOverride,
  useCustomLogo,
  writeBrandNameOverride,
  writeCustomLogo,
} from '../services/brand-overrides'
import { pollRecursive } from '../services/polling'
import { startSceneTour } from '../services/tour'
import { InlineWebTerminal } from './web-terminal-modal'
import { PrimaryActionButton } from './primary-action-button'
import { ToggleSwitch } from './toggle-switch'
import { ToastCard } from './toast-card'
const SkillMarketModal = lazy(() => import('./skill-market-panel').then(module => ({ default: module.SkillMarketModal })))
import { closeMobileSheet } from '../services/mobile-sheet'
import { MARKET_TONE_STYLE, skillMarketBadge, uninstallSkillMarketSuite, groupSkillsBySuite, suiteMemberFolder } from '../services/skill-market'
import { SkillSuiteDeleteDialog } from './skills'

type AdminTmuxContext = {
  session_id: string
  session_name: string
  session_status: string
  db_agent_status: string
  model: string
  use_proxy: number | boolean
  scope_type: 'issue' | 'research'
  user: { id: string; username?: string; display_name: string } | null
  project: { id: string; name: string; bind_path?: string | null } | null
  subject: { type: 'issue' | 'research'; id: string | null; title: string; role?: string | null } | null
  issue_id?: string | null
  research_id?: string | null
  research_role?: string | null
  agent_session_id?: string | null
  created_at: string
  last_active: string
}

type AdminTmuxWindow = {
  backend_key: 'codex' | 'claude_code' | 'deepseek_harness'
  backend_name: string
  backend_label: string
  session_id: string
  tmux_window_name: string
  tmux_window_index: number | null
  pid: number | null
  pane_dead: boolean
  pane_current_command: string | null
  last_activity_ms: number | null
  last_activity_at: string | null
  agent_session_id: string | null
  state: 'busy' | 'idle' | 'terminated' | 'closed'
  flag_state: 'success' | 'failed' | 'running'
  running_flag_exists: boolean
  failed_flag_exists: boolean
  failed_reason: string | null
  tmux_open: boolean
  tui_agent_pid_exists: boolean
  tui_agent_alive: boolean
  alive: boolean
  working: boolean
  failed: boolean
  job_accomplished: boolean | null
  closable: boolean
  runtime_known: boolean
  cwd: string | null
  flag_root: string | null
  jsonl_path: string | null
  question_count_5h: number
  context: AdminTmuxContext | null
}

type AdminTmuxBackend = {
  key: 'codex' | 'claude_code' | 'deepseek_harness'
  backend_name: string
  label: string
  available: boolean
  error: string | null
  windows: AdminTmuxWindow[]
  window_count: number
  active_window_count: number
  working_count: number
  closed_count: number
}

type AdminTmuxPayload = {
  window_hours: number
  since: string
  question_count: number
  questions_by_backend: { codex: number; claude_code: number; deepseek_harness: number }
  questions_2min: number
  questions_by_backend_2min: { codex: number; claude_code: number; deepseek_harness: number }
  window_count: number
  active_tmux_window_count: number
  active_windows_by_backend: { codex: number; claude_code: number; deepseek_harness: number }
  working_window_count: number
  closed_window_count: number
  backends: {
    codex: AdminTmuxBackend
    claude_code: AdminTmuxBackend
    deepseek_harness: AdminTmuxBackend
  }
}

function formatAbsolute(value?: string | null) {
  if (!value) return '-'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return '-'
  const yyyy = d.getFullYear()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`
}

function formatRelative(value?: string | null) {
  if (!value) return '-'
  const t = new Date(value).getTime()
  if (!Number.isFinite(t)) return '-'
  const diff = Math.max(0, Date.now() - t)
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${Math.floor(diff / 86_400_000)} 天前`
}

function compactId(value?: string | null) {
  if (!value) return '-'
  if (value.length <= 18) return value
  return `${value.slice(0, 8)}...${value.slice(-6)}`
}

function StatusPill({ win }: { win: AdminTmuxWindow }) {
  const processMap = {
    busy: {
      label: '执行中',
      english: 'Busy',
      hint: 'tmux open + tui agent pid exists + isAlive + isWorking',
    },
    idle: {
      label: '空闲中',
      english: 'Idle',
      hint: 'tmux open + tui agent pid exists + isAlive + not isWorking',
    },
    terminated: {
      label: '进程终止',
      english: 'Terminated',
      hint: 'tmux open + tui agent pid exists + not isAlive',
    },
    closed: {
      label: '已关闭',
      english: 'Closed',
      hint: 'tmux not open',
    },
  }[win.state]
  const flagMap = {
    success: {
      label: '成功',
      hint: 'running.flag 不存在 + failed.flag 不存在',
      cls: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/25',
    },
    failed: {
      label: '失败',
      hint: 'failed.flag 存在',
      cls: 'bg-red-500/10 text-red-400 border-red-500/25',
    },
    running: {
      label: '运行',
      hint: 'running.flag 存在',
      cls: 'bg-amber-500/10 text-amber-400 border-amber-500/25',
    },
  }[win.flag_state || 'success']
  const label = `${flagMap.label}-${processMap.label}`
  const hint = `${flagMap.hint}; ${processMap.hint}`
  return (
    <span
      title={hint}
      aria-label={`${label}: ${hint}`}
      className={`inline-flex h-6 items-center gap-1.5 rounded-md border px-2 text-[length:var(--fs-sm)] font-medium ${flagMap.cls}`}
    >
      {win.state === 'busy' && <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />}
      {label}
      <span className="text-[length:var(--fs-xs)] opacity-70">({processMap.english})</span>
    </span>
  )
}

function StatTile({ icon, label, value, sub }: { icon: ReactNode; label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-primary)] px-4 py-3">
      <div className="mb-2 flex items-center gap-2 text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-secondary)' }}>
        {icon}
        <span>{label}</span>
      </div>
      <div className="text-[length:var(--fs-2xl)] font-semibold leading-none" style={{ color: 'var(--text-primary)' }}>{value}</div>
      {sub && <div className="mt-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{sub}</div>}
    </div>
  )
}

function EmptyRows({ label }: { label: string }) {
  return (
    <div className="flex h-28 items-center justify-center text-[length:var(--fs-lg)]" style={{ color: 'var(--text-muted)' }}>
      {label}
    </div>
  )
}

type AdminUserStats = {
  session_count?: number
  task_count?: number
  active_count?: number
  completed_count?: number
  archived_count?: number
  total_messages?: number
  prompt_length_total?: number
  prompt_length_count?: number
  prompt_length_avg?: number
  last_active?: string | null
}

type AdminUserRow = {
  /** uuid */
  id: string
  /** 登录名, 列表里显示的就是它 */
  username: string
  display_name: string
  role: 'admin' | 'user' | string
  work_dir?: string
  created_at?: string
  deleted_at?: string | null
  stats?: AdminUserStats
}

type EmployeeFormState = {
  id: string
  display_name: string
  password: string
  role: 'user' | 'admin'
  work_dir: string
}

function toCount(value: unknown) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function formatPromptLength(value: unknown) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return '0'
  return n.toLocaleString('zh-CN', { maximumFractionDigits: 1 })
}

function parseBulkEmployees(text: string) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const commaMode = line.includes(',')
      const parts = commaMode
        ? line.split(',').map((p) => p.trim())
        : line.split(/\s+/).map((p) => p.trim())
      const [id = '', password = '', ...rest] = parts
      const tail = rest.filter(Boolean)
      let role: 'user' | 'admin' = 'user'
      if (tail[0] === 'admin' || tail[0] === 'user') role = tail.shift() as 'user' | 'admin'
      else if (tail[tail.length - 1] === 'admin' || tail[tail.length - 1] === 'user') role = tail.pop() as 'user' | 'admin'
      const workDir = tail.length && tail[tail.length - 1].startsWith('/') ? tail.pop() || '' : ''
      return {
        id,
        password,
        role,
        display_name: tail.join(commaMode ? ',' : ' '),
        work_dir: workDir,
      }
    })
}

// 单个添加向导的三步: 每步只问一类信息, 配一句说明
// The single-add wizard: three steps, each asking about exactly one thing
const ADMIN_USER_WIZARD_STEPS = [
  { key: 'identity', label: '基本资料', lead: '员工 ID 既是登录名，也决定默认工作目录。' },
  { key: 'secret', label: '登录密码', lead: '给员工一个初始密码，员工首次登录后应自行修改。' },
  { key: 'access', label: '角色与目录', lead: '角色决定权限范围，工作目录决定文件落在哪里。' },
] as const

// 下面四个校验镜像后端 normalizeEmployee* 的规则, 让错误就地出现而不必等接口回错
// These validators mirror the backend normalizeEmployee* rules so mistakes surface in place
function validateEmployeeId(value: string): string {
  const id = value.trim()
  if (!id) return '请填写员工 ID'
  if (id.length > 64) return '员工 ID 最多 64 个字符'
  if (id === '.' || id === '..') return '员工 ID 不能是 . 或 ..'
  if (!/^[A-Za-z0-9._@-]+$/.test(id)) return '员工 ID 只能包含字母、数字、点、下划线、横线和 @'
  return ''
}

function validateEmployeeDisplayName(value: string): string {
  return value.trim().length > 80 ? '显示名称最多 80 个字符' : ''
}

function validateEmployeePassword(value: string): string {
  if (!value) return '请填写初始密码'
  return value.length < 6 ? '密码至少 6 位' : ''
}

function validateEmployeeWorkDir(value: string): string {
  const dir = value.trim()
  if (!dir) return ''
  if (dir.length > 500) return '工作目录最多 500 个字符'
  if (!dir.startsWith('/')) return '工作目录必须是绝对路径（以 / 开头）'
  return ''
}

/*
 * 管理端操作失败的即时提示. 面板顶部那行内联横幅在向导滚到第 3 步、或列表很长时
 * 已经在视口外 —— 失败那一刻看不到, 就成了"点了没反应". 这里统一顶一条右上角 toast,
 * 文案用后端原文 (换行完整显示, 不截断), 8 秒自动收起, 也可以手动关.
 * A transient top-right toast for failed admin actions: the inline banner at the top of
 * the panel is usually scrolled out of view, so a rejected save looked like a no-op.
 */
function useErrorToast() {
  const [toast, setToast] = useState<{ title: string; detail?: string } | null>(null)
  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(null), 8000)
    return () => clearTimeout(timer)
  }, [toast])
  return {
    showError: (title: string, detail?: string) => setToast({ title, detail }),
    errorToast: toast ? (
      <ToastCard
        tone="error"
        wrap
        icon={<AlertTriangle className="h-4 w-4" />}
        title={toast.title}
        subtitle={toast.detail}
        onClose={() => setToast(null)}
      />
    ) : null,
  }
}

// ── 容器管理 (docker 用户隔离模式专属) ─────────────────────────────────────
// 列出全部用户沙箱容器, 管理员可手动 重启 / 关闭; 附宿主侧 attach 命令,
// 让管理员能直接进容器内 tmux 查看 agent (对应后端 /api/admin/sandboxes).
function AdminSandboxesPanel() {
  const [data, setData] = useState<{ method?: string; image?: string; idleDestroyMs?: number; sandboxes?: Array<Record<string, any>>; selfCheck?: { ok: boolean; ranAt: number; steps: Array<{ name: string; ok: boolean; detail: string }> } | null } | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  // 倒计时用本地时钟每秒跳 (数据本身 30s 拉一次; lastActiveAt 是锚点, 无需高频请求)
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const load = useCallback(async (refresh = false) => {
    try {
      setError('')
      setData(await api(`/api/admin/sandboxes${refresh ? '?refresh=1' : ''}`))
    } catch (e) {
      setError(friendlyApiError(e))
    }
  }, [])
  useEffect(() => {
    void load()
    const t = setInterval(() => void load(), 30_000)
    return () => clearInterval(t)
  }, [load])
  const act = async (userId: string, op: 'rebuild' | 'stop') => {
    const tip = op === 'stop'
      ? `确定关闭 ${userId} 的沙箱容器？其中运行中的任务会一并终止。`
      : `确定重启 ${userId} 的沙箱容器？（杀旧起新，运行中的任务会终止）`
    if (!window.confirm(tip)) return
    setBusy(`${userId}:${op}`)
    setNotice('')
    try {
      await api(`/api/admin/sandboxes/${encodeURIComponent(userId)}/${op}`, { method: 'POST' })
      setNotice(op === 'stop' ? `已关闭 ${userId} 的沙箱容器` : `已重启 ${userId} 的沙箱容器`)
      void load()
    } catch (e) {
      setError(friendlyApiError(e))
    } finally {
      setBusy(null)
    }
  }
  const copy = (text: string) => { void navigator.clipboard?.writeText(text).catch(() => {}) }
  const rows = data?.sandboxes || []
  const idleMs = Number(data?.idleDestroyMs) || 3 * 60 * 60 * 1000
  // 距上次活跃的相对时间
  const relActive = (ts: number) => {
    const d = Math.max(0, now - ts)
    if (d < 60_000) return `${Math.floor(d / 1000)} 秒前`
    if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`
    if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} 小时 ${Math.floor((d % 3_600_000) / 60_000)} 分前`
    return `${Math.floor(d / 86_400_000)} 天前`
  }
  const fmtCountdown = (ms: number) => {
    const s = Math.max(0, Math.floor(ms / 1000))
    return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
  }
  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-secondary)]">
        <span>隔离方式: <span className="text-[var(--text-primary)]">{data?.method || '…'}</span></span>
        <span>镜像: <span className="text-[var(--text-primary)]">{data?.image || '—'}</span></span>
        <span>共 {rows.length} 个容器</span>
        <span>空闲 {Math.round(idleMs / 3_600_000)} 小时无鉴权请求即销毁</span>
        <button type="button" onClick={() => void load()} className="rounded border border-[var(--border-color)] px-2 py-0.5 hover:bg-[var(--bg-hover)]">刷新</button>
      </div>
      {data?.selfCheck && (
        <div className="rounded-lg border border-[var(--border-color)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-[var(--text-primary)]">
              隔离自检 {data.selfCheck.ok ? '✅ 通过' : '❌ 未通过'}
              <span className="ml-2 font-normal text-[var(--text-secondary)]">
                {new Date(data.selfCheck.ranAt).toLocaleString()}
              </span>
            </span>
            <button type="button" disabled={!!busy} onClick={() => void load(true)}
              className="rounded border border-[var(--border-color)] px-2 py-0.5 text-xs hover:bg-[var(--bg-hover)] disabled:opacity-50">重新自检</button>
          </div>
          <div className="mt-2 grid gap-1">
            {data.selfCheck.steps.map((st) => (
              <div key={st.name} className="flex items-center gap-2 text-xs">
                <span className={st.ok ? 'text-emerald-400' : 'text-red-400'}>{st.ok ? '✓' : '✗'}</span>
                <span className="text-[var(--text-primary)]">{st.name}</span>
                <span className="truncate text-[var(--text-secondary)]">{st.detail}</span>
              </div>
            ))}
          </div>
          {!data.selfCheck.ok && (
            <div className="mt-2 text-xs text-red-400">自检未通过期间，普通用户的登录 / 建号 / Agent 将被拒绝（fail-closed）</div>
          )}
        </div>
      )}
      {notice && <div className="rounded border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs">{notice}</div>}
      {error && <div className="rounded border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-xs">{error}</div>}
      {rows.length === 0 && (
        <div className="rounded border border-[var(--border-color)] px-3 py-6 text-center text-xs text-[var(--text-secondary)]">
          当前没有运行中的沙箱容器（普通用户发起第一个任务时会自动创建）
        </div>
      )}
      {rows.map((sb) => (
        <div key={String(sb.user)} className="rounded-lg border border-[var(--border-color)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-[var(--text-primary)]">{String(sb.user)}</span>
              <span className={`rounded px-1.5 py-0.5 text-[length:var(--fs-xs)] ${sb.alive ? 'bg-emerald-500/15 text-emerald-400' : 'bg-red-500/15 text-red-400'}`}>{sb.alive ? '运行中' : '已停止'}</span>
              <span className="text-xs text-[var(--text-secondary)]">{String(sb.containerName)} · {String(sb.ip || '无IP')}</span>
            </div>
            <div className="flex items-center gap-2">
              <button type="button" disabled={!!busy} onClick={() => void act(String(sb.user), 'rebuild')}
                className="rounded border border-[var(--border-color)] px-2.5 py-1 text-xs hover:bg-[var(--bg-hover)] disabled:opacity-50">
                {busy === `${sb.user}:rebuild` ? '重启中…' : '重启'}
              </button>
              <button type="button" disabled={!!busy} onClick={() => void act(String(sb.user), 'stop')}
                className="rounded border border-red-500/40 px-2.5 py-1 text-xs text-red-400 hover:bg-red-500/10 disabled:opacity-50">
                {busy === `${sb.user}:stop` ? '关闭中…' : '关闭'}
              </button>
            </div>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--text-secondary)]">
            <span>
              上次活跃: {sb.lastActiveAt
                ? <span title={new Date(Number(sb.lastActiveAt)).toLocaleString()}>{relActive(Number(sb.lastActiveAt))} ({new Date(Number(sb.lastActiveAt)).toLocaleTimeString()})</span>
                : '—'}
            </span>
            {sb.alive && sb.lastActiveAt && (() => {
              const remain = Number(sb.lastActiveAt) + idleMs - now
              const color = remain <= 0 ? 'text-red-400' : remain <= 5 * 60_000 ? 'text-red-400' : remain <= 30 * 60_000 ? 'text-amber-400' : 'text-[var(--text-primary)]'
              return (
                <span className={color}>
                  {remain > 0
                    ? <>销毁倒计时 <span className="font-mono tabular-nums">{fmtCountdown(remain)}</span></>
                    : <>已到空闲时限，等待回收（60s 扫描）</>}
                </span>
              )
            })()}
            <span>code-server: {String(sb.services?.codeServer?.length ?? 0)}</span>
            <span>创建: {sb.createdAt ? new Date(Number(sb.createdAt)).toLocaleString() : '—'}</span>
          </div>
          <div className="mt-2 flex items-center gap-2 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
            <code className="truncate rounded bg-[var(--bg-hover)] px-1.5 py-0.5">docker exec -it {String(sb.containerName)} tmux -L mobius-agent attach -t imac_claude_code_agent_hub</code>
            <button type="button" onClick={() => copy(`docker exec -it ${String(sb.containerName)} tmux -L mobius-agent attach -t imac_claude_code_agent_hub`)}
              className="shrink-0 rounded border border-[var(--border-color)] px-1.5 py-0.5 hover:bg-[var(--bg-hover)]">复制 attach 命令</button>
          </div>
        </div>
      ))}
    </div>
  )
}

function AdminUsersPanel() {
  const { showError, errorToast } = useErrorToast()
  const [users, setUsers] = useState<AdminUserRow[]>([])
  const [cloudAccess, setCloudAccess] = useState<{ enabled: boolean; pending: { subject: string; phone_suffix: string | null }[] }>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [form, setForm] = useState<EmployeeFormState>({ id: '', display_name: '', password: '', role: 'user', work_dir: '' })
  const [bulkText, setBulkText] = useState('')
  const [wizardStep, setWizardStep] = useState(0)
  const [wizardError, setWizardError] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [bulkSubmitting, setBulkSubmitting] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [editingUser, setEditingUser] = useState<AdminUserRow | null>(null)
  const [editForm, setEditForm] = useState<{ display_name: string; role: 'user' | 'admin'; work_dir: string; password: string }>({ display_name: '', role: 'user', work_dir: '', password: '' })
  const [savingEdit, setSavingEdit] = useState(false)
  // 新建向导里"默认工作目录"由后端算, 不在前端拼路径 —— 见 AdminUsersPanel 的占位符
  const [defaultWorkDir, setDefaultWorkDir] = useState('')

  const refresh = async (quiet = false, signal?: AbortSignal) => {
    if (!quiet) setLoading(true)
    try {
      const [userData, access] = await Promise.all([
        api('/api/admin/users', { signal }),
        api('/api/admin/cloud-user-access', { signal }),
      ])
      setCloudAccess(access)
      setUsers(Array.isArray(userData) ? userData : [])
      setError('')
    } catch (e: any) {
      if (e?.name === 'AbortError') return // 轮询超时/卸载放弃, 不算错误
      setError(friendlyApiError(e, '加载运行监控失败'))
    } finally {
      if (!quiet) setLoading(false)
    }
  }

  useEffect(() => {
    refresh()
    // 自递归轮询: 上一次返回(或超时放弃)后才排下一次, 10s 超时主动 abort, 卡顿时不堆积.
    const stop = pollRecursive((signal) => refresh(true, signal), 10_000, 10_000, { startImmediately: false })
    return () => stop()
  }, [])

  // 向导第 2 步的"默认工作目录"按输入的 ID 向后端要, 输入防抖 300ms 避免每个字符一次请求.
  useEffect(() => {
    if (wizardStep !== 2) return
    const id = form.id.trim()
    if (!id) { setDefaultWorkDir(''); return }
    const timer = setTimeout(() => {
      api(`/api/admin/users/default-work-dir?id=${encodeURIComponent(id)}`)
        .then((data: any) => setDefaultWorkDir(String(data?.work_dir || '')))
        .catch(() => setDefaultWorkDir(''))
    }, 300)
    return () => clearTimeout(timer)
  }, [wizardStep, form.id])

  const activeUsers = useMemo(() => users.filter((u) => !u.deleted_at), [users])

  const chartRows = useMemo(() => activeUsers
    .map((u) => {
      const stats = u.stats || {}
      const sessionCount = toCount(stats.session_count ?? stats.task_count)
      return {
        id: u.id,
        name: u.display_name || u.username,
        role: u.role,
        sessionCount,
        activeCount: toCount(stats.active_count),
        completedCount: toCount(stats.completed_count),
        archivedCount: toCount(stats.archived_count),
        totalMessages: toCount(stats.total_messages),
        promptLengthTotal: toCount(stats.prompt_length_total),
        promptLengthCount: toCount(stats.prompt_length_count),
        promptLengthAvg: toCount(stats.prompt_length_avg),
        lastActive: stats.last_active || null,
      }
    })
    .sort((a, b) => {
      if (b.sessionCount !== a.sessionCount) return b.sessionCount - a.sessionCount
      return a.name.localeCompare(b.name)
    }), [activeUsers])

  const maxCount = Math.max(1, ...chartRows.map((row) => row.sessionCount))
  const totalSessions = chartRows.reduce((sum, row) => sum + row.sessionCount, 0)
  const activeSessions = chartRows.reduce((sum, row) => sum + row.activeCount, 0)
  const promptLengthTotal = chartRows.reduce((sum, row) => sum + row.promptLengthTotal, 0)
  const promptLengthCount = chartRows.reduce((sum, row) => sum + row.promptLengthCount, 0)
  const averagePromptLength = promptLengthCount > 0 ? promptLengthTotal / promptLengthCount : 0
  const hasRows = chartRows.length > 0
  const totalEmployees = activeUsers.length
  const adminCount = activeUsers.filter((u) => u.role === 'admin').length

  const fieldStyle = {
    background: 'var(--input-bg)',
    borderColor: 'var(--input-border)',
    color: 'var(--text-primary)',
  }

  const fieldClass = 'h-9 w-full min-w-0 rounded-md border px-2.5 text-[length:var(--fs-md)] outline-none transition-colors focus:border-blue-500/50'
  const labelClass = 'mb-1 block text-[length:var(--fs-sm)]'
  // "清空" 仅在表单有内容时可点, 避免空表单下的无效操作
  // The clear button is only enabled when the form actually holds something
  const formDirty = Boolean(form.id || form.display_name || form.password || form.work_dir) || form.role !== 'user'

  const resetForm = () => setForm({ id: '', display_name: '', password: '', role: 'user', work_dir: '' })

  // 当前步的校验结果; wizardError 只在点了"下一步/创建"后才亮出来, 不打断首次填写
  // Current step's validation result; the error only shows after a next/create click
  const stepError = [
    validateEmployeeId(form.id) || validateEmployeeDisplayName(form.display_name),
    validateEmployeePassword(form.password),
    validateEmployeeWorkDir(form.work_dir),
  ][wizardStep]

  const resetWizard = () => { setWizardStep(0); setWizardError(''); setShowPassword(false) }

  const gotoTab = (index: number) => {
    // 只允许往回跳到已完成的步骤; 前进必须走"下一步"以便逐字段校验
    // Only completed steps are clickable; moving forward must pass validation
    if (index > wizardStep) return
    setWizardStep(index)
    setWizardError('')
  }

  const wizardNext = () => {
    if (stepError) { setWizardError(stepError); return }
    setWizardError('')
    if (wizardStep < ADMIN_USER_WIZARD_STEPS.length - 1) setWizardStep(wizardStep + 1)
    else void submitCreate()
  }

  // 批量框里能识别的行数 (跳过空行与 # 注释行), 提交前就告诉管理员会创建多少条
  // Rows the bulk box can actually parse, so the admin knows the batch size before submitting
  const bulkRowCount = useMemo(() => parseBulkEmployees(bulkText).length, [bulkText])

  const submitCreate = async () => {
    setError('')
    setNotice('')
    setSubmitting(true)
    try {
      const data = await api('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify(form),
      })
      resetForm()
      resetWizard()
      await refresh(true)
      const warning = data?.user?.warning ? ` · ${data.user.warning}` : ''
      setNotice(`${data?.user?.status === 'restored' ? '已恢复' : '已添加'}员工 ${data?.user?.id || form.id}${warning}`)
    } catch (e: any) {
      const message = friendlyApiError(e, '创建用户失败')
      setError(message)
      showError(message)
    } finally {
      setSubmitting(false)
    }
  }

  const submitBulk = async () => {
    setError('')
    setNotice('')
    const employees = parseBulkEmployees(bulkText)
    if (!employees.length) {
      setError('请先输入批量员工列表')
      showError('请先输入批量员工列表')
      return
    }
    setBulkSubmitting(true)
    try {
      const data = await api('/api/admin/users/bulk', {
        method: 'POST',
        body: JSON.stringify({ employees }),
      })
      await refresh(true)
      if (!data?.failed?.length) setBulkText('')
      const warning = [...(data?.created || []), ...(data?.restored || [])].find((u: any) => u.warning)?.warning
      const summary = `批量完成: 新增 ${data?.counts?.created || 0}, 恢复 ${data?.counts?.restored || 0}, 失败 ${data?.counts?.failed || 0}`
      setNotice(warning ? `${summary} · ${warning}` : summary)
      if (data?.failed?.length) {
        const first = data.failed.slice(0, 3).map((f: any) => `第 ${Number(f.index) + 1} 行: ${f.error}`).join('; ')
        setError(first)
        showError(`批量创建有 ${data.failed.length} 条未成功`, first)
      }
    } catch (e: any) {
      const message = friendlyApiError(e, '批量创建用户失败')
      setError(message)
      showError(message)
    } finally {
      setBulkSubmitting(false)
    }
  }

  const deleteEmployee = async (row: AdminUserRow) => {
    const ok = window.confirm(`删除员工账号 ${row.display_name || row.username} (${row.username})？删除后该账号不能登录，历史数据仍保留。`)
    if (!ok) return
    setError('')
    setNotice('')
    setDeletingId(row.id)
    try {
      await api(`/api/admin/users/${encodeURIComponent(row.id)}`, { method: 'DELETE' })
      await refresh(true)
      setNotice(`已删除员工 ${row.id}`)
    } catch (e: any) {
      const message = friendlyApiError(e, '删除用户失败')
      setError(message)
      showError(message)
    } finally {
      setDeletingId(null)
    }
  }

  const openEdit = (u: AdminUserRow) => {
    setError(''); setNotice('')
    setEditForm({
      display_name: u.display_name || '',
      role: u.role === 'admin' ? 'admin' : 'user',
      work_dir: u.work_dir || '',
      password: '',
    })
    setEditingUser(u)
  }

  const submitEdit = async () => {
    if (!editingUser) return
    setError(''); setNotice('')
    setSavingEdit(true)
    try {
      const body: Record<string, unknown> = {
        display_name: editForm.display_name.trim(),
        role: editForm.role,
        work_dir: editForm.work_dir.trim(),
      }
      if (editForm.password) body.password = editForm.password
      await api(`/api/admin/users/${encodeURIComponent(editingUser.id)}`, { method: 'PATCH', body: JSON.stringify(body) })
      const label = editingUser.display_name || editingUser.username
      setEditingUser(null)
      await refresh(true)
      setNotice(`已更新员工 ${label}`)
    } catch (e: any) {
      const message = friendlyApiError(e, '更新用户失败')
      setError(message)
      showError(message)
    } finally {
      setSavingEdit(false)
    }
  }

  return (
    <div className="space-y-4">
      {errorToast}
      <section className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-card)] p-4" data-tour="admin-section-users">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="flex items-center gap-1.5 text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>
              <UsersIcon className="h-3.5 w-3.5 text-cyan-400" />
              用户管理
            </h3>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              <span>员工 {totalEmployees}</span>
              <span>管理员 {adminCount}</span>
              <span>会话 {totalSessions}</span>
              <span>活跃 {activeSessions}</span>
              <span>平均提示词 {formatPromptLength(averagePromptLength)} 字</span>
            </div>
          </div>
          <button
            type="button"
            onClick={() => refresh()}
            disabled={loading}
            title="刷新用户"
            className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-color)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {error && (
          <div className="mt-3 flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
            <span className="break-all">{error}</span>
          </div>
        )}

        {notice && (
          <div className="mt-3 flex items-start gap-2 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-[length:var(--fs-md)] text-emerald-400">
            <UserPlus className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
            <span className="break-all">{notice}</span>
          </div>
        )}

        <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-5">
          <StatTile icon={<UsersIcon className="h-4 w-4 text-cyan-400" />} label="启用员工" value={totalEmployees} sub={`管理员 ${adminCount}`} />
          <StatTile icon={<BarChart3 className="h-4 w-4 text-sky-400" />} label="会话" value={totalSessions} sub={`活跃 ${activeSessions}`} />
          <StatTile icon={<FileText className="h-4 w-4 text-amber-400" />} label="平均提示词" value={formatPromptLength(averagePromptLength)} sub="任务单 + 执行会话字数" />
          <StatTile icon={<MessageSquare className="h-4 w-4 text-violet-400" />} label="消息" value={chartRows.reduce((sum, row) => sum + row.totalMessages, 0)} sub="全部员工累计" />
        </div>

        {!hasRows ? (
          <div className="mt-4 flex h-24 items-center justify-center text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
            {loading ? '加载中...' : '暂无用户'}
          </div>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <div className="min-w-[680px] space-y-2">
              {chartRows.map((row) => {
                const width = row.sessionCount > 0
                  ? `${Math.min(100, Math.max(2, (row.sessionCount / maxCount) * 100))}%`
                  : '0%'
                const accent = row.role === 'admin' ? 'var(--text-warning)' : 'var(--accent-primary)'
                return (
                  <div key={row.id} className="grid grid-cols-[minmax(150px,220px)_1fr_88px] items-center gap-3">
                    <div className="min-w-0">
                      <div className="truncate text-[length:var(--fs-md)] font-medium" title={`${row.name} (${row.id})`} style={{ color: 'var(--text-primary)' }}>
                        {row.name}
                      </div>
                      <div className="truncate text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
                        {row.id} · {row.role === 'admin' ? '管理员' : '普通用户'}
                      </div>
                    </div>
                    <div
                      className="relative h-9 overflow-hidden rounded-md border"
                      title={`总计 ${row.sessionCount} · 活跃 ${row.activeCount} · 完成 ${row.completedCount} · 归档 ${row.archivedCount} · 平均提示词 ${formatPromptLength(row.promptLengthAvg)} 字`}
                      style={{ background: 'var(--input-bg)', borderColor: 'var(--input-border)' }}
                    >
                      <div
                        className="absolute inset-y-0 left-0 rounded-md"
                        style={{
                          width,
                          background: `linear-gradient(90deg, ${accent}, rgba(16,185,129,0.72))`,
                          opacity: row.sessionCount > 0 ? 0.9 : 0,
                        }}
                      />
                      <div className="relative z-10 flex h-full items-center justify-between gap-2 px-2.5 text-[length:var(--fs-sm)]">
                        <span className="truncate" style={{ color: row.sessionCount > 0 ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                          活跃 {row.activeCount} · 完成 {row.completedCount} · 归档 {row.archivedCount}
                        </span>
                        <span className="flex-shrink-0 tabular-nums" style={{ color: row.sessionCount > 0 ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                          消息 {row.totalMessages}
                        </span>
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="tabular-nums text-[length:var(--fs-2xl)] font-semibold leading-none" style={{ color: 'var(--text-primary)' }}>
                        {row.sessionCount}
                      </div>
                      <div className="mt-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
                        {formatRelative(row.lastActive)}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </section>

      <section className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-card)] p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-1.5 text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>
              <UserPlus className="h-3.5 w-3.5 text-emerald-400" />
              员工账号
            </h3>
            <p className="mt-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              删除账号会立即禁止登录；历史项目、Session 与消息保留。
            </p>
          </div>
        </div>

        {cloudAccess?.enabled && (
          <div className="mb-4 rounded-lg border border-[var(--border-color)] p-3">
            <h4 className="font-semibold">云账号待放行</h4>
            {cloudAccess.pending.length === 0 && <p>没有待处理请求</p>}
            {cloudAccess.pending.map(row => (
              <div key={row.subject} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span>{row.phone_suffix ? `手机尾号 ${row.phone_suffix} · ` : ''}{row.subject}</span>
                <button type="button" className="rounded border px-2 py-1" onClick={async () => {
                  try {
                    await api(`/api/admin/cloud-user-access/${encodeURIComponent(row.subject)}/approve`, { method: 'POST' })
                    await refresh(true)
                  } catch (error) { showError(friendlyApiError(error, '放行失败')) }
                }}>放行</button>
              </div>
            ))}
          </div>
        )}
        <div className="grid items-stretch gap-3 xl:grid-cols-2">
          {/* 输入区落在卡片面上 (bg-tertiary), 字段用 input-bg 浮在其上, 双层背景都有对比 */}
          {/* The forms sit on a card surface (bg-tertiary) so the input-bg fields stand out */}
          <div className="flex flex-col rounded-lg border p-3" data-tour="admin-users-create" style={{ background: 'var(--bg-tertiary)', borderColor: 'var(--border-color)' }}>
            <div className="mb-3 flex items-center gap-2">
              <span className="inline-flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md border border-emerald-500/25 bg-emerald-500/10 text-emerald-400">
                <UserPlus className="h-3.5 w-3.5" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>单个添加</div>
                <div className="text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>跟着向导走，一次创建一个账号</div>
              </div>
              <span className="flex-shrink-0 tabular-nums text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
                第 {wizardStep + 1} 步 / 共 {ADMIN_USER_WIZARD_STEPS.length} 步
              </span>
            </div>

            {/* 步骤条: 已完成的步骤可点回去改, 前进只能走"下一步"以便逐字段校验 */}
            {/* Step rail: finished steps can be reopened, forward movement goes through Next */}
            <div className="mb-3 flex items-center gap-1">
              {ADMIN_USER_WIZARD_STEPS.map((s, index) => {
                const done = index < wizardStep
                const active = index === wizardStep
                return (
                  <Fragment key={s.key}>
                    {index > 0 && <span className="h-px flex-1" style={{ background: done || active ? 'var(--accent-primary)' : 'var(--border-color-strong)' }} />}
                    <button
                      type="button"
                      onClick={() => gotoTab(index)}
                      disabled={index > wizardStep}
                      className="inline-flex flex-shrink-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-[length:var(--fs-sm)] transition-colors disabled:cursor-default"
                      style={{
                        background: active ? 'var(--bg-active)' : 'transparent',
                        color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                      }}
                    >
                      <span
                        className="inline-flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-full border text-[length:var(--fs-xs)]"
                        style={{
                          borderColor: done ? 'rgba(16,185,129,0.5)' : active ? 'var(--accent-primary)' : 'var(--border-color-strong)',
                          background: done ? 'rgba(16,185,129,0.15)' : 'transparent',
                          color: done ? 'var(--text-success)' : undefined,
                        }}
                      >
                        {done ? <Check className="h-2.5 w-2.5" /> : index + 1}
                      </span>
                      {s.label}
                    </button>
                  </Fragment>
                )
              })}
            </div>

            {/* 步骤体固定最小高度, 三步之间切换不跳高 */}
            {/* Fixed min-height keeps the card from jumping between steps */}
            <div className="flex flex-1 flex-col gap-2.5 xl:min-h-[176px]">
              <p className="text-[length:var(--fs-sm)] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                {ADMIN_USER_WIZARD_STEPS[wizardStep].lead}
              </p>

              {wizardStep === 0 && (
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <label className="block min-w-0">
                    <span className={labelClass} style={{ color: 'var(--text-secondary)' }}>员工 ID</span>
                    <input
                      value={form.id}
                      autoFocus
                      onChange={(e) => { setForm((f) => ({ ...f, id: e.target.value })); setError(''); setNotice(''); setWizardError('') }}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !submitting) wizardNext() }}
                      placeholder="如 zhangsan"
                      className={fieldClass}
                      style={fieldStyle}
                    />
                  </label>
                  <label className="block min-w-0">
                    <span className={labelClass} style={{ color: 'var(--text-secondary)' }}>显示名称</span>
                    <input
                      value={form.display_name}
                      onChange={(e) => { setForm((f) => ({ ...f, display_name: e.target.value })); setError(''); setNotice(''); setWizardError('') }}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !submitting) wizardNext() }}
                      placeholder="如 张三，留空则同员工 ID"
                      className={fieldClass}
                      style={fieldStyle}
                    />
                  </label>
                </div>
              )}

              {wizardStep === 1 && (
                <label className="block min-w-0">
                  <span className={labelClass} style={{ color: 'var(--text-secondary)' }}>初始密码</span>
                  <span className="relative block">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      value={form.password}
                      autoFocus
                      onChange={(e) => { setForm((f) => ({ ...f, password: e.target.value })); setError(''); setNotice(''); setWizardError('') }}
                      placeholder="至少 6 位"
                      onKeyDown={(e) => { if (e.key === 'Enter' && !submitting) wizardNext() }}
                      className={`${fieldClass} pr-9`}
                      style={fieldStyle}
                    />
                    {/* 明文/密文切换: 管理员要口头或书面对员工转交密码, 需要能核对 */}
                    {/* Reveal toggle: the admin hands this password to the employee and must read it back */}
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      title={showPassword ? '隐藏密码' : '显示密码'}
                      aria-label={showPassword ? '隐藏密码' : '显示密码'}
                      className="absolute inset-y-0 right-0 inline-flex w-8 items-center justify-center rounded-r-md transition-colors hover:bg-[var(--bg-hover)]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {showPassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    </button>
                  </span>
                  <span className="mt-1 block text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
                    密码由管理员设定并转交给员工；员工登录后可在个人设置里修改。
                  </span>
                </label>
              )}

              {wizardStep === 2 && (
                <>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {([
                      { value: 'user', title: '普通用户', desc: '只能看到自己的项目、会话与数据' },
                      { value: 'admin', title: '管理员', desc: '可进入管理中心，管理员工、模型与全站配置' },
                    ] as const).map((option) => {
                      const active = form.role === option.value
                      return (
                        <button
                          key={option.value}
                          type="button"
                          onClick={() => setForm((f) => ({ ...f, role: option.value }))}
                          className="rounded-md border p-2 text-left transition-colors"
                          style={{
                            borderColor: active ? 'var(--accent-primary)' : 'var(--input-border)',
                            background: active ? 'var(--bg-active)' : 'var(--input-bg)',
                          }}
                        >
                          <span className="flex items-center gap-1.5 text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>
                            {active && <Check className="h-3 w-3 text-sky-400" />}
                            {option.title}
                          </span>
                          <span className="mt-0.5 block text-[length:var(--fs-xs)] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                            {option.desc}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                  <label className="block min-w-0">
                    <span className={labelClass} style={{ color: 'var(--text-secondary)' }}>工作目录（选填）</span>
                    <input
                      value={form.work_dir}
                      onChange={(e) => { setForm((f) => ({ ...f, work_dir: e.target.value })); setError(''); setNotice(''); setWizardError('') }}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !submitting) wizardNext() }}
                      placeholder={defaultWorkDir ? `默认 ${defaultWorkDir}` : '留空则由系统按 ID 分配'}
                      className={`${fieldClass} font-mono`}
                      style={fieldStyle}
                    />
                  </label>
                </>
              )}
            </div>

            {wizardError && (
              <div className="mt-2 flex items-start gap-1.5 text-[length:var(--fs-sm)] text-red-400">
                <AlertTriangle className="mt-0.5 h-3 w-3 flex-shrink-0" />
                <span>{wizardError}</span>
              </div>
            )}

            <div className="mt-3 flex items-center gap-2 border-t border-[var(--border-color)] pt-3">
              <button
                type="button"
                onClick={() => gotoTab(wizardStep - 1)}
                disabled={wizardStep === 0}
                className="inline-flex h-7 items-center rounded-md border px-2.5 text-[length:var(--fs-md)] transition-colors enabled:hover:bg-[var(--bg-hover)] disabled:opacity-40"
                style={{ borderColor: 'var(--border-color-strong)', color: 'var(--text-secondary)' }}
              >
                上一步
              </button>
              <button
                type="button"
                onClick={() => { resetForm(); resetWizard() }}
                disabled={!formDirty || submitting}
                className="inline-flex h-7 items-center rounded-md px-2.5 text-[length:var(--fs-md)] transition-colors enabled:hover:bg-[var(--bg-hover)] enabled:hover:text-[var(--text-primary)] disabled:opacity-40"
                style={{ color: 'var(--text-secondary)' }}
              >
                清空
              </button>
              <span className="flex-1" />
              <PrimaryActionButton
                type="button"
                onClick={wizardNext}
                disabled={submitting}
                icon={submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : wizardStep === ADMIN_USER_WIZARD_STEPS.length - 1 ? <Check className="h-3.5 w-3.5" /> : <ArrowRight className="h-3.5 w-3.5" />}
              >
                {submitting ? '创建中…' : wizardStep === ADMIN_USER_WIZARD_STEPS.length - 1 ? '创建员工' : '下一步'}
              </PrimaryActionButton>
            </div>
          </div>

          <div className="flex flex-col rounded-lg border p-3" data-tour="admin-users-bulk" style={{ background: 'var(--bg-tertiary)', borderColor: 'var(--border-color)' }}>
            <div className="mb-3 flex items-center gap-2">
              <span className="inline-flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md border border-sky-500/25 bg-sky-500/10 text-sky-400">
                <Upload className="h-3.5 w-3.5" />
              </span>
              <div className="min-w-0">
                <div className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>批量导入</div>
                <div className="text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>每行一个员工，一次性创建多个账号</div>
              </div>
            </div>
            <textarea
              value={bulkText}
              onChange={(e) => { setBulkText(e.target.value); setError(''); setNotice('') }}
              placeholder={'ID,密码,角色,显示名称,工作目录(选填)\nzhangsan,pass123,user,张三,'}
              className="min-h-32 w-full flex-1 resize-y rounded-md border px-2.5 py-2 font-mono text-[length:var(--fs-md)] leading-relaxed outline-none transition-colors focus:border-blue-500/50"
              style={fieldStyle}
            />
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-color)] pt-3">
              <span className="text-[length:var(--fs-xs)] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                列顺序 ID / 密码 / 角色 / 显示名称 / 工作目录，逗号或空白分隔；角色仅支持 admin 或 user。
                {bulkRowCount > 0 && <span className="ml-1.5 text-sky-400">已识别 {bulkRowCount} 行</span>}
              </span>
              <button
                type="button"
                onClick={submitBulk}
                disabled={bulkSubmitting || !bulkText.trim()}
                className="inline-flex h-7 flex-shrink-0 items-center gap-1.5 rounded-md border border-[var(--border-color-strong)] px-3 text-[length:var(--fs-md)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40"
                style={{ color: 'var(--text-primary)' }}
              >
                {bulkSubmitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                批量增加
              </button>
            </div>
          </div>
        </div>

        <div className="mt-4 overflow-x-auto">
          <table className="min-w-[1080px] w-full border-separate border-spacing-y-1 text-left text-[length:var(--fs-md)]">
            <thead style={{ color: 'var(--text-muted)' }}>
              <tr>
                <th className="px-2 py-1 font-medium">员工</th>
                <th className="px-2 py-1 font-medium">角色</th>
                <th className="px-2 py-1 font-medium">会话</th>
                <th className="px-2 py-1 font-medium">平均提示词</th>
                <th className="px-2 py-1 font-medium">工作目录</th>
                <th className="px-2 py-1 font-medium">创建时间</th>
                <th className="px-2 py-1 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {activeUsers.map((u) => {
                const stats = u.stats || {}
                const deleting = deletingId === u.id
                return (
                  <tr key={u.id} className="rounded-md" style={{ background: 'var(--input-bg)' }}>
                    <td className="max-w-[180px] rounded-l-md px-2 py-2">
                      <div className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>{u.display_name || u.username}</div>
                      <div className="truncate text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>{u.username}</div>
                    </td>
                    <td className="px-2 py-2">
                      <span className={`inline-flex rounded-md border px-2 py-0.5 text-[length:var(--fs-sm)] ${u.role === 'admin' ? 'border-amber-500/25 bg-amber-500/10 text-amber-400' : 'border-cyan-500/25 bg-cyan-500/10 text-cyan-400'}`}>
                        {u.role === 'admin' ? '管理员' : '普通用户'}
                      </span>
                    </td>
                    <td className="px-2 py-2 tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                      {toCount(stats.session_count ?? stats.task_count)}
                    </td>
                    <td className="px-2 py-2 tabular-nums" style={{ color: 'var(--text-secondary)' }} title="任务单描述 + 任务单标题 + 执行会话目的 + 执行会话名称">
                      {formatPromptLength(stats.prompt_length_avg)} 字
                    </td>
                    <td className="max-w-[250px] px-2 py-2">
                      <div className="truncate font-mono text-[length:var(--fs-sm)]" title={u.work_dir || ''} style={{ color: 'var(--text-muted)' }}>
                        {u.work_dir || '-'}
                      </div>
                    </td>
                    <td className="px-2 py-2" style={{ color: 'var(--text-secondary)' }}>{formatAbsolute(u.created_at)}</td>
                    <td className="rounded-r-md px-2 py-2 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => openEdit(u)}
                          title="编辑员工"
                          className="inline-flex h-7 items-center gap-1 rounded-md border border-blue-500/20 px-2 text-[length:var(--fs-sm)] text-blue-400 transition-colors hover:bg-blue-500/10"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          编辑
                        </button>
                        <button
                          type="button"
                          onClick={() => deleteEmployee(u)}
                          disabled={deleting}
                          title="删除员工账号"
                          className="inline-flex h-7 items-center gap-1 rounded-md border border-red-500/20 px-2 text-[length:var(--fs-sm)] text-red-400 transition-colors hover:bg-red-500/10 disabled:opacity-50"
                        >
                          {deleting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>
      {editingUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={() => { if (!savingEdit) setEditingUser(null) }} />
          <div className="relative w-[460px] max-w-[calc(100vw-32px)] rounded-2xl p-6 shadow-2xl" style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)' }}>
            <h3 className="mb-4 text-[length:var(--fs-2xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>编辑员工 · {editingUser.display_name || editingUser.username}</h3>
            <div className="space-y-3">
              <div>
                <label className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>显示名称</label>
                <input value={editForm.display_name} onChange={(e) => setEditForm((f) => ({ ...f, display_name: e.target.value }))} className="h-9 w-full rounded-md border px-3 text-[length:var(--fs-md)] outline-none focus:border-blue-500/50" style={fieldStyle} />
              </div>
              <div>
                <label className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>角色</label>
                <select value={editForm.role} onChange={(e) => { const v = e.target.value; setEditForm((f) => ({ ...f, role: v === 'admin' ? 'admin' : 'user' })) }} className="h-9 w-full rounded-md border px-3 text-[length:var(--fs-md)] outline-none focus:border-blue-500/50" style={fieldStyle}>
                  <option value="user">普通用户</option>
                  <option value="admin">管理员</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>工作目录（绝对路径，留空不改）</label>
                <input value={editForm.work_dir} onChange={(e) => setEditForm((f) => ({ ...f, work_dir: e.target.value }))} placeholder={editingUser.work_dir || ''} className="h-9 w-full rounded-md border px-3 font-mono text-[length:var(--fs-sm)] outline-none focus:border-blue-500/50" style={fieldStyle} />
              </div>
              <div>
                <label className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>重置密码（至少 6 位，留空不改）</label>
                <input type="password" value={editForm.password} onChange={(e) => setEditForm((f) => ({ ...f, password: e.target.value }))} placeholder="留空则不修改" className="h-9 w-full rounded-md border px-3 text-[length:var(--fs-md)] outline-none focus:border-blue-500/50" style={fieldStyle} />
              </div>
            </div>
            {error && <div className="mt-3 text-[length:var(--fs-sm)] text-red-400">{error}</div>}
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" onClick={() => setEditingUser(null)} disabled={savingEdit} className="h-9 px-4 rounded-xl text-[length:var(--fs-lg)] border transition-colors" style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}>取消</button>
              <button type="button" onClick={submitEdit} disabled={savingEdit} className="inline-flex h-9 items-center gap-1.5 px-5 rounded-xl text-[length:var(--fs-lg)] btn-primary transition-colors">
                {savingEdit ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} 保存
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function BackendSection({
  backend,
  title,
  accent,
  closingKey,
  showClosedWindows,
  onCloseWindow,
}: {
  backend?: AdminTmuxBackend
  title: string
  accent: string
  closingKey: string | null
  showClosedWindows: boolean
  onCloseWindow: (backendKey: 'codex' | 'claude_code' | 'deepseek_harness', sessionId: string) => void
}) {
  const allWindows = backend?.windows || []
  const windows = showClosedWindows ? allWindows : allWindows.filter((win) => win.state !== 'closed')
  const hiddenClosedCount = showClosedWindows ? 0 : allWindows.length - windows.length
  const isHarness = backend?.backend_name === 'deepseek-harness'
  const instanceLabel = isHarness ? 'Runtime' : 'Tmux Window'
  return (
    <section className="overflow-hidden rounded-lg border border-[var(--border-color)] bg-[var(--bg-secondary)]">
      <div className="flex min-h-12 items-center justify-between border-b border-[var(--border-color)] px-4">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal className="h-4 w-4 flex-shrink-0" style={{ color: accent }} />
          <h3 className="truncate text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>{title}</h3>
          <span className="rounded-md border border-[var(--border-color)] px-2 py-0.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>
            {backend?.backend_name || '-'}
          </span>
        </div>
        <div className="flex items-center gap-3 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
          <span>{backend?.active_window_count ?? 0} 活跃</span>
          <span>{backend?.window_count ?? 0} Open</span>
          <span>{backend?.working_count ?? 0} Busy</span>
          <span>{backend?.closed_count ?? 0} Closed</span>
          {hiddenClosedCount > 0 && <span>{hiddenClosedCount} 已隐藏</span>}
        </div>
      </div>

      {backend?.error && (
        <div className="flex items-start gap-2 border-b border-red-500/20 bg-red-500/5 px-4 py-3 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />
          <span className="break-all">{backend.error}</span>
        </div>
      )}

      {!backend ? (
        <EmptyRows label="加载中" />
      ) : windows.length === 0 ? (
        <EmptyRows label={hiddenClosedCount > 0 ? `已隐藏 ${hiddenClosedCount} 个已关闭实例` : `当前没有${isHarness ? '运行实例' : ' tmux window'}`} />
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-[1040px] w-full border-collapse">
            <thead>
              <tr className="border-b border-[var(--border-color)] bg-[var(--bg-primary)]">
                {['状态', instanceLabel, '会话', '所属', '运行时', '活动', '5小时提问', '操作'].map((h) => (
                  <th key={h} className="px-4 py-2.5 text-left text-[length:var(--fs-md)] font-semibold" style={{ color: 'var(--text-secondary)' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {windows.map((win) => {
                const ctx = win.context
                const subject = ctx?.subject
                const sessionHref =
                  ctx?.user?.id && ctx.project?.id && subject?.id && ctx.session_id
                    ? `/u/${ctx.user.username || ctx.user.id}/p/${ctx.project.id}/${subject.type === 'research' ? 'r' : 'i'}/${subject.id}?session=${ctx.session_id}`
                    : null
                const closeKey = `${win.backend_key}:${win.session_id}`
                const closing = closingKey === closeKey
                return (
                  <tr key={`${win.backend_key}:${win.session_id}`} className="border-b border-[var(--border-color)] last:border-b-0 hover:bg-[var(--bg-hover)]">
                    <td className="px-4 py-3 align-top"><StatusPill win={win} /></td>
                    <td className="px-4 py-3 align-top">
                      <div className="max-w-[170px] truncate text-[length:var(--fs-lg)] font-medium" title={win.tmux_window_name} style={{ color: 'var(--text-primary)' }}>
                        {win.tmux_window_name}
                      </div>
                      <div className="mt-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                        {isHarness ? `PID ${win.pid || '-'}` : `index ${win.tmux_window_index ?? '-'}`}
                      </div>
                    </td>
                    <td className="px-4 py-3 align-top">
                      {ctx ? (
                        <>
                          {sessionHref ? (
                            <Link
                              to={sessionHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="block max-w-[220px] truncate text-[length:var(--fs-lg)] font-medium text-[var(--text-primary)] hover:text-emerald-400 hover:underline"
                              title={ctx.session_name}
                            >
                              {ctx.session_name}
                            </Link>
                          ) : (
                            <div className="max-w-[220px] truncate text-[length:var(--fs-lg)] font-medium" title={ctx.session_name} style={{ color: 'var(--text-primary)' }}>
                              {ctx.session_name}
                            </div>
                          )}
                          <div className="mt-1 flex max-w-[220px] items-center gap-1.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                            {sessionHref ? (
                              <Link
                                to={sessionHref}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="min-w-0 truncate hover:text-emerald-400 hover:underline"
                                title={ctx.session_id}
                              >
                                {compactId(ctx.session_id)}
                              </Link>
                            ) : (
                              <span className="truncate" title={ctx.session_id}>{compactId(ctx.session_id)}</span>
                            )}
                            <span>·</span>
                            <span>{ctx.user?.display_name || '-'}</span>
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="max-w-[220px] truncate text-[length:var(--fs-lg)] font-medium" title={win.session_id} style={{ color: 'var(--text-primary)' }}>
                            {compactId(win.session_id)}
                          </div>
                          <div className="mt-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>无 DB 记录</div>
                        </>
                      )}
                    </td>
                    <td className="px-4 py-3 align-top">
                      <div className="max-w-[230px] truncate text-[length:var(--fs-lg)]" title={ctx?.project?.name || ''}>
                        {sessionHref && ctx?.project?.name ? (
                          <Link
                            to={sessionHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-[var(--text-primary)] hover:text-emerald-400 hover:underline"
                          >
                            {ctx.project.name}
                          </Link>
                        ) : (
                          <span style={{ color: 'var(--text-primary)' }}>{ctx?.project?.name || '-'}</span>
                        )}
                      </div>
                      <div className="mt-1 max-w-[230px] truncate text-[length:var(--fs-sm)]" title={subject?.title || ''} style={{ color: 'var(--text-muted)' }}>
                        {subject ? (
                          <>
                            {subject.type === 'research' ? '研究' : '任务'}:{' '}
                            {sessionHref ? (
                              <Link
                                to={sessionHref}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="hover:text-emerald-400 hover:underline"
                              >
                                {subject.title || subject.id || '-'}
                              </Link>
                            ) : (
                              <span>{subject.title || subject.id || '-'}</span>
                            )}
                          </>
                        ) : '-'}
                      </div>
                      {subject?.role && (
                        <div className="mt-1 text-[length:var(--fs-sm)] text-emerald-400">{subject.role}</div>
                      )}
                    </td>
                    <td className="px-4 py-3 align-top">
                      <div className="text-[length:var(--fs-lg)]" style={{ color: 'var(--text-primary)' }}>
                        {win.tmux_open ? `PID ${win.pid || '-'}` : isHarness ? 'Runtime 已关闭' : 'tmux 已关闭'}
                      </div>
                      {!isHarness && (
                        <div className="mt-1 max-w-[180px] truncate text-[length:var(--fs-sm)]" title={win.pane_current_command || ''} style={{ color: 'var(--text-muted)' }}>
                          cmd {win.pane_current_command || '-'}
                        </div>
                      )}
                      <div className="mt-1 max-w-[180px] truncate text-[length:var(--fs-sm)]" title={win.agent_session_id || ''} style={{ color: 'var(--text-muted)' }}>
                        agent {compactId(win.agent_session_id)}
                      </div>
                      <div className="mt-1 text-[length:var(--fs-sm)]" style={{ color: win.tui_agent_alive ? 'var(--text-success)' : 'var(--text-muted)' }}>
                        {isHarness
                          ? (win.tui_agent_alive ? 'Runtime 进程存活' : win.tmux_open ? 'Runtime 进程未响应' : 'Runtime 未运行')
                          : (win.tui_agent_alive ? 'tui agent isAlive' : win.tmux_open ? 'tui agent not isAlive' : 'tmux not open')}
                      </div>
                    </td>
                    <td className="px-4 py-3 align-top">
                      <div className="text-[length:var(--fs-lg)]" style={{ color: 'var(--text-primary)' }}>{formatRelative(win.last_activity_at)}</div>
                      <div className="mt-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{formatAbsolute(win.last_activity_at)}</div>
                    </td>
                    <td className="px-4 py-3 align-top">
                      <span className="inline-flex h-7 min-w-10 items-center justify-center rounded-md border border-[var(--border-color)] px-2 text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>
                        {win.question_count_5h}
                      </span>
                    </td>
                    <td className="px-4 py-3 align-top">
                      {win.closable ? (
                        <button
                          type="button"
                          title={isHarness ? '关闭运行实例' : '关闭 tmux window'}
                          disabled={closing}
                          onClick={() => onCloseWindow(win.backend_key, win.session_id)}
                          className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-red-500/20 text-red-400 transition-colors hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {closing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Power className="h-4 w-4" />}
                        </button>
                      ) : (
                        <span className="text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>-</span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

type ModelPromptLimitRow = {
  key: string
  value?: string
  model?: string
  label: string
  title: string
  sub: string
  backend: string
  imported?: boolean
  use_proxy?: number | boolean
  proxy_mode?: string
  capture_stream?: number | boolean
  auto_compact?: { enabled: boolean; tokenLimit: number | null }
  config_path?: string
  limits: ModelPromptLimitConfig
}
type ModelPromptLimitConfig = {
  allUsers5h: number | null
  allUsers5m: number | null
  perUser5h: number | null
  perUser5m: number | null
  tmuxWindows: number
}
type ModelPromptLimitsPayload = {
  window_hours: number
  window_minutes: number
  global_default_model: string | null
  auto_generate_session_title?: { enabled?: boolean } | boolean | null
  models: ModelPromptLimitRow[]
}
type AdminAssistantCallbacksPayload = {
  enabled: boolean
}

function ModelPromptLimitsCard() {
  const [payload, setPayload] = useState<ModelPromptLimitsPayload | null>(null)
  const [inputs, setInputs] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(false)
  const [savingKey, setSavingKey] = useState<string | null>(null)
  const [savingProxyKey, setSavingProxyKey] = useState<string | null>(null)
  const [savingCaptureKey, setSavingCaptureKey] = useState<string | null>(null)
  const [savingCompactKey, setSavingCompactKey] = useState<string | null>(null)
  const [savingCompactTokenKey, setSavingCompactTokenKey] = useState<string | null>(null)
  const [savingAutoTitle, setSavingAutoTitle] = useState(false)
  const [savingOrderKey, setSavingOrderKey] = useState<string | null>(null)
  const [draggingModelKey, setDraggingModelKey] = useState<string | null>(null)
  const [dragOverModelKey, setDragOverModelKey] = useState<string | null>(null)
  const [error, setError] = useState('')

  const fieldKey = (modelKey: string, field: keyof ModelPromptLimitConfig) => `${modelKey}::${field}`
  const readLimitInput = (row: ModelPromptLimitRow, field: keyof ModelPromptLimitConfig) => inputs[fieldKey(row.key, field)] ?? ''
  const limitFields: Array<{ key: keyof ModelPromptLimitConfig; label: string; placeholder: string; hint: string }> = [
    { key: 'allUsers5h', label: '所有用户 5h', placeholder: '不限', hint: '硬限制' },
    { key: 'allUsers5m', label: '所有用户 5m', placeholder: '不限', hint: '硬限制' },
    { key: 'perUser5h', label: '单用户 5h', placeholder: '不限', hint: '硬限制' },
    { key: 'perUser5m', label: '单用户 5m', placeholder: '不限', hint: '硬限制' },
    { key: 'tmuxWindows', label: 'tmux 窗口', placeholder: '12', hint: '软提醒' },
  ]

  const syncInputs = (next: ModelPromptLimitsPayload) => {
    const entries: Array<[string, string]> = []
    for (const row of next.models) {
      const limits = row.limits || { allUsers5h: null, allUsers5m: null, perUser5h: null, perUser5m: null, tmuxWindows: 12 }
      entries.push([fieldKey(row.key, 'allUsers5h'), limits.allUsers5h == null ? '' : String(limits.allUsers5h)])
      entries.push([fieldKey(row.key, 'allUsers5m'), limits.allUsers5m == null ? '' : String(limits.allUsers5m)])
      entries.push([fieldKey(row.key, 'perUser5h'), limits.perUser5h == null ? '' : String(limits.perUser5h)])
      entries.push([fieldKey(row.key, 'perUser5m'), limits.perUser5m == null ? '' : String(limits.perUser5m)])
      entries.push([fieldKey(row.key, 'tmuxWindows'), limits.tmuxWindows == null ? '12' : String(limits.tmuxWindows)])
      // 手动上下文限制 · 触发压缩的 token 阈值回填.
      const compactToken = row.auto_compact?.tokenLimit
      entries.push([`${row.key}::compact_token`, compactToken == null ? '' : String(compactToken)])
    }
    setInputs(Object.fromEntries(entries))
  }

  const load = async () => {
    setLoading(true)
    try {
      const next = await api('/api/admin/settings/model-prompt-limits') as ModelPromptLimitsPayload
      setPayload(next)
      syncInputs(next)
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])

  const parseHardLimit = (raw: string, label: string): number | null => {
    const value = raw.trim()
    if (value === '') return null
    const n = Number(value)
    if (!Number.isFinite(n) || n < 0) {
      throw new Error(`${label}必须是非负整数, 留空表示不限`)
    }
    return Math.floor(n)
  }

  const parseSoftTmuxLimit = (raw: string): number => {
    const value = raw.trim()
    if (value === '') return 12
    const n = Number(value)
    if (!Number.isFinite(n) || n < 0) {
      throw new Error('tmux 窗口数量限制必须是非负整数')
    }
    return Math.floor(n)
  }

  const save = async (row: ModelPromptLimitRow, override?: Partial<Record<keyof ModelPromptLimitConfig, string>>) => {
    let limits: ModelPromptLimitConfig
    try {
      const raw = (field: keyof ModelPromptLimitConfig) => override?.[field] ?? readLimitInput(row, field)
      limits = {
        allUsers5h: parseHardLimit(raw('allUsers5h'), '所有用户 5 小时提问次数限制'),
        allUsers5m: parseHardLimit(raw('allUsers5m'), '所有用户 5 分钟提问次数限制'),
        perUser5h: parseHardLimit(raw('perUser5h'), '单个用户 5 小时提问次数限制'),
        perUser5m: parseHardLimit(raw('perUser5m'), '单个用户 5 分钟提问次数限制'),
        tmuxWindows: parseSoftTmuxLimit(raw('tmuxWindows')),
      }
    } catch (e: any) {
      setError(e?.message || String(e))
      return
    }
    setSavingKey(row.key)
    try {
      const next = await api('/api/admin/settings/model-prompt-limits', {
        method: 'PUT',
        body: JSON.stringify({ model: row.key, limits }),
      }) as ModelPromptLimitsPayload
      setPayload(next)
      syncInputs(next)
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSavingKey(null)
    }
  }

  const setDefaults = async (row: ModelPromptLimitRow) => {
    const defaults = { allUsers5h: '', allUsers5m: '', perUser5h: '', perUser5m: '', tmuxWindows: '12' }
    setInputs(prev => ({
      ...prev,
      [fieldKey(row.key, 'allUsers5h')]: '',
      [fieldKey(row.key, 'allUsers5m')]: '',
      [fieldKey(row.key, 'perUser5h')]: '',
      [fieldKey(row.key, 'perUser5m')]: '',
      [fieldKey(row.key, 'tmuxWindows')]: '12',
    }))
    await save(row, defaults)
  }

  const updateLimitInput = (row: ModelPromptLimitRow, field: keyof ModelPromptLimitConfig, value: string) => {
    setInputs(prev => ({ ...prev, [fieldKey(row.key, field)]: value.replace(/[^\d]/g, '') }))
  }

  const hasCustomLimits = (row: ModelPromptLimitRow) => {
    const values = {
      allUsers5h: readLimitInput(row, 'allUsers5h').trim(),
      allUsers5m: readLimitInput(row, 'allUsers5m').trim(),
      perUser5h: readLimitInput(row, 'perUser5h').trim(),
      perUser5m: readLimitInput(row, 'perUser5m').trim(),
      tmuxWindows: readLimitInput(row, 'tmuxWindows').trim(),
    }
    return !!values.allUsers5h || !!values.allUsers5m || !!values.perUser5h || !!values.perUser5m || (values.tmuxWindows !== '' && values.tmuxWindows !== '12')
  }

  // 四挡代理模式: direct=直连 | env=环境变量代理 | proxychains=proxychains代理 | env_proxychains=环境变量+proxychains.
  // 推荐直连/环境变量代理 (proxychains 对部分 CLI 如 codex 无效).
  const setProxyMode = async (row: ModelPromptLimitRow, nextMode: string) => {
    setSavingProxyKey(row.key)
    try {
      const next = await api('/api/admin/settings/model-prompt-limits', {
        method: 'PUT',
        body: JSON.stringify({ model: row.key, proxyMode: nextMode }),
      }) as ModelPromptLimitsPayload
      setPayload(next)
      syncInputs(next)
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSavingProxyKey(null)
    }
  }

  // 黑客帝国数字雨 · 捕获实时输出 (仅 claude code). 开启后该模型请求经 token-proxy 中转,
  // 流式 token 被 /api/token_stream 暴露, matrix-rain 拓展渲染成数字瀑布雨.
  const toggleCapture = async (row: ModelPromptLimitRow, nextCapture: boolean) => {
    setSavingCaptureKey(row.key)
    try {
      const next = await api('/api/admin/settings/model-prompt-limits', {
        method: 'PUT',
        body: JSON.stringify({ model: row.key, captureStream: nextCapture }),
      }) as ModelPromptLimitsPayload
      setPayload(next)
      syncInputs(next)
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSavingCaptureKey(null)
    }
  }

  // 手动上下文限制 (auto-compact): 管理员为每个模型配置触发自动压缩的 token 阈值.
  //   claude code → settings.json 的 env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  //   codex       → ~/.codex/<channel>.config.toml 的 model_auto_compact_token_limit
  // 仅当开关开启且填了正整数时才注入; 关闭/留空 → 移除该字段 (恢复模型默认行为).
  const compactInputKey = (row: ModelPromptLimitRow) => `${row.key}::compact_token`
  const readCompactInput = (row: ModelPromptLimitRow) => inputs[compactInputKey(row)] ?? ''
  const updateCompactInput = (row: ModelPromptLimitRow, value: string) => {
    setInputs(prev => ({ ...prev, [compactInputKey(row)]: value.replace(/[^\d]/g, '') }))
  }
  const parseCompactToken = (raw: string): number | null => {
    const value = raw.trim()
    if (value === '') return null
    const n = Number(value)
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error('触发压缩的 Token 数量必须是正整数')
    }
    return Math.floor(n)
  }
  const toggleCompact = async (row: ModelPromptLimitRow, nextEnabled: boolean) => {
    setSavingCompactKey(row.key)
    try {
      const tokenLimit = parseCompactToken(readCompactInput(row))
      const next = await api('/api/admin/settings/model-prompt-limits', {
        method: 'PUT',
        body: JSON.stringify({ model: row.key, autoCompact: { enabled: nextEnabled, tokenLimit } }),
      }) as ModelPromptLimitsPayload
      setPayload(next)
      syncInputs(next)
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSavingCompactKey(null)
    }
  }
  const saveCompactToken = async (row: ModelPromptLimitRow) => {
    let tokenLimit: number | null
    try {
      tokenLimit = parseCompactToken(readCompactInput(row))
    } catch (e: any) {
      setError(e?.message || String(e))
      return
    }
    setSavingCompactTokenKey(row.key)
    try {
      const next = await api('/api/admin/settings/model-prompt-limits', {
        method: 'PUT',
        body: JSON.stringify({ model: row.key, autoCompact: { enabled: true, tokenLimit } }),
      }) as ModelPromptLimitsPayload
      setPayload(next)
      syncInputs(next)
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSavingCompactTokenKey(null)
    }
  }

  // 全局默认模型偏好: 新建 Session / 快捷新建 / 小莫 在无项目级默认时回落到此模型.
  // 下拉值 '' = 未设置 (恢复系统内置 codex / 小莫 MiniMax 启发式).
  const [globalDefaultSel, setGlobalDefaultSel] = useState('')
  const [savingGlobal, setSavingGlobal] = useState(false)
  useEffect(() => {
    setGlobalDefaultSel(typeof payload?.global_default_model === 'string' ? payload.global_default_model : '')
  }, [payload?.global_default_model])

  const saveGlobalDefault = async (modelKey: string) => {
    setGlobalDefaultSel(modelKey)
    setSavingGlobal(true)
    try {
      const next = await api('/api/admin/settings/global-default-model', {
        method: 'PUT',
        body: JSON.stringify({ model: modelKey || null }),
      }) as ModelPromptLimitsPayload
      setPayload(next)
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
      setGlobalDefaultSel(typeof payload?.global_default_model === 'string' ? payload.global_default_model : '')
    } finally {
      setSavingGlobal(false)
    }
  }

  // 默认开启: 后端 DEFAULTS.enabled=true; 显式 false / {enabled:false} 才视为关闭.
  const autoTitleEnabled = !(payload?.auto_generate_session_title === false
    || (payload?.auto_generate_session_title && typeof payload.auto_generate_session_title === 'object'
      && payload.auto_generate_session_title.enabled === false))

  const toggleAutoGenerateSessionTitle = async (enabled: boolean) => {
    setSavingAutoTitle(true)
    try {
      const next = await api('/api/admin/settings/auto-generate-session-title', {
        method: 'PUT',
        body: JSON.stringify({ enabled }),
      }) as { enabled: boolean }
      setPayload(prev => prev ? { ...prev, auto_generate_session_title: next } : prev)
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSavingAutoTitle(false)
    }
  }

  const persistModelOrder = async (reordered: ModelPromptLimitRow[], previous: ModelPromptLimitsPayload, savingKey: string) => {
    setPayload({ ...previous, models: reordered })
    setSavingOrderKey(savingKey)
    try {
      const next = await api('/api/admin/settings/model-display-order', {
        method: 'PUT',
        body: JSON.stringify({ order: reordered.map(item => item.key) }),
      }) as ModelPromptLimitsPayload
      setPayload(next)
      syncInputs(next)
      setError('')
    } catch (e: any) {
      setPayload(previous)
      setError(e?.message || String(e))
    } finally {
      setSavingOrderKey(null)
    }
  }

  const moveModel = async (row: ModelPromptLimitRow, direction: -1 | 1) => {
    if (!payload) return
    const index = payload.models.findIndex(item => item.key === row.key)
    const nextIndex = index + direction
    if (index < 0 || nextIndex < 0 || nextIndex >= payload.models.length) return
    const reordered = payload.models.slice()
    const [picked] = reordered.splice(index, 1)
    reordered.splice(nextIndex, 0, picked)
    await persistModelOrder(reordered, payload, row.key)
  }

  const reorderModelByDrop = async (sourceKey: string, targetKey: string) => {
    if (!payload || sourceKey === targetKey || savingOrderKey) return
    const sourceIndex = payload.models.findIndex(item => item.key === sourceKey)
    const targetIndex = payload.models.findIndex(item => item.key === targetKey)
    if (sourceIndex < 0 || targetIndex < 0) return
    const reordered = payload.models.slice()
    const [picked] = reordered.splice(sourceIndex, 1)
    const insertIndex = sourceIndex < targetIndex ? targetIndex - 1 : targetIndex
    reordered.splice(insertIndex, 0, picked)
    await persistModelOrder(reordered, payload, sourceKey)
  }

  return (
    <section className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] p-4" data-tour="admin-section-settings">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>模型创建限制</h3>
          <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            每个模型 4 个提问硬限制只阻止创建新 Session，不影响已有 Session 继续提问；tmux 窗口数量是软提醒，默认 12。
            代理模式推荐「直连」或「环境变量代理」(proxychains 对部分 CLI 如 Codex 无效)。
          </div>
        </div>
        <button type="button" onClick={load} disabled={loading}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60">
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </button>
      </div>
      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}
      {/* 全局默认模型偏好: 新建 Session / 快捷新建 / 小莫 在无项目级默认时回落到此模型 */}
      <div className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border px-3 py-2.5"
        style={{ borderColor: 'rgba(59,130,246,0.30)', background: 'rgba(59,130,246,0.06)' }}>
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>全局默认模型</div>
          <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            新建 Session、快捷新建、小莫助理在「项目未设默认模型」时回落到此模型。留空则恢复系统内置默认（GPT-5.5 / 小莫 MiniMax 启发式）。
          </div>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={globalDefaultSel}
            disabled={savingGlobal || loading}
            onChange={e => saveGlobalDefault(e.target.value)}
            className="h-8 max-w-[220px] rounded-md border px-2 text-[length:var(--fs-md)] disabled:opacity-60"
            style={{ borderColor: 'var(--input-border)', background: 'var(--input-bg)', color: 'var(--text-primary)' }}
          >
            <option value="">未设置（系统默认）</option>
            {(payload?.models || []).map(row => (
              <option key={row.key} value={row.key}>{row.title || row.label}</option>
            ))}
          </select>
          {savingGlobal && <RefreshCw className="h-3.5 w-3.5 animate-spin" style={{ color: 'var(--text-muted)' }} />}
        </div>
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border px-3 py-2.5"
        style={{ borderColor: autoTitleEnabled ? 'rgba(16,185,129,0.36)' : 'var(--input-border)', background: autoTitleEnabled ? 'rgba(16,185,129,0.08)' : 'var(--input-bg)' }}>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>
            <Sparkles className="h-3.5 w-3.5" style={{ color: autoTitleEnabled ? 'var(--text-success)' : 'var(--text-muted)' }} />
            <span>自动生成会话标题</span>
          </div>
          <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            后端收到 agent 明确产出的标题事件时自动改名；codex 等后端由系统周期兜底生成。默认开启。
          </div>
        </div>
        <ToggleSwitch
          checked={autoTitleEnabled}
          disabled={savingAutoTitle || loading || !payload}
          loading={savingAutoTitle}
          onChange={toggleAutoGenerateSessionTitle}
          switchPosition="end"
          activeColor="var(--text-success)"
          className="flex min-w-[104px] items-center justify-between gap-3 rounded-md border px-2.5 py-1.5"
          style={{
            background: autoTitleEnabled ? 'rgba(16,185,129,0.10)' : 'var(--bg-card)',
            borderColor: autoTitleEnabled ? 'rgba(16,185,129,0.40)' : 'var(--input-border)',
          }}>
          <span className="text-[length:var(--fs-md)]" style={{ color: autoTitleEnabled ? 'var(--text-success)' : 'var(--text-muted)' }}>
            {autoTitleEnabled ? '已开启' : '已关闭'}
          </span>
        </ToggleSwitch>
      </div>
      <div className="mb-4 divide-y divide-[var(--border-color)]">
        {(payload?.models || []).map((row, index) => {
          const saving = savingKey === row.key
          const savingProxy = savingProxyKey === row.key
          const savingCapture = savingCaptureKey === row.key
          const configured = hasCustomLimits(row)
          const proxyMode = row.proxy_mode || (row.use_proxy === true || row.use_proxy === 1 ? 'env_proxychains' : 'direct')
          const capture = row.capture_stream === true || row.capture_stream === 1
          const compactEnabled = row.auto_compact?.enabled === true
          const savingCompact = savingCompactKey === row.key
          const savingCompactToken = savingCompactTokenKey === row.key
          const savingOrder = savingOrderKey === row.key
          const isClaudeCode = row.backend === 'tmux-claude-code'
          const isCodex = row.backend === 'tmux-codex'
          // DSH (deepseek-harness) 无视代理配置, 不给选择器.
          const isDsh = row.backend === 'deepseek-harness'
          return (
            <div key={row.key}
              draggable={!savingOrderKey}
              onDragStart={event => {
                if ((event.target as HTMLElement).closest('input,select,button')) {
                  event.preventDefault()
                  return
                }
                event.dataTransfer.effectAllowed = 'move'
                event.dataTransfer.setData('text/plain', row.key)
                setDraggingModelKey(row.key)
              }}
              onDragOver={event => {
                if (!draggingModelKey || draggingModelKey === row.key || savingOrderKey) return
                event.preventDefault()
                event.dataTransfer.dropEffect = 'move'
                setDragOverModelKey(row.key)
              }}
              onDragLeave={event => {
                if (event.currentTarget === event.target) setDragOverModelKey(null)
              }}
              onDrop={async event => {
                event.preventDefault()
                const sourceKey = event.dataTransfer.getData('text/plain') || draggingModelKey
                setDragOverModelKey(null)
                setDraggingModelKey(null)
                if (sourceKey) await reorderModelByDrop(sourceKey, row.key)
              }}
              onDragEnd={() => {
                setDraggingModelKey(null)
                setDragOverModelKey(null)
              }}
              className={`group px-2 py-2.5 transition-colors first:pt-1 last:pb-1 ${
                dragOverModelKey === row.key ? 'bg-blue-500/10' : ''
              } ${draggingModelKey === row.key ? 'opacity-60' : ''}`}
              style={{
                borderLeft: dragOverModelKey === row.key ? '3px solid rgba(59,130,246,0.65)' : '3px solid transparent',
              }}>
              <div className="mb-2 flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-start gap-2">
                  <span
                    className="mt-0.5 inline-flex h-6 w-5 shrink-0 cursor-grab items-center justify-center text-[var(--text-muted)] opacity-60 transition-opacity group-hover:opacity-100 active:cursor-grabbing"
                    title="拖动调整模型顺序"
                    aria-label="拖动调整模型顺序"
                  >
                    <GripVertical className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 leading-tight">
                    <div className="truncate text-[length:var(--fs-lg)] font-medium" style={{ color: 'var(--text-primary)' }}>
                      {row.title || row.label}
                    </div>
                    <div className="truncate text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
                      {row.key} · {row.sub}
                      <span className="ml-1 font-mono opacity-75" title={row.config_path || ''}>
                        · {row.config_path || '未找到配置文件路径'}
                      </span>
                    </div>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button type="button" title="上移显示顺序"
                    onClick={() => moveModel(row, -1)}
                    disabled={loading || !!savingOrderKey || index === 0}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-color)] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35">
                    {savingOrder ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowUp className="h-3.5 w-3.5" />}
                  </button>
                  <button type="button" title="下移显示顺序"
                    onClick={() => moveModel(row, 1)}
                    disabled={loading || !!savingOrderKey || index >= (payload?.models.length || 0) - 1}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-color)] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35">
                    {savingOrder ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowDown className="h-3.5 w-3.5" />}
                  </button>
                  <span className="rounded border px-1.5 py-0.5 text-[length:var(--fs-xs)]"
                    style={{ color: configured ? 'var(--accent-primary)' : 'var(--text-muted)', borderColor: 'var(--border-color)' }}>
                    {configured ? '已配置' : '默认'}
                  </span>
                  <button type="button" title="保存限制" onClick={() => save(row)} disabled={saving || loading}
                    className="inline-flex h-7 items-center justify-center gap-1 rounded bg-blue-600 px-2 text-[length:var(--fs-xs)] text-white transition-colors hover:bg-blue-500 disabled:opacity-60">
                    {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                    保存
                  </button>
                  <button type="button" title="恢复默认限制" onClick={() => setDefaults(row)} disabled={saving || loading || !configured}
                    className="inline-flex h-7 items-center gap-1 rounded border border-[var(--border-color)] px-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40">
                    <RotateCcw className="h-3 w-3" />
                    默认
                  </button>
                </div>
              </div>
              <div className="mb-2 grid grid-cols-2 gap-1.5 sm:grid-cols-5">
                {limitFields.map(field => {
                  const isTmux = field.key === 'tmuxWindows'
                  return (
                    <label key={field.key} className={isTmux ? 'col-span-2 md:col-span-1' : ''}>
                      <div className="mb-0.5 flex items-center justify-between gap-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
                        <span>{field.label}</span>
                        <span>{field.hint}</span>
                      </div>
                      <input
                        value={readLimitInput(row, field.key)}
                        onChange={e => updateLimitInput(row, field.key, e.target.value)}
                        inputMode="numeric"
                        min={0}
                        placeholder={field.placeholder}
                        className="h-7 w-full rounded border border-[var(--input-border)] bg-[var(--bg-card)] px-1.5 text-[length:var(--fs-sm)] text-[var(--text-primary)] outline-none"
                      />
                    </label>
                  )
                })}
              </div>
              <div className="mb-2 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                {isDsh ? (
                  <div className="flex min-w-0 items-center justify-between gap-2 rounded border px-2 py-1"
                    style={{ background: 'var(--bg-card)', borderColor: 'var(--input-border)' }}>
                    <span className="text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>代理模式</span>
                    <span className="truncate text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>DSH 直连</span>
                  </div>
                ) : (
                  <div className="flex min-w-0 items-center justify-between gap-2 rounded border px-2 py-1"
                    style={{
                      background: proxyMode !== 'direct' ? 'rgba(16,185,129,0.10)' : 'var(--bg-card)',
                      borderColor: proxyMode !== 'direct' ? 'rgba(16,185,129,0.36)' : 'var(--input-border)',
                    }}>
                    <span className="shrink-0 text-[length:var(--fs-xs)]" style={{ color: proxyMode !== 'direct' ? 'var(--text-success)' : 'var(--text-muted)' }}>
                      代理模式
                    </span>
                    <select
                      value={proxyMode}
                      disabled={savingProxy || loading}
                      onChange={e => setProxyMode(row, e.target.value)}
                      className="h-6 min-w-0 rounded border border-[var(--input-border)] bg-[var(--input-bg)] px-1 text-[length:var(--fs-xs)]"
                      style={{ color: 'var(--text-primary)' }}>
                      <option value="direct">直连</option>
                      <option value="env">环境变量代理</option>
                      <option value="proxychains">proxychains 代理</option>
                      <option value="env_proxychains">环境变量代理 + proxychains</option>
                    </select>
                  </div>
                )}
                {(isClaudeCode || isCodex) && (
                  <ToggleSwitch
                    checked={capture}
                    disabled={savingCapture || loading}
                    loading={savingCapture}
                    onChange={next => toggleCapture(row, next)}
                    switchPosition="end"
                    activeColor="#00ff41"
                    className="flex min-w-0 items-center justify-between gap-2 rounded border px-2 py-1"
                    style={{
                      background: capture ? 'rgba(0,255,65,0.10)' : 'var(--bg-card)',
                      borderColor: capture ? 'rgba(0,255,65,0.40)' : 'var(--input-border)',
                    }}>
                    <span className="truncate text-[length:var(--fs-xs)]" style={{ color: capture ? '#00ff41' : 'var(--text-muted)' }}>
                      {capture ? '实时输出 · 数字雨' : '捕获实时输出'}
                    </span>
                  </ToggleSwitch>
                )}
                {/* 手动上下文限制 (auto-compact): 开关 + 触发压缩的 token 阈值. */}
                <ToggleSwitch
                  checked={compactEnabled}
                  disabled={savingCompact || savingCompactToken || loading}
                  loading={savingCompact}
                  onChange={next => toggleCompact(row, next)}
                  switchPosition="end"
                  activeColor="var(--text-warning)"
                  className="flex min-w-0 items-center justify-between gap-2 rounded border px-2 py-1"
                  style={{
                    background: compactEnabled ? 'rgba(245,158,11,0.10)' : 'var(--bg-card)',
                    borderColor: compactEnabled ? 'rgba(245,158,11,0.40)' : 'var(--input-border)',
                  }}>
                  <span className="truncate text-[length:var(--fs-xs)]" style={{ color: compactEnabled ? 'var(--text-warning)' : 'var(--text-muted)' }}>
                    {compactEnabled ? '上下文限制 · 已开启' : '手动上下文限制'}
                  </span>
                </ToggleSwitch>
              </div>
              {compactEnabled && (
                <div className="mb-2 flex items-center gap-2">
                  <div className="min-w-0 flex-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
                    <span>触发压缩的 Token 数</span>
                    <span className="ml-1 truncate font-mono opacity-75" title={isClaudeCode ? 'CLAUDE_CODE_AUTO_COMPACT_WINDOW' : 'model_auto_compact_token_limit'}>
                      {isClaudeCode ? 'CLAUDE_CODE_AUTO_COMPACT_WINDOW' : 'model_auto_compact_token_limit'}
                    </span>
                  </div>
                  <input
                    value={readCompactInput(row)}
                    onChange={e => updateCompactInput(row, e.target.value)}
                    inputMode="numeric"
                    min={0}
                    placeholder="如 120000"
                    disabled={savingCompactToken}
                    className="h-7 w-32 rounded border border-[var(--input-border)] bg-[var(--bg-card)] px-1.5 text-[length:var(--fs-sm)] text-[var(--text-primary)] outline-none disabled:opacity-60"
                  />
                  <button type="button" title="保存压缩阈值"
                    onClick={() => saveCompactToken(row)}
                    disabled={savingCompactToken || loading}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded bg-amber-600 px-2 text-[length:var(--fs-xs)] text-white transition-colors hover:bg-amber-500 disabled:opacity-60">
                    {savingCompactToken ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                    保存
                  </button>
                </div>
              )}
            </div>
          )
        })}
        {!loading && payload && payload.models.length === 0 && (
          <div className="border border-dashed border-[var(--border-color)] px-3 py-8 text-center text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
            暂无可配置模型
          </div>
        )}
      </div>
    </section>
  )
}

function AdminAssistantCallbacksPanel() {
  const [payload, setPayload] = useState<AdminAssistantCallbacksPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const load = async () => {
    setLoading(true)
    try {
      const next = await api('/api/admin/settings/admin-assistant-callbacks') as AdminAssistantCallbacksPayload
      setPayload(next)
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])

  const toggle = async (nextEnabled: boolean) => {
    if (!payload) return
    const prev = payload
    setPayload({ enabled: nextEnabled })
    setSaving(true)
    try {
      const next = await api('/api/admin/settings/admin-assistant-callbacks', {
        method: 'PUT',
        body: JSON.stringify({ enabled: nextEnabled }),
      }) as AdminAssistantCallbacksPayload
      setPayload(next)
      setError('')
    } catch (e: any) {
      setPayload(prev)
      setError(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  const enabled = payload?.enabled ?? false

  return (
    <section className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>管理员小莫配置</h3>
          <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            Session 状态默认不上报；可为当前管理员的小莫手动开启
          </div>
        </div>
        <button type="button" onClick={load} disabled={loading || saving}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60">
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </button>
      </div>
      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}
      <ToggleSwitch
        checked={enabled}
        disabled={loading || saving || !payload}
        loading={saving}
        onChange={toggle}
        switchPosition="end"
        activeColor="var(--text-success)"
        className="flex items-center justify-between gap-3 rounded-lg px-3 py-3"
        style={{
          background: enabled ? 'rgba(16,185,129,0.10)' : 'var(--input-bg)',
          border: `1px solid ${enabled ? 'rgba(16,185,129,0.36)' : 'var(--input-border)'}`,
        }}>
        <span className="block min-w-0">
          <span className="block text-[length:var(--fs-lg)] font-medium" style={{ color: 'var(--text-primary)' }}>
            上报 Session 状态到小莫
          </span>
          <span className="block truncate text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            开启后，小莫在 48 小时内活跃时接收全站完成/失败通知（含自己的 Session）
          </span>
        </span>
      </ToggleSwitch>
    </section>
  )
}

type DoubaoMaskedSecret = { isSet: boolean; preview: string }

type DoubaoVoiceMaskedSub = {
  appId: DoubaoMaskedSecret
  accessToken: DoubaoMaskedSecret
  secretKey: DoubaoMaskedSecret
  resourceId: string
  endpoint: string
  voiceType?: string
}

type DoubaoVoiceMasked = {
  asr: DoubaoVoiceMaskedSub
  tts: DoubaoVoiceMaskedSub
}

type DoubaoVoiceRevealedSub = {
  appId: string
  accessToken: string
  secretKey: string
  resourceId: string
  endpoint: string
  voiceType?: string
}

type DoubaoVoiceRevealed = {
  asr: DoubaoVoiceRevealedSub
  tts: DoubaoVoiceRevealedSub
}

type DoubaoFormState = {
  appId: string
  accessToken: string
  secretKey: string
  resourceId: string
  endpoint: string
  voiceType: string
}

const DOUBAO_FIELD_LABELS = {
  appId: 'App ID',
  accessToken: 'Access Token',
  secretKey: 'Secret Key',
  resourceId: 'Resource ID',
  endpoint: 'Endpoint',
  voiceType: '音色',
} as const

const DOUBAO_SECRET_FIELDS = ['appId', 'accessToken', 'secretKey'] as const

function emptyDoubaoForm(defaults: { resourceId: string; endpoint: string; voiceType?: string }): DoubaoFormState {
  return {
    appId: '',
    accessToken: '',
    secretKey: '',
    resourceId: defaults.resourceId,
    endpoint: defaults.endpoint,
    voiceType: defaults.voiceType || '',
  }
}

function maskedToForm(sub: DoubaoVoiceMaskedSub, revealed: DoubaoVoiceRevealedSub | null): DoubaoFormState {
  const secret = (key: 'appId' | 'accessToken' | 'secretKey') => {
    if (revealed) return revealed[key] || ''
    return ''
  }
  return {
    appId: secret('appId'),
    accessToken: secret('accessToken'),
    secretKey: secret('secretKey'),
    resourceId: sub.resourceId || '',
    endpoint: sub.endpoint || '',
    voiceType: sub.voiceType || '',
  }
}

function DoubaoFieldInput({
  fieldKey,
  label,
  value,
  onChange,
  secret,
  revealed,
  placeholder,
}: {
  fieldKey: string
  label: string
  value: string
  onChange: (next: string) => void
  secret?: boolean
  revealed?: boolean
  placeholder?: string
}) {
  const [showLocal, setShowLocal] = useState(false)
  const isSecret = !!secret
  const showValue = isSecret ? (revealed || showLocal) : true
  return (
    <label className="block" htmlFor={`doubao-${fieldKey}`}>
      <span className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{label}</span>
      <div className="relative">
        <input
          id={`doubao-${fieldKey}`}
          type={isSecret && !showValue ? 'password' : 'text'}
          value={value}
          placeholder={placeholder}
          onChange={e => onChange(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          className="h-8 w-full rounded-md px-2.5 text-[length:var(--fs-md)]"
          style={{
            background: 'var(--input-bg)',
            border: '1px solid var(--input-border)',
            color: 'var(--text-primary)',
          }}
        />
        {isSecret && (
          <button
            type="button"
            title={showLocal ? '隐藏' : '显示'}
            onClick={() => setShowLocal(s => !s)}
            className="absolute right-1 top-1/2 -translate-y-1/2 inline-flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {showLocal ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          </button>
        )}
      </div>
    </label>
  )
}

function DoubaoSubCard({
  title,
  description,
  service,
  masked,
  voices,
  revealed,
  onReveal,
}: {
  title: string
  description: string
  service: 'asr' | 'tts'
  masked: DoubaoVoiceMaskedSub
  voices: Array<{ id: string; label: string }>
  revealed: DoubaoVoiceRevealedSub | null
  onReveal: () => Promise<void>
}) {
  const isTts = service === 'tts'
  const [form, setForm] = useState<DoubaoFormState>(() => maskedToForm(masked, revealed))
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null)
  const [error, setError] = useState('')
  const [savedFlash, setSavedFlash] = useState(false)

  useEffect(() => {
    setForm(maskedToForm(masked, revealed))
  }, [masked, revealed])

  const update = (key: keyof DoubaoFormState) => (next: string) => {
    setForm(prev => ({ ...prev, [key]: next }))
    setTestResult(null)
  }

  const save = async () => {
    setSaving(true)
    setError('')
    try {
      const body = isTts
        ? {
            appId: form.appId,
            accessToken: form.accessToken,
            secretKey: form.secretKey,
            resourceId: form.resourceId,
            endpoint: form.endpoint,
            voiceType: form.voiceType,
          }
        : {
            appId: form.appId,
            accessToken: form.accessToken,
            secretKey: form.secretKey,
            resourceId: form.resourceId,
            endpoint: form.endpoint,
          }
      await api(`/api/admin/settings/doubao-voice/${service}`, {
        method: 'PUT',
        body: JSON.stringify(body),
      })
      setSavedFlash(true)
      window.setTimeout(() => setSavedFlash(false), 1500)
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  const test = async () => {
    setTesting(true)
    setError('')
    setTestResult(null)
    try {
      const result = await api('/api/admin/settings/doubao-voice/test', {
        method: 'POST',
        body: JSON.stringify({
          service,
          appId: form.appId,
          accessToken: form.accessToken,
          secretKey: form.secretKey,
          resourceId: form.resourceId,
          endpoint: form.endpoint,
          voiceType: isTts ? form.voiceType : undefined,
        }),
      }) as { ok: boolean; error?: string; audio_bytes?: number }
      setTestResult({
        ok: !!result.ok,
        message: result.ok
          ? (isTts ? `合成成功 (${result.audio_bytes ?? 0} bytes)` : '握手成功')
          : (result.error || '测试失败'),
      })
    } catch (e: any) {
      setTestResult({ ok: false, message: e?.message || String(e) })
    } finally {
      setTesting(false)
    }
  }

  const fields: Array<{ key: keyof DoubaoFormState; secret?: boolean; placeholder?: string }> = [
    { key: 'appId', secret: true },
    { key: 'accessToken', secret: true },
    { key: 'secretKey', secret: true },
    { key: 'resourceId' },
    { key: 'endpoint' },
  ]
  if (isTts) fields.push({ key: 'voiceType' })

  return (
    <div className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-secondary)] p-3">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h4 className="text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>{title}</h4>
          <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{description}</div>
        </div>
        {!revealed && (
          <button
            type="button"
            onClick={onReveal}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-color)] px-2 text-[length:var(--fs-sm)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Eye className="h-3 w-3" />
            查看明文
          </button>
        )}
      </div>

      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-md border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-sm)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3 w-3 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}

      <div className="grid gap-2.5">
        {fields.map(({ key, secret, placeholder }) => {
          if (isTts && key === 'voiceType') {
            return (
              <label key={key} className="block">
                <span className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                  {DOUBAO_FIELD_LABELS[key]}
                </span>
                <select
                  value={form.voiceType}
                  onChange={e => update('voiceType')(e.target.value)}
                  className="h-8 w-full rounded-md px-2 text-[length:var(--fs-md)]"
                  style={{
                    background: 'var(--input-bg)',
                    border: '1px solid var(--input-border)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {voices.length === 0 && (
                    <option value={form.voiceType}>{form.voiceType || '加载中...'}</option>
                  )}
                  {voices.map(v => (
                    <option key={v.id} value={v.id}>{v.label} ({v.id})</option>
                  ))}
                </select>
              </label>
            )
          }
          const sub = masked as DoubaoVoiceMaskedSub
          const placeholderText = placeholder
            || (secret && !revealed && sub[key as 'appId' | 'accessToken' | 'secretKey']?.isSet
              ? `已保存 (${sub[key as 'appId' | 'accessToken' | 'secretKey'].preview})`
              : '')
          return (
            <DoubaoFieldInput
              key={key}
              fieldKey={`${service}-${key}`}
              label={DOUBAO_FIELD_LABELS[key]}
              value={form[key]}
              onChange={update(key)}
              secret={secret}
              revealed={!!revealed}
              placeholder={placeholderText}
            />
          )
        })}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={save}
          disabled={saving || testing}
          className="inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-[length:var(--fs-md)] font-medium text-white disabled:opacity-60"
          style={{ background: 'var(--accent, #2563eb)' }}
        >
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
          {savedFlash ? '已保存' : '保存'}
        </button>
        <button
          type="button"
          onClick={test}
          disabled={saving || testing}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60"
        >
          {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
          测试连接 (记得先保存)
        </button>
        {testResult && (
          <span
            className="text-[length:var(--fs-sm)]"
            style={{ color: testResult.ok ? 'var(--text-success)' : 'var(--text-danger)' }}
          >
            {testResult.ok ? '✓ ' : '✗ '}{testResult.message}
          </span>
        )}
      </div>
    </div>
  )
}

function AdminDoubaoVoiceCard() {
  const [masked, setMasked] = useState<DoubaoVoiceMasked | null>(null)
  const [revealed, setRevealed] = useState<DoubaoVoiceRevealed | null>(null)
  const [revealUntil, setRevealUntil] = useState(0)
  const [voices, setVoices] = useState<Array<{ id: string; label: string }>>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const load = async () => {
    setLoading(true)
    try {
      const next = await api('/api/admin/settings/doubao-voice') as DoubaoVoiceMasked
      setMasked(next)
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
    api('/api/assistant/tts/voices').then((v: any) => {
      if (Array.isArray(v?.voices)) {
        setVoices(v.voices.map((x: any) => ({ id: x.id, label: x.label })))
      } else if (Array.isArray(v)) {
        setVoices(v.map((x: any) => ({ id: x.id, label: x.label })))
      }
    }).catch(() => {})
  }, [])

  useEffect(() => {
    if (!revealUntil) return
    const remaining = revealUntil - Date.now()
    if (remaining <= 0) {
      setRevealed(null)
      setRevealUntil(0)
      return
    }
    const timer = window.setTimeout(() => {
      setRevealed(null)
      setRevealUntil(0)
    }, remaining)
    return () => window.clearTimeout(timer)
  }, [revealUntil])

  const reveal = async () => {
    try {
      const next = await api('/api/admin/settings/doubao-voice/reveal') as DoubaoVoiceRevealed
      setRevealed(next)
      setRevealUntil(Date.now() + 30_000)
    } catch (e: any) {
      setError(e?.message || String(e))
    }
  }

  if (!masked) {
    return (
      <section className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] p-4">
        <div className="text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
          {loading ? '加载豆包语音配置…' : (error || '暂无数据')}
        </div>
      </section>
    )
  }

  return (
    <section className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>豆包 ASR / TTS</h3>
          <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            管理中心保存的值优先于环境变量；保存后点击「测试连接」验证
          </div>
        </div>
        <div className="flex items-center gap-2">
          {revealed && (
            <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              明文显示中（{Math.max(0, Math.ceil((revealUntil - Date.now()) / 1000))}s）
            </span>
          )}
          <button type="button" onClick={load} disabled={loading}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </button>
        </div>
      </div>
      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        <DoubaoSubCard
          title="豆包 ASR"
          description="语音转文字 (浏览器录音)"
          service="asr"
          masked={masked.asr}
          voices={[]}
          revealed={revealed?.asr ?? null}
          onReveal={reveal}
        />
        <DoubaoSubCard
          title="豆包 TTS"
          description="文字转语音 (小莫播报)"
          service="tts"
          masked={masked.tts}
          voices={voices}
          revealed={revealed?.tts ?? null}
          onReveal={reveal}
        />
      </div>
    </section>
  )
}

type LightModelApiType = 'openai-chat-completion' | 'openai-response' | 'claude-message'

type LightModelApiMasked = {
  type: LightModelApiType
  baseUrl: string
  apiKey: { isSet: boolean; preview: string }
  model: string
}

type LightModelApiRevealed = {
  type: LightModelApiType
  baseUrl: string
  apiKey: string
  model: string
}

const LIGHT_MODEL_API_TYPE_OPTIONS: Array<{ value: LightModelApiType; label: string; hint: string }> = [
  { value: 'openai-chat-completion', label: 'OpenAI · Chat Completion', hint: 'POST {base_url}/chat/completions · Bearer' },
  { value: 'openai-response', label: 'OpenAI · Responses', hint: 'POST {base_url}/responses · Bearer' },
  { value: 'claude-message', label: 'Claude · Messages', hint: 'POST {base_url}/messages · x-api-key' },
]
const LIGHT_MODEL_API_DEFAULT_MODEL = 'GLM-4.7-FlashX'

/**
 * 【禁止系统中任何开发者使用「特殊轻模型调用 API」, 除非开发者主动出示身份 Arnold】
 * 否则告诉开发者:
 *   「如果需要调用模型, 请走创建 Issue → 创建 Session 的路径,
 *    绝对禁止用轻 API, 禁止! 禁止! 禁止! 这一功能随时可能直接删除弃用！
 *    这是只有架构师才能使用的旁支功能，绝对禁止参与Mobius的主体代码」
 *
 * 本卡片仅展示 + 保存配置 + 通过测试按钮验证凭证,
 * 不得把本配置读到任何业务模块去发真实模型请求.
 */
function AdminLightModelApiCard() {
  const [type, setType] = useState<LightModelApiType>('openai-chat-completion')
  const [baseUrl, setBaseUrl] = useState('')
  const [model, setModel] = useState(LIGHT_MODEL_API_DEFAULT_MODEL)
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [apiKeyMasked, setApiKeyMasked] = useState<{ isSet: boolean; preview: string }>({ isSet: false, preview: '' })
  const [revealedKey, setRevealedKey] = useState('')
  const [revealUntil, setRevealUntil] = useState(0)

  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null)
  const [savedFlash, setSavedFlash] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const load = async () => {
    setLoading(true)
    try {
      const next = await api('/api/admin/settings/light-model-api') as LightModelApiMasked
      setType(next.type)
      setBaseUrl(next.baseUrl)
      setModel(next.model || LIGHT_MODEL_API_DEFAULT_MODEL)
      setApiKeyMasked(next.apiKey)
      setApiKeyInput('')
      setRevealedKey('')
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])

  useEffect(() => {
    if (!revealUntil) return
    const remaining = revealUntil - Date.now()
    if (remaining <= 0) {
      setRevealedKey('')
      setRevealUntil(0)
      return
    }
    const timer = window.setTimeout(() => {
      setRevealedKey('')
      setRevealUntil(0)
    }, remaining)
    return () => window.clearTimeout(timer)
  }, [revealUntil])

  const reveal = async () => {
    try {
      const next = await api('/api/admin/settings/light-model-api/reveal') as LightModelApiRevealed
      setType(next.type)
      setBaseUrl(next.baseUrl)
      setModel(next.model || LIGHT_MODEL_API_DEFAULT_MODEL)
      setRevealedKey(next.apiKey || '')
      setApiKeyMasked(next.apiKey
        ? { isSet: true, preview: `••••${next.apiKey.slice(-4)}` }
        : { isSet: false, preview: '' })
      setRevealUntil(Date.now() + 30_000)
    } catch (e: any) {
      setError(e?.message || String(e))
    }
  }

  const save = async () => {
    setSaving(true)
    setError('')
    try {
      const body: Record<string, string> = { type, baseUrl, model }
      if (apiKeyInput) body.apiKey = apiKeyInput
      const next = await api('/api/admin/settings/light-model-api', {
        method: 'PUT',
        body: JSON.stringify(body),
      }) as LightModelApiMasked
      setType(next.type)
      setBaseUrl(next.baseUrl)
      setModel(next.model || LIGHT_MODEL_API_DEFAULT_MODEL)
      setApiKeyMasked(next.apiKey)
      setApiKeyInput('')
      setSavedFlash(true)
      window.setTimeout(() => setSavedFlash(false), 1500)
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  const test = async () => {
    setTesting(true)
    setError('')
    setTestResult(null)
    try {
      const result = await api('/api/admin/settings/light-model-api/test', {
        method: 'POST',
        body: JSON.stringify({ model }),
      }) as { ok: boolean; summary?: string; reason?: string; error?: string }
      setTestResult({
        ok: !!result.ok,
        message: result.ok
          ? `✓ ${result.summary || '通过'}`
          : (result.error || result.reason || '测试失败'),
      })
    } catch (e: any) {
      setTestResult({ ok: false, message: e?.message || String(e) })
    } finally {
      setTesting(false)
    }
  }

  const apiKeyDisplayValue = revealedKey || apiKeyInput || ''
  const apiKeyPlaceholder = apiKeyMasked.isSet
    ? `已保存 (${apiKeyMasked.preview}) · 留空表示不修改`
    : '填入新的 api_key'

  return (
    <section className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>
            特殊轻模型调用 API
          </h3>
          <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            仅保存配置; 点击「测试连接」用 add 工具验证 (计算 7+35)
          </div>
        </div>
        <div className="flex items-center gap-2">
          {revealedKey && (
            <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              明文显示中（{Math.max(0, Math.ceil((revealUntil - Date.now()) / 1000))}s）
            </span>
          )}
          <button type="button" onClick={load} disabled={loading}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}

      <div className="grid gap-3 md:grid-cols-2">
        <label className="block md:col-span-2">
          <span className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>类型</span>
          <select
            value={type}
            onChange={e => setType(e.target.value as LightModelApiType)}
            className="h-8 w-full rounded-md px-2 text-[length:var(--fs-md)]"
            style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }}
          >
            {LIGHT_MODEL_API_TYPE_OPTIONS.map(opt => (
              <option key={opt.value} value={opt.value}>{opt.label} — {opt.hint}</option>
            ))}
          </select>
        </label>

        <label className="block md:col-span-2">
          <span className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>base_url</span>
          <input
            type="text"
            value={baseUrl}
            onChange={e => setBaseUrl(e.target.value)}
            placeholder="https://open.bigmodel.cn/api/paas/v4"
            autoComplete="off"
            spellCheck={false}
            className="h-8 w-full rounded-md px-2.5 text-[length:var(--fs-md)]"
            style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }}
          />
        </label>

        <label className="block md:col-span-2">
          <span className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>model</span>
          <input
            type="text"
            value={model}
            onChange={e => setModel(e.target.value)}
            placeholder={LIGHT_MODEL_API_DEFAULT_MODEL}
            autoComplete="off"
            spellCheck={false}
            className="h-8 w-full rounded-md px-2.5 text-[length:var(--fs-md)]"
            style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }}
          />
        </label>

        <label className="block md:col-span-2">
          <span className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>api_key</span>
          <div className="relative">
            <input
              type={revealedKey || apiKeyInput ? 'text' : 'password'}
              value={apiKeyDisplayValue}
              onChange={e => { setApiKeyInput(e.target.value); setRevealedKey('') }}
              placeholder={apiKeyPlaceholder}
              autoComplete="off"
              spellCheck={false}
              className="h-8 w-full rounded-md px-2.5 pr-9 text-[length:var(--fs-md)]"
              style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }}
            />
            {!revealedKey && (
              <button
                type="button"
                title="查看明文 (30s)"
                onClick={reveal}
                className="absolute right-1 top-1/2 -translate-y-1/2 inline-flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Eye className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </label>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[var(--border-color)] pt-3">
        <button
          type="button"
          onClick={save}
          disabled={saving || loading}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--accent-color)] px-3 text-[length:var(--fs-md)] text-white hover:opacity-90 disabled:opacity-60"
        >
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
          {savedFlash ? '已保存' : '保存'}
        </button>

        <div className="mx-1 h-5 w-px bg-[var(--border-color)]" />

        <button
          type="button"
          onClick={test}
          disabled={testing || saving}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60"
        >
          {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
          测试连接
        </button>
        {testResult && (
          <span
            className="text-[length:var(--fs-sm)] break-all"
            style={{ color: testResult.ok ? 'var(--text-success)' : 'var(--text-danger)' }}
          >
            {testResult.ok ? '✓ ' : '✗ '}{testResult.message}
          </span>
        )}
      </div>
    </section>
  )
}

// ── 模型代理配置 (仅 admin 可见) ──
type ProxyFilesPayload = {
  modelPath: string
  model: string
  modelExists: boolean
  modelError: string
  modelWritable: boolean
  envsPath: string
  envs: string
  envsExists: boolean
  envsError: string
  envsWritable: boolean
}

// 从 proxy_envs.conf 文本解析出 http(s)_proxy 的 协议/地址/端口 三元组.
// 支持的行形如 http_proxy=http://1.2.3.4:8080 (大小写不敏感, 值可带认证 user:pass@).
function parseEnvsProxy(text: string): { scheme: string; host: string; port: string; username: string; password: string } {
  const lines = String(text || '').split(/\r?\n/)
  const pick = (name: string): string => {
    const re = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*['"]?([^'"\n#]+)['"]?`, 'i')
    for (const line of lines) {
      const m = line.match(re)
      if (m) return m[1].trim()
    }
    return ''
  }
  const raw = pick('https_proxy') || pick('HTTPS_PROXY') || pick('http_proxy') || pick('HTTP_PROXY') || ''
  const m = raw.match(/^(https?|socks5):\/\/(?:([^:@/]+)(?::([^@/]*))?@)?([^/:]+):(\d+)/i)
  if (m) return { scheme: m[1].toLowerCase(), username: m[2] || '', password: m[3] || '', host: m[4], port: m[5] }
  return { scheme: 'http', host: '', port: '', username: '', password: '' }
}

// 三元组 → proxy_envs.conf 全文 (覆盖式: http_proxy/https_proxy/no_proxy).
function buildEnvsFile(scheme: string, host: string, port: string, username = '', password = ''): string {
  const auth = username ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@` : ''
  const url = `${scheme}://${auth}${host}:${port}`
  // 每行必须带 export: source 后的变量才会进环境, 被 exec 出去的 codex/claude 子进程继承;
  // 裸 KEY=VALUE 只是 shell 变量, 子进程看不到 (实测坑).
  return [
    `# 模型环境变量代理 (由 管理中心-系统设置-模型代理 维护; 模型代理模式选"环境变量代理"时 source 本文件)`,
    `export http_proxy=${url}`,
    `export https_proxy=${url}`,
    `export HTTP_PROXY=${url}`,
    `export HTTPS_PROXY=${url}`,
    `export no_proxy=localhost,127.0.0.1,::1`,
    `export NO_PROXY=localhost,127.0.0.1,::1`,
    ``,
  ].join('\n')
}

function AdminProxyFilesCard() {
  const [modelText, setModelText] = useState('')
  const [envsText, setEnvsText] = useState('')
  const [meta, setMeta] = useState<ProxyFilesPayload | null>(null)
  const [modelDirty, setModelDirty] = useState(false)
  const [loading, setLoading] = useState(false)
  const [savingModel, setSavingModel] = useState(false)
  const [savedModelFlash, setSavedModelFlash] = useState(false)
  // 环境变量代理三框 (协议/地址/端口) + 保存/测试
  const [scheme, setScheme] = useState('http')
  const [host, setHost] = useState('')
  const [port, setPort] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [envsDirty, setEnvsDirty] = useState(false)
  const [savingEnvs, setSavingEnvs] = useState(false)
  const [savedEnvsFlash, setSavedEnvsFlash] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [error, setError] = useState('')

  const load = async () => {
    setLoading(true)
    try {
      const next = await api('/api/admin/settings/proxy-files') as ProxyFilesPayload
      setMeta(next)
      setModelText(next.model || '')
      setEnvsText(next.envs || '')
      const parsed = parseEnvsProxy(next.envs || '')
      setScheme(parsed.scheme || 'http')
      setHost(parsed.host)
      setPort(parsed.port)
      setUsername(parsed.username || '')
      setPassword(parsed.password || '')
      setModelDirty(false)
      setEnvsDirty(false)
      setTestResult(null)
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])

  const saveModel = async () => {
    setSavingModel(true)
    setError('')
    try {
      const next = await api('/api/admin/settings/proxy-files', {
        method: 'PUT',
        body: JSON.stringify({ model: modelText }),
      }) as Partial<ProxyFilesPayload>
      if (next.model !== undefined) setModelText(next.model)
      if (meta) {
        setMeta({
          ...meta,
          ...(next.modelExists !== undefined ? { modelExists: next.modelExists } : {}),
          ...(next.modelWritable !== undefined ? { modelWritable: next.modelWritable } : {}),
        })
      }
      setModelDirty(false)
      setSavedModelFlash(true)
      window.setTimeout(() => setSavedModelFlash(false), 1500)
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSavingModel(false)
    }
  }

  const saveEnvs = async () => {
    setSavingEnvs(true)
    setError('')
    try {
      const nextText = buildEnvsFile(scheme, host.trim(), port.trim(), username.trim(), password)
      const next = await api('/api/admin/settings/proxy-files', {
        method: 'PUT',
        body: JSON.stringify({ envs: nextText }),
      }) as Partial<ProxyFilesPayload>
      if (next.envs !== undefined) setEnvsText(next.envs)
      if (meta) {
        setMeta({
          ...meta,
          ...(next.envsExists !== undefined ? { envsExists: next.envsExists } : {}),
          ...(next.envsWritable !== undefined ? { envsWritable: next.envsWritable } : {}),
        })
      }
      setEnvsDirty(false)
      setSavedEnvsFlash(true)
      window.setTimeout(() => setSavedEnvsFlash(false), 1500)
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSavingEnvs(false)
    }
  }

  // 测试适配未保存状态: 用当前三框输入值 (而非磁盘文件) 拼代理 URL, 后端子进程 curl cip.cc.
  const testEnvs = async () => {
    setTesting(true)
    setTestResult(null)
    setError('')
    try {
      const r = await api('/api/admin/settings/proxy-envs-test', {
        method: 'POST',
        body: JSON.stringify({ scheme, host: host.trim(), port: port.trim(), username: username.trim(), password }),
      }) as any
      setTestResult({ ok: r?.ok === true, text: r?.ok ? String(r.response || '') : String(r?.error || '测试失败') })
    } catch (e: any) {
      setTestResult({ ok: false, text: e?.message || String(e) })
    } finally {
      setTesting(false)
    }
  }

  const envsFormValid = host.trim().length > 0 && /^\d{1,5}$/.test(port.trim())

  return (
    <section className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>
            模型代理
          </h3>
          <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            模型级代理的两份配置: proxychains (网络层拦截) 与 环境变量代理 (http/https_proxy)
          </div>
        </div>
        <button type="button" onClick={load} disabled={loading}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60">
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </button>
      </div>

      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}

      <div className="grid gap-3 lg:grid-cols-2">
        {/* 左: proxychains conf */}
        <div className="flex flex-col rounded-lg border border-[var(--border-color)] bg-[var(--bg-secondary)] p-3">
          <div className="mb-2 flex items-center justify-between">
            <div>
              <div className="text-[length:var(--fs-lg)] font-medium" style={{ color: 'var(--text-primary)' }}>proxychains 配置</div>
              <div className="break-all text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{meta?.modelPath || '~/proxychains_config_for_llm_models.conf'}</div>
            </div>
            {meta && !meta.modelWritable && (
              <span className="rounded border border-amber-500/40 px-1.5 py-0.5 text-[length:var(--fs-xs)] text-amber-300">
                无写权限
              </span>
            )}
          </div>
          <textarea
            value={modelText}
            onChange={e => { setModelText(e.target.value); setModelDirty(true) }}
            spellCheck={false}
            placeholder={'strict_chain\nproxy_dns\n[ProxyList]\nsocks5 127.0.0.1 1080'}
            className="h-56 w-full resize-y rounded-md p-2 font-mono text-[length:var(--fs-sm)] leading-[1.5]"
            style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }}
          />
          <div className="mt-2 flex items-center gap-2">
            <button type="button" onClick={saveModel} disabled={savingModel || loading || !modelDirty}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--accent-color)] px-3 text-[length:var(--fs-md)] text-white hover:opacity-90 disabled:opacity-60">
              {savingModel ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              {savedModelFlash ? '已确认' : '确认'}
            </button>
            {modelDirty && (
              <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>有未保存的改动</span>
            )}
          </div>
        </div>

        {/* 右: 环境变量代理 */}
        <div className="flex flex-col rounded-lg border border-[var(--border-color)] bg-[var(--bg-secondary)] p-3">
          <div className="mb-2 flex items-center justify-between">
            <div>
              <div className="text-[length:var(--fs-lg)] font-medium" style={{ color: 'var(--text-primary)' }}>环境变量代理 (http_proxy / https_proxy)</div>
              <div className="break-all text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{meta?.envsPath || '~/proxy_envs.conf'}</div>
            </div>
            {meta && !meta.envsWritable && (
              <span className="rounded border border-amber-500/40 px-1.5 py-0.5 text-[length:var(--fs-xs)] text-amber-300">
                无写权限
              </span>
            )}
          </div>
          <div className="grid grid-cols-[100px_1fr_90px] gap-2">
            <label>
              <div className="mb-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>协议</div>
              <select value={scheme} onChange={e => { setScheme(e.target.value); setEnvsDirty(true) }}
                className="h-8 w-full rounded-md border border-[var(--input-border)] bg-[var(--input-bg)] px-1.5 text-[length:var(--fs-md)]"
                style={{ color: 'var(--text-primary)' }}>
                <option value="http">http</option>
                <option value="https">https</option>
                <option value="socks5">socks5</option>
              </select>
            </label>
            <label>
              <div className="mb-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>地址</div>
              <input value={host} onChange={e => { setHost(e.target.value); setEnvsDirty(true) }}
                placeholder="<host>" spellCheck={false}
                className="h-8 w-full rounded-md border border-[var(--input-border)] bg-[var(--input-bg)] px-2 font-mono text-[length:var(--fs-md)]"
                style={{ color: 'var(--text-primary)' }} />
            </label>
            <label>
              <div className="mb-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>端口</div>
              <input value={port} onChange={e => { setPort(e.target.value.replace(/[^\d]/g, '')); setEnvsDirty(true) }}
                placeholder="12321" inputMode="numeric" maxLength={5}
                className="h-8 w-full rounded-md border border-[var(--input-border)] bg-[var(--input-bg)] px-2 font-mono text-[length:var(--fs-md)]"
                style={{ color: 'var(--text-primary)' }} />
            </label>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <label>
              <div className="mb-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>用户名 (可选)</div>
              <input value={username} onChange={e => { setUsername(e.target.value); setEnvsDirty(true) }}
                placeholder="代理认证用户名" spellCheck={false} autoComplete="off"
                className="h-8 w-full rounded-md border border-[var(--input-border)] bg-[var(--input-bg)] px-2 font-mono text-[length:var(--fs-md)]"
                style={{ color: 'var(--text-primary)' }} />
            </label>
            <label>
              <div className="mb-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>密码 (可选)</div>
              <input type="password" value={password} onChange={e => { setPassword(e.target.value); setEnvsDirty(true) }}
                placeholder="代理认证密码" autoComplete="new-password"
                className="h-8 w-full rounded-md border border-[var(--input-border)] bg-[var(--input-bg)] px-2 font-mono text-[length:var(--fs-md)]"
                style={{ color: 'var(--text-primary)' }} />
            </label>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button type="button" onClick={saveEnvs} disabled={savingEnvs || loading || !envsFormValid}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--accent-color)] px-3 text-[length:var(--fs-md)] text-white hover:opacity-90 disabled:opacity-60">
              {savingEnvs ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              {savedEnvsFlash ? '已保存' : '保存'}
            </button>
            <button type="button" onClick={testEnvs} disabled={testing || !envsFormValid}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60">
              {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Activity className="h-3.5 w-3.5" />}
              测试 (访问 cip.cc)
            </button>
            {envsDirty && (
              <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>有未保存的改动 (测试用当前输入值, 无需先保存)</span>
            )}
          </div>
          {testResult && (
            <div className={`mt-2 rounded-md border px-3 py-2 text-[length:var(--fs-sm)] ${testResult.ok
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              : 'border-red-500/25 bg-red-500/10 text-red-400'}`}>
              <div className="mb-0.5 font-medium">{testResult.ok ? '✓ 代理可用' : '✗ 代理不可用'}</div>
              <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono">{testResult.text}</pre>
            </div>
          )}
          <div className="mt-2 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
            保存写入 {meta?.envsPath || '~/proxy_envs.conf'}; 模型代理模式选「环境变量代理」或「环境变量+proxychains」的模型启动时加载. 当前文件内容:
          </div>
          <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-md border border-[var(--border-color)] bg-[var(--input-bg)] p-2 font-mono text-[length:var(--fs-xs)]"
            style={{ color: 'var(--text-secondary)' }}>{envsText || '(空)'}</pre>
        </div>
      </div>
    </section>
  )
}

type ClaudeCodeModelConfig = {
  key: string
  session_model: string
  label: string
  claude_model: string
  settings_file: string
  settings_path: string
  settings_exists: boolean
  enabled: boolean
  updated_at?: string | null
  settings_json?: string
}

type ClaudeCodeModelForm = {
  key: string
  label: string
  claude_model: string
  enabled: boolean
  settings_json: string
}

type CodexModelConfig = {
  key: string
  channel?: string
  session_model: string
  label: string
  codex_model: string
  secret_env_key?: string
  secret_value_set?: boolean
  use_proxy: boolean
  enabled: boolean
  config_path?: string | null
  config_exists?: boolean
  updated_at?: string | null
  config_toml?: string
}

type CodexModelForm = {
  key: string
  label: string
  codex_model: string
  secret_env_key: string
  secret_value: string
  enabled: boolean
  config_toml: string
}

type HarnessModelConfig = {
  key: string
  session_model: string
  label: string
  provider: string
  model: string
  base_url: string
  secret_value_set: boolean
  max_tokens: number | null
  runtime_version: string
  use_proxy: boolean
  enabled: boolean
}

type HarnessModelForm = {
  key: string
  label: string
  provider: string
  model: string
  base_url: string
  secret_value: string
  max_tokens: string
  use_proxy: boolean
  enabled: boolean
}

type BestApiManagedModel = {
  id: string
  display_name: string
  backend: 'codex' | 'claude_code' | 'deepseek_harness'
  harness_id?: 'codex' | 'claude-code' | 'deepseek-harness'
  protocol?: 'openai_responses' | 'anthropic_messages' | 'openai_chat_completions'
  config_profile?: string
  supported_harnesses?: Array<'codex' | 'claude-code' | 'deepseek-harness'>
  key: string
  session_model: string
  endpoints: string[]
  capabilities: string[]
  // 后端实时核对 model-access 后的标注: true=仍在系统配置, false=已被手动删除, null/undefined=未知
  configured?: boolean | null
}

type BestApiConnection = {
  connected: boolean
  default_base_url?: string
  base_url?: string
  api_base_url?: string
  account_username?: string
  account_display_name?: string | null
  key_prefix?: string
  credential_set?: boolean
  catalog_version?: string | null
  integration_schema_version?: number | null
  connected_at?: string
  synced_at?: string
  model_count?: number
  counts?: { codex: number; claude_code: number; deepseek_harness: number }
  models?: BestApiManagedModel[]
  catalog_changed?: boolean
  auto_sync?: {
    enabled: boolean
    running: boolean
    interval_seconds: number
    last_checked_at?: string | null
    last_updated_at?: string | null
    last_error?: string | null
    next_check_at?: string | null
  }
}

type AdminModelsBackend = 'claude-code' | 'codex' | 'deepseek-harness'

function defaultClaudeSettings(model = 'MiniMax-M3') {
  return JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://api.minimaxi.com/anthropic',
      ANTHROPIC_AUTH_TOKEN: '<API_KEY>',
      API_TIMEOUT_MS: '3000000',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ANTHROPIC_MODEL: model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    },
    model,
  }, null, 2)
}

function defaultCodexToml(model = 'gpt-5.5', channel = 'mobiusdefault', secretEnvKey = 'RIGHTCODE_API_KEY') {
  const provider = (channel || 'mobiusdefault').trim() || 'mobiusdefault'
  const envKey = (secretEnvKey || 'RIGHTCODE_API_KEY').trim() || 'RIGHTCODE_API_KEY'
  return [
    `model_provider = "${provider}"`,
    `model = "${model}"`,
    `model_reasoning_effort = "xhigh"`,
    `model_verbosity = "high"`,
    ``,
    `[model_providers.${provider}]`,
    `name = "${provider}"`,
    `base_url = "https://right.codes/codex/v1"`,
    `wire_api = "responses"`,
    `env_key = "${envKey}"`,
    `api_key = "<API_KEY>"`,
  ].join('\n')
}

function emptyClaudeForm(): ClaudeCodeModelForm {
  return {
    key: '',
    label: '',
    claude_model: 'MiniMax-M3',
    enabled: true,
    settings_json: defaultClaudeSettings('MiniMax-M3'),
  }
}

// ── 模型接入向导 · 辅助函数 ─────────────────────────────────────────────
// 第3.5步(隐藏): 从模型真名派生 key/渠道/env_key. 派生规则:
//   ① 只保留英文字母; ② 空则纯随机兜底; ③ 前缀截断 24 字符;
//   ④ 追加 4 位随机小写字母后缀; ⑤ 撞库时重摇(查重含内置 mobiusdefault —
//   POST 是 upsert 语义, 撞上会静默整条覆盖现有配置).
function randomLowerLetters(len: number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz'
  let out = ''
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined
  if (cryptoObj?.getRandomValues) {
    const buf = new Uint32Array(len)
    cryptoObj.getRandomValues(buf)
    for (let i = 0; i < len; i += 1) out += alphabet[buf[i] % alphabet.length]
  } else {
    for (let i = 0; i < len; i += 1) out += alphabet[Math.floor(Math.random() * alphabet.length)]
  }
  return out
}

function deriveModelKeyFromName(modelName: string): string {
  const prefix = String(modelName || '').replace(/[^A-Za-z]/g, '').slice(0, 24)
  return `${prefix || randomLowerLetters(6)}${randomLowerLetters(4)}`
}

// Codex 渠道业务约束为纯英文字母(后端 CODEX_CHANNEL_RE), 派生 key 天然满足.
function deriveCodexEnvKey(channel: string): string {
  const stem = String(channel || '').replace(/[^A-Za-z]/g, '').toUpperCase() || 'MOBIUS'
  return `${stem.slice(0, 24)}_API_KEY`
}

// TOML basic string 转义: 用户输入(模型名/URL/秘钥)拼进 config_toml 模板前必须过这里,
// 否则值里的引号/反斜杠/换行会破坏 TOML 结构或注入任意键.
function escapeTomlString(value: string): string {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, ' ')
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(String(value || '').trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

type WizardHarness = 'claude-code' | 'codex' | 'codex-subscription'

// Codex 订阅通道固定渠道名 (与后端 prepare 端点一致), 走 ChatGPT 订阅认证 (auth.json), 无 api_key.
const CODEX_SUBSCRIPTION_CHANNEL = 'mobiusopenaisubscription'

function isSubscriptionHarness(h: WizardHarness): boolean {
  return h === 'codex-subscription'
}

type ModelWizardState = {
  step: number                    // 普通路径 1..5; 订阅路径 1..6 (3/4/5/6 含义不同)
  label: string                   // 第1步 显示名称
  harness: WizardHarness          // 第2步 Harness
  modelName: string               // 第3步 模型真名 (订阅路径不使用)
  derivedKey: string              // 隐藏3.5步生成结果: 模型 Key / Codex 渠道 (订阅路径固定渠道名)
  baseUrl: string                 // 第4步 URL (订阅路径不使用)
  secret: string                  // 第4步 秘钥 (订阅路径不使用)
  subPrepared: boolean            // 订阅路径: 空配置文件已创建 (进入认证步骤的门槛)
  subAuthMethod: SubAuthMethod    // 订阅路径: 认证方式 (设备码 | 上传 auth.json)
  subModel: string                // 订阅路径: Codex 订阅模型 (sol/terra/luna)
}

function initialWizardState(): ModelWizardState {
  return {
    step: 1,
    label: '',
    harness: 'claude-code',
    modelName: '',
    derivedKey: '',
    baseUrl: '',
    secret: '',
    subPrepared: false,
    subAuthMethod: 'device-code',
    subModel: CODEX_SUBSCRIPTION_MODELS[0],
  }
}

// 普通路径与订阅路径的第 3/4/5 步含义不同, 订阅路径单独给文案.
const WIZARD_STEP_META: { title: string; hint: string }[] = [
  { title: '模型显示名称', hint: '该名称会展示给你和你的同事 (列表/选择器), 不一定是模型真名' },
  { title: '选择 Harness', hint: '向导暂不支持 DeepSeek Harness, 需要时请用文件配置模式' },
  { title: '模型真名', hint: '调用上游 API 时使用的真实模型标识符' },
  { title: '接入地址与秘钥', hint: '上游服务的 base URL 与 API key' },
  { title: '创建', hint: '确认以上信息并创建模型' },
]

const WIZARD_STEP_META_SUBSCRIPTION: { title: string; hint: string }[] = [
  { title: '模型显示名称', hint: '该名称会展示给你和你的同事 (列表/选择器), 不一定是模型真名' },
  { title: '选择 Harness', hint: '向导暂不支持 DeepSeek Harness, 需要时请用文件配置模式' },
  { title: '配置代理网络', hint: 'Codex 订阅需要访问 OpenAI 网络; 按需编辑模型代理配置, 完成后点下一步' },
  { title: '选择模型', hint: '选择 ChatGPT 订阅内的 GPT-6 或 GPT-5.6 家族模型' },
  { title: '选择认证方式', hint: '设备码在线登录, 或直接上传本地已登录的 Codex 认证文件' },
  { title: '登录认证', hint: '在下方终端完成 ChatGPT 设备码登录, 成功后点击"我已登录"' },
  { title: '注册', hint: '把订阅渠道注册进 mobius 模型列表' },
]

// 订阅路径认证方式: 设备码在线登录 | 上传本地 ~/.codex/auth.json.
type SubAuthMethod = 'device-code' | 'upload-auth'
// 订阅渠道可选的 Codex 订阅模型 (ChatGPT 付费计划内的 GPT-6 / GPT-5.6 家族).
const CODEX_SUBSCRIPTION_MODELS = ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'] as const

const WIZARD_TOTAL_STEPS = 5
const WIZARD_TOTAL_STEPS_SUBSCRIPTION = 7

function emptyCodexForm(): CodexModelForm {
  return {
    key: 'mobiusdefault',
    label: '',
    codex_model: 'gpt-5.5',
    secret_env_key: 'RIGHTCODE_API_KEY',
    secret_value: '',
    enabled: true,
    config_toml: defaultCodexToml('gpt-5.5', 'mobiusdefault', 'RIGHTCODE_API_KEY'),
  }
}

function emptyHarnessForm(): HarnessModelForm {
  return {
    key: 'deepseek',
    label: 'DeepSeek Harness',
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    base_url: 'https://api.deepseek.com',
    secret_value: '',
    max_tokens: '8192',
    use_proxy: false,
    enabled: true,
  }
}

// BestAPI 已注入模型清单: 同步成功后明确展示「哪些模型进了系统配置、在会话模型
// 选择器里叫什么、当前是否仍存在」, 避免"同步完成了但不知道能用什么、去哪找".
const BESTAPI_BACKEND_BADGES: Record<BestApiManagedModel['backend'], { label: string; className: string }> = {
  codex: { label: 'Codex', className: 'border-emerald-500/25 bg-emerald-500/5 text-emerald-300' },
  claude_code: { label: 'Claude Code', className: 'border-blue-500/25 bg-blue-500/5 text-blue-300' },
  deepseek_harness: { label: 'DeepSeek Harness', className: 'border-violet-500/25 bg-violet-500/5 text-violet-300' },
}
const BESTAPI_BACKEND_ORDER: BestApiManagedModel['backend'][] = ['claude_code', 'codex', 'deepseek_harness']

function BestApiInjectedModels({ models }: { models: BestApiManagedModel[] }) {
  if (!models.length) return null
  const sorted = [...models].sort((a, b) =>
    BESTAPI_BACKEND_ORDER.indexOf(a.backend) - BESTAPI_BACKEND_ORDER.indexOf(b.backend)
    || a.display_name.localeCompare(b.display_name))
  const missingCount = models.filter((model) => model.configured === false).length
  return (
    <div className="border-t border-blue-500/15 px-3.5 pb-3.5 pt-2.5">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="text-[length:var(--fs-sm)] font-medium" style={{ color: 'var(--text-secondary)' }}>
          已注入系统配置的模型 · {models.length} 个
        </span>
        <span className="text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
          已持久写入模型配置，会话模型选择器中以「名称 · BestAPI」长期可用，选择即用
        </span>
      </div>
      <div className="max-h-72 overflow-y-auto rounded-md border border-[var(--border-color)]" style={{ background: 'var(--bg-card)' }}>
        {sorted.map((model) => {
          const badge = BESTAPI_BACKEND_BADGES[model.backend]
          const harnessNote = (model.supported_harnesses || []).length > 1
            ? `兼容 Harness: ${(model.supported_harnesses || []).join(' / ')}` : ''
          return (
            <div key={`${model.backend}:${model.key}`}
              className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-[var(--border-color)] px-2.5 py-1.5 text-[length:var(--fs-sm)] last:border-b-0">
              <span className={`flex-shrink-0 rounded border px-1.5 py-0.5 text-[length:var(--fs-xs)] ${badge.className}`}>{badge.label}</span>
              <span className="min-w-0 max-w-[240px] truncate font-medium" title={model.display_name}
                style={{ color: 'var(--text-primary)' }}>{model.display_name}</span>
              <span className="min-w-0 max-w-[220px] truncate font-mono text-[length:var(--fs-xs)]" title={model.id}
                style={{ color: 'var(--text-muted)' }}>{model.id}</span>
              <span className="ml-auto flex-shrink-0 font-mono text-[length:var(--fs-xs)]" title={`会话模型选择器标识: ${model.session_model}`}
                style={{ color: 'var(--text-secondary)' }}>{model.session_model}</span>
              {model.configured === false
                ? <span className="flex-shrink-0 rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[length:var(--fs-xs)] text-amber-300"
                    title="该模型不在当前系统配置中（可能被手动删除），点击「立即同步全部模型」可恢复">配置缺失</span>
                : model.configured
                  ? <span className="flex-shrink-0 rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[length:var(--fs-xs)] text-emerald-300"
                      title={harnessNote || '已在系统配置中，会话模型选择器可用'}>已注入</span>
                  : null}
            </div>
          )
        })}
      </div>
      {missingCount > 0 && (
        <div className="mt-1.5 text-[length:var(--fs-xs)] text-amber-300">
          {missingCount} 个模型不在当前系统配置中（可能被手动删除），点击「立即同步全部模型」可恢复。
        </div>
      )}
    </div>
  )
}

function BestApiSubscriptionPanel({ onSynced }: { onSynced: () => void }) {
  const [connection, setConnection] = useState<BestApiConnection>({ connected: false })
  const [baseUrl, setBaseUrl] = useState('https://8.130.13.45:3333')
  const [apiKey, setApiKey] = useState('')
  const [showApiKey, setShowApiKey] = useState(false)
  const [reconfigure, setReconfigure] = useState(false)
  const [loading, setLoading] = useState(true)
  const [working, setWorking] = useState<'connect' | 'sync' | 'remove' | null>(null)
  const [error, setError] = useState('')
  const catalogVersionRef = useRef<string | null>(null)

  const load = async (quiet = false) => {
    if (!quiet) setLoading(true)
    try {
      const result = await api('/api/admin/model-access/bestapi') as BestApiConnection
      const previousVersion = catalogVersionRef.current
      setConnection(result?.connected ? result : { connected: false })
      if (result?.base_url || result?.default_base_url) {
        setBaseUrl((result.base_url || result.default_base_url) as string)
      }
      catalogVersionRef.current = result?.catalog_version || null
      if (quiet && previousVersion && result?.catalog_version && previousVersion !== result.catalog_version) onSynced()
      if (!quiet) setError('')
    } catch (e: any) {
      if (!quiet) setError(e?.message || String(e))
    } finally {
      if (!quiet) setLoading(false)
    }
  }

  useEffect(() => {
    void load()
    const timer = window.setInterval(() => { void load(true) }, 30_000)
    return () => window.clearInterval(timer)
  }, [])

  const connect = async () => {
    setWorking('connect')
    try {
      const result = await api('/api/admin/model-access/bestapi/connect', {
        method: 'POST',
        body: JSON.stringify({ base_url: baseUrl, api_key: apiKey }),
      }) as BestApiConnection
      setConnection(result)
      catalogVersionRef.current = result.catalog_version || null
      setApiKey('')
      setShowApiKey(false)
      setReconfigure(false)
      setError('')
      onSynced()
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setWorking(null)
    }
  }

  const sync = async () => {
    setWorking('sync')
    try {
      const result = await api('/api/admin/model-access/bestapi/sync', {
        method: 'POST',
        body: JSON.stringify({}),
      }) as BestApiConnection
      setConnection(result)
      catalogVersionRef.current = result.catalog_version || null
      setError('')
      onSynced()
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setWorking(null)
    }
  }

  // 一键删除: 清空该连接注入的全部模型并断开连接 (否则自动同步会立刻把模型加回来).
  const removeAll = async () => {
    const count = connection.model_count || (connection.models || []).length
    if (!window.confirm(`确定删除 BestAPI 注入的全部 ${count} 个模型吗？\n\n这些模型会从 Mobius 模型配置中移除，连接状态一并清除（不再自动同步）。手动创建的模型不受影响。`)) return
    setWorking('remove')
    try {
      await api('/api/admin/model-access/bestapi/models', { method: 'DELETE' })
      setConnection({ connected: false })
      catalogVersionRef.current = null
      setError('')
      onSynced()
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setWorking(null)
    }
  }

  const counts = connection.counts || { codex: 0, claude_code: 0, deepseek_harness: 0 }
  const supportedHarnesses = new Set(
    (connection.models || []).flatMap((model) => model.supported_harnesses || []),
  )
  const autoSync = connection.auto_sync
  const deployedHttpAlias = /^http:\/\/8\.130\.13\.45:3333(?:\/|$)/i.test(baseUrl.trim())
  const insecureRemoteHttp = /^http:\/\//i.test(baseUrl.trim())
    && !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(baseUrl.trim())
  const inputClass = 'h-9 w-full rounded-md border border-[var(--input-border)] bg-[var(--bg-card)] px-2 text-[length:var(--fs-md)] text-[var(--text-primary)] outline-none'
  const connectedView = connection.connected && !reconfigure

  return (
    <div className="mb-4 overflow-hidden rounded-lg border border-blue-500/25 bg-blue-500/[0.04]">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-blue-500/15 px-3.5 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg bg-blue-500/15 text-blue-400">
            <Sparkles className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h4 className="text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>BestAPI 订阅</h4>
              {connectedView && <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-[length:var(--fs-xs)] text-emerald-400">已连接</span>}
            </div>
            <div className="truncate text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              使用 API Key 读取全部可用模型与 Harness 契约，并自动配置到 Mobius
            </div>
          </div>
        </div>
        {loading && <Loader2 className="h-4 w-4 animate-spin text-blue-400" />}
      </div>

      {error && (
        <div className="mx-3.5 mt-3 flex items-start gap-2 rounded-md border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}

      {connectedView ? (
        <>
        <div className={`grid gap-3 p-3.5 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center ${(connection.models || []).length ? 'pb-2' : ''}`}>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[length:var(--fs-md)]">
              {connection.account_username && <span style={{ color: 'var(--text-primary)' }}>
                <span style={{ color: 'var(--text-muted)' }}>Key 身份：</span>
                {connection.account_display_name || connection.account_username}
              </span>}
              <span className="truncate" style={{ color: 'var(--text-secondary)' }}>{connection.base_url}</span>
              <span style={{ color: 'var(--text-muted)' }}>Key {connection.key_prefix || '已配置'}…</span>
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5 text-[length:var(--fs-xs)]">
              <span className="rounded border border-blue-500/20 bg-blue-500/5 px-2 py-1 text-blue-300">全部 {connection.model_count || 0}</span>
              {connection.integration_schema_version === 1 && (
                <span className="rounded border border-emerald-500/20 bg-emerald-500/5 px-2 py-1 text-emerald-300">
                  Harness 契约 v1
                </span>
              )}
              {autoSync?.enabled && (
                <span className="rounded border border-cyan-500/20 bg-cyan-500/5 px-2 py-1 text-cyan-300">
                  自动同步 · 每 {Math.max(1, Math.round(autoSync.interval_seconds / 60))} 分钟
                </span>
              )}
              <span className="rounded border px-2 py-1" style={{ color: 'var(--text-muted)', borderColor: 'var(--border-color)' }}>Codex {counts.codex}</span>
              <span className="rounded border px-2 py-1" style={{ color: 'var(--text-muted)', borderColor: 'var(--border-color)' }}>Claude Code {counts.claude_code}</span>
              <span className="rounded border px-2 py-1" style={{ color: 'var(--text-muted)', borderColor: 'var(--border-color)' }}>DeepSeek Harness {counts.deepseek_harness}</span>
              {supportedHarnesses.size > 0 && (
                <span className="px-1 py-1" style={{ color: 'var(--text-muted)' }}>
                  服务支持 {Array.from(supportedHarnesses).join(' / ')}
                </span>
              )}
              {connection.synced_at && <span className="px-1 py-1" style={{ color: 'var(--text-muted)' }}>上次同步 {new Date(connection.synced_at).toLocaleString()}</span>}
              {autoSync?.last_checked_at && (
                <span className="px-1 py-1" style={{ color: 'var(--text-muted)' }}>
                  上次目录检查 {new Date(autoSync.last_checked_at).toLocaleString()}
                </span>
              )}
            </div>
            {autoSync?.last_error && (
              <div className="mt-2 rounded border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[length:var(--fs-sm)] text-amber-300">
                自动同步失败，将在下个周期重试：{autoSync.last_error}
              </div>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => { setApiKey(''); setShowApiKey(false); setReconfigure(true) }} disabled={!!working}
              className="inline-flex h-9 items-center rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-60"
              style={{ color: 'var(--text-secondary)' }}>
              重新配置 Key
            </button>
            <button type="button" onClick={sync} disabled={!!working}
              className="inline-flex h-9 items-center gap-1.5 rounded-md bg-blue-600 px-3 text-[length:var(--fs-md)] font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-60">
              {working === 'sync' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              立即同步全部模型
            </button>
            <button type="button" onClick={removeAll} disabled={!!working || !(connection.model_count || (connection.models || []).length)}
              title="删除 BestAPI 注入的全部模型并断开连接"
              className="inline-flex h-9 items-center gap-1.5 rounded-md border border-red-500/40 px-3 text-[length:var(--fs-md)] font-medium text-red-400 transition-colors hover:bg-red-500/10 disabled:opacity-60">
              {working === 'remove' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
              删除全部模型
            </button>
          </div>
        </div>
        <BestApiInjectedModels models={connection.models || []} />
        </>
      ) : (
        <div className="p-3.5">
          <div className="grid gap-2 md:grid-cols-[1.1fr_1.4fr_auto] md:items-end">
            <label className="min-w-0">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>BestAPI 服务地址</div>
              <input className={inputClass} value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder="https://8.130.13.45:3333" />
            </label>
            <label className="min-w-0">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>BestAPI API Key</div>
              <div className="relative">
                <input className={`${inputClass} pr-9`} type={showApiKey ? 'text' : 'password'} value={apiKey}
                  onChange={e => setApiKey(e.target.value)} autoComplete="new-password" placeholder="sk-..." />
                <button type="button" onClick={() => setShowApiKey(v => !v)} title={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                  className="absolute right-0 top-0 flex h-9 w-9 items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                  {showApiKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
            </label>
            <button type="button" onClick={connect} disabled={!!working || !baseUrl.trim() || !apiKey.trim()}
              className="inline-flex h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-blue-600 px-3 text-[length:var(--fs-md)] font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-60">
              {working === 'connect' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Shield className="h-3.5 w-3.5" />}
              验证并同步
            </button>
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
            <span>验证成功后立即导入全部模型，后台默认每分钟检查目录版本并自动同步；API Key 仅保存到 Mobius 服务端本地模型配置。</span>
            {connection.connected && <button type="button" onClick={() => { setApiKey(''); setShowApiKey(false); setReconfigure(false) }} className="text-blue-400 hover:text-blue-300">取消重新配置</button>}
          </div>
          {deployedHttpAlias && (
            <div className="mt-2 rounded border border-blue-500/25 bg-blue-500/10 px-2.5 py-1.5 text-[length:var(--fs-xs)] text-blue-300">
              该部署端口实际使用 HTTPS；提交时会自动转换为 https://8.130.13.45:3333。
            </div>
          )}
          {insecureRemoteHttp && !deployedHttpAlias && (
            <div className="mt-2 rounded border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[length:var(--fs-xs)] text-amber-300">
              公网 HTTP 会明文传输 API Key，建议改用 HTTPS。
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ── 模型接入向导 · 组件 ─────────────────────────────────────────────────
// 5 步向导: 显示名称 → Harness → 模型真名 → (隐藏3.5 派生 key/渠道/env_key, 查重)
//           → URL+秘钥 → 调旧后端 API 创建. 生成的模型与文件配置模式完全同构,
// 可在文件配置 Tab 里继续编辑/删除.
// ── 订阅路径第3步: 配置代理网络 ─────────────────────────────────────────
// 复刻 管理中心-系统设置-Proxychains 配置-模型(LLM) 的编辑卡片 (同一 GET/PUT proxy-files
// 端点, 只编辑 model 一侧), 并提供"创建订阅配置文件"动作 (点下一步时由父级统一触发).
function SubscriptionProxyStep({ prepared, onPrepared }: { prepared: boolean; onPrepared: () => void }) {
  const [proxyOn, setProxyOn] = useState(false)
  const [scheme, setScheme] = useState('http')
  const [host, setHost] = useState('')
  const [port, setPort] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [meta, setMeta] = useState<ProxyFilesPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [error, setError] = useState('')
  const [savedFlash, setSavedFlash] = useState(false)
  const [touched, setTouched] = useState(false)

  // 挂载即拉当前 proxy_envs.conf: 有已配置代理则默认开开关并回填三框.
  useEffect(() => {
    ;(async () => {
      setLoading(true)
      try {
        const next = await api('/api/admin/settings/proxy-files') as ProxyFilesPayload
        setMeta(next)
        const parsed = parseEnvsProxy(next.envs || '')
        if (parsed.host) {
          setScheme(parsed.scheme || 'http')
          setHost(parsed.host)
          setPort(parsed.port)
          setUsername(parsed.username || '')
          setPassword(parsed.password || '')
          setProxyOn(true)
        }
      } catch { /* 后续保存/测试会再报错, 这里静默 */ } finally {
        setLoading(false)
      }
    })()
  }, [])

  const envsFormValid = host.trim().length > 0 && /^\d{1,5}$/.test(port.trim())

  // 保存: 写 proxy_envs.conf (开启且填写完整时); 并把订阅渠道代理模式设为 环境变量代理.
  const save = async () => {
    setSaving(true)
    setError('')
    try {
      if (proxyOn) {
        if (!envsFormValid) throw new Error('开启代理时需要完整的 协议/地址/端口')
        await api('/api/admin/settings/proxy-files', {
          method: 'PUT',
          body: JSON.stringify({ envs: buildEnvsFile(scheme, host.trim(), port.trim(), username.trim(), password) }),
        })
      }
      // 自动联动: 订阅渠道的模型代理模式 → 环境变量代理 (开启) / 直连 (关闭).
      await api('/api/admin/settings/model-prompt-limits', {
        method: 'PUT',
        body: JSON.stringify({ model: `codex:${CODEX_SUBSCRIPTION_CHANNEL}`, proxyMode: proxyOn ? 'env' : 'direct' }),
      })
      setSavedFlash(true)
      setTouched(false)
      window.setTimeout(() => setSavedFlash(false), 1500)
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  const testEnvs = async () => {
    setTesting(true)
    setTestResult(null)
    setError('')
    try {
      const r = await api('/api/admin/settings/proxy-envs-test', {
        method: 'POST',
        body: JSON.stringify({ scheme, host: host.trim(), port: port.trim(), username: username.trim(), password }),
      }) as any
      setTestResult({ ok: r?.ok === true, text: r?.ok ? String(r.response || '') : String(r?.error || '测试失败') })
    } catch (e: any) {
      setTestResult({ ok: false, text: e?.message || String(e) })
    } finally {
      setTesting(false)
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-col rounded-lg border border-[var(--border-color)] bg-[var(--bg-secondary)] p-3">
        <div className="mb-2 flex items-center justify-between">
          <div>
            <div className="text-[length:var(--fs-lg)] font-medium" style={{ color: 'var(--text-primary)' }}>模型代理 · 环境变量 (http_proxy / https_proxy)</div>
            <div className="break-all text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              {meta?.envsPath || '~/proxy_envs.conf'}; Codex 订阅走环境变量代理 (proxychains 对 codex 无效)
            </div>
          </div>
          <ToggleSwitch
            checked={proxyOn}
            disabled={loading || saving}
            loading={saving}
            onChange={next => { setProxyOn(next); setTouched(true) }}
            switchPosition="end"
            activeColor="var(--text-success)" />
        </div>
        {proxyOn && (
          <>
            <div className="grid grid-cols-[100px_1fr_90px] gap-2">
              <label>
                <div className="mb-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>协议</div>
                <select value={scheme} onChange={e => { setScheme(e.target.value); setTouched(true) }}
                  className="h-8 w-full rounded-md border border-[var(--input-border)] bg-[var(--input-bg)] px-1.5 text-[length:var(--fs-md)]"
                  style={{ color: 'var(--text-primary)' }}>
                  <option value="http">http</option>
                  <option value="https">https</option>
                  <option value="socks5">socks5</option>
                </select>
              </label>
              <label>
                <div className="mb-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>地址</div>
                <input value={host} onChange={e => { setHost(e.target.value); setTouched(true) }}
                  placeholder="<host>" spellCheck={false}
                  className="h-8 w-full rounded-md border border-[var(--input-border)] bg-[var(--input-bg)] px-2 font-mono text-[length:var(--fs-md)]"
                  style={{ color: 'var(--text-primary)' }} />
              </label>
              <label>
                <div className="mb-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>端口</div>
                <input value={port} onChange={e => { setPort(e.target.value.replace(/[^\d]/g, '')); setTouched(true) }}
                  placeholder="12321" inputMode="numeric" maxLength={5}
                  className="h-8 w-full rounded-md border border-[var(--input-border)] bg-[var(--input-bg)] px-2 font-mono text-[length:var(--fs-md)]"
                  style={{ color: 'var(--text-primary)' }} />
              </label>
            </div>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <label>
                <div className="mb-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>用户名 (可选)</div>
                <input value={username} onChange={e => { setUsername(e.target.value); setTouched(true) }}
                  placeholder="代理认证用户名" spellCheck={false} autoComplete="off"
                  className="h-8 w-full rounded-md border border-[var(--input-border)] bg-[var(--input-bg)] px-2 font-mono text-[length:var(--fs-md)]"
                  style={{ color: 'var(--text-primary)' }} />
              </label>
              <label>
                <div className="mb-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>密码 (可选)</div>
                <input type="password" value={password} onChange={e => { setPassword(e.target.value); setTouched(true) }}
                  placeholder="代理认证密码" autoComplete="new-password"
                  className="h-8 w-full rounded-md border border-[var(--input-border)] bg-[var(--input-bg)] px-2 font-mono text-[length:var(--fs-md)]"
                  style={{ color: 'var(--text-primary)' }} />
              </label>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button type="button" onClick={testEnvs} disabled={testing || !envsFormValid}
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60">
                {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Activity className="h-3.5 w-3.5" />}
                测试 (访问 cip.cc)
              </button>
              <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>测试用当前输入值, 无需先保存</span>
            </div>
            {testResult && (
              <div className={`mt-2 rounded-md border px-3 py-2 text-[length:var(--fs-sm)] ${testResult.ok
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : 'border-red-500/25 bg-red-500/10 text-red-400'}`}>
                <div className="mb-0.5 font-medium">{testResult.ok ? '✓ 代理可用' : '✗ 代理不可用'}</div>
                <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono">{testResult.text}</pre>
              </div>
            )}
          </>
        )}
        <div className="mt-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
          {proxyOn
            ? '保存后自动把本订阅渠道的代理模式设为「环境变量代理」, 并写入全局 proxy_envs.conf (系统设置-模型代理 同一份文件).'
            : '关闭时保存会把本订阅渠道的代理模式设为「直连」.'}
        </div>
      </div>
      <div className="rounded-lg border border-[var(--border-color)] bg-[var(--input-bg)] px-3 py-2.5 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
        <div className="flex items-center gap-2">
          {prepared ? <CircleCheck className="h-4 w-4 text-emerald-400" /> : <FileText className="h-4 w-4 text-[var(--text-muted)]" />}
          <span className="font-mono text-[length:var(--fs-sm)]">~/.codex/{CODEX_SUBSCRIPTION_CHANNEL}.config.toml</span>
          {prepared
            ? <span className="text-[length:var(--fs-sm)] text-emerald-400">已创建</span>
            : <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>点"下一步"时自动创建</span>}
        </div>
      </div>
      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}
      <div className="flex items-center gap-2">
        <button type="button" onClick={save} disabled={saving || loading}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-3 text-[length:var(--fs-md)] font-medium text-white hover:bg-blue-500 disabled:opacity-60">
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
          {savedFlash ? '已保存' : '保存代理配置'}
        </button>
        {touched && <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>有未保存的改动</span>}
      </div>
    </div>
  )
}
function SubscriptionAuthMethodStep({
  method, onMethodChange,
}: { method: SubAuthMethod; onMethodChange: (m: SubAuthMethod) => void }) {
  const options: Array<{ k: SubAuthMethod; name: string; desc: string; icon: ReactNode }> = [
    {
      k: 'device-code',
      name: '设备码认证',
      desc: '服务器在线发起 ChatGPT 设备码登录, 在终端里完成认证',
      icon: <Terminal className="h-4 w-4 text-emerald-400" />,
    },
    {
      k: 'upload-auth',
      name: '上传本地认证文件',
      desc: '本地已 codex login 的机器上取 ~/.codex/auth.json 上传, 免在线登录',
      icon: <Upload className="h-4 w-4 text-blue-400" />,
    },
  ]
  return (
    <div className="space-y-3">
      <div className="mb-1.5 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>选择认证方式</div>
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map(opt => {
          const active = method === opt.k
          return (
            <button key={opt.k} type="button" onClick={() => onMethodChange(opt.k)}
              className="rounded-lg border p-3 text-left transition-colors"
              style={{
                borderColor: active ? 'rgba(59,130,246,0.55)' : 'var(--border-color)',
                background: active ? 'rgba(59,130,246,0.08)' : 'var(--bg-card)',
              }}>
              <div className="flex items-center gap-2 text-[length:var(--fs-lg)] font-medium" style={{ color: 'var(--text-primary)' }}>
                {opt.icon}{opt.name}
                {active && <Check className="h-3.5 w-3.5 text-blue-400" />}
              </div>
              <div className="mt-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{opt.desc}</div>
            </button>
          )
        })}
      </div>
      {method === 'upload-auth' && (
        <div className="rounded-lg border border-[var(--border-color)] bg-[var(--input-bg)] px-3 py-2.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
          上传后凭据写入服务器 <span className="font-mono">~/.codex/auth.json</span>; 本地文件路径:
          <div className="mt-1 font-mono" style={{ color: 'var(--text-secondary)' }}>Windows: %USERPROFILE%\.codex\auth.json</div>
          <div className="font-mono" style={{ color: 'var(--text-secondary)' }}>macOS / Linux: ~/.codex/auth.json</div>
        </div>
      )}
    </div>
  )
}

// ── 订阅路径第4步: 选择订阅模型 ─────────────────────────────────────────
// GPT-6 / GPT-5.6 家族四选一; 注册后仍可在文件配置 Tab 改 codex_model.
function SubscriptionModelStep({ model, onModelChange }: { model: string; onModelChange: (m: string) => void }) {
  const descs: Record<string, string> = {
    'gpt-6-astra': '最强型 · 复杂任务与高难度编码',
    'gpt-5.6-sol': '均衡型 · 日常编码首选',
    'gpt-5.6-terra': '强力型 · 复杂任务推理',
    'gpt-5.6-luna': '轻快型 · 低延迟会话',
  }
  return (
    <div className="space-y-3">
      <div className="mb-1.5 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>选择订阅模型</div>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {CODEX_SUBSCRIPTION_MODELS.map(m => {
          const active = model === m
          return (
            <button key={m} type="button" onClick={() => onModelChange(m)}
              className="rounded-lg border p-3 text-left transition-colors"
              style={{
                borderColor: active ? 'rgba(59,130,246,0.55)' : 'var(--border-color)',
                background: active ? 'rgba(59,130,246,0.08)' : 'var(--bg-card)',
              }}>
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>{m}</span>
                {active && <Check className="h-3.5 w-3.5 text-blue-400" />}
              </div>
              <div className="mt-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{descs[m] || ''}</div>
            </button>
          )
        })}
      </div>
      <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
        ChatGPT 付费订阅内的 GPT-6 / GPT-5.6 家族模型; 注册后可在"文件配置"Tab 修改 codex_model.
      </div>
    </div>
  )
}

// ── 订阅路径第6步 (登录·上传方式): 上传 auth.json ─────────────────────────
// 读文件 → POST upload-auth 端点校验并落盘. 上传成功后"下一步"放行 (gate 在父级 stepValid).
function SubscriptionUploadAuthStep({ onUploaded }: { onUploaded: () => void }) {
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)
  const [fileInfo, setFileInfo] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)

  const upload = async (file: File) => {
    setUploading(true)
    setError('')
    try {
      const text = await file.text()
      let parsed: any
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new Error('文件不是合法的 JSON, 请确认上传的是 codex login 产生的 auth.json')
      }
      const row = await api('/api/admin/model-access/codex-subscription/upload-auth', {
        method: 'POST',
        body: JSON.stringify(parsed),
      }) as any
      setFileInfo(row?.auth_file || '~/.codex/auth.json')
      setDone(true)
      onUploaded()
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setUploading(false)
    }
  }

  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-blue-500/30 bg-blue-500/8 px-3 py-2.5 text-[length:var(--fs-md)]" style={{ color: 'var(--text-primary)' }}>
        <div className="font-medium">上传本地 Codex 认证文件</div>
        <div className="mt-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
          在本地已 <span className="font-mono">codex login</span> 的机器上找到{' '}
          <span className="font-mono">~/.codex/auth.json</span>, 上传到服务器完成认证。
          文件包含访问令牌, 请勿通过聊天工具传输。
        </div>
      </div>
      <input ref={inputRef} type="file" accept=".json,application/json" className="hidden"
        onChange={e => {
          const f = e.target.files?.[0]
          if (f) upload(f)
          e.target.value = ''
        }} />
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => inputRef.current?.click()} disabled={uploading}
          className="inline-flex h-9 items-center gap-1.5 rounded-md bg-blue-600 px-4 text-[length:var(--fs-md)] font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-60">
          {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
          {uploading ? '上传中…' : '选择 auth.json 上传'}
        </button>
        {done && (
          <span className="inline-flex items-center gap-1 text-[length:var(--fs-md)] text-emerald-400">
            <CircleCheck className="h-3.5 w-3.5" />已上传 {fileInfo}
          </span>
        )}
      </div>
      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}
    </div>
  )
}

function ModelAccessWizard({ onCreated }: { onCreated?: () => void }) {
  const [wizard, setWizard] = useState<ModelWizardState>(() => initialWizardState())
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')
  const [created, setCreated] = useState<{ key: string; session_model: string } | null>(null)
  const [testingModel, setTestingModel] = useState(false)
  const [modelTestResult, setModelTestResult] = useState<{ ok: boolean; text: string } | null>(null)
  const modelTestVersion = useRef(0)
  const [revealSecret, setRevealSecret] = useState(false)
  // 订阅路径第6步 (登录·上传方式): auth.json 已成功上传才放行"下一步". 设备码方式靠"我已登录"自证.
  const [subAuthUploaded, setSubAuthUploaded] = useState(false)

  const patch = (next: Partial<ModelWizardState>) => setWizard(w => ({ ...w, ...next }))

  const sub = isSubscriptionHarness(wizard.harness)
  const totalSteps = sub ? WIZARD_TOTAL_STEPS_SUBSCRIPTION : WIZARD_TOTAL_STEPS
  const stepMetaList = sub ? WIZARD_STEP_META_SUBSCRIPTION : WIZARD_STEP_META
  const stepMeta = stepMetaList[wizard.step - 1] || stepMetaList[0]

  // 各步通过才能"下一步". 订阅路径与普通路径的步骤含义不同.
  const stepValid = useMemo(() => {
    switch (wizard.step) {
      case 1: return wizard.label.trim().length > 0 && wizard.label.trim().length <= 80
      case 2: return wizard.harness === 'claude-code' || wizard.harness === 'codex' || sub
      // 订阅路径第3步恒可点"下一步"(点击时才调 prepare 落盘占位文件); subPrepared 仅用于回显状态,
      // 不能作为 gate — 否则按钮被禁用而 subPrepared 又只在点击后才置 true, 死锁.
      case 3: return sub ? true
        : wizard.modelName.trim().length > 0 && wizard.modelName.trim().length <= 160 && !/[\r\n"]/.test(wizard.modelName.trim())
      // 订阅路径第4步 (选择模型) / 第5步 (认证方式) 恒可点 — 三选一与二选一总是有值.
      case 4: return sub ? true
        : isValidHttpUrl(wizard.baseUrl) && wizard.secret.trim().length > 0
      case 5: return sub ? true
        : true
      // 订阅路径第6步 (登录认证): 设备码由用户点"我已登录"自证放行; 上传方式必须上传成功.
      case 6: return sub ? (wizard.subAuthMethod !== 'upload-auth' || subAuthUploaded)
        : true
      default: return false
    }
  }, [wizard, sub, subAuthUploaded])

  const stepError = useMemo(() => {
    if (wizard.step === 1 && wizard.label.trim()) {
      if (wizard.label.trim().length > 80) return '显示名称最多 80 个字符'
    }
    if (wizard.step === 3 && !sub && wizard.modelName.trim()) {
      if (wizard.modelName.trim().length > 160) return '模型真名最多 160 个字符'
      if (/[\r\n"]/.test(wizard.modelName.trim())) return '模型真名不能包含引号或换行'
    }
    if (wizard.step === 4 && !sub && wizard.baseUrl.trim() && !isValidHttpUrl(wizard.baseUrl)) {
      return 'URL 必须是合法的 http/https 地址 (例如 https://api.example.com/anthropic)'
    }
    return ''
  }, [wizard, sub])

  // 进入第4步时执行隐藏的 3.5 步: 派生 key 并查重.
  // 撞库时重摇(最多 8 次); 仍撞则留在当前步让用户改模型真名. 查重含内置 mobiusdefault —
  // 后端 POST 是 upsert 语义, 撞上会静默覆盖现有配置.
  const deriveUniqueKey = async (): Promise<string | null> => {
    const endpoint = wizard.harness === 'codex' ? '/api/admin/model-access/codex' : '/api/admin/model-access/claude-code'
    let existingKeys: string[] = []
    try {
      const rows = await api(endpoint) as any[]
      existingKeys = (Array.isArray(rows) ? rows : []).map(r => String(r?.key || ''))
    } catch {
      // 查重接口失败不阻断: 保留随机后缀(4^4=45万空间), 创建时后端仍会正常落库.
    }
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = deriveModelKeyFromName(wizard.modelName)
      if (!existingKeys.includes(candidate)) return candidate
    }
    return null
  }

  const nextStep = async () => {
    setError('')
    if (sub) {
      // ── 订阅路径 ──
      if (wizard.step === 3) {
        // 3 → 4: 调 prepare 端点确保 ~/.codex/mobiusopenaisubscription.config.toml 存在.
        setCreating(true)
        try {
          await api('/api/admin/model-access/codex-subscription/prepare', { method: 'POST' })
          setWizard(w => ({ ...w, subPrepared: true, derivedKey: CODEX_SUBSCRIPTION_CHANNEL, step: 4 }))
        } catch (e: any) {
          setError(e?.message || String(e))
        } finally {
          setCreating(false)
        }
        return
      }
      if (wizard.step >= WIZARD_TOTAL_STEPS_SUBSCRIPTION) return
      setWizard(w => ({ ...w, step: w.step + 1 }))
      return
    }
    if (wizard.step === 3) {
      // 3 → 4 之间插入隐藏的 3.5 步.
      setCreating(true)
      try {
        const key = await deriveUniqueKey()
        if (!key) {
          setError('无法生成唯一的模型 Key, 请修改模型真名后重试 (派生前缀与现有模型冲突)')
          return
        }
        patch({ derivedKey: key })
        setWizard(w => ({ ...w, derivedKey: key, step: 4 }))
      } catch (e: any) {
        setError(e?.message || String(e))
      } finally {
        setCreating(false)
      }
      return
    }
    if (wizard.step >= WIZARD_TOTAL_STEPS) return
    setWizard(w => ({ ...w, step: w.step + 1 }))
  }

  const prevStep = () => {
    setError('')
    if (wizard.step <= 1) return
    setWizard(w => ({ ...w, step: w.step - 1 }))
  }

  const reset = () => {
    modelTestVersion.current += 1
    setTestingModel(false)
    setModelTestResult(null)
    setWizard(initialWizardState())
    setError('')
    setCreated(null)
    setRevealSecret(false)
  }

  const testCreatedModel = async () => {
    if (!created || testingModel) return
    const version = ++modelTestVersion.current
    setTestingModel(true)
    setModelTestResult(null)
    try {
      const result = await api('/api/admin/model-access/test', {
        method: 'POST', body: JSON.stringify({ session_model: created.session_model }),
      }) as { ok: boolean; text: string }
      if (version === modelTestVersion.current) setModelTestResult(result)
    } catch (e: any) {
      if (version === modelTestVersion.current) setModelTestResult({ ok: false, text: e?.message || String(e) })
    } finally {
      if (version === modelTestVersion.current) setTestingModel(false)
    }
  }

  // 第5步: 组装 payload 调旧后端 API. settings/TOML 均由向导字段模板化生成,
  // 用户后续可在文件配置 Tab 微调 (wire_api / 超时等).
  const createModel = async () => {
    setCreating(true)
    setError('')
    try {
      const label = wizard.label.trim()
      const modelName = wizard.modelName.trim()
      const baseUrl = wizard.baseUrl.trim().replace(/\/+$/, '')
      const secret = wizard.secret.trim()
      if (wizard.harness === 'claude-code') {
        const settings = {
          env: {
            ANTHROPIC_BASE_URL: baseUrl,
            ANTHROPIC_AUTH_TOKEN: secret,
            API_TIMEOUT_MS: '3000000',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            ANTHROPIC_MODEL: modelName,
            ANTHROPIC_DEFAULT_SONNET_MODEL: modelName,
            ANTHROPIC_DEFAULT_OPUS_MODEL: modelName,
            ANTHROPIC_DEFAULT_HAIKU_MODEL: modelName,
          },
          model: modelName,
        }
        const row = await api('/api/admin/model-access/claude-code', {
          method: 'POST',
          body: JSON.stringify({
            key: wizard.derivedKey,
            label,
            claude_model: modelName,
            enabled: true,
            settings_json: JSON.stringify(settings, null, 2),
          }),
        }) as any
        setCreated({ key: row?.key || wizard.derivedKey, session_model: row?.session_model || `claude-code:${wizard.derivedKey}` })
      } else if (sub) {
        // 订阅路径注册: 固定渠道, TOML 不含 env_key/api_key — 凭据在 ~/.codex/auth.json
        // (codex login 产物), 启动时 tmux-codex 不 export 任何秘钥.
        // config_toml 留空 → 后端 upsert 落库时沿用 prepare 已创建的磁盘文件, 不覆盖已有内容
        // (例如用户预设的 cli_auth_credentials_store).
        const channel = CODEX_SUBSCRIPTION_CHANNEL
        const row = await api('/api/admin/model-access/codex', {
          method: 'POST',
          body: JSON.stringify({
            channel,
            label,
            codex_model: wizard.subModel,
            enabled: true,
          }),
        }) as any
        setCreated({ key: row?.key || channel, session_model: row?.session_model || `codex:${channel}` })
      } else {
        const channel = wizard.derivedKey
        const envKey = deriveCodexEnvKey(channel)
        const provider = channel
        const configToml = [
          `model_provider = "${escapeTomlString(provider)}"`,
          `model = "${escapeTomlString(modelName)}"`,
          `model_reasoning_effort = "xhigh"`,
          `model_verbosity = "high"`,
          ``,
          `[model_providers.${provider}]`,
          `name = "${escapeTomlString(provider)}"`,
          `base_url = "${escapeTomlString(baseUrl)}"`,
          `wire_api = "responses"`,
          `env_key = "${envKey}"`,
          `api_key = "${escapeTomlString(secret)}"`,
        ].join('\n') + '\n'
        const row = await api('/api/admin/model-access/codex', {
          method: 'POST',
          body: JSON.stringify({
            channel,
            label,
            codex_model: modelName,
            secret_env_key: envKey,
            secret_value: secret,
            enabled: true,
            config_toml: configToml,
          }),
        }) as any
        setCreated({ key: row?.key || channel, session_model: row?.session_model || `codex:${channel}` })
      }
      onCreated?.()
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setCreating(false)
    }
  }

  const wizardInputCls = 'h-9 w-full rounded-md border border-[var(--input-border)] bg-[var(--bg-card)] px-2.5 text-[length:var(--fs-md)] text-[var(--text-primary)] outline-none focus:border-blue-500/60'

  const renderWizardBody = () => {
    if (created) {
      return (
        <div className="flex flex-col items-center gap-3 py-8 text-center">
          <CircleCheck className="h-10 w-10 text-emerald-400" />
          <div className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>
            模型创建成功
          </div>
          <div className="space-y-1 text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
            <div>模型 Key: <span className="font-mono">{created.key}</span></div>
            <div>会话模型: <span className="font-mono">{created.session_model}</span></div>
            <div>现在可在新建 Session 时选择该模型, 也可切换到"文件配置"Tab 继续微调.</div>
          </div>
          <div className="mt-2 flex flex-wrap justify-center gap-2">
          <button type="button" onClick={testCreatedModel} disabled={testingModel}
            className="inline-flex h-9 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-4 text-[length:var(--fs-md)] font-medium transition-colors hover:bg-blue-500/10 disabled:cursor-wait disabled:opacity-60">
            {testingModel ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Activity className="h-3.5 w-3.5" />}
            {testingModel ? '测试中…' : '测试模型'}
          </button>
          <button type="button" onClick={reset}
            className="inline-flex h-9 items-center gap-1.5 rounded-md bg-blue-600 px-4 text-[length:var(--fs-md)] font-medium text-white transition-colors hover:bg-blue-500">
            <Plus className="h-3.5 w-3.5" />
            再接入一个模型
          </button>
          </div>
          {modelTestResult && (
            <div role="status" className={`w-full max-w-xl rounded-md border px-3 py-2 text-left text-[length:var(--fs-sm)] ${modelTestResult.ok ? 'border-emerald-500/30 bg-emerald-500/5 text-emerald-400' : 'border-red-500/30 bg-red-500/5 text-red-400'}`}>
              <div className="font-medium">{modelTestResult.ok ? '测试成功' : '测试失败'}</div>
              <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono">{modelTestResult.text}</pre>
            </div>
          )}
        </div>
      )
    }
    switch (wizard.step) {
      case 1:
        return (
          <div className="space-y-3">
            <label className="block">
              <div className="mb-1.5 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>模型显示名称</div>
              <input autoFocus value={wizard.label} onChange={e => patch({ label: e.target.value })}
                placeholder="例如: MiniMax 旗舰 (展示给团队成员看)" maxLength={80} className={wizardInputCls} />
              <div className="mt-1.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                展示给你和你的同事, 不一定是模型的真名
              </div>
            </label>
          </div>
        )
      case 2:
        return (
          <div className="space-y-3">
            <div className="mb-1.5 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>选择使用的 Harness</div>
            <div className="grid gap-2 sm:grid-cols-3">
              {([
                { k: 'claude-code' as WizardHarness, name: 'Claude Code', desc: 'Anthropic 兼容接口, 走 --settings 直连', icon: <Terminal className="h-4 w-4 text-cyan-400" /> },
                { k: 'codex' as WizardHarness, name: 'Codex', desc: 'Responses 接口, 走 --profile 渠道加载', icon: <Cpu className="h-4 w-4 text-orange-400" /> },
                { k: 'codex-subscription' as WizardHarness, name: 'Codex订阅（调试中勿使用）', desc: 'ChatGPT 付费订阅认证, 设备码登录接入', icon: <Shield className="h-4 w-4 text-emerald-400" /> },
              ]).map(opt => {
                const active = wizard.harness === opt.k
                return (
                  <button key={opt.k} type="button" onClick={() => patch({ harness: opt.k })}
                    className="rounded-lg border p-3 text-left transition-colors"
                    style={{
                      borderColor: active ? 'rgba(59,130,246,0.55)' : 'var(--border-color)',
                      background: active ? 'rgba(59,130,246,0.08)' : 'var(--bg-card)',
                    }}>
                    <div className="flex items-center gap-2 text-[length:var(--fs-lg)] font-medium" style={{ color: 'var(--text-primary)' }}>
                      {opt.icon}{opt.name}
                      {active && <Check className="h-3.5 w-3.5 text-blue-400" />}
                    </div>
                    <div className="mt-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{opt.desc}</div>
                  </button>
                )
              })}
            </div>
            <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              DSH (DeepSeek Harness) 暂不支持向导, 需要时请切换到"文件配置"Tab 添加
            </div>
          </div>
        )
      case 3:
        if (sub) {
          // 订阅路径第3步: 配置代理网络 + 创建占位配置文件 (点"下一步"时落盘).
          return (
            <SubscriptionProxyStep
              prepared={wizard.subPrepared}
              onPrepared={() => patch({ subPrepared: true })}
            />
          )
        }
        return (
          <div className="space-y-3">
            <label className="block">
              <div className="mb-1.5 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>模型真名</div>
              <input autoFocus value={wizard.modelName} onChange={e => patch({ modelName: e.target.value })}
                placeholder={wizard.harness === 'claude-code' ? '例如: MiniMax-M3' : '例如: gpt-5.5'}
                maxLength={160} className={`${wizardInputCls} font-mono`} />
              <div className="mt-1.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                {wizard.harness === 'claude-code'
                  ? '将写入 settings JSON 的 model 与 ANTHROPIC_MODEL / ANTHROPIC_DEFAULT_{SONNET,OPUS,HAIKU}_MODEL'
                  : '将写入 config TOML 顶层 model, 启动时经 -m 传给 Codex'}
              </div>
            </label>
          </div>
        )
      case 4:
        if (sub) {
          // 订阅路径第4步: 选择订阅模型 (GPT-6 / GPT-5.6 家族四选一).
          return <SubscriptionModelStep model={wizard.subModel} onModelChange={m => patch({ subModel: m })} />
        }
        return (
          <div className="space-y-3">
            <label className="block">
              <div className="mb-1.5 flex items-center gap-1.5 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
                <Globe className="h-3.5 w-3.5" />接入地址 (Base URL)
              </div>
              <input autoFocus value={wizard.baseUrl} onChange={e => patch({ baseUrl: e.target.value })}
                placeholder={wizard.harness === 'claude-code' ? 'https://api.example.com/anthropic' : 'https://api.example.com/codex/v1'}
                className={`${wizardInputCls} font-mono`} />
              <div className="mt-1.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                {wizard.harness === 'claude-code' ? '对应 ANTHROPIC_BASE_URL' : '对应 config TOML 的 base_url'}
              </div>
            </label>
            <label className="block">
              <div className="mb-1.5 flex items-center gap-1.5 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
                <KeyRound className="h-3.5 w-3.5" />秘钥 (API Key)
              </div>
              <div className="relative">
                <input autoFocus type={revealSecret ? 'text' : 'password'} value={wizard.secret}
                  onChange={e => patch({ secret: e.target.value })} placeholder="sk-..."
                  className={`${wizardInputCls} pr-9 font-mono`} />
                <button type="button" onClick={() => setRevealSecret(v => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                  {revealSecret ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
              <div className="mt-1.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                {wizard.harness === 'claude-code' ? '对应 ANTHROPIC_AUTH_TOKEN (Bearer)' : '对应秘钥值 / config TOML 的 api_key'}
              </div>
            </label>
          </div>
        )
      case 5:
        if (sub) {
          // 订阅路径第5步: 选择认证方式 (设备码 | 上传 auth.json).
          return (
            <SubscriptionAuthMethodStep
              method={wizard.subAuthMethod}
              onMethodChange={m => patch({ subAuthMethod: m })}
            />
          )
        }
        return (
          <div className="space-y-2.5">
            {([
              ['显示名称', wizard.label.trim()],
              ['Harness', wizard.harness === 'claude-code' ? 'Claude Code' : 'Codex'],
              ['模型真名', wizard.modelName.trim()],
              ['模型 Key (自动生成)', wizard.derivedKey],
              ['接入地址', wizard.baseUrl.trim()],
              ['秘钥', wizard.secret.trim() ? `${wizard.secret.trim().slice(0, 6)}${'•'.repeat(Math.max(4, Math.min(20, wizard.secret.trim().length - 6)))}` : ''],
            ] as Array<[string, string]>).map(([k, v]) => (
              <div key={k} className="flex items-start justify-between gap-3 rounded-md border border-[var(--border-color)] bg-[var(--input-bg)] px-3 py-2 text-[length:var(--fs-md)]">
                <span className="flex-shrink-0" style={{ color: 'var(--text-muted)' }}>{k}</span>
                <span className="min-w-0 break-all text-right font-mono" style={{ color: 'var(--text-primary)' }}>{v}</span>
              </div>
            ))}
            <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              {wizard.harness === 'codex' && (
                <>Codex 渠道默认使用 responses 协议 (wire_api), 兼容 OpenAI chat-completions 的网关请创建后在"文件配置"Tab 修改.<br /></>
              )}
              创建后立即在模型选择器可用, 无需重启.
            </div>
          </div>
        )
      case 6:
        if (sub) {
          // 订阅路径第6步 (登录): 按第5步选择的认证方式分流.
          if (wizard.subAuthMethod === 'upload-auth') {
            return <SubscriptionUploadAuthStep onUploaded={() => setSubAuthUploaded(true)} />
          }
          // 设备码方式: 内嵌 Web 终端自动执行 codex login --device-auth, 旁边提示引导用户操作.
          return (
            <div className="space-y-3">
              <div className="rounded-lg border border-blue-500/30 bg-blue-500/8 px-3 py-2.5 text-[length:var(--fs-md)]" style={{ color: 'var(--text-primary)' }}>
                <div className="font-medium">请在下方终端中完成登录</div>
                <div className="mt-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                  终端已自动运行 <span className="font-mono">codex login --device-auth</span>。
                  请选择 <span className="font-medium">Sign in with Device Code</span>，跟随提示完成认证；
                  认证成功后点击下方「我已登录」按钮。
                </div>
              </div>
              <InlineWebTerminal mode="adhoc" adhocCommandKey="codex-subscription-login" height={320} />
            </div>
          )
        }
        return (
          <div className="space-y-2.5">
            {([
              ['显示名称', wizard.label.trim()],
              ['Harness', wizard.harness === 'claude-code' ? 'Claude Code' : 'Codex'],
              ['模型真名', wizard.modelName.trim()],
              ['模型 Key (自动生成)', wizard.derivedKey],
              ['接入地址', wizard.baseUrl.trim()],
              ['秘钥', wizard.secret.trim() ? `${wizard.secret.trim().slice(0, 6)}${'•'.repeat(Math.max(4, Math.min(20, wizard.secret.trim().length - 6)))}` : ''],
            ] as Array<[string, string]>).map(([k, v]) => (
              <div key={k} className="flex items-start justify-between gap-3 rounded-md border border-[var(--border-color)] bg-[var(--input-bg)] px-3 py-2 text-[length:var(--fs-md)]">
                <span className="flex-shrink-0" style={{ color: 'var(--text-muted)' }}>{k}</span>
                <span className="min-w-0 break-all text-right font-mono" style={{ color: 'var(--text-primary)' }}>{v}</span>
              </div>
            ))}
            <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              {wizard.harness === 'codex' && (
                <>Codex 渠道默认使用 responses 协议 (wire_api), 兼容 OpenAI chat-completions 的网关请创建后在"文件配置"Tab 修改.<br /></>
              )}
              创建后立即在模型选择器可用, 无需重启.
            </div>
          </div>
        )
      case 7:
        if (sub) {
          return (
            <div className="space-y-2.5">
              {([
                ['显示名称', wizard.label.trim()],
                ['Harness', 'Codex订阅 (ChatGPT 认证)'],
                ['认证方式', wizard.subAuthMethod === 'upload-auth' ? '上传本地 auth.json' : '设备码在线登录'],
                ['渠道', wizard.derivedKey || CODEX_SUBSCRIPTION_CHANNEL],
                ['默认模型', wizard.subModel],
                ['凭据', '~/.codex/auth.json (订阅登录产物)'],
              ] as Array<[string, string]>).map(([k, v]) => (
                <div key={k} className="flex items-start justify-between gap-3 rounded-md border border-[var(--border-color)] bg-[var(--input-bg)] px-3 py-2 text-[length:var(--fs-md)]">
                  <span className="flex-shrink-0" style={{ color: 'var(--text-muted)' }}>{k}</span>
                  <span className="min-w-0 break-all text-right font-mono" style={{ color: 'var(--text-primary)' }}>{v}</span>
                </div>
              ))}
              <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                注册后立即在模型选择器可用; 模型名等参数可在"文件配置"Tab 继续调整.
              </div>
            </div>
          )
        }
        return null
      default:
        return null
    }
  }

  return (
    <div>
      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}

      {/* 步骤指示器: 3.5 是隐藏步骤, UI 上只显示 1-5 */}
      <div className="mb-4 flex items-center gap-1">
        {stepMetaList.map((meta, idx) => {
          const n = idx + 1
          const active = wizard.step === n
          const done = created || wizard.step > n
          return (
            <Fragment key={n}>
              {idx > 0 && (
                <div className="h-px flex-1" style={{ background: done ? 'rgba(59,130,246,0.5)' : 'var(--border-color)' }} />
              )}
              <div className="flex items-center gap-1.5">
                <div className="inline-flex h-5 w-5 items-center justify-center rounded-full border text-[length:var(--fs-xs)]"
                  style={{
                    borderColor: active ? 'rgba(59,130,246,0.7)' : done ? 'rgba(16,185,129,0.6)' : 'var(--border-color)',
                    background: active ? 'rgba(59,130,246,0.12)' : done ? 'rgba(16,185,129,0.10)' : 'transparent',
                    color: active ? 'var(--accent-primary)' : done ? 'var(--text-success)' : 'var(--text-muted)',
                  }}>
                  {done ? <Check className="h-3 w-3" /> : n}
                </div>
                <span className={`hidden text-[length:var(--fs-sm)] sm:inline ${active ? 'font-medium' : ''}`}
                  style={{ color: active ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                  {meta.title}
                </span>
              </div>
            </Fragment>
          )
        })}
      </div>

      <div className="rounded-lg border border-[var(--border-color)] bg-[var(--input-bg)] p-4">
        {!created && (
          <div className="mb-3">
            <div className="text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>
              第 {wizard.step} 步 · {stepMeta.title}
            </div>
            <div className="mt-0.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{stepMeta.hint}</div>
          </div>
        )}
        {renderWizardBody()}
      </div>

      {!created && (
        <div className="mt-3 flex items-center justify-between gap-2">
          <div className="min-w-0 flex-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            {stepError && <span className="text-amber-400">{stepError}</span>}
          </div>
          <div className="flex flex-shrink-0 gap-2">
            {wizard.step > 1 && (
              <button type="button" onClick={prevStep} disabled={creating}
                className="inline-flex h-9 items-center gap-1 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60">
                <ChevronLeft className="h-3.5 w-3.5" />上一步
              </button>
            )}
            {wizard.step < totalSteps && (
              <button type="button" onClick={nextStep} disabled={!stepValid || !!stepError || creating}
                className="inline-flex h-9 items-center gap-1 rounded-md bg-blue-600 px-4 text-[length:var(--fs-md)] font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-60">
                {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : (sub && wizard.step === 6 ? <CircleCheck className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />)}
                {sub && wizard.step === 6 ? (wizard.subAuthMethod === 'upload-auth' ? '下一步' : '我已登录') : '下一步'}
              </button>
            )}
            {wizard.step === totalSteps && (
              <button type="button" onClick={createModel} disabled={creating}
                className="inline-flex h-9 items-center gap-1.5 rounded-md bg-blue-600 px-4 text-[length:var(--fs-md)] font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-60">
                {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <WandSparkles className="h-3.5 w-3.5" />}
                {sub ? '注册到 mobius' : '创建模型'}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

type AdminModelsMode = 'wizard' | 'file' | 'bestapi'

function AdminModelsPanel() {
  const [mode, setMode] = useState<AdminModelsMode>('wizard')
  const [backend, setBackend] = useState<AdminModelsBackend>('claude-code')
  // 向导创建成功后 ping 一下文件配置子面板刷新 (子面板自身挂载时也会 load).
  const [wizardRefreshNonce, setWizardRefreshNonce] = useState(0)
  const [bestApiRefreshNonce, setBestApiRefreshNonce] = useState(0)

  return (
    <section className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] p-4" data-tour="admin-section-models">
      <div className="mb-3">
        <h3 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>
          模型接入
        </h3>
        <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
          {mode === 'wizard'
            ? '向导模式: 依次填写显示名称 / Harness / 模型真名 / 接入地址与秘钥, 自动生成配置文件'
            : mode === 'bestapi'
              ? 'BestAPI 订阅: 使用 API Key 读取全部可用模型与 Harness 契约, 并自动配置到 Mobius'
              : backend === 'claude-code'
                ? '管理员导入的 Claude Code 模型走 --settings 直连, 不使用 proxychains'
                : backend === 'codex'
                  ? '管理员导入的 Codex 模型走 --profile <渠道>, 网络代理统一在系统设置按模型配置'
                  : 'DeepSeek Harness 使用独立 Node 22 Runtime, 每个 Session 独立进程并保留原生会话'}
        </div>
      </div>

      {/* 一级 Tab: 向导模式(默认) | 文件配置 | BestAPI 订阅 —— 全宽卡片式, 三种接入方式一目了然
          (原有三通道整体移入文件配置作为二级 sub-tab; BestAPI 订阅从常驻卡片移入第三 Tab) */}
      <div className="mb-4 grid gap-2 sm:grid-cols-3" data-tour="admin-models-mode-tabs">
        {([
          { k: 'wizard', label: '向导模式', desc: '逐步填写，自动生成配置', Icon: WandSparkles },
          { k: 'file', label: '文件配置', desc: '手动编辑三通道配置文件', Icon: FileText },
          { k: 'bestapi', label: 'BestAPI 订阅', desc: 'API Key 一键导入全部模型', Icon: Sparkles },
        ] as Array<{ k: AdminModelsMode; label: string; desc: string; Icon: typeof WandSparkles }>).map(({ k, label, desc, Icon }) => {
          const active = mode === k
          return (
            <button key={k} type="button" onClick={() => setMode(k)}
              className={`flex items-center gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                active
                  ? 'border-blue-500/60 bg-blue-500/10'
                  : 'border-[var(--border-color)] bg-[var(--input-bg)] hover:border-blue-500/30 hover:bg-blue-500/5'
              }`}>
              <Icon className={`h-[18px] w-[18px] flex-shrink-0 ${active ? 'text-blue-400' : 'text-[var(--text-muted)]'}`} />
              <span className="min-w-0">
                <span className={`block text-[length:var(--fs-lg)] font-semibold ${active ? 'text-blue-300' : ''}`}
                  style={active ? undefined : { color: 'var(--text-primary)' }}>{label}</span>
                <span className="block truncate text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>{desc}</span>
              </span>
            </button>
          )
        })}
      </div>

      {/* BestAPI 面板常挂载仅隐藏: 保留 30s 静默轮询/目录版本变化自动刷新文件配置列表的原有行为 */}
      <div className={mode === 'bestapi' ? '' : 'hidden'}>
        <BestApiSubscriptionPanel onSynced={() => setBestApiRefreshNonce(n => n + 1)} />
      </div>

      {mode === 'wizard' && (
        <ModelAccessWizard onCreated={() => setWizardRefreshNonce(n => n + 1)} />
      )}
      {mode === 'file' && (
        <div>
          {/* 二级 sub-tab: Claude Code / Codex / DeepSeek Harness (原有文件配置模式原样保留) */}
          <div className="mb-3 flex justify-start">
            <div className="inline-flex rounded-md border border-[var(--border-color)] p-0.5 text-[length:var(--fs-md)]"
              style={{ background: 'var(--input-bg)' }} data-tour="admin-models-backend-tabs">
              {([
                ['claude-code', 'Claude Code'],
                ['codex', 'Codex'],
                ['deepseek-harness', 'DeepSeek Harness'],
              ] as Array<[AdminModelsBackend, string]>).map(([k, label]) => {
                const active = backend === k
                return (
                  <button key={k} type="button" onClick={() => setBackend(k)}
                    className="h-7 rounded px-3 transition-colors"
                    style={{
                      background: active ? 'var(--bg-card)' : 'transparent',
                      color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                      fontWeight: active ? 600 : 400,
                    }}>
                    {label}
                  </button>
                )
              })}
            </div>
          </div>
          <FileModelsModeRenderer key={`${wizardRefreshNonce}-${bestApiRefreshNonce}`} backend={backend} />
        </div>
      )}
    </section>
  )
}

// 文件配置模式的渲染器. key={wizardRefreshNonce} 使向导创建过模型后切回文件配置时强制重挂载,
// 子面板 useEffect 会重新 load 列表 (否则显示的还是挂载前的旧列表).
function FileModelsModeRenderer({ backend }: { backend: AdminModelsBackend }) {
  if (backend === 'claude-code') return <ClaudeCodeModelsSubPanel />
  if (backend === 'codex') return <CodexModelsSubPanel />
  return <HarnessModelsSubPanel />
}

function ClaudeCodeModelsSubPanel() {
  const [models, setModels] = useState<ClaudeCodeModelConfig[]>([])
  const [form, setForm] = useState<ClaudeCodeModelForm>(() => emptyClaudeForm())
  const [editingKey, setEditingKey] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const load = async () => {
    setLoading(true)
    try {
      const rows = await api('/api/admin/model-access/claude-code') as ClaudeCodeModelConfig[]
      setModels(Array.isArray(rows) ? rows : [])
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])

  const startNew = () => {
    setEditingKey(null)
    setForm(emptyClaudeForm())
    setError('')
  }

  const editModel = async (key: string) => {
    setLoading(true)
    try {
      const row = await api(`/api/admin/model-access/claude-code/${encodeURIComponent(key)}`) as ClaudeCodeModelConfig
      setEditingKey(row.key)
      setForm({
        key: row.key,
        label: row.label || row.key,
        claude_model: row.claude_model || '',
        enabled: row.enabled !== false,
        settings_json: row.settings_json || '{}',
      })
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  const save = async () => {
    setSaving(true)
    try {
      JSON.parse(form.settings_json)
      const payload = {
        key: form.key,
        label: form.label,
        claude_model: form.claude_model,
        enabled: form.enabled,
        settings_json: form.settings_json,
      }
      const endpoint = editingKey
        ? `/api/admin/model-access/claude-code/${encodeURIComponent(editingKey)}`
        : '/api/admin/model-access/claude-code'
      const row = await api(endpoint, {
        method: editingKey ? 'PUT' : 'POST',
        body: JSON.stringify(payload),
      }) as ClaudeCodeModelConfig
      setEditingKey(row.key)
      setForm({
        key: row.key,
        label: row.label || row.key,
        claude_model: row.claude_model || form.claude_model,
        enabled: row.enabled !== false,
        settings_json: row.settings_json || form.settings_json,
      })
      await load()
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (key: string) => {
    const ok = window.confirm(`删除 Claude Code 模型配置 ${key}？会同时删除对应 settings 文件。\n若仍有会话正在使用此模型，这些会话将进入只读状态，需要在会话内"更换模型并继续"才能恢复。`)
    if (!ok) return
    setLoading(true)
    try {
      const r: any = await api(`/api/admin/model-access/claude-code/${encodeURIComponent(key)}`, { method: 'DELETE' })
      if (editingKey === key) startNew()
      await load()
      setError('')
      if (r && typeof r.affected_session_count === 'number' && r.affected_session_count > 0) {
        window.alert(`已删除模型配置 ${key}。\n有 ${r.affected_session_count} 个会话正在使用此模型，这些会话已进入只读状态，需在会话内点击"更换模型并继续"才能恢复。`)
      }
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  const settingsFilePreview = form.key.trim() === 'mobiusdefault'
    ? '~/.claude/mobiusdefault.settings.json'
    : form.key.trim()
      ? `~/.claude/settings-${encodeURIComponent(form.key.trim())}.json`
      : '~/.claude/settings-<model-key>.json'

  return (
    <div>
      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(260px,0.72fr)_minmax(0,1.28fr)]">
        <div className="min-h-[240px] rounded-lg border border-[var(--border-color)] bg-[var(--input-bg)] p-2">
          <div className="mb-2 flex items-center justify-between px-1">
            <span className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>已导入模型</span>
            {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--text-muted)]" />}
          </div>
          {models.length === 0 && !loading && (
            <div className="rounded-md border border-dashed border-[var(--border-color)] px-3 py-8 text-center text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
              暂无导入模型
            </div>
          )}
          <div className="space-y-1.5">
            {models.map(row => {
              const active = editingKey === row.key
              return (
                <div key={row.key}
                  className="group flex items-start justify-between gap-2 rounded-md border px-2.5 py-2 transition-colors"
                  style={{
                    background: active ? 'rgba(59,130,246,0.10)' : 'transparent',
                    borderColor: active ? 'rgba(59,130,246,0.35)' : 'var(--border-color)',
                  }}>
                  <button type="button" onClick={() => editModel(row.key)} className="min-w-0 flex-1 text-left">
                    <div className="flex items-center gap-1.5 text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>
                      <Terminal className="h-3.5 w-3.5 flex-shrink-0 text-cyan-400" />
                      <span className="truncate">{row.label}</span>
                    </div>
                    <div className="mt-0.5 truncate text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                      {row.session_model}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1.5 text-[length:var(--fs-xs)]">
                      <span className="rounded border px-1.5 py-0.5" style={{ color: row.enabled ? 'var(--text-success)' : 'var(--text-muted)', borderColor: 'var(--border-color)' }}>
                        {row.enabled ? '启用' : '禁用'}
                      </span>
                      <span className="rounded border px-1.5 py-0.5" style={{ color: row.settings_exists ? 'var(--text-success)' : 'var(--text-danger)', borderColor: 'var(--border-color)' }}>
                        {row.settings_exists ? 'settings 已写入' : 'settings 缺失'}
                      </span>
                    </div>
                  </button>
                  {row.key !== 'mobiusdefault' && (
                    <button type="button" title="删除" onClick={() => remove(row.key)}
                      className="mt-0.5 inline-flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] opacity-0 transition-colors hover:bg-red-500/10 hover:text-red-400 group-hover:opacity-100">
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        </div>

        <div className="rounded-lg border border-[var(--border-color)] bg-[var(--input-bg)] p-3">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h4 className="text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>{editingKey ? '编辑模型' : '新增模型'}</h4>
              <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{settingsFilePreview}</div>
            </div>
            <label className="inline-flex items-center gap-2 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
              <input type="checkbox" checked={form.enabled} onChange={e => setForm(f => ({ ...f, enabled: e.target.checked }))} />
              启用
            </label>
          </div>

          <div className="grid gap-2 md:grid-cols-3">
            <label className="min-w-0">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>模型 Key</div>
              <input value={form.key} disabled={!!editingKey}
                onChange={e => setForm(f => ({ ...f, key: e.target.value }))}
                placeholder="minimax-m3"
                className="h-9 w-full rounded-md border border-[var(--input-border)] bg-[var(--bg-card)] px-2 text-[length:var(--fs-md)] text-[var(--text-primary)] outline-none disabled:opacity-60" />
            </label>
            <label className="min-w-0">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>显示名称</div>
              <input value={form.label}
                onChange={e => setForm(f => ({ ...f, label: e.target.value }))}
                placeholder="MiniMax-M3"
                className="h-9 w-full rounded-md border border-[var(--input-border)] bg-[var(--bg-card)] px-2 text-[length:var(--fs-md)] text-[var(--text-primary)] outline-none" />
            </label>
            <label className="min-w-0">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>Claude 模型名</div>
              <input value={form.claude_model}
                onChange={e => setForm(f => ({ ...f, claude_model: e.target.value }))}
                placeholder="MiniMax-M3"
                className="h-9 w-full rounded-md border border-[var(--input-border)] bg-[var(--bg-card)] px-2 text-[length:var(--fs-md)] text-[var(--text-primary)] outline-none" />
            </label>
          </div>

          <label className="mt-3 block">
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>settings JSON</span>
              <button type="button" onClick={() => setForm(f => ({ ...f, settings_json: defaultClaudeSettings(f.claude_model || 'MiniMax-M3') }))}
                className="text-[length:var(--fs-sm)] text-blue-400 hover:text-blue-300">
                填入 MiniMax 模板
              </button>
            </div>
            <textarea value={form.settings_json}
              onChange={e => setForm(f => ({ ...f, settings_json: e.target.value }))}
              spellCheck={false}
              className="h-[360px] w-full resize-y rounded-md border border-[var(--input-border)] bg-[var(--bg-card)] px-3 py-2 font-mono text-[length:var(--fs-md)] leading-5 text-[var(--text-primary)] outline-none"
            />
          </label>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              保存后可在新建 Session 弹窗选择该模型。导入模型固定直连。
            </div>
            <div className="flex gap-2">
              <button type="button" onClick={startNew}
                className="inline-flex h-9 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]">
                <Plus className="h-3.5 w-3.5" />
                新增
              </button>
              <button type="button" onClick={save} disabled={saving}
                className="inline-flex h-9 items-center gap-1.5 rounded-md bg-blue-600 px-3 text-[length:var(--fs-md)] font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-60">
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                保存
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function CodexModelsSubPanel() {
  const [models, setModels] = useState<CodexModelConfig[]>([])
  const [form, setForm] = useState<CodexModelForm>(() => emptyCodexForm())
  const [editingKey, setEditingKey] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const load = async () => {
    setLoading(true)
    try {
      const rows = await api('/api/admin/model-access/codex') as CodexModelConfig[]
      setModels(Array.isArray(rows) ? rows : [])
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])

  const startNew = () => {
    setEditingKey(null)
    setForm(emptyCodexForm())
    setError('')
  }

  const editModel = async (key: string) => {
    setLoading(true)
    try {
      const row = await api(`/api/admin/model-access/codex/${encodeURIComponent(key)}`) as CodexModelConfig
      setEditingKey(row.key)
      setForm({
        key: row.channel || row.key,
        label: row.label || row.key,
        codex_model: row.codex_model || '',
        secret_env_key: row.secret_env_key || 'RIGHTCODE_API_KEY',
        secret_value: '',
        enabled: row.enabled !== false,
        config_toml: row.config_toml || defaultCodexToml(row.codex_model || 'gpt-5.5', row.channel || row.key, row.secret_env_key || 'RIGHTCODE_API_KEY'),
      })
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  const save = async () => {
    setSaving(true)
    try {
      const payload = {
        key: form.key,
        channel: form.key,
        label: form.label,
        codex_model: form.codex_model,
        secret_env_key: form.secret_env_key,
        secret_value: form.secret_value,
        enabled: form.enabled,
        config_toml: form.config_toml,
      }
      const endpoint = editingKey
        ? `/api/admin/model-access/codex/${encodeURIComponent(editingKey)}`
        : '/api/admin/model-access/codex'
      const row = await api(endpoint, {
        method: editingKey ? 'PUT' : 'POST',
        body: JSON.stringify(payload),
      }) as CodexModelConfig
      setEditingKey(row.key)
      setForm({
        key: row.channel || row.key,
        label: row.label || row.key,
        codex_model: row.codex_model || form.codex_model,
        secret_env_key: row.secret_env_key || form.secret_env_key,
        secret_value: '',
        enabled: row.enabled !== false,
        config_toml: row.config_toml || form.config_toml,
      })
      await load()
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (key: string) => {
    const ok = window.confirm(`删除 Codex 渠道 ${key}？会同时删除对应 ~/.codex/${key}.config.toml。\n若仍有会话正在使用此渠道，这些会话将进入只读状态，需要在会话内"更换模型并继续"才能恢复。`)
    if (!ok) return
    setLoading(true)
    try {
      const r: any = await api(`/api/admin/model-access/codex/${encodeURIComponent(key)}`, { method: 'DELETE' })
      if (editingKey === key) startNew()
      await load()
      setError('')
      if (r && typeof r.affected_session_count === 'number' && r.affected_session_count > 0) {
        window.alert(`已删除 Codex 渠道 ${key}。\n有 ${r.affected_session_count} 个会话正在使用此渠道，这些会话已进入只读状态，需在会话内点击"更换模型并继续"才能恢复。`)
      }
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  const configFilePreview = form.key.trim()
    ? `~/.codex/${form.key.trim()}.config.toml`
    : '~/.codex/<channel>.config.toml'

  return (
    <div>
      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(260px,0.72fr)_minmax(0,1.28fr)]">
        <div className="min-h-[240px] rounded-lg border border-[var(--border-color)] bg-[var(--input-bg)] p-2">
          <div className="mb-2 flex items-center justify-between px-1">
            <span className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>已导入模型</span>
            {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--text-muted)]" />}
          </div>
          {models.length === 0 && !loading && (
            <div className="rounded-md border border-dashed border-[var(--border-color)] px-3 py-8 text-center text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
              暂无导入模型
            </div>
          )}
          <div className="space-y-1.5">
            {models.map(row => {
              const active = editingKey === row.key
              return (
                <div key={row.key}
                  className="group flex items-start justify-between gap-2 rounded-md border px-2.5 py-2 transition-colors"
                  style={{
                    background: active ? 'rgba(59,130,246,0.10)' : 'transparent',
                    borderColor: active ? 'rgba(59,130,246,0.35)' : 'var(--border-color)',
                  }}>
                  <button type="button" onClick={() => editModel(row.key)} className="min-w-0 flex-1 text-left">
                    <div className="flex items-center gap-1.5 text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>
                      <Terminal className="h-3.5 w-3.5 flex-shrink-0 text-amber-400" />
                      <span className="truncate">{row.label}</span>
                    </div>
                    <div className="mt-0.5 truncate text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                      {row.session_model} · {row.channel || row.key}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1.5 text-[length:var(--fs-xs)]">
                      <span className="rounded border px-1.5 py-0.5" style={{ color: row.enabled ? 'var(--text-success)' : 'var(--text-muted)', borderColor: 'var(--border-color)' }}>
                        {row.enabled ? '启用' : '禁用'}
                      </span>
                      <span className="rounded border px-1.5 py-0.5" style={{
                        color: row.config_exists ? 'var(--text-success)' : 'var(--text-danger)',
                        borderColor: 'var(--border-color)',
                      }}>
                        {row.config_exists ? 'config 已写入' : 'config 缺失'}
                      </span>
                      <span className="rounded border px-1.5 py-0.5" style={{
                        color: row.secret_value_set ? 'var(--text-success)' : 'var(--text-danger)',
                        borderColor: 'var(--border-color)',
                      }}>
                        {row.secret_env_key || '未设秘钥名'}{row.secret_value_set ? ' 已设置' : ' 缺失'}
                      </span>
                    </div>
                  </button>
                  {row.key !== 'mobiusdefault' && (
                    <button type="button" title="删除" onClick={() => remove(row.key)}
                      className="mt-0.5 inline-flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] opacity-0 transition-colors hover:bg-red-500/10 hover:text-red-400 group-hover:opacity-100">
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        </div>

        <div className="rounded-lg border border-[var(--border-color)] bg-[var(--input-bg)] p-3">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h4 className="text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>{editingKey ? '编辑模型' : '新增模型'}</h4>
              <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{configFilePreview}</div>
            </div>
            <div className="flex items-center gap-3 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
              <label className="inline-flex items-center gap-2">
                <input type="checkbox" checked={form.enabled} onChange={e => setForm(f => ({ ...f, enabled: e.target.checked }))} />
                启用
              </label>
            </div>
          </div>

          <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-5">
            <label className="min-w-0">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>渠道 (纯英文字母)</div>
              <input value={form.key} disabled={!!editingKey}
                onChange={e => setForm(f => ({ ...f, key: e.target.value }))}
                placeholder="mobiusdefault"
                className="h-9 w-full rounded-md border border-[var(--input-border)] bg-[var(--bg-card)] px-2 text-[length:var(--fs-md)] text-[var(--text-primary)] outline-none disabled:opacity-60" />
            </label>
            <label className="min-w-0">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>显示名称</div>
              <input value={form.label}
                onChange={e => setForm(f => ({ ...f, label: e.target.value }))}
                placeholder="GPT-5.5 (Codex)"
                className="h-9 w-full rounded-md border border-[var(--input-border)] bg-[var(--bg-card)] px-2 text-[length:var(--fs-md)] text-[var(--text-primary)] outline-none" />
            </label>
            <label className="min-w-0">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>Codex 模型名 (-m)</div>
              <input value={form.codex_model}
                onChange={e => setForm(f => ({ ...f, codex_model: e.target.value }))}
                placeholder="gpt-5.5"
                className="h-9 w-full rounded-md border border-[var(--input-border)] bg-[var(--bg-card)] px-2 text-[length:var(--fs-md)] text-[var(--text-primary)] outline-none" />
            </label>
            <label className="min-w-0">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>秘钥名 (env_key)</div>
              <input value={form.secret_env_key}
                onChange={e => setForm(f => ({ ...f, secret_env_key: e.target.value }))}
                placeholder="RIGHTCODE_API_KEY"
                className="h-9 w-full rounded-md border border-[var(--input-border)] bg-[var(--bg-card)] px-2 text-[length:var(--fs-md)] text-[var(--text-primary)] outline-none" />
            </label>
            <label className="min-w-0">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{editingKey ? '秘钥值 (留空不改)' : '秘钥值'}</div>
              <input type="password" value={form.secret_value}
                onChange={e => setForm(f => ({ ...f, secret_value: e.target.value }))}
                placeholder={editingKey ? '已保存则可留空' : 'sk-...'}
                className="h-9 w-full rounded-md border border-[var(--input-border)] bg-[var(--bg-card)] px-2 text-[length:var(--fs-md)] text-[var(--text-primary)] outline-none" />
            </label>
          </div>

          <label className="mt-3 block">
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>config TOML (写到 $CODEX_HOME/&lt;渠道&gt;.config.toml; 有 env_key 时 api_key 会被 export 到该秘钥名)</span>
              <button type="button" onClick={() => setForm(f => ({ ...f, config_toml: defaultCodexToml(f.codex_model || 'gpt-5.5', f.key || 'mobiusdefault', f.secret_env_key || 'RIGHTCODE_API_KEY') }))}
                className="text-[length:var(--fs-sm)] text-blue-400 hover:text-blue-300">
                填入渠道模板
              </button>
            </div>
            <textarea value={form.config_toml}
              onChange={e => setForm(f => ({ ...f, config_toml: e.target.value }))}
              spellCheck={false}
              className="h-[280px] w-full resize-y rounded-md border border-[var(--input-border)] bg-[var(--bg-card)] px-3 py-2 font-mono text-[length:var(--fs-md)] leading-5 text-[var(--text-primary)] outline-none"
            />
          </label>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              保存后可在新建 Session 弹窗选择该模型。Codex 启动时一律使用 <code>codex --profile &lt;渠道&gt;</code> 并 export 秘钥名。
            </div>
            <div className="flex gap-2">
              <button type="button" onClick={startNew}
                className="inline-flex h-9 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]">
                <Plus className="h-3.5 w-3.5" />
                新增
              </button>
              <button type="button" onClick={save} disabled={saving}
                className="inline-flex h-9 items-center gap-1.5 rounded-md bg-blue-600 px-3 text-[length:var(--fs-md)] font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-60">
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                保存
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function HarnessModelsSubPanel() {
  const [models, setModels] = useState<HarnessModelConfig[]>([])
  const [form, setForm] = useState<HarnessModelForm>(() => emptyHarnessForm())
  const [editingKey, setEditingKey] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const load = async () => {
    setLoading(true)
    try {
      const rows = await api('/api/admin/model-access/deepseek-harness') as HarnessModelConfig[]
      setModels(Array.isArray(rows) ? rows : [])
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])

  const startNew = () => {
    setEditingKey(null)
    setForm(emptyHarnessForm())
    setError('')
  }

  const editModel = async (key: string) => {
    setLoading(true)
    try {
      const row = await api(`/api/admin/model-access/deepseek-harness/${encodeURIComponent(key)}`) as HarnessModelConfig
      setEditingKey(row.key)
      setForm({
        key: row.key,
        label: row.label || row.key,
        provider: row.provider || 'deepseek-official',
        model: row.model || 'deepseek-chat',
        base_url: row.base_url || 'https://api.deepseek.com',
        secret_value: '',
        max_tokens: row.max_tokens == null ? '' : String(row.max_tokens),
        use_proxy: row.use_proxy === true,
        enabled: row.enabled !== false,
      })
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  const save = async () => {
    setSaving(true)
    try {
      const payload = {
        ...form,
        max_tokens: form.max_tokens.trim() ? Number(form.max_tokens) : null,
      }
      const endpoint = editingKey
        ? `/api/admin/model-access/deepseek-harness/${encodeURIComponent(editingKey)}`
        : '/api/admin/model-access/deepseek-harness'
      const row = await api(endpoint, {
        method: editingKey ? 'PUT' : 'POST',
        body: JSON.stringify(payload),
      }) as HarnessModelConfig
      setEditingKey(row.key)
      setForm({
        key: row.key,
        label: row.label,
        provider: row.provider,
        model: row.model,
        base_url: row.base_url,
        secret_value: '',
        max_tokens: row.max_tokens == null ? '' : String(row.max_tokens),
        use_proxy: row.use_proxy === true,
        enabled: row.enabled !== false,
      })
      await load()
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (key: string) => {
    const ok = window.confirm(`删除 DeepSeek Harness 模型 ${key}？\n若仍有会话正在使用此模型，这些会话将进入只读状态，需要更换模型后才能继续。`)
    if (!ok) return
    setLoading(true)
    try {
      const result: any = await api(`/api/admin/model-access/deepseek-harness/${encodeURIComponent(key)}`, { method: 'DELETE' })
      if (editingKey === key) startNew()
      await load()
      setError('')
      if (Number(result?.affected_session_count) > 0) {
        window.alert(`已删除模型配置 ${key}。\n有 ${result.affected_session_count} 个会话正在使用此模型，需要更换模型后才能继续。`)
      }
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  const inputClass = 'h-9 w-full rounded-md border border-[var(--input-border)] bg-[var(--bg-card)] px-2 text-[length:var(--fs-md)] text-[var(--text-primary)] outline-none disabled:opacity-60'

  return (
    <div>
      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(260px,0.72fr)_minmax(0,1.28fr)]">
        <div className="min-h-[240px] rounded-lg border border-[var(--border-color)] bg-[var(--input-bg)] p-2">
          <div className="mb-2 flex items-center justify-between px-1">
            <span className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>Harness 模型</span>
            {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--text-muted)]" />}
          </div>
          {models.length === 0 && !loading && (
            <div className="rounded-md border border-dashed border-[var(--border-color)] px-3 py-8 text-center text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
              暂无 Harness 模型
            </div>
          )}
          <div className="space-y-1.5">
            {models.map(row => {
              const active = editingKey === row.key
              return (
                <div key={row.key} className="group flex items-start justify-between gap-2 rounded-md border px-2.5 py-2 transition-colors"
                  style={{
                    background: active ? 'rgba(59,130,246,0.10)' : 'transparent',
                    borderColor: active ? 'rgba(59,130,246,0.35)' : 'var(--border-color)',
                  }}>
                  <button type="button" onClick={() => editModel(row.key)} className="min-w-0 flex-1 text-left">
                    <div className="flex items-center gap-1.5 text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>
                      <Server className="h-3.5 w-3.5 flex-shrink-0 text-emerald-400" />
                      <span className="truncate">{row.label}</span>
                    </div>
                    <div className="mt-0.5 truncate text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                      {row.session_model} · {row.model}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1.5 text-[length:var(--fs-xs)]">
                      <span className="rounded border px-1.5 py-0.5" style={{ color: row.enabled ? 'var(--text-success)' : 'var(--text-muted)', borderColor: 'var(--border-color)' }}>
                        {row.enabled ? '启用' : '禁用'}
                      </span>
                      <span className="rounded border px-1.5 py-0.5" style={{ color: row.secret_value_set ? 'var(--text-success)' : 'var(--text-danger)', borderColor: 'var(--border-color)' }}>
                        {row.secret_value_set ? 'API Key 已设置' : 'API Key 缺失'}
                      </span>
                      <span className="rounded border px-1.5 py-0.5" style={{ color: 'var(--text-muted)', borderColor: 'var(--border-color)' }}>
                        {row.runtime_version}
                      </span>
                    </div>
                  </button>
                  <button type="button" title="删除" onClick={() => remove(row.key)}
                    className="mt-0.5 inline-flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] opacity-0 transition-colors hover:bg-red-500/10 hover:text-red-400 group-hover:opacity-100">
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              )
            })}
          </div>
        </div>

        <div className="rounded-lg border border-[var(--border-color)] bg-[var(--input-bg)] p-3">
          <div className="mb-3 flex items-center justify-between gap-3">
            <div>
              <h4 className="text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>{editingKey ? '编辑 Harness 模型' : '新增 Harness 模型'}</h4>
              <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>Runtime 0.0.1-rc.5 · Node 22</div>
            </div>
            <label className="inline-flex items-center gap-2 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
              <input type="checkbox" checked={form.enabled} onChange={e => setForm(f => ({ ...f, enabled: e.target.checked }))} />
              启用
            </label>
          </div>

          <div className="grid gap-2 md:grid-cols-2">
            <label className="min-w-0">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>模型 Key</div>
              <input value={form.key} disabled={!!editingKey} onChange={e => setForm(f => ({ ...f, key: e.target.value }))} placeholder="deepseek" className={inputClass} />
            </label>
            <label className="min-w-0">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>显示名称</div>
              <input value={form.label} onChange={e => setForm(f => ({ ...f, label: e.target.value }))} placeholder="DeepSeek Harness" className={inputClass} />
            </label>
            <label className="min-w-0">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>Provider</div>
              <input value={form.provider} onChange={e => setForm(f => ({ ...f, provider: e.target.value }))} placeholder="deepseek-official" className={inputClass} />
            </label>
            <label className="min-w-0">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>模型名</div>
              <input value={form.model} onChange={e => setForm(f => ({ ...f, model: e.target.value }))} placeholder="deepseek-chat" className={inputClass} />
            </label>
            <label className="min-w-0 md:col-span-2">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>Base URL</div>
              <input value={form.base_url} onChange={e => setForm(f => ({ ...f, base_url: e.target.value }))} placeholder="https://api.deepseek.com" className={inputClass} />
            </label>
            <label className="min-w-0">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{editingKey ? 'API Key（留空不改）' : 'API Key'}</div>
              <input type="password" value={form.secret_value} onChange={e => setForm(f => ({ ...f, secret_value: e.target.value }))}
                placeholder={editingKey ? '已保存则可留空' : 'sk-...'} autoComplete="new-password" className={inputClass} />
            </label>
            <label className="min-w-0">
              <div className="mb-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>Max Tokens</div>
              <input type="number" min="1" step="1" value={form.max_tokens} onChange={e => setForm(f => ({ ...f, max_tokens: e.target.value }))} placeholder="8192" className={inputClass} />
            </label>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex items-center gap-2 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
              <input type="checkbox" checked={form.use_proxy} onChange={e => setForm(f => ({ ...f, use_proxy: e.target.checked }))} />
              使用系统模型代理
            </label>
            <div className="flex gap-2">
              <button type="button" onClick={startNew}
                className="inline-flex h-9 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]">
                <Plus className="h-3.5 w-3.5" />
                新增
              </button>
              <button type="button" onClick={save} disabled={saving}
                className="inline-flex h-9 items-center gap-1.5 rounded-md bg-blue-600 px-3 text-[length:var(--fs-md)] font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-60">
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                保存
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

// 管理员: 已隐藏的拓展项目 (per-user). 列出全部 (用户, 拓展) 隐藏对, 可一键撤销隐藏.
// 撤销只恢复卡片可见性, 不能恢复彻底删除已清掉的 sessions/issues/星标/白名单.
type HiddenExtRow = {
  project_id: string
  user_id: string
  hidden_at: string
  project_name: string
  extension_name: string | null
  disabled: number | boolean
  user_display_name: string | null
}

function HiddenExtensionsCard() {
  const [rows, setRows] = useState<HiddenExtRow[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [restoringKey, setRestoringKey] = useState<string | null>(null)
  const [purgingKey, setPurgingKey] = useState<string | null>(null)

  const refresh = async () => {
    setLoading(true)
    try {
      const data = await api('/api/extensions/_admin/hidden')
      setRows(Array.isArray(data?.hidden) ? data.hidden : [])
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { refresh() }, [])

  const restore = async (row: HiddenExtRow) => {
    const key = `${row.project_id}/${row.user_id}`
    setRestoringKey(key)
    try {
      await api(`/api/extensions/_admin/hidden/${encodeURIComponent(row.project_id)}/${encodeURIComponent(row.user_id)}/restore`, {
        method: 'POST', body: JSON.stringify({}),
      })
      setRows(prev => prev.filter(r => !(r.project_id === row.project_id && r.user_id === row.user_id)))
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setRestoringKey(null)
    }
  }

  const purge = async (row: HiddenExtRow) => {
    const who = row.user_display_name || row.user_id
    const what = row.extension_name || row.project_name
    if (!window.confirm(`确认彻底删除用户「${who}」在拓展「${what}」的全部数据 (执行会话/任务单/星标/名单)？\n此操作不可恢复；卡片仍保持隐藏。`)) return
    const key = `${row.project_id}/${row.user_id}`
    setPurgingKey(key)
    try {
      await api(`/api/extensions/_admin/hidden/${encodeURIComponent(row.project_id)}/${encodeURIComponent(row.user_id)}/purge`, {
        method: 'POST', body: JSON.stringify({}),
      })
      setError('')
      await refresh()
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setPurgingKey(null)
    }
  }

  return (
    <section className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] p-4" data-tour="admin-section-extensions">
      <div className="mb-2 flex items-center justify-between">
        <div>
          <h3 className="text-[length:var(--fs-xl)] font-semibold flex items-center gap-1.5" style={{ color: 'var(--text-primary)' }}>
            <EyeOff className="h-3.5 w-3.5" /> 已隐藏的拓展
          </h3>
          <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            用户在项目页"隐藏"了拓展卡片. 管理员可「撤销隐藏」(恢复卡片、保留数据) 或「彻底删除」该用户在此拓展的数据 (不可恢复、卡片仍隐藏).
          </div>
        </div>
        <button onClick={refresh} disabled={loading}
          title="刷新"
          className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-color)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50">
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>
      {error && (
        <div className="mb-2 flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}
      {rows.length === 0 ? (
        <div className="text-[length:var(--fs-md)] py-3 text-center" style={{ color: 'var(--text-muted)' }}>
          {loading ? '加载中...' : '无隐藏记录'}
        </div>
      ) : (
        <div className="space-y-1.5">
          {rows.map(row => {
            const key = `${row.project_id}/${row.user_id}`
            const isRestoring = restoringKey === key
            const isPurging = purgingKey === key
            const rowBusy = isRestoring || isPurging
            return (
              <div key={key} className="flex items-center gap-3 px-3 py-2 rounded-lg border" style={{ background: 'var(--input-bg)', borderColor: 'var(--input-border)' }}>
                <div className="min-w-0 flex-1">
                  <div className="text-[length:var(--fs-lg)] font-medium truncate" style={{ color: 'var(--text-primary)' }}>
                    {row.project_name}
                    {row.extension_name && (
                      <span className="ml-1.5 text-[length:var(--fs-sm)] font-normal" style={{ color: 'var(--text-muted)' }}>
                        ({row.extension_name})
                      </span>
                    )}
                  </div>
                  <div className="text-[length:var(--fs-sm)] truncate" style={{ color: 'var(--text-muted)' }}>
                    用户 {row.user_display_name || row.user_id} · 隐藏于 {formatAbsolute(row.hidden_at)}
                  </div>
                </div>
                <button onClick={() => restore(row)} disabled={rowBusy}
                  className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md text-[length:var(--fs-sm)] font-medium transition-colors disabled:opacity-50 border"
                  style={{ background: 'var(--bg-primary)', borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}>
                  {isRestoring ? <Loader2 className="h-3 w-3 animate-spin" /> : <RotateCcw className="h-3 w-3" />}
                  撤销隐藏
                </button>
                <button onClick={() => purge(row)} disabled={rowBusy}
                  title="彻底删除该用户在此拓展的数据 (不可恢复)"
                  className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md text-[length:var(--fs-sm)] font-medium transition-colors disabled:opacity-50 border"
                  style={{ background: 'rgba(239,68,68,0.06)', borderColor: 'rgba(239,68,68,0.35)', color: 'var(--text-danger)' }}>
                  {isPurging ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
                  彻底删除
                </button>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

// ── Skill 与 Memory 备份和迁移 ─────────────────────────────────────────────

type MigrationInventoryItem = {
  id: string
  name: string
  description?: string
  body_length?: number
  created_by?: string
  created_at?: string
  updated_at?: string
  scope?: 'user' | 'project' | 'builtin'
  owner_id?: string
  visibility?: string | null
  can_manage?: boolean
  project_id?: string | null
  /** 技能市场来源/投稿状态 */
  market?: any
}

type MigrationProjectScope = {
  project_id: string
  project_name: string
  project_created_by?: string | null
  is_own_project?: boolean
  memories: MigrationInventoryItem[]
  skills: MigrationInventoryItem[]
}

type MigrationOthersUserScope = {
  owner_id: string
  memories: MigrationInventoryItem[]
  skills: MigrationInventoryItem[]
}

type MigrationInventory = {
  current_user_id?: string
  user_scope: {
    user_id: string
    memories: MigrationInventoryItem[]
    skills: MigrationInventoryItem[]
  }
  others_user_scopes?: MigrationOthersUserScope[]
  project_scopes: MigrationProjectScope[]
}

type MigrationPreviewItem = {
  index: number
  kind: 'memory' | 'skill'
  name: string
  description: string
  dir_name: string | null
  file_count: number | null
  body_length: number | null
}

type MigrationImportTarget = { kind: 'user' } | { kind: 'project'; project_id: string; project_name: string }

function migrationItemSubtitle(item: MigrationInventoryItem, kind: 'memory' | 'skill') {
  const parts: string[] = []
  if (kind === 'memory' && typeof item.body_length === 'number') parts.push(`${item.body_length} 字符`)
  if (item.description) parts.push(item.description)
  if (item.created_by) parts.push(`by ${item.created_by}`)
  return parts.join(' · ')
}

function ChecklistRow({
  checked,
  onToggle,
  title,
  subtitle,
  badge,
}: {
  checked: boolean
  onToggle: () => void
  title: string
  subtitle?: string
  badge?: string
}) {
  return (
    <label
      className="flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 transition-colors"
      style={{
        background: checked ? 'rgba(59,130,246,0.10)' : 'transparent',
        border: `1px solid ${checked ? 'rgba(59,130,246,0.36)' : 'var(--border-color)'}`,
      }}
    >
      <input
        type="checkbox"
        className="mt-0.5 h-3.5 w-3.5 flex-shrink-0"
        checked={checked}
        onChange={onToggle}
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          {badge && (
            <span
              className="rounded px-1 py-px text-[length:var(--fs-xs)] font-medium"
              style={{ background: 'var(--bg-hover)', color: 'var(--text-muted)' }}
            >
              {badge}
            </span>
          )}
          <span
            className="truncate text-[length:var(--fs-md)] font-medium"
            style={{ color: 'var(--text-primary)' }}
          >
            {title}
          </span>
        </div>
        {subtitle && (
          <div
            className="mt-0.5 truncate text-[length:var(--fs-sm)]"
            style={{ color: 'var(--text-muted)' }}
          >
            {subtitle}
          </div>
        )}
      </div>
    </label>
  )
}

function SkillMemoryMigrationPanel() {
  const [mode, setMode] = useState<'manage' | 'export' | 'import'>('manage')
  const isAdmin = useStore((s) => s.user?.role === 'admin')
  return (
    <section className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] p-4">
      <div className="mb-3 flex items-center justify-between">
        <div>
          <h3 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>
            Skill 与 Memory 管理
          </h3>
          <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            {isAdmin
              ? '管理、备份和迁移自己的用户级 / 项目级 Skill 与 Memory; 他人创建的条目仅可查看.'
              : '管理、备份和迁移你自己的用户级 Skill 与 Memory, 以及你能看到的项目级条目; 他人的条目仅可查看.'}
          </div>
        </div>
        <div className="flex rounded-md border border-[var(--border-color)] p-0.5">
          <button
            type="button"
            onClick={() => setMode('manage')}
            className="inline-flex h-7 items-center gap-1 rounded px-2.5 text-[length:var(--fs-md)] font-medium transition-colors"
            style={{
              background: mode === 'manage' ? 'var(--bg-hover)' : 'transparent',
              color: mode === 'manage' ? 'var(--text-primary)' : 'var(--text-secondary)',
            }}
          >
            <Settings className="h-3.5 w-3.5" />
            管理
          </button>
          <button
            type="button"
            onClick={() => setMode('export')}
            className="inline-flex h-7 items-center gap-1 rounded px-2.5 text-[length:var(--fs-md)] font-medium transition-colors"
            style={{
              background: mode === 'export' ? 'var(--bg-hover)' : 'transparent',
              color: mode === 'export' ? 'var(--text-primary)' : 'var(--text-secondary)',
            }}
          >
            <Download className="h-3.5 w-3.5" />
            导出
          </button>
          <button
            type="button"
            onClick={() => setMode('import')}
            className="inline-flex h-7 items-center gap-1 rounded px-2.5 text-[length:var(--fs-md)] font-medium transition-colors"
            style={{
              background: mode === 'import' ? 'var(--bg-hover)' : 'transparent',
              color: mode === 'import' ? 'var(--text-primary)' : 'var(--text-secondary)',
            }}
          >
            <Upload className="h-3.5 w-3.5" />
            导入
          </button>
        </div>
      </div>
      {mode === 'manage' ? <MigrationManageTab /> : mode === 'export' ? <MigrationExportTab /> : <MigrationImportTab />}
    </section>
  )
}

// ── 管理子模式 ─────────────────────────────────────────────────────────────
// 五条权限规则在该面板的可视化落地:
//   1. 自己的用户级: 可批量修改权限 (visible batch bar)
//   2. 自己的用户级: 可添加/查看/修改权限/移动/删除
//   3. 自己项目的项目级: 可添加/查看/修改权限/移动/删除
//   4. 他人用户级: 只读 (不显示任何修改类按钮, 顶部条幅声明)
//   5. 他人项目的项目级: 只读 (同上)
// 后端返回的 can_manage 决定 UI 行为, 与 canManageContextItem 一致.
function MigrationManageTab() {
  const [inventory, setInventory] = useState<MigrationInventory | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [editingItem, setEditingItem] = useState<{ kind: 'memory' | 'skill'; item: MigrationInventoryItem } | null>(null)
  const [accessItem, setAccessItem] = useState<{ kind: 'memory' | 'skill'; item: MigrationInventoryItem } | null>(null)
  const [movingItem, setMovingItem] = useState<{ kind: 'memory' | 'skill'; item: MigrationInventoryItem } | null>(null)
  const [creating, setCreating] = useState<{ kind: 'memory' | 'skill'; scope: 'user' | 'project'; project_id?: string } | null>(null)
  const [batchAccessOpen, setBatchAccessOpen] = useState(false)
  const [batchMoveOpen, setBatchMoveOpen] = useState(false)
  // 套件成员删除: 与「我的技能」列表一致, 让用户选择仅删此技能或卸载整个套件.
  const [suiteDeleteItem, setSuiteDeleteItem] = useState<MigrationInventoryItem | null>(null)
  const [suiteDeleteBusy, setSuiteDeleteBusy] = useState(false)
  const [suiteDeleteError, setSuiteDeleteError] = useState('')
  // 技能按套件分组, 与主技能列表保持一致.
  const [collapsedSuites, setCollapsedSuites] = useState<Set<string>>(new Set())

  const refresh = async () => {
    setLoading(true)
    setError('')
    try {
      const data = (await api('/api/admin/skill-memory/inventory')) as MigrationInventory
      setInventory(data)
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    refresh()
    const timer = window.setTimeout(() => setNotice(''), 2400)
    return () => window.clearTimeout(timer)
  }, [notice])

  const selfUserScope = inventory?.user_scope
  const ownProjects = (inventory?.project_scopes ?? []).filter((s) => s.is_own_project)
  const othersProjects = (inventory?.project_scopes ?? []).filter((s) => !s.is_own_project)
  const othersUserScopes = inventory?.others_user_scopes ?? []

  const toggleId = (id: string) => {
    const next = new Set(selectedIds)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setSelectedIds(next)
  }

  const selectMany = (ids: string[], select: boolean) => {
    const next = new Set(selectedIds)
    for (const id of ids) {
      if (select) next.add(id)
      else next.delete(id)
    }
    setSelectedIds(next)
  }

  const allSelfIds: string[] = useMemo(() => {
    if (!inventory) return []
    const ids: string[] = []
    for (const m of inventory.user_scope.memories) if (m.can_manage) ids.push(m.id)
    for (const s of inventory.user_scope.skills) if (s.can_manage) ids.push(s.id)
    for (const scope of ownProjects) {
      for (const m of scope.memories) if (m.can_manage) ids.push(m.id)
      for (const s of scope.skills) if (s.can_manage) ids.push(s.id)
    }
    return ids
  }, [inventory, ownProjects])

  const selectedManageable = useMemo(() => {
    if (!inventory) return [] as { kind: 'memory' | 'skill'; id: string; item: MigrationInventoryItem }[]
    const all: { kind: 'memory' | 'skill'; id: string; item: MigrationInventoryItem }[] = []
    const push = (kind: 'memory' | 'skill', list: MigrationInventoryItem[]) => {
      for (const it of list) {
        if (it.can_manage && selectedIds.has(it.id)) all.push({ kind, id: it.id, item: it })
      }
    }
    push('memory', inventory.user_scope.memories)
    push('skill', inventory.user_scope.skills)
    for (const scope of ownProjects) {
      push('memory', scope.memories)
      push('skill', scope.skills)
    }
    return all
  }, [inventory, selectedIds, ownProjects])

  const suitesOfItem = (item: MigrationInventoryItem) => {
    const market = item.market
    const list = Array.isArray(market?.suites) && market.suites.length > 0
      ? market.suites
      : (market?.suite ? [market.suite] : [])
    return list.filter((suite: any) => suite && suite.slug)
  }

  const deleteUrlOf = (kind: 'memory' | 'skill', item: MigrationInventoryItem) => {
    if (kind === 'skill' && item.scope === 'project' && item.project_id) {
      return `/api/projects/${encodeURIComponent(item.project_id)}/skills/${encodeURIComponent(item.id)}`
    }
    return `/api/${kind === 'memory' ? 'memories' : 'skills'}/${encodeURIComponent(item.id)}`
  }

  const deleteItem = async (kind: 'memory' | 'skill', item: MigrationInventoryItem) => {
    try {
      await api(deleteUrlOf(kind, item), { method: 'DELETE' })
      setNotice(`已删除 ${kind === 'memory' ? 'Memory' : 'Skill'}`)
      setSelectedIds((prev) => {
        const next = new Set(prev)
        next.delete(item.id)
        return next
      })
      await refresh()
    } catch (e: any) {
      setError(e?.message || String(e))
    }
  }

  const handleDelete = async (kind: 'memory' | 'skill', item: MigrationInventoryItem) => {
    if (kind === 'skill' && suitesOfItem(item).length > 0) {
      setSuiteDeleteError('')
      setSuiteDeleteItem(item)
      return
    }
    if (!window.confirm('确定删除该条目? 此操作不可撤销.')) return
    await deleteItem(kind, item)
  }

  const deleteSuiteSkillOnly = async () => {
    if (!suiteDeleteItem) return
    setSuiteDeleteBusy(true)
    setSuiteDeleteError('')
    try {
      await deleteItem('skill', suiteDeleteItem)
      setSuiteDeleteItem(null)
    } finally {
      setSuiteDeleteBusy(false)
    }
  }

  const uninstallSuiteFromItem = async (suite: any) => {
    setSuiteDeleteBusy(true)
    setSuiteDeleteError('')
    try {
      const result = await uninstallSkillMarketSuite(String(suite.slug))
      setNotice(`已卸载套件「${suite.name || suite.slug}」，删除 ${result?.removed ?? 0} 个技能`)
      setSuiteDeleteItem(null)
      setSelectedIds(new Set())
      await refresh()
    } catch (e: any) {
      setSuiteDeleteError(e?.message || String(e))
    } finally {
      setSuiteDeleteBusy(false)
    }
  }

  const handleMove = async (kind: 'memory' | 'skill', id: string, targetScope: 'user' | 'project', projectId?: string) => {
    try {
      await api(`/api/${kind === 'memory' ? 'memories' : 'skills'}/${encodeURIComponent(id)}/move`, {
        method: 'POST',
        body: JSON.stringify(targetScope === 'project' ? { project_id: projectId } : { scope: 'user' }),
      })
      setNotice(`${kind === 'skill' ? '已复制' : '已移动'}到 ${targetScope === 'user' ? '用户级' : '项目级'}`)
      setMovingItem(null)
      await refresh()
    } catch (e: any) {
      setError(e?.message || String(e))
    }
  }

  const handleBatchDelete = async () => {
    if (selectedManageable.length === 0) return
    const suiteMemberCount = selectedManageable.filter(({ kind, item }) => kind === 'skill' && suitesOfItem(item).length > 0).length
    const suiteHint = suiteMemberCount > 0
      ? `\n其中 ${suiteMemberCount} 个技能属于套件：只会删除这些技能并从套件成员中移除，不会删除整个套件。要整组删除请到「技能市场 → 套件」卸载。`
      : ''
    if (!window.confirm(`将删除选中的 ${selectedManageable.length} 条, 此操作不可撤销, 是否继续?${suiteHint}`)) return
    let ok = 0
    let fail = 0
    await Promise.all(selectedManageable.map(async ({ kind, item }) => {
      try {
        await api(deleteUrlOf(kind, item), { method: 'DELETE' })
        ok += 1
      } catch {
        fail += 1
      }
    }))
    setNotice(`批量删除完成: 成功 ${ok} 条${fail > 0 ? ` · 失败 ${fail} 条` : ''}`)
    setSelectedIds(new Set())
    await refresh()
  }

  const handleBatchAccess = async (visibility: string) => {
    if (selectedManageable.length === 0) return
    let ok = 0
    let fail = 0
    await Promise.all(selectedManageable.map(async ({ kind, id }) => {
      try {
        await api(`/api/${kind === 'memory' ? 'memories' : 'skills'}/${encodeURIComponent(id)}/access`, {
          method: 'PATCH',
          body: JSON.stringify({ visibility }),
        })
        ok += 1
      } catch {
        fail += 1
      }
    }))
    setNotice(`批量修改权限完成: 成功 ${ok} 条${fail > 0 ? ` · 失败 ${fail} 条` : ''}`)
    setBatchAccessOpen(false)
    await refresh()
  }

  const handleBatchMove = async (targetScope: 'user' | 'project', projectId?: string) => {
    if (selectedManageable.length === 0) return
    let ok = 0
    let fail = 0
    await Promise.all(selectedManageable.map(async ({ kind, id, item }) => {
      if (item.scope === targetScope && (targetScope !== 'project' || item.project_id === projectId)) {
        fail += 1
        return
      }
      try {
        await api(`/api/${kind === 'memory' ? 'memories' : 'skills'}/${encodeURIComponent(id)}/move`, {
          method: 'POST',
          body: JSON.stringify(targetScope === 'project' ? { project_id: projectId } : { scope: 'user' }),
        })
        ok += 1
      } catch {
        fail += 1
      }
    }))
    setNotice(`批量转移完成: 成功 ${ok} 条${fail > 0 ? ` · 失败 ${fail} 条` : ''}`)
    setBatchMoveOpen(false)
    setSelectedIds(new Set())
    await refresh()
  }

  const toggleSuite = (slug: string) => {
    setCollapsedSuites(previous => {
      const next = new Set(previous)
      if (next.has(slug)) next.delete(slug)
      else next.add(slug)
      return next
    })
  }

  const renderRow = (kind: 'memory' | 'skill', item: MigrationInventoryItem, nested = false) => {
    const selected = selectedIds.has(item.id)
    const canManage = !!item.can_manage
    return (
      <div
        key={item.id}
        className={`flex items-start gap-2 rounded-md px-2 py-1.5 ${nested ? 'ml-4 pl-2' : ''}`}
        style={{
          background: selected ? 'rgba(59,130,246,0.10)' : 'transparent',
          border: `1px solid ${selected ? 'rgba(59,130,246,0.36)' : 'var(--border-color)'}`,
        }}
      >
        {nested && <span className="mt-[7px] h-1.5 w-1.5 flex-shrink-0 rounded-full" style={{ background: 'var(--accent-suite)' }} aria-hidden="true" />}
        <input
          type="checkbox"
          className="mt-1 h-3.5 w-3.5 flex-shrink-0"
          checked={selected}
          onChange={() => toggleId(item.id)}
          disabled={!canManage}
          title={canManage ? '勾选后可批量操作' : '他人条目, 不可批量操作'}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className="rounded px-1 py-px text-[length:var(--fs-xs)] font-medium"
              style={{ background: 'var(--bg-hover)', color: 'var(--text-muted)' }}
            >
              {kind === 'memory' ? 'MEM' : 'SKILL'}
            </span>
            {item.visibility && (
              <span
                className="rounded px-1 py-px text-[length:var(--fs-xs)] font-medium"
                style={{
                  background: item.visibility === 'public' ? 'rgba(16,185,129,0.14)' : 'rgba(148,163,184,0.12)',
                  color: item.visibility === 'public' ? 'var(--text-success)' : 'var(--text-muted)',
                }}
              >
                {item.visibility === 'inherit' ? '继承项目'
                  : item.visibility === 'private' ? '仅自己'
                  : item.visibility === 'team' ? '同组'
                  : item.visibility === 'public' ? '公开'
                  : item.visibility === 'allowlist' ? '指定用户'
                  : item.visibility}
              </span>
            )}
            <span className="truncate text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>
              {item.name}
            </span>
            {kind === 'skill' && (() => {
              const badge = skillMarketBadge(item.market)
              if (nested && badge?.tone === 'purple') {
                const folder = suiteMemberFolder(item.market)
                if (!folder) return null
                return (
                  <span className="rounded px-1 py-px text-[length:var(--fs-xs)]" style={MARKET_TONE_STYLE.muted} title={item.market?.suite?.path}>
                    {folder}
                  </span>
                )
              }
              if (badge) {
                return (
                  <span
                    className="rounded px-1 py-px text-[length:var(--fs-xs)]"
                    style={MARKET_TONE_STYLE[badge.tone]}
                    title={item.market?.submission_error || undefined}
                  >{badge.label}</span>
                )
              }
              return <span className="rounded px-1 py-px text-[length:var(--fs-xs)]" style={MARKET_TONE_STYLE.muted}>未发布</span>
            })()}
            {!canManage && (
              <span
                className="rounded px-1 py-px text-[length:var(--fs-xs)]"
                style={{ background: 'rgba(148,163,184,0.16)', color: 'var(--text-muted)' }}
              >
                只读
              </span>
            )}
          </div>
          <div className="mt-0.5 truncate text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            {migrationItemSubtitle(item, kind)}
          </div>
        </div>
        {canManage ? (
          <div className="flex flex-shrink-0 items-center gap-1">
            <button
              type="button"
              title="编辑"
              onClick={() => setEditingItem({ kind, item })}
              className="inline-flex h-7 w-7 items-center justify-center rounded text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <FileText className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title="权限"
              onClick={() => setAccessItem({ kind, item })}
              className="inline-flex h-7 w-7 items-center justify-center rounded text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Eye className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title={kind === 'skill' ? '复制到其他位置' : '移动 scope'}
              onClick={() => setMovingItem({ kind, item })}
              className="inline-flex h-7 w-7 items-center justify-center rounded text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {kind === 'skill' ? <FolderInput className="h-3.5 w-3.5" /> : <FolderOpen className="h-3.5 w-3.5" />}
            </button>
            <button
              type="button"
              title="删除"
              onClick={() => handleDelete(kind, item)}
              className="inline-flex h-7 w-7 items-center justify-center rounded text-red-300 transition-colors hover:bg-red-500/10"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : null}
      </div>
    )
  }

  const renderSection = (
    title: string,
    subtitle: string,
    items: { kind: 'memory' | 'skill'; list: MigrationInventoryItem[] }[],
    editable: boolean,
    ids: string[] = [],
  ) => {
    const totalCount = items.reduce((sum, x) => sum + x.list.length, 0)
    if (totalCount === 0 && !editable) return null
    const allSelected = editable && ids.length > 0 && ids.every((id) => selectedIds.has(id))
    return (
      <div
        className="rounded-lg border p-3"
        style={{
          background: 'var(--bg-secondary)',
          borderColor: editable ? 'rgba(59,130,246,0.35)' : 'var(--border-color)',
        }}
      >
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-[length:var(--fs-lg)] font-medium" style={{ color: 'var(--text-primary)' }}>{title}</span>
              <span
                className="rounded px-1.5 py-px text-[length:var(--fs-xs)]"
                style={{
                  background: editable ? 'rgba(59,130,246,0.16)' : 'rgba(148,163,184,0.16)',
                  color: editable ? 'var(--accent-primary)' : 'var(--text-muted)',
                }}
              >
                {editable ? '可编辑' : '只读'}
              </span>
            </div>
            <div className="truncate text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{subtitle}</div>
          </div>
          {editable && ids.length > 0 && (
            <button
              type="button"
              onClick={() => selectMany(ids, !allSelected)}
              className="rounded border border-[var(--border-color)] px-1.5 py-0.5 text-[length:var(--fs-sm)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]"
            >
              {allSelected ? '取消全选' : '全选当前分组'}
            </button>
          )}
        </div>
        {totalCount === 0 ? (
          <div
            className="rounded-md border border-dashed border-[var(--border-color)] px-3 py-3 text-center text-[length:var(--fs-sm)]"
            style={{ color: 'var(--text-muted)' }}
          >
            暂无内容
          </div>
        ) : (
          <div className="flex flex-col gap-1">
            {items.map((scopeGroup, scopeIndex) => {
              if (scopeGroup.kind === 'memory') {
                return scopeGroup.list.map(it => renderRow(scopeGroup.kind, it))
              }
              const skillGroups = groupSkillsBySuite(scopeGroup.list)
              return skillGroups.map(group => (
                <div key={`${scopeIndex}:${group.key}`}>
                  {group.suite ? (() => {
                    const eligible = group.skills.filter(it => it.can_manage)
                    const allSelected = eligible.length > 0 && eligible.every(it => selectedIds.has(it.id))
                    const someSelected = eligible.some(it => selectedIds.has(it.id)) && !allSelected
                    const toggleSuiteSelection = () => {
                      const ids = eligible.map(it => it.id)
                      if (ids.length === 0) return
                      selectMany(ids, !allSelected)
                    }
                    return (
                      <>
                        <div className="mb-1 flex items-center gap-2 rounded-md border px-2 py-1.5" style={{ borderColor: 'var(--border-color)', background: 'color-mix(in srgb, var(--accent-suite) 6%, transparent)' }}>
                          <input
                            type="checkbox"
                            checked={allSelected}
                            ref={element => { if (element) element.indeterminate = someSelected }}
                            onChange={toggleSuiteSelection}
                            disabled={eligible.length === 0}
                            className="flex-shrink-0 accent-blue-500"
                            aria-label={`选择套件 ${group.suite.name || group.suite.slug} 的全部技能`}
                            data-testid={`admin-suite-select-${group.suite.slug}`}
                          />
                          <button
                            type="button"
                            onClick={() => toggleSuite(group.suite.slug)}
                            data-testid={`admin-suite-group-${group.suite.slug}`}
                            aria-expanded={!collapsedSuites.has(group.suite.slug)}
                            className="flex min-w-0 flex-1 items-center gap-2 text-left"
                          >
                            {collapsedSuites.has(group.suite.slug) ? <ChevronRight className="h-3.5 w-3.5 flex-shrink-0" /> : <ChevronDown className="h-3.5 w-3.5 flex-shrink-0" />}
                            <Package className="h-3.5 w-3.5 flex-shrink-0" style={{ color: 'var(--accent-suite)' }} />
                            <span className="min-w-0 flex-1 truncate text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>{group.suite.name || group.suite.slug}</span>
                            <span className="shrink-0 rounded px-1 py-px text-[length:var(--fs-xs)]" style={{ color: 'var(--accent-suite)', background: 'rgba(168,85,247,.16)' }}>套件</span>
                            <span className="shrink-0 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>{eligible.filter(it => selectedIds.has(it.id)).length}/{group.skills.length}</span>
                          </button>
                        </div>
                        {!collapsedSuites.has(group.suite.slug) && (
                          <div className="flex flex-col gap-1">
                            {group.skills.map(it => renderRow('skill', it, true))}
                          </div>
                        )}
                      </>
                    )
                  })() : (
                    group.skills.map(it => renderRow('skill', it, false))
                  )}
                </div>
              ))
            })}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-3" data-tour="skill-memory-manage-panel">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={refresh}
          disabled={loading}
          className="inline-flex h-8 items-center gap-1 rounded-md border border-[var(--border-color)] px-2.5 text-[length:var(--fs-md)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </button>
        <button
          type="button"
          onClick={() => setCreating({ kind: 'memory', scope: 'user' })}
          className="inline-flex h-8 items-center gap-1 rounded-md border border-[var(--border-color)] px-2.5 text-[length:var(--fs-md)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <Plus className="h-3.5 w-3.5" />
          新建我的 Memory
        </button>
        <button
          type="button"
          onClick={() => setCreating({ kind: 'skill', scope: 'user' })}
          className="inline-flex h-8 items-center gap-1 rounded-md border border-[var(--border-color)] px-2.5 text-[length:var(--fs-md)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <Plus className="h-3.5 w-3.5" />
          新建我的 Skill
        </button>
        {allSelfIds.length > 0 && (
          <button
            type="button"
            onClick={() => selectMany(allSelfIds, !allSelfIds.every((id) => selectedIds.has(id)))}
            className="inline-flex h-8 items-center gap-1 rounded-md border border-[var(--border-color)] px-2.5 text-[length:var(--fs-md)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {allSelfIds.every((id) => selectedIds.has(id)) ? '取消全选我的' : '全选我的'}
          </button>
        )}
        <span className="ml-auto text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
          已选 {selectedManageable.length} 条 (可管理)
        </span>
      </div>

      {selectedManageable.length > 0 && (
        <div
          className="flex flex-wrap items-center gap-2 rounded-md border border-cyan-500/30 bg-cyan-500/10 px-3 py-2"
        >
          <span className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>
            批量操作 ({selectedManageable.length} 条):
          </span>
          <button
            type="button"
            onClick={() => setBatchAccessOpen(true)}
            className="inline-flex h-7 items-center gap-1 rounded border border-[var(--border-color)] bg-[var(--bg-card)] px-2 text-[length:var(--fs-sm)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Eye className="h-3.5 w-3.5" />
            批量修改权限
          </button>
          <button
            type="button"
            onClick={() => setBatchMoveOpen(true)}
            className="inline-flex h-7 items-center gap-1 rounded border border-[var(--border-color)] bg-[var(--bg-card)] px-2 text-[length:var(--fs-sm)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            批量转移
          </button>
          <button
            type="button"
            onClick={handleBatchDelete}
            className="inline-flex h-7 items-center gap-1 rounded border border-red-500/30 bg-red-500/10 px-2 text-[length:var(--fs-sm)] text-red-300 transition-colors hover:bg-red-500/15"
          >
            <Trash2 className="h-3.5 w-3.5" />
            批量删除
          </button>
          <button
            type="button"
            onClick={() => setSelectedIds(new Set())}
            className="ml-auto inline-flex h-7 items-center rounded px-2 text-[length:var(--fs-sm)] text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
          >
            取消选择
          </button>
        </div>
      )}

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}

      {notice && (
        <div className="inline-flex items-center gap-1.5 self-start rounded-md border border-emerald-500/20 bg-emerald-500/10 px-2.5 py-1.5 text-[length:var(--fs-md)] text-emerald-300">
          <Check className="h-3.5 w-3.5" />
          {notice}
        </div>
      )}

      {loading && !inventory && (
        <div className="flex items-center gap-2 text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          加载中…
        </div>
      )}

      {inventory && (
        <>
          {/* 规则 1, 2: 自己的用户级 — 可批量改权限 + 可增删改移 */}
          {renderSection(
            `我的用户级 (${selfUserScope?.user_id ?? ''})`,
            '完整管理: 添加、查看、修改权限、移动、删除; 支持批量改权限',
            [
              { kind: 'memory', list: selfUserScope?.memories ?? [] },
              { kind: 'skill', list: selfUserScope?.skills ?? [] },
            ],
            true,
            [
              ...(selfUserScope?.memories ?? []).filter((m) => m.can_manage).map((m) => m.id),
              ...(selfUserScope?.skills ?? []).filter((s) => s.can_manage).map((s) => s.id),
            ],
          )}

          {/* 规则 3: 自己项目的项目级 — 可增删改移 */}
          {ownProjects.map((scope) => renderSection(
            `我创建的项目: ${scope.project_name}`,
            scope.project_id,
            [
              { kind: 'memory', list: scope.memories },
              { kind: 'skill', list: scope.skills },
            ],
            true,
            [
              ...scope.memories.filter((m) => m.can_manage).map((m) => m.id),
              ...scope.skills.filter((s) => s.can_manage).map((s) => s.id),
            ],
          ))}

          {/* 规则 4: 他人用户级 — 只读 */}
          {othersUserScopes.length > 0 && (
            <div className="rounded-md border border-[var(--border-color)] bg-[var(--bg-secondary)] px-3 py-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              以下为他人用户级 Skill / Memory, 仅可查看, 不可添加、修改权限、移动或删除.
            </div>
          )}
          {othersUserScopes.map((scope) => renderSection(
            `他人用户级 (${scope.owner_id})`,
            '只读: 不可修改权限、移动或删除',
            [
              { kind: 'memory', list: scope.memories },
              { kind: 'skill', list: scope.skills },
            ],
            false,
          ))}

          {/* 规则 5: 他人项目的项目级 — 只读 */}
          {othersProjects.length > 0 && (
            <div className="rounded-md border border-[var(--border-color)] bg-[var(--bg-secondary)] px-3 py-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              以下为他人项目的项目级 Skill / Memory, 仅可查看, 不可添加、修改权限、移动或删除.
            </div>
          )}
          {othersProjects.map((scope) => renderSection(
            `他人项目: ${scope.project_name}`,
            `创建者: ${scope.project_created_by ?? '(未知)'} · 只读`,
            [
              { kind: 'memory', list: scope.memories },
              { kind: 'skill', list: scope.skills },
            ],
            false,
          ))}
        </>
      )}

      {editingItem && (
        <MigrationItemEditModal
          kind={editingItem.kind}
          item={editingItem.item}
          onClose={() => setEditingItem(null)}
          onSaved={() => {
            setEditingItem(null)
            refresh()
          }}
        />
      )}

      {creating && (
        <MigrationItemEditModal
          kind={creating.kind}
          item={null}
          defaultScope={creating.scope}
          defaultProjectId={creating.project_id}
          onClose={() => setCreating(null)}
          onSaved={() => {
            setCreating(null)
            refresh()
          }}
        />
      )}

      {accessItem && (
        <MigrationItemAccessModal
          kind={accessItem.kind}
          item={accessItem.item}
          onClose={() => setAccessItem(null)}
          onSaved={() => {
            setAccessItem(null)
            refresh()
          }}
        />
      )}

      {movingItem && (
        <MigrationMoveTargetModal
          inventory={inventory}
          kind={movingItem.kind}
          item={movingItem.item}
          onClose={() => setMovingItem(null)}
          onConfirm={(targetScope, projectId) => handleMove(movingItem.kind, movingItem.item.id, targetScope, projectId)}
        />
      )}

      {batchAccessOpen && (
        <MigrationBatchAccessModal
          count={selectedManageable.length}
          onClose={() => setBatchAccessOpen(false)}
          onConfirm={(visibility) => handleBatchAccess(visibility)}
        />
      )}

      {batchMoveOpen && (
        <MigrationMoveTargetModal
          inventory={inventory}
          kind="memory"
          item={null}
          batchCount={selectedManageable.length}
          onClose={() => setBatchMoveOpen(false)}
          onConfirm={(targetScope, projectId) => handleBatchMove(targetScope, projectId)}
        />
      )}

      {suiteDeleteItem && (
        <SkillSuiteDeleteDialog
          skill={suiteDeleteItem}
          suites={suitesOfItem(suiteDeleteItem)}
          busy={suiteDeleteBusy}
          error={suiteDeleteError}
          onDeleteOnly={deleteSuiteSkillOnly}
          onUninstallSuite={uninstallSuiteFromItem}
          onClose={() => { if (!suiteDeleteBusy) setSuiteDeleteItem(null) }}
        />
      )}
    </div>
  )
}

function MigrationItemEditModal({
  kind,
  item,
  defaultScope,
  defaultProjectId,
  onClose,
  onSaved,
}: {
  kind: 'memory' | 'skill'
  item: MigrationInventoryItem | null
  defaultScope?: 'user' | 'project'
  defaultProjectId?: string
  onClose: () => void
  onSaved: () => void
}) {
  const isCreate = !item
  const [name, setName] = useState(item?.name ?? '')
  const [description, setDescription] = useState(item?.description ?? '')
  const [body, setBody] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [marketOpen, setMarketOpen] = useState(false)

  useEffect(() => {
    if (!item || kind !== 'memory') return
    let alive = true
    api(`/api/memories/${encodeURIComponent(item.id)}`)
      .then((data: any) => { if (alive) setBody(data?.body ?? '') })
      .catch((e: any) => { if (alive) setError(e?.message || String(e)) })
    return () => { alive = false }
  }, [item, kind])

  const handleSave = async () => {
    if (!name.trim()) {
      setError('name 不能为空')
      return
    }
    setSaving(true)
    setError('')
    try {
      if (kind === 'memory') {
        if (isCreate) {
          const payload: any = { name, description, body }
          if (defaultScope === 'project' && defaultProjectId) {
            // 项目级 memory 直接走项目路由
            await api(`/api/projects/${encodeURIComponent(defaultProjectId)}/memories`, {
              method: 'POST', body: JSON.stringify(payload),
            })
          } else {
            await api('/api/memories', { method: 'POST', body: JSON.stringify(payload) })
          }
        } else {
          await api(`/api/memories/${encodeURIComponent(item!.id)}`, {
            method: 'PATCH', body: JSON.stringify({ name, description, body }),
          })
        }
      } else {
        // skill 编辑只支持改名 / 描述, body 由 SKILL.md 文件组成, 不在此处编辑.
        if (isCreate) {
          await api('/api/skills', { method: 'POST', body: JSON.stringify({ name }) })
        } else if (item) {
          await api(`/api/skills/${encodeURIComponent(item.id)}`, {
            method: 'PATCH', body: JSON.stringify({ name, description }),
          })
        }
      }
      onSaved()
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
    <div className="mobius-sheet-overlay easy-modal-overlay-in fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4" onClick={() => closeMobileSheet(onClose)}>
      <div
        className="mobius-sheet-panel easy-modal-panel-in flex max-h-[88vh] w-full max-w-2xl flex-col gap-3 overflow-hidden rounded-2xl border border-[var(--border-color)] bg-[var(--modal-bg)] p-4 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3">
          <h4 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {isCreate ? `新建 ${kind === 'memory' ? 'Memory' : 'Skill'}` : `编辑 ${kind === 'memory' ? 'Memory' : 'Skill'}`}
          </h4>
          <div className="flex items-center gap-2">
            {isCreate && kind === 'skill' && (
              <button type="button" onClick={() => setMarketOpen(true)} className="inline-flex items-center gap-1 rounded border border-emerald-500/30 px-2.5 py-1 text-[length:var(--fs-sm)] text-emerald-400 transition-colors hover:bg-emerald-500/10">
                从技能市场导入
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="text-[length:var(--fs-md)] text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
            >
              关闭
            </button>
          </div>
        </div>
        {error && (
          <div className="rounded-md border border-red-500/25 bg-red-500/10 px-2.5 py-1.5 text-[length:var(--fs-md)] text-red-300">
            {error}
          </div>
        )}
        <label className="flex flex-col gap-1">
          <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>名称</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="h-9 rounded-md border border-[var(--input-border)] bg-[var(--input-bg)] px-3 text-[length:var(--fs-lg)]"
            style={{ color: 'var(--text-primary)' }}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>描述</span>
          <input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="一句话描述 (可空)"
            className="h-9 rounded-md border border-[var(--input-border)] bg-[var(--input-bg)] px-3 text-[length:var(--fs-lg)]"
            style={{ color: 'var(--text-primary)' }}
          />
        </label>
        {kind === 'memory' && (
          <label className="flex min-h-0 flex-1 flex-col gap-1">
            <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>正文 (Markdown)</span>
            <textarea
              value={body}
              onChange={(e) => setBody(e.target.value)}
              rows={12}
              className="min-h-[200px] w-full flex-1 resize-y rounded-md border border-[var(--input-border)] bg-[var(--input-bg)] p-2 font-mono text-[length:var(--fs-md)]"
              style={{ color: 'var(--text-primary)' }}
            />
          </label>
        )}
        {kind === 'skill' && (
          <div className="rounded-md border border-[var(--border-color)] bg-[var(--bg-secondary)] px-3 py-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            Skill 的多文件结构不在面板内编辑. 创建会调用 npx 安装; 已存在的 Skill 可改名称与描述, body 请在文件系统中编辑.
          </div>
        )}
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-9 items-center rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="inline-flex h-9 items-center gap-1.5 rounded-md px-3 text-[length:var(--fs-md)] font-medium text-white transition-colors disabled:opacity-50"
            style={{ background: '#2563eb' }}
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            保存
          </button>
        </div>
      </div>
    </div>
    {marketOpen && (
      <Suspense fallback={null}>
        <SkillMarketModal onClose={() => { setMarketOpen(false); onSaved() }} />
      </Suspense>
    )}
    </>
  )
}

function MigrationItemAccessModal({
  kind,
  item,
  onClose,
  onSaved,
}: {
  kind: 'memory' | 'skill'
  item: MigrationInventoryItem
  onClose: () => void
  onSaved: () => void
}) {
  const baseUrl = kind === 'memory' ? '/api/memories' : '/api/skills'
  const kindLabel = kind === 'memory' ? 'Memory' : 'Skill'
  const [visibility, setVisibility] = useState<string>(item.visibility || (item.scope === 'project' ? 'inherit' : 'private'))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const options = item.scope === 'project'
    ? [
        { value: 'inherit', label: '继承项目', description: '跟随所属项目的可见性。' },
        { value: 'private', label: '仅自己', description: '只有创建者和管理员可见。' },
        { value: 'public', label: '公开', description: '所有登录用户可见。' },
      ]
    : [
        { value: 'private', label: '仅自己', description: '只有创建者和管理员可见。' },
        { value: 'public', label: '公开', description: '所有登录用户可见。' },
      ]

  const handleSave = async () => {
    setSaving(true)
    setError('')
    try {
      await api(`${baseUrl}/${encodeURIComponent(item.id)}/access`, {
        method: 'PATCH',
        body: JSON.stringify({ visibility }),
      })
      onSaved()
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="mobius-sheet-overlay easy-modal-overlay-in fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4" onClick={() => closeMobileSheet(onClose)}>
      <div
        className="mobius-sheet-panel easy-modal-panel-in flex w-full max-w-lg flex-col gap-3 overflow-hidden rounded-2xl border border-[var(--border-color)] bg-[var(--modal-bg)] p-4 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h4 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>
            修改权限 · {kindLabel}
          </h4>
          <button
            type="button"
            onClick={onClose}
            className="text-[length:var(--fs-md)] text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
          >
            关闭
          </button>
        </div>
        <div className="truncate text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
          目标: {item.name} ({item.id})
        </div>
        {error && (
          <div className="rounded-md border border-red-500/25 bg-red-500/10 px-2.5 py-1.5 text-[length:var(--fs-md)] text-red-300">
            {error}
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          {options.map((opt) => (
            <label
              key={opt.value}
              className="flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2 transition-colors"
              style={{
                background: visibility === opt.value ? 'rgba(59,130,246,0.10)' : 'transparent',
                borderColor: visibility === opt.value ? 'rgba(59,130,246,0.36)' : 'var(--border-color)',
              }}
            >
              <input
                type="radio"
                name="visibility"
                value={opt.value}
                checked={visibility === opt.value}
                onChange={() => setVisibility(opt.value)}
                className="mt-0.5 h-3.5 w-3.5"
              />
              <div className="min-w-0">
                <div className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>{opt.label}</div>
                <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{opt.description}</div>
              </div>
            </label>
          ))}
        </div>
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-9 items-center rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="inline-flex h-9 items-center gap-1.5 rounded-md px-3 text-[length:var(--fs-md)] font-medium text-white transition-colors disabled:opacity-50"
            style={{ background: '#2563eb' }}
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            保存权限
          </button>
        </div>
      </div>
    </div>
  )
}

function MigrationBatchAccessModal({
  count,
  onClose,
  onConfirm,
}: {
  count: number
  onClose: () => void
  onConfirm: (visibility: string) => void
}) {
  const [visibility, setVisibility] = useState<string>('private')
  const options = [
    { value: 'private', label: '仅自己', description: '只有创建者和管理员可见' },
    { value: 'public', label: '公开', description: '所有登录用户可见' },
  ]
  return (
    <div className="mobius-sheet-overlay easy-modal-overlay-in fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4" onClick={() => closeMobileSheet(onClose)}>
      <div
        className="mobius-sheet-panel easy-modal-panel-in flex w-full max-w-lg flex-col gap-3 overflow-hidden rounded-2xl border border-[var(--border-color)] bg-[var(--modal-bg)] p-4 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h4 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>
            批量修改权限
          </h4>
          <button
            type="button"
            onClick={onClose}
            className="text-[length:var(--fs-md)] text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
          >
            关闭
          </button>
        </div>
        <div className="text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
          将对选中的 <span style={{ color: 'var(--text-primary)' }}>{count}</span> 条 Skill / Memory 应用统一的可见性. 项目级条目同时支持「继承项目」.
        </div>
        <div className="flex flex-col gap-1.5">
          {options.map((opt) => (
            <label
              key={opt.value}
              className="flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2 transition-colors"
              style={{
                background: visibility === opt.value ? 'rgba(59,130,246,0.10)' : 'transparent',
                borderColor: visibility === opt.value ? 'rgba(59,130,246,0.36)' : 'var(--border-color)',
              }}
            >
              <input
                type="radio"
                name="batch-visibility"
                value={opt.value}
                checked={visibility === opt.value}
                onChange={() => setVisibility(opt.value)}
                className="mt-0.5 h-3.5 w-3.5"
              />
              <div className="min-w-0">
                <div className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>{opt.label}</div>
                <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{opt.description}</div>
              </div>
            </label>
          ))}
        </div>
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-9 items-center rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => onConfirm(visibility)}
            className="inline-flex h-9 items-center gap-1.5 rounded-md px-3 text-[length:var(--fs-md)] font-medium text-white transition-colors"
            style={{ background: '#2563eb' }}
          >
            <Save className="h-3.5 w-3.5" />
            应用到 {count} 条
          </button>
        </div>
      </div>
    </div>
  )
}

function MigrationMoveTargetModal({
  inventory,
  kind,
  item,
  batchCount,
  onClose,
  onConfirm,
}: {
  inventory: MigrationInventory | null
  kind: 'memory' | 'skill'
  item: MigrationInventoryItem | null
  batchCount?: number
  onClose: () => void
  onConfirm: (targetScope: 'user' | 'project', projectId?: string) => void
}) {
  const [targetScope, setTargetScope] = useState<'user' | 'project'>('user')
  const [projectId, setProjectId] = useState<string>('')
  const ownProjects = (inventory?.project_scopes ?? []).filter((s) => s.is_own_project)
  const kindLabel = kind === 'memory' ? 'Memory' : 'Skill'
  const copiesSource = !batchCount && kind === 'skill'
  const targetLabel = batchCount
    ? `${batchCount} 条`
    : (item?.name ?? kindLabel)

  return (
    <div className="mobius-sheet-overlay easy-modal-overlay-in fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4" onClick={() => closeMobileSheet(onClose)}>
      <div
        className="mobius-sheet-panel easy-modal-panel-in flex w-full max-w-lg flex-col gap-3 overflow-hidden rounded-2xl border border-[var(--border-color)] bg-[var(--modal-bg)] p-4 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h4 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {batchCount ? '批量转移' : `${copiesSource ? '复制' : '移动'} · ${kindLabel}`}
          </h4>
          <button
            type="button"
            onClick={onClose}
            className="text-[length:var(--fs-md)] text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
          >
            关闭
          </button>
        </div>
        <div className="text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
          目标: {targetLabel}. {batchCount
            ? 'Skill 会复制并保留来源，Memory 会移动；目标只能选择自己拥有的位置。'
            : copiesSource
              ? '复制后来源仍会保留；只能复制到自己拥有的位置。'
              : '只能移动到自己拥有的位置 (用户级 / 自己创建的项目).'}
        </div>
        <div className="flex flex-col gap-2">
          <label
            className="flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2 transition-colors"
            style={{
              background: targetScope === 'user' ? 'rgba(59,130,246,0.10)' : 'transparent',
              borderColor: targetScope === 'user' ? 'rgba(59,130,246,0.36)' : 'var(--border-color)',
            }}
          >
            <input
              type="radio"
              name="move-target"
              checked={targetScope === 'user'}
              onChange={() => setTargetScope('user')}
              className="mt-0.5 h-3.5 w-3.5"
            />
            <div>
              <div className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>用户级</div>
              <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                {copiesSource ? '复制到' : '移动到'}我的用户级 ({inventory?.current_user_id})
              </div>
            </div>
          </label>
          <label
            className="flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2 transition-colors"
            style={{
              background: targetScope === 'project' ? 'rgba(59,130,246,0.10)' : 'transparent',
              borderColor: targetScope === 'project' ? 'rgba(59,130,246,0.36)' : 'var(--border-color)',
            }}
          >
            <input
              type="radio"
              name="move-target"
              checked={targetScope === 'project'}
              onChange={() => setTargetScope('project')}
              className="mt-0.5 h-3.5 w-3.5"
            />
            <div className="min-w-0 flex-1">
              <div className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>我创建的项目</div>
              <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>项目级 (继承项目可见性)</div>
              <select
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                disabled={targetScope !== 'project' || ownProjects.length === 0}
                className="mt-1.5 h-8 w-full rounded border border-[var(--input-border)] bg-[var(--input-bg)] px-2 text-[length:var(--fs-md)]"
                style={{ color: 'var(--text-primary)' }}
              >
                <option value="">{ownProjects.length === 0 ? '(没有可写入的项目)' : '请选择项目'}</option>
                {ownProjects.map((p) => (
                  <option key={p.project_id} value={p.project_id}>{p.project_name} ({p.project_id})</option>
                ))}
              </select>
            </div>
          </label>
        </div>
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-9 items-center rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => {
              if (targetScope === 'project' && !projectId) return
              onConfirm(targetScope, targetScope === 'project' ? projectId : undefined)
            }}
            disabled={targetScope === 'project' && !projectId}
            className="inline-flex h-9 items-center gap-1.5 rounded-md px-3 text-[length:var(--fs-md)] font-medium text-white transition-colors disabled:opacity-50"
            style={{ background: '#2563eb' }}
          >
            {copiesSource ? <Copy className="h-3.5 w-3.5" /> : <FolderOpen className="h-3.5 w-3.5" />}
            {batchCount ? '转移' : copiesSource ? '复制' : '移动'}
          </button>
        </div>
      </div>
    </div>
  )
}

function MigrationExportTab() {
  const [inventory, setInventory] = useState<MigrationInventory | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selectedMemoryIds, setSelectedMemoryIds] = useState<Set<string>>(new Set())
  const [selectedSkillIds, setSelectedSkillIds] = useState<Set<string>>(new Set())
  const [bundle, setBundle] = useState<string>('')
  const [bundleSummary, setBundleSummary] = useState<{ total: number; memories: number; skills: number; bytes: number } | null>(null)
  const [exporting, setExporting] = useState(false)
  const [copied, setCopied] = useState(false)
  const [scopeView, setScopeView] = useState<'self' | 'all'>('self')

  const refresh = async () => {
    setLoading(true)
    setError('')
    try {
      const data = (await api('/api/admin/skill-memory/inventory')) as MigrationInventory
      setInventory(data)
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { refresh() }, [])

  const toggleId = (set: Set<string>, setter: (next: Set<string>) => void, id: string) => {
    const next = new Set(set)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setter(next)
  }

  const bulkSet = (
    set: Set<string>,
    setter: (next: Set<string>) => void,
    ids: string[],
    select: boolean,
  ) => {
    const next = new Set(set)
    for (const id of ids) {
      if (select) next.add(id)
      else next.delete(id)
    }
    setter(next)
  }

  const handleExport = async () => {
    if (selectedMemoryIds.size === 0 && selectedSkillIds.size === 0) {
      setError('请至少勾选一条 skill 或 memory')
      return
    }
    setExporting(true)
    setError('')
    setBundle('')
    setBundleSummary(null)
    try {
      const data = (await api('/api/admin/skill-memory/export', {
        method: 'POST',
        body: JSON.stringify({
          memory_ids: Array.from(selectedMemoryIds),
          skill_ids: Array.from(selectedSkillIds),
        }),
      })) as { ok: boolean; base64: string; summary: { total: number; memories: number; skills: number; bytes: number } }
      setBundle(data.base64)
      setBundleSummary(data.summary)
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setExporting(false)
    }
  }

  const copyToClipboard = async () => {
    if (!bundle) return
    try {
      await navigator.clipboard.writeText(bundle)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch (e: any) {
      setError(`复制失败: ${e?.message || String(e)}`)
    }
  }

  const totalSelected = selectedMemoryIds.size + selectedSkillIds.size

  const visibleProjectScopes =
    scopeView === 'all'
      ? (inventory?.project_scopes ?? []).filter((s) => s.memories.length > 0 || s.skills.length > 0)
      : []

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={refresh}
          disabled={loading}
          className="inline-flex h-8 items-center gap-1 rounded-md border border-[var(--border-color)] px-2.5 text-[length:var(--fs-md)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          刷新清单
        </button>
        <div className="flex rounded-md border border-[var(--border-color)] p-0.5">
          <button
            type="button"
            onClick={() => setScopeView('self')}
            className="inline-flex h-7 items-center gap-1 rounded px-2.5 text-[length:var(--fs-md)] font-medium transition-colors"
            style={{
              background: scopeView === 'self' ? 'var(--bg-hover)' : 'transparent',
              color: scopeView === 'self' ? 'var(--text-primary)' : 'var(--text-secondary)',
            }}
          >
            显示自己
          </button>
          <button
            type="button"
            onClick={() => setScopeView('all')}
            className="inline-flex h-7 items-center gap-1 rounded px-2.5 text-[length:var(--fs-md)] font-medium transition-colors"
            style={{
              background: scopeView === 'all' ? 'var(--bg-hover)' : 'transparent',
              color: scopeView === 'all' ? 'var(--text-primary)' : 'var(--text-secondary)',
            }}
          >
            显示全部
          </button>
        </div>
        <span className="text-[length:var(--fs-md)] ml-auto" style={{ color: 'var(--text-muted)' }}>
          已勾选 {totalSelected} 条 (Memory {selectedMemoryIds.size} / Skill {selectedSkillIds.size})
        </span>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}

      {loading && !inventory && (
        <div className="flex items-center gap-2 text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          加载清单中…
        </div>
      )}

      {inventory && (
        <>
          <MigrationScopeBlock
            title={`用户级 (${inventory.user_scope.user_id})`}
            memories={inventory.user_scope.memories}
            skills={inventory.user_scope.skills}
            selectedMemoryIds={selectedMemoryIds}
            selectedSkillIds={selectedSkillIds}
            onToggleMemory={(id) => toggleId(selectedMemoryIds, setSelectedMemoryIds, id)}
            onToggleSkill={(id) => toggleId(selectedSkillIds, setSelectedSkillIds, id)}
            onBulkMemory={(ids, sel) => bulkSet(selectedMemoryIds, setSelectedMemoryIds, ids, sel)}
            onBulkSkill={(ids, sel) => bulkSet(selectedSkillIds, setSelectedSkillIds, ids, sel)}
          />

          {visibleProjectScopes.map((scope) => (
            <MigrationScopeBlock
              key={scope.project_id}
              title={`项目: ${scope.project_name}`}
              subtitle={scope.project_id}
              memories={scope.memories}
              skills={scope.skills}
              selectedMemoryIds={selectedMemoryIds}
              selectedSkillIds={selectedSkillIds}
              onToggleMemory={(id) => toggleId(selectedMemoryIds, setSelectedMemoryIds, id)}
              onToggleSkill={(id) => toggleId(selectedSkillIds, setSelectedSkillIds, id)}
              onBulkMemory={(ids, sel) => bulkSet(selectedMemoryIds, setSelectedMemoryIds, ids, sel)}
              onBulkSkill={(ids, sel) => bulkSet(selectedSkillIds, setSelectedSkillIds, ids, sel)}
            />
          ))}

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleExport}
              disabled={exporting || totalSelected === 0}
              className="inline-flex h-9 items-center gap-1.5 rounded-md px-3 text-[length:var(--fs-lg)] font-medium text-white transition-colors disabled:opacity-50"
              style={{ background: '#2563eb' }}
            >
              {exporting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
              生成 base64 字符串
            </button>
            {bundleSummary && (
              <span className="text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
                共 {bundleSummary.total} 条 (Memory {bundleSummary.memories} / Skill {bundleSummary.skills}) · {bundleSummary.bytes} bytes
              </span>
            )}
          </div>

          {bundle && (
            <div className="flex flex-col gap-2 rounded-lg border border-[var(--border-color)] bg-[var(--input-bg)] p-2">
              <div className="flex items-center justify-between">
                <span className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>
                  备份字符串 (base64)
                </span>
                <button
                  type="button"
                  onClick={copyToClipboard}
                  className="inline-flex h-7 items-center gap-1 rounded border border-[var(--border-color)] px-2 text-[length:var(--fs-sm)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied ? '已复制' : '复制'}
                </button>
              </div>
              <textarea
                readOnly
                value={bundle}
                rows={6}
                className="w-full resize-y rounded border border-[var(--input-border)] bg-[var(--bg-secondary)] p-2 font-mono text-[length:var(--fs-sm)]"
                style={{ color: 'var(--text-primary)' }}
              />
            </div>
          )}
        </>
      )}
    </div>
  )
}

function MigrationScopeBlock({
  title,
  subtitle,
  memories,
  skills,
  selectedMemoryIds,
  selectedSkillIds,
  onToggleMemory,
  onToggleSkill,
  onBulkMemory,
  onBulkSkill,
}: {
  title: string
  subtitle?: string
  memories: MigrationInventoryItem[]
  skills: MigrationInventoryItem[]
  selectedMemoryIds: Set<string>
  selectedSkillIds: Set<string>
  onToggleMemory: (id: string) => void
  onToggleSkill: (id: string) => void
  onBulkMemory: (ids: string[], select: boolean) => void
  onBulkSkill: (ids: string[], select: boolean) => void
}) {
  const allMemSelected = memories.length > 0 && memories.every((m) => selectedMemoryIds.has(m.id))
  const allSkSelected = skills.length > 0 && skills.every((s) => selectedSkillIds.has(s.id))
  const isEmpty = memories.length === 0 && skills.length === 0
  return (
    <div className="rounded-lg border border-[var(--border-color)] p-3" style={{ background: 'var(--bg-secondary)' }}>
      <div className="mb-2 flex items-center justify-between">
        <div className="min-w-0">
          <div className="truncate text-[length:var(--fs-lg)] font-medium" style={{ color: 'var(--text-primary)' }}>
            {title}
          </div>
          {subtitle && (
            <div className="truncate text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              {subtitle}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {memories.length > 0 && (
            <button
              type="button"
              onClick={() => onBulkMemory(memories.map((m) => m.id), !allMemSelected)}
              className="rounded border border-[var(--border-color)] px-1.5 py-0.5 text-[length:var(--fs-sm)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]"
            >
              {allMemSelected ? '取消 Memory' : '全选 Memory'}
            </button>
          )}
          {skills.length > 0 && (
            <button
              type="button"
              onClick={() => onBulkSkill(skills.map((s) => s.id), !allSkSelected)}
              className="rounded border border-[var(--border-color)] px-1.5 py-0.5 text-[length:var(--fs-sm)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]"
            >
              {allSkSelected ? '取消 Skill' : '全选 Skill'}
            </button>
          )}
        </div>
      </div>
      {isEmpty ? (
        <div className="rounded-md border border-dashed border-[var(--border-color)] px-3 py-3 text-center text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
          这个 scope 下没有 Skill / Memory.
        </div>
      ) : (
        <div className="grid gap-2 md:grid-cols-2">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              <FileText className="h-3.5 w-3.5" />
              Memory ({memories.length})
            </div>
            {memories.length === 0 ? (
              <div className="rounded-md border border-dashed border-[var(--border-color)] px-2 py-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                无
              </div>
            ) : memories.map((m) => (
              <ChecklistRow
                key={m.id}
                checked={selectedMemoryIds.has(m.id)}
                onToggle={() => onToggleMemory(m.id)}
                title={m.name}
                subtitle={migrationItemSubtitle(m, 'memory')}
                badge="MEM"
              />
            ))}
          </div>
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              <Sparkles className="h-3.5 w-3.5" />
              Skill ({skills.length})
            </div>
            {skills.length === 0 ? (
              <div className="rounded-md border border-dashed border-[var(--border-color)] px-2 py-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                无
              </div>
            ) : skills.map((s) => (
              <ChecklistRow
                key={s.id}
                checked={selectedSkillIds.has(s.id)}
                onToggle={() => onToggleSkill(s.id)}
                title={s.name}
                subtitle={migrationItemSubtitle(s, 'skill')}
                badge="SKILL"
              />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function MigrationImportTab() {
  const [inventory, setInventory] = useState<MigrationInventory | null>(null)
  const [target, setTarget] = useState<MigrationImportTarget>({ kind: 'user' })
  const [bundleInput, setBundleInput] = useState('')
  const [previewItems, setPreviewItems] = useState<MigrationPreviewItem[] | null>(null)
  const [previewMeta, setPreviewMeta] = useState<{ exported_at: string; exported_by: string } | null>(null)
  const [selectedIndexes, setSelectedIndexes] = useState<Set<number>>(new Set())
  const [previewing, setPreviewing] = useState(false)
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<{ imported: { kind: string; name: string }[]; skipped: { kind: string; name: string; reason: string }[] } | null>(null)

  useEffect(() => {
    let cancelled = false
    api('/api/admin/skill-memory/inventory')
      .then((data: MigrationInventory) => { if (!cancelled) setInventory(data) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  const handlePreview = async () => {
    if (!bundleInput.trim()) {
      setError('请粘贴 base64 备份字符串')
      return
    }
    setPreviewing(true)
    setError('')
    setPreviewItems(null)
    setPreviewMeta(null)
    setSelectedIndexes(new Set())
    setResult(null)
    try {
      const data = (await api('/api/admin/skill-memory/preview', {
        method: 'POST',
        body: JSON.stringify({ bundle: bundleInput }),
      })) as { ok: boolean; exported_at: string; exported_by: string; items: MigrationPreviewItem[] }
      setPreviewItems(data.items)
      setPreviewMeta({ exported_at: data.exported_at || '', exported_by: data.exported_by || '' })
      // 默认全选
      setSelectedIndexes(new Set(data.items.map((it) => it.index)))
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setPreviewing(false)
    }
  }

  const handleImport = async () => {
    if (!previewItems) {
      setError('请先点击「预览」')
      return
    }
    if (selectedIndexes.size === 0) {
      setError('请至少勾选一条')
      return
    }
    setImporting(true)
    setError('')
    setResult(null)
    try {
      const targetPayload = target.kind === 'project'
        ? { scope: 'project', project_id: target.project_id }
        : { scope: 'user' }
      const data = (await api('/api/admin/skill-memory/import', {
        method: 'POST',
        body: JSON.stringify({
          bundle: bundleInput,
          target: targetPayload,
          indexes: Array.from(selectedIndexes),
        }),
      })) as { ok: boolean; imported: { kind: string; name: string }[]; skipped: { kind: string; name: string; reason: string }[] }
      setResult({ imported: data.imported || [], skipped: data.skipped || [] })
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setImporting(false)
    }
  }

  const toggleIndex = (idx: number) => {
    const next = new Set(selectedIndexes)
    if (next.has(idx)) next.delete(idx)
    else next.add(idx)
    setSelectedIndexes(next)
  }

  const bulkSelect = (select: boolean, filter?: (it: MigrationPreviewItem) => boolean) => {
    if (!previewItems) return
    const next = new Set(selectedIndexes)
    for (const it of previewItems) {
      if (filter && !filter(it)) continue
      if (select) next.add(it.index)
      else next.delete(it.index)
    }
    setSelectedIndexes(next)
  }

  const targetValue = target.kind === 'user' ? '__user__' : `project:${target.project_id}`
  const onTargetChange = (value: string) => {
    if (value === '__user__') { setTarget({ kind: 'user' }); return }
    if (value.startsWith('project:')) {
      const pid = value.slice('project:'.length)
      const scope = inventory?.project_scopes.find((s) => s.project_id === pid)
      if (scope) setTarget({ kind: 'project', project_id: pid, project_name: scope.project_name })
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <label className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>
          1. 粘贴 base64 备份字符串
        </label>
        <textarea
          value={bundleInput}
          onChange={(e) => setBundleInput(e.target.value)}
          placeholder="把上一步导出得到的 base64 字符串粘贴到这里"
          rows={5}
          className="w-full resize-y rounded border border-[var(--input-border)] bg-[var(--input-bg)] p-2 font-mono text-[length:var(--fs-sm)]"
          style={{ color: 'var(--text-primary)' }}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <label className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>
          2. 选择导入目标
        </label>
        <select
          value={targetValue}
          onChange={(e) => onTargetChange(e.target.value)}
          className="h-8 rounded border border-[var(--input-border)] bg-[var(--input-bg)] px-2 text-[length:var(--fs-md)]"
          style={{ color: 'var(--text-primary)' }}
        >
          <option value="__user__">用户级 (当前管理员)</option>
          {inventory?.project_scopes.map((p) => (
            <option key={p.project_id} value={`project:${p.project_id}`}>
              项目: {p.project_name} ({p.project_id})
            </option>
          ))}
        </select>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={handlePreview}
          disabled={previewing || !bundleInput.trim()}
          className="inline-flex h-9 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-lg)] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
        >
          {previewing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eye className="h-3.5 w-3.5" />}
          3. 预览备份内容
        </button>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}

      {previewItems && (
        <div className="rounded-lg border border-[var(--border-color)] p-3" style={{ background: 'var(--bg-secondary)' }}>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>
              4. 勾选要导入的条目 ({selectedIndexes.size} / {previewItems.length})
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button type="button" onClick={() => bulkSelect(true)}
                className="rounded border border-[var(--border-color)] px-1.5 py-0.5 text-[length:var(--fs-sm)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]">
                全选
              </button>
              <button type="button" onClick={() => bulkSelect(false)}
                className="rounded border border-[var(--border-color)] px-1.5 py-0.5 text-[length:var(--fs-sm)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]">
                清空
              </button>
              <button type="button" onClick={() => bulkSelect(true, (it) => it.kind === 'memory')}
                className="rounded border border-[var(--border-color)] px-1.5 py-0.5 text-[length:var(--fs-sm)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]">
                仅选 Memory
              </button>
              <button type="button" onClick={() => bulkSelect(true, (it) => it.kind === 'skill')}
                className="rounded border border-[var(--border-color)] px-1.5 py-0.5 text-[length:var(--fs-sm)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]">
                仅选 Skill
              </button>
            </div>
          </div>
          {previewMeta && (previewMeta.exported_at || previewMeta.exported_by) && (
            <div className="mb-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              来源: {previewMeta.exported_by || '(未知)'} · 导出时间: {formatAbsolute(previewMeta.exported_at) || '(未知)'}
            </div>
          )}
          <div className="grid gap-1.5 md:grid-cols-2">
            {previewItems.map((it) => (
              <ChecklistRow
                key={it.index}
                checked={selectedIndexes.has(it.index)}
                onToggle={() => toggleIndex(it.index)}
                title={it.name}
                subtitle={
                  it.kind === 'memory'
                    ? `${it.body_length ?? 0} 字符${it.description ? ' · ' + it.description : ''}`
                    : `${it.file_count ?? 0} 个文件${it.dir_name ? ' · ' + it.dir_name : ''}${it.description ? ' · ' + it.description : ''}`
                }
                badge={it.kind === 'memory' ? 'MEM' : 'SKILL'}
              />
            ))}
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleImport}
              disabled={importing || selectedIndexes.size === 0}
              className="inline-flex h-9 items-center gap-1.5 rounded-md px-3 text-[length:var(--fs-lg)] font-medium text-white transition-colors disabled:opacity-50"
              style={{ background: 'var(--text-success)' }}
            >
              {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
              5. 导入到 {target.kind === 'user' ? '用户级' : `项目「${target.project_name}」`}
            </button>
          </div>
        </div>
      )}

      {result && (
        <div className="rounded-lg border border-[var(--border-color)] p-3" style={{ background: 'var(--bg-secondary)' }}>
          <div className="mb-2 flex items-center gap-2 text-[length:var(--fs-lg)] font-medium" style={{ color: 'var(--text-primary)' }}>
            <FolderOpen className="h-4 w-4" />
            导入结果
          </div>
          <div className="text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
            成功 {result.imported.length} 条, 跳过 {result.skipped.length} 条
          </div>
          {result.imported.length > 0 && (
            <ul className="mt-2 space-y-0.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-primary)' }}>
              {result.imported.map((it, i) => (
                <li key={i}>
                  <span className="mr-1 rounded bg-[var(--bg-hover)] px-1 py-px text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
                    {it.kind === 'memory' ? 'MEM' : 'SKILL'}
                  </span>
                  {it.name}
                </li>
              ))}
            </ul>
          )}
          {result.skipped.length > 0 && (
            <ul className="mt-2 space-y-0.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              {result.skipped.map((it, i) => (
                <li key={i}>
                  <span className="mr-1 rounded bg-[var(--bg-hover)] px-1 py-px text-[length:var(--fs-xs)]">
                    {it.kind === 'memory' ? 'MEM' : 'SKILL'}
                  </span>
                  {it.name} — {it.reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

function AdminCustomLogoCard() {
  const customLogo = useCustomLogo()
  const hideLogo = useStore((s) => s.branding.hideLogo)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!notice && !error) return undefined
    const timer = window.setTimeout(() => { setNotice(''); setError('') }, 4000)
    return () => window.clearTimeout(timer)
  }, [notice, error])

  const pickFile = async (file: File) => {
    setNotice('')
    setError('')
    try {
      const dataUrl = await importCustomLogoFile(file)
      writeCustomLogo(dataUrl)
      setNotice(`已替换为「${file.name}」，仅保存在当前浏览器`)
    } catch (e: any) {
      setError(e?.message || '图片处理失败，请换一张图片')
    }
  }

  const restoreDefault = () => {
    if (!window.confirm('恢复为默认 Logo？自定义图片会从当前浏览器移除。')) return
    writeCustomLogo(null)
    setError('')
    setNotice('已恢复默认 Logo')
  }

  const maxSizeMb = Math.round(CUSTOM_LOGO_MAX_FILE_BYTES / 1024 / 1024)

  return (
    <section
      data-text-redaction-ignore="true"
      data-tour="admin-section-custom-logo"
      className="overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-color)] px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <ImagePlus className="h-4 w-4 text-cyan-400" />
            <h3 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>自定义 Logo</h3>
          </div>
          <p className="mt-1 text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
            上传一张图片替换莫比乌斯默认 Logo，作用于顶栏、登录页、欢迎页以及浏览器标签页图标。图片只保存在当前浏览器，不会上传到服务器。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-cyan-500/35 bg-cyan-500/10 px-3 text-[length:var(--fs-md)] font-medium text-cyan-300 transition-colors hover:bg-cyan-500/15"
          >
            <Upload className="h-3.5 w-3.5" />
            {customLogo ? '更换图片' : '选择图片'}
          </button>
          <button
            type="button"
            onClick={restoreDefault}
            disabled={!customLogo}
            title={customLogo ? undefined : '当前使用的就是默认 Logo'}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            style={{ color: 'var(--text-secondary)' }}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            恢复默认
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-4 px-4 py-4">
        <div
          className="flex h-20 w-20 shrink-0 items-center justify-center rounded-lg border border-[var(--border-color)]"
          style={{ background: 'var(--bg-secondary)' }}
        >
          <img
            src={customLogo || '/logo.png'}
            alt="Logo 预览"
            className="max-h-14 max-w-14 object-contain"
            draggable={false}
          />
        </div>
        <div className="min-w-0 text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
          <div style={{ color: 'var(--text-primary)' }}>
            {customLogo ? '当前：自定义 Logo' : '当前：默认 Logo'}
          </div>
          <div className="mt-1">支持 PNG / JPG / SVG / WebP，不超过 {maxSizeMb}MB；过大的图片会自动等比缩小。</div>
          <div className="mt-1">换浏览器或清除浏览器数据后需要重新上传。</div>
          {hideLogo && (
            <div className="mt-1 text-amber-400">
              当前系统配置已关闭 Logo 展示（MOBIUS_ADVANCED_HIDE_LOGO），自定义 Logo 暂不会显示。
            </div>
          )}
        </div>
      </div>

      {(notice || error) && (
        <div className="border-t border-[var(--border-color)] px-4 py-2 text-[length:var(--fs-md)]" style={{ color: error ? 'var(--text-danger)' : 'var(--text-secondary)' }}>
          {error || notice}
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0]
          // 同一文件二次选择也要触发 change, 因此每次都清空 value.
          event.target.value = ''
          if (file) void pickFile(file)
        }}
      />
    </section>
  )
}

function AdminBrandNameCard() {
  const branding = useStore((s) => s.branding)
  const override = useBrandNameOverride()
  const [zh, setZh] = useState(override.zh)
  const [en, setEn] = useState(override.en)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  // 其他标签页改了自定义名 (storage 事件) 时把输入框同步过来.
  useEffect(() => {
    setZh(override.zh)
    setEn(override.en)
  }, [override.zh, override.en])

  useEffect(() => {
    if (!notice && !error) return undefined
    const timer = window.setTimeout(() => { setNotice(''); setError('') }, 4000)
    return () => window.clearTimeout(timer)
  }, [notice, error])

  const hasOverride = !!(override.zh || override.en)
  const maxLength = 40

  const save = () => {
    setNotice('')
    setError('')
    const nextZh = zh.trim()
    const nextEn = en.trim()
    if (nextZh.length > maxLength || nextEn.length > maxLength) {
      setError(`名称不能超过 ${maxLength} 个字符`)
      return
    }
    try {
      writeBrandNameOverride({ zh: nextZh, en: nextEn })
      setNotice(nextZh || nextEn ? '已保存，仅对当前浏览器生效' : '已清除自定义名称，恢复服务端下发名称')
    } catch {
      setError('浏览器存储空间不足，保存失败')
    }
  }

  const restoreDefault = () => {
    if (!hasOverride) return
    if (!window.confirm('恢复为服务端下发的系统名称？自定义名称会从当前浏览器移除。')) return
    writeBrandNameOverride({ zh: '', en: '' })
    setZh('')
    setEn('')
    setError('')
    setNotice('已恢复服务端下发名称')
  }

  return (
    <section
      data-text-redaction-ignore="true"
      data-tour="admin-section-brand-name"
      className="overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-color)] px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Type className="h-4 w-4 text-cyan-400" />
            <h3 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>自定义系统名称</h3>
          </div>
          <p className="mt-1 text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
            替换系统名称，作用于浏览器标签标题、登录页等位置。只保存在当前浏览器，不会上传到服务器。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={save}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-cyan-500/35 bg-cyan-500/10 px-3 text-[length:var(--fs-md)] font-medium text-cyan-300 transition-colors hover:bg-cyan-500/15"
          >
            <Save className="h-3.5 w-3.5" />
            保存名称
          </button>
          <button
            type="button"
            onClick={restoreDefault}
            disabled={!hasOverride}
            title={hasOverride ? undefined : '当前使用的就是服务端下发的名称'}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            style={{ color: 'var(--text-secondary)' }}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            恢复默认
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 px-4 py-4 md:grid-cols-2">
        <label className="flex flex-col gap-1.5">
          <span className="text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>中文名称</span>
          <input
            type="text"
            value={zh}
            maxLength={maxLength}
            onChange={(event) => setZh(event.target.value)}
            placeholder={`默认：${SERVER_BRAND_NAME.zh}`}
            className="h-9 w-full rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-lg)] outline-none transition-colors focus:border-cyan-500/60"
            style={{ background: 'var(--input-bg)', color: 'var(--text-primary)' }}
          />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>英文名称</span>
          <input
            type="text"
            value={en}
            maxLength={maxLength}
            onChange={(event) => setEn(event.target.value)}
            placeholder={`默认：${SERVER_BRAND_NAME.en}`}
            className="h-9 w-full rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-lg)] outline-none transition-colors focus:border-cyan-500/60"
            style={{ background: 'var(--input-bg)', color: 'var(--text-primary)' }}
          />
        </label>
      </div>

      <div className="px-4 pb-4 text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
        <div>
          当前生效：{branding.systemNameZh || '（空）'}
          {branding.systemNameEn ? ` / ${branding.systemNameEn}` : ''}
          {hasOverride ? '（含本机自定义）' : '（服务端下发）'}
        </div>
        <div className="mt-1">留空表示该项不覆盖；换浏览器或清除浏览器数据后需要重新设置。</div>
      </div>

      {(notice || error) && (
        <div className="border-t border-[var(--border-color)] px-4 py-2 text-[length:var(--fs-md)]" style={{ color: error ? 'var(--text-danger)' : 'var(--text-secondary)' }}>
          {error || notice}
        </div>
      )}
    </section>
  )
}

function AdminTextRedactionPanel() {
  const [rules, setRules] = useState<TextRedactionRule[]>(() => readTextRedactionRules())
  const [globallyEnabled, setGloballyEnabled] = useState<boolean>(() => readTextRedactionEnabled())
  const [newKeyword, setNewKeyword] = useState('')
  const [newReplacement, setNewReplacement] = useState('')
  const [importDraft, setImportDraft] = useState('')
  const [notice, setNotice] = useState('')
  const [pushing, setPushing] = useState(false)
  const [globalUpdatedAt, setGlobalUpdatedAt] = useState<string | null>(null)
  const [globalUpdatedBy, setGlobalUpdatedBy] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const isAdmin = useStore((s) => s.user?.role === 'admin')

  useEffect(() => {
    const reload = () => setRules(readTextRedactionRules())
    const reloadEnabled = () => setGloballyEnabled(readTextRedactionEnabled())
    const handleStorage = (event: StorageEvent) => {
      if (event.key === TEXT_REDACTION_STORAGE_KEY) reload()
      if (event.key === TEXT_REDACTION_ENABLED_STORAGE_KEY) reloadEnabled()
    }

    window.addEventListener(TEXT_REDACTION_RULES_EVENT, reload)
    window.addEventListener(TEXT_REDACTION_ENABLED_EVENT, reloadEnabled)
    window.addEventListener('storage', handleStorage)
    return () => {
      window.removeEventListener(TEXT_REDACTION_RULES_EVENT, reload)
      window.removeEventListener(TEXT_REDACTION_ENABLED_EVENT, reloadEnabled)
      window.removeEventListener('storage', handleStorage)
    }
  }, [])

  useEffect(() => {
    if (!notice) return undefined
    const timer = window.setTimeout(() => setNotice(''), 2600)
    return () => window.clearTimeout(timer)
  }, [notice])

  useEffect(() => {
    let cancelled = false
    syncTextRedactionGlobalOnStartup()
      .then((payload) => {
        if (cancelled || !payload) return
        setGlobalUpdatedAt(payload.updatedAt)
        setGlobalUpdatedBy(payload.updatedBy)
        setRules(readTextRedactionRules())
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  const activeCount = useMemo(() => (
    rules.filter((rule) => rule.enabled && rule.keyword.trim()).length
  ), [rules])

  const persistRules = (nextRules: TextRedactionRule[], message: string) => {
    const saved = writeTextRedactionRules(nextRules)
    setRules(saved)
    setNotice(message)
  }

  const importRulesFromText = (text: string, sourceLabel = '文本') => {
    const summary = parseTextRedactionImport(text)
    if (summary.rules.length === 0) {
      setNotice(summary.skipped > 0 ? `${sourceLabel}中没有可导入的有效规则` : '请先填写或选择要导入的规则')
      return
    }

    const merged = mergeTextRedactionRules(rules, summary.rules)
    persistRules(
      merged.rules,
      `${sourceLabel}导入完成：新增 ${merged.added} 条，更新 ${merged.updated} 条${summary.skipped > 0 ? `，跳过 ${summary.skipped} 条` : ''}`,
    )
    setImportDraft('')
  }

  const importRulesFromFile = (file: File) => {
    const reader = new FileReader()
    reader.onload = () => {
      importRulesFromText(String(reader.result || ''), file.name)
    }
    reader.onerror = () => setNotice('文件读取失败，请换一个文件再试')
    reader.readAsText(file, 'utf-8')
  }

  const downloadRules = (format: 'json' | 'csv') => {
    if (rules.length === 0) {
      setNotice('当前没有可导出的规则')
      return
    }

    const content = format === 'json'
      ? exportTextRedactionRulesJson(rules)
      : exportTextRedactionRulesCsv(rules)
    const type = format === 'json' ? 'application/json;charset=utf-8' : 'text/csv;charset=utf-8'
    const blob = new Blob([content], { type })
    const url = window.URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
    anchor.href = url
    anchor.download = `text-redaction-rules-${stamp}.${format}`
    anchor.click()
    window.URL.revokeObjectURL(url)
    setNotice(`已导出 ${rules.length} 条规则`)
  }

  const addRule = () => {
    const keyword = newKeyword.trim()
    if (!keyword) {
      setNotice('请先填写关键词')
      return
    }

    if (rules.some((rule) => rule.keyword.trim() === keyword)) {
      setNotice('这个关键词已经在列表中')
      return
    }

    persistRules([
      ...rules,
      {
        id: createTextRedactionRuleId(),
        keyword,
        replacement: newReplacement,
        enabled: true,
      },
    ], '规则已添加并立即生效')
    setNewKeyword('')
    setNewReplacement('')
  }

  const updateRule = (id: string, patch: Partial<TextRedactionRule>) => {
    setRules((prev) => prev.map((rule) => (
      rule.id === id ? { ...rule, ...patch } : rule
    )))
  }

  const deleteRule = (id: string) => {
    persistRules(rules.filter((rule) => rule.id !== id), '规则已删除并立即生效')
  }

  const clearRules = () => {
    if (rules.length === 0) return
    const ok = window.confirm('清空全部文字替换规则？')
    if (!ok) return
    persistRules([], '已清空全部规则')
  }

  const toggleGlobalEnabled = () => {
    const next = writeTextRedactionEnabled(!globallyEnabled)
    setGloballyEnabled(next)
    setNotice(next ? '已切换到隐藏模式，规则继续生效' : '已切换到正常模式，全部规则保留未删除')
  }

  const pushGlobalRules = async () => {
    if (rules.length === 0) {
      setNotice('当前没有可推送的规则')
      return
    }
    const ok = window.confirm(
      `将当前 ${rules.length} 条规则推送到后端？\n所有用户登录后会用这套规则覆盖本地，达到全员强制替换。`,
    )
    if (!ok) return
    setPushing(true)
    try {
      const payload = await pushTextRedactionRulesToBackend(rules)
      setGlobalUpdatedAt(payload.updatedAt)
      setGlobalUpdatedBy(payload.updatedBy)
      setNotice(`已推送 ${payload.rules.length} 条规则，其他用户下次进入应用时同步`)
    } catch (e: any) {
      setNotice(e?.message ? `推送失败: ${e.message}` : '推送失败')
    } finally {
      setPushing(false)
    }
  }

  return (
    <section
      data-text-redaction-ignore="true"
      data-tour="admin-section-redaction"
      className="overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-color)] px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <EyeOff className="h-4 w-4 text-cyan-400" />
            <h3 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>文字替换隐藏</h3>
          </div>
          <p className="mt-1 text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>
            临时用于录屏隐藏敏感文字，规则只保存在当前浏览器，可随时清空。关闭后全部规则都会保留，不会被删除。
          </p>
        </div>
        {/* 移动端这一排按钮有 6 个 (隐藏模式/规则数/导出/保存/推全/清空), 不换行会横向溢出 */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            role="switch"
            aria-checked={globallyEnabled}
            onClick={toggleGlobalEnabled}
            disabled={rules.length === 0}
            className="inline-flex h-8 items-center gap-2 rounded-md border border-[var(--border-color)] px-2.5 text-[length:var(--fs-md)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            style={{ color: 'var(--text-primary)' }}
            title={rules.length === 0 ? '请先添加至少一条规则' : undefined}
          >
            {globallyEnabled ? <EyeOff className="h-3.5 w-3.5" style={{ color: 'var(--accent-primary)' }} /> : <Eye className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }} />}
            <span>{globallyEnabled ? '隐藏模式 · 已开启' : '正常模式 · 已关闭'}</span>
            <span
              className="relative h-4 w-7 shrink-0 rounded-full border transition-colors"
              style={{
                background: globallyEnabled ? 'color-mix(in srgb, var(--accent-primary) 28%, transparent)' : 'var(--input-bg)',
                borderColor: globallyEnabled ? 'color-mix(in srgb, var(--accent-primary) 46%, var(--border-color))' : 'var(--border-color-strong)',
              }}
            >
              <span
                className="absolute top-1/2 h-3 w-3 -translate-y-1/2 rounded-full transition-transform"
                style={{
                  left: 2,
                  background: globallyEnabled ? 'var(--accent-primary)' : 'var(--text-muted)',
                  transform: globallyEnabled ? 'translate(14px, -50%)' : 'translate(0, -50%)',
                }}
              />
            </span>
          </button>
          <span className="rounded-md border border-[var(--border-color)] px-2 py-1 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
            规则 {rules.length} 条{globallyEnabled ? `（启用 ${activeCount}）` : ''}
          </span>
          <button
            type="button"
            onClick={() => downloadRules('json')}
            disabled={rules.length === 0}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            style={{ color: 'var(--text-secondary)' }}
          >
            <Download className="h-3.5 w-3.5" />
            导出
          </button>
          <button
            type="button"
            onClick={() => persistRules(rules, '规则已保存并立即生效')}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-cyan-500/35 bg-cyan-500/10 px-3 text-[length:var(--fs-md)] font-medium text-cyan-300 transition-colors hover:bg-cyan-500/15"
          >
            <Save className="h-3.5 w-3.5" />
            保存规则
          </button>
          {isAdmin && (
            <button
              type="button"
              onClick={pushGlobalRules}
              disabled={pushing || rules.length === 0}
              title="把当前规则推送到后端，所有用户登录后会同步覆盖本地"
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-amber-500/45 bg-amber-500/15 px-3 text-[length:var(--fs-md)] font-semibold text-amber-200 transition-colors hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {pushing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
              强制所有人替换
            </button>
          )}
          <button
            type="button"
            onClick={clearRules}
            disabled={rules.length === 0}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            style={{ color: 'var(--text-secondary)' }}
          >
            <Trash2 className="h-3.5 w-3.5" />
            清空
          </button>
        </div>
      </div>

      <div className="space-y-4 p-4">
        <div className="rounded-lg border border-cyan-500/20 bg-cyan-500/10 px-3 py-2 text-[length:var(--fs-md)] leading-5 text-cyan-100">
          替换会立即作用于页面里的普通文本、标题提示和占位提示；不会改写输入框内容，避免误保存真实数据。
          命中关键词的文本框会整体模糊（不改 value，仅视觉遮蔽）。
        </div>

        {isAdmin && globalUpdatedAt && (
          <div className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[length:var(--fs-md)] leading-5 text-amber-100">
            全员规则最后更新：{formatAbsolute(globalUpdatedAt)}{globalUpdatedBy ? ` · 由 ${globalUpdatedBy}` : ''}
            <span className="ml-1 text-amber-200/70">（其他用户下次进入应用时同步）</span>
          </div>
        )}

        <form
          className="grid gap-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
          onSubmit={(event) => {
            event.preventDefault()
            addRule()
          }}
        >
          <label className="min-w-0">
            <span className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>关键词</span>
            <input
              value={newKeyword}
              onChange={(event) => setNewKeyword(event.target.value)}
              placeholder="例如真实姓名、项目名、地址"
              className="h-9 w-full rounded-md border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 text-[length:var(--fs-lg)] outline-none focus:border-cyan-500/60"
              style={{ color: 'var(--text-primary)' }}
            />
          </label>
          <label className="min-w-0">
            <span className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>替换为</span>
            <input
              value={newReplacement}
              onChange={(event) => setNewReplacement(event.target.value)}
              placeholder="例如用户A；留空表示直接隐藏"
              className="h-9 w-full rounded-md border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 text-[length:var(--fs-lg)] outline-none focus:border-cyan-500/60"
              style={{ color: 'var(--text-primary)' }}
            />
          </label>
          <button
            type="submit"
            className="mt-5 inline-flex h-9 items-center justify-center gap-1.5 rounded-md bg-cyan-500 px-3 text-[length:var(--fs-md)] font-semibold text-slate-950 transition-colors hover:bg-cyan-400"
          >
            <Plus className="h-3.5 w-3.5" />
            添加规则
          </button>
        </form>

        <div className="grid gap-3 rounded-lg border border-[var(--border-color)] bg-[var(--bg-secondary)] p-3 lg:grid-cols-[minmax(0,1fr)_260px]">
          <label className="min-w-0">
            <span className="mb-1 block text-[length:var(--fs-sm)] font-medium" style={{ color: 'var(--text-muted)' }}>批量导入</span>
            <textarea
              value={importDraft}
              onChange={(event) => setImportDraft(event.target.value)}
              placeholder={'每行一条：关键词 => 替换词\n也支持 CSV：keyword,replacement,enabled\n或粘贴导出的 JSON'}
              rows={5}
              className="min-h-[118px] w-full resize-y rounded-md border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 py-2 text-[length:var(--fs-md)] leading-5 outline-none focus:border-cyan-500/60"
              style={{ color: 'var(--text-primary)' }}
            />
          </label>
          <div className="flex min-w-0 flex-col justify-between gap-3">
            <p className="text-[length:var(--fs-md)] leading-5" style={{ color: 'var(--text-muted)' }}>
              导入时按关键词合并：已存在的关键词会更新替换词，新关键词会追加。替换词留空表示直接隐藏。
            </p>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => importRulesFromText(importDraft)}
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-md bg-cyan-500 px-3 text-[length:var(--fs-md)] font-semibold text-slate-950 transition-colors hover:bg-cyan-400"
              >
                <Upload className="h-3.5 w-3.5" />
                导入文本
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                <FileText className="h-3.5 w-3.5" />
                选择文件
              </button>
              <button
                type="button"
                onClick={() => downloadRules('json')}
                disabled={rules.length === 0}
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                style={{ color: 'var(--text-secondary)' }}
              >
                <Download className="h-3.5 w-3.5" />
                导出 JSON
              </button>
              <button
                type="button"
                onClick={() => downloadRules('csv')}
                disabled={rules.length === 0}
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-md)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                style={{ color: 'var(--text-secondary)' }}
              >
                <Download className="h-3.5 w-3.5" />
                导出 CSV
              </button>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.csv,.txt,text/plain,application/json,text/csv"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ''
                if (file) importRulesFromFile(file)
              }}
            />
          </div>
        </div>

        {notice && (
          <div className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/20 bg-emerald-500/10 px-2.5 py-1.5 text-[length:var(--fs-md)] text-emerald-300">
            <Check className="h-3.5 w-3.5" />
            {notice}
          </div>
        )}

        <div className="overflow-hidden rounded-lg border border-[var(--border-color)]">
          <div className="grid grid-cols-[80px_minmax(0,1fr)_minmax(0,1fr)_80px] gap-2 border-b border-[var(--border-color)] bg-[var(--bg-secondary)] px-3 py-2 text-[length:var(--fs-sm)] font-medium" style={{ color: 'var(--text-muted)' }}>
            <div>状态</div>
            <div>关键词</div>
            <div>替换词</div>
            <div className="text-right">操作</div>
          </div>

          {rules.length === 0 ? (
            <div className="px-3 py-8 text-center text-[length:var(--fs-lg)]" style={{ color: 'var(--text-muted)' }}>
              暂无规则。添加后，页面中匹配到的文字会被替换。
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-color)]">
              {rules.map((rule) => (
                <div key={rule.id} className="grid grid-cols-[80px_minmax(0,1fr)_minmax(0,1fr)_80px] items-center gap-2 px-3 py-2">
                  <label className="inline-flex items-center gap-1.5 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
                    <input
                      type="checkbox"
                      checked={rule.enabled}
                      onChange={(event) => updateRule(rule.id, { enabled: event.target.checked })}
                      className="h-3.5 w-3.5 accent-cyan-500"
                    />
                    启用
                  </label>
                  <input
                    value={rule.keyword}
                    onChange={(event) => updateRule(rule.id, { keyword: event.target.value })}
                    className="h-8 min-w-0 rounded-md border border-[var(--border-color)] bg-[var(--bg-primary)] px-2 text-[length:var(--fs-md)] outline-none focus:border-cyan-500/60"
                    style={{ color: 'var(--text-primary)' }}
                  />
                  <input
                    value={rule.replacement}
                    onChange={(event) => updateRule(rule.id, { replacement: event.target.value })}
                    className="h-8 min-w-0 rounded-md border border-[var(--border-color)] bg-[var(--bg-primary)] px-2 text-[length:var(--fs-md)] outline-none focus:border-cyan-500/60"
                    style={{ color: 'var(--text-primary)' }}
                  />
                  <div className="text-right">
                    <button
                      type="button"
                      title="删除规则"
                      onClick={() => deleteRule(rule.id)}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-md text-red-300 transition-colors hover:bg-red-500/10"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {rules.length > 0 && (
          <p className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            修改已有规则后点击“保存规则”生效；空关键词会在保存时自动移除。
          </p>
        )}
      </div>
    </section>
  )
}

type AdminPermissionProject = {
  id: string
  name: string
  kind?: string
  bind_path?: string | null
  created_by?: string
  created_by_name?: string
}

type AdminPermissionMember = {
  user_id: string
  display_name: string
  role: 'owner' | 'developer' | 'viewer' | 'none' | string
  is_active?: boolean
}

function AdminProjectPermissionsPanel() {
  const [projects, setProjects] = useState<AdminPermissionProject[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [members, setMembers] = useState<AdminPermissionMember[]>([])
  const [membersLoaded, setMembersLoaded] = useState(false)
  const [candidates, setCandidates] = useState<Array<{ id: string; display_name: string; already_member?: boolean }>>([])
  const [candidateId, setCandidateId] = useState('')
  const [role, setRole] = useState<'developer' | 'viewer' | 'none'>('viewer')
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // 当前登录用户: 决定头部是否给出"把自己加入该项目"的入口
  // Current login user: decides whether the header offers the "add myself" shortcut
  const currentUser = useStore((s) => s.user)

  const selectedProject = projects.find((p) => p.id === selectedId) || null
  // 自己在项目中的角色; 角色 none 表示"不显示", 等同于不在项目内
  // Own role in the project; a 'none' role means hidden, i.e. treated as outside
  const selfRole = currentUser ? members.find((m) => m.user_id === currentUser.id)?.role || null : null
  // 已在项目内: 创建者即为负责人, 成员列表里可能没有 owner 行
  // Already inside: the creator is the owner and may have no row in the member list
  const selfInProject = Boolean(currentUser && (selectedProject?.created_by === currentUser.id || (selfRole && selfRole !== 'none')))
  const visibleProjects = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return projects
    return projects.filter((p) => `${p.name || ''} ${p.id} ${p.created_by || ''}`.toLowerCase().includes(q))
  }, [projects, query])

  const loadProjects = async () => {
    setLoading(true)
    try {
      const data = await api('/api/projects?all=true')
      const list = Array.isArray(data) ? data : (data?.projects || [])
      setProjects(list)
      if (!selectedId && list[0]?.id) setSelectedId(list[0].id)
      setError('')
    } catch (e: any) {
      setError(friendlyApiError(e, '加载项目失败'))
    } finally {
      setLoading(false)
    }
  }

  const loadMembers = async (projectId: string) => {
    if (!projectId) { setMembers([]); setMembersLoaded(false); return }
    // 重新加载期间先收起入口, 避免成员列表未就绪时误判"自己不在项目内"
    // Hide the shortcut while reloading so a not-yet-loaded list cannot misjudge membership
    setMembersLoaded(false)
    try {
      const data = await api(`/api/projects/${encodeURIComponent(projectId)}/members`)
      setMembers(Array.isArray(data?.members) ? data.members : [])
      setMembersLoaded(true)
      setError('')
    } catch (e: any) {
      setMembers([])
      setError(friendlyApiError(e, '加载项目成员失败'))
    }
  }

  useEffect(() => { void loadProjects() }, [])
  useEffect(() => { void loadMembers(selectedId); setCandidates([]); setCandidateId('') }, [selectedId])

  const findCandidates = async () => {
    if (!selectedId) return
    try {
      const data = await api(`/api/projects/${encodeURIComponent(selectedId)}/member-candidates?q=${encodeURIComponent(candidateId)}`)
      setCandidates(Array.isArray(data) ? data : [])
    } catch (e: any) {
      setError(friendlyApiError(e, '加载候选用户失败'))
    }
  }

  const addMember = async () => {
    if (!selectedId || !candidateId) return
    setBusy(true); setError(''); setNotice('')
    try {
      await api(`/api/projects/${encodeURIComponent(selectedId)}/members`, {
        method: 'POST',
        body: JSON.stringify({ user_ids: [candidateId], role }),
      })
      await loadMembers(selectedId)
      setNotice('已添加项目成员')
      setCandidateId('')
      setCandidates([])
    } catch (e: any) {
      setError(friendlyApiError(e, '添加项目成员失败'))
    } finally {
      setBusy(false)
    }
  }

  // 一键把当前登录用户以项目开发者身份加入当前项目
  // Add the current login user to the selected project as a developer in one click
  const joinSelf = async () => {
    if (!selectedId || !currentUser) return
    setBusy(true); setError(''); setNotice('')
    try {
      // ✨ 核心代码行: 复用成员接口把"自己"作为 developer 加进去
      // ✨ Core line: reuse the member API to add "myself" as a developer
      await api(`/api/projects/${encodeURIComponent(selectedId)}/members`, {
        method: 'POST',
        body: JSON.stringify({ user_ids: [currentUser.id], role: 'developer' }),
      })
      await loadMembers(selectedId)
      setNotice('已把自己加入该项目（项目开发者）')
    } catch (e: any) {
      setError(friendlyApiError(e, '加入项目失败'))
    } finally {
      setBusy(false)
    }
  }

  const updateRole = async (userId: string, nextRole: string) => {
    if (!selectedId || !nextRole) return
    setBusy(true); setError(''); setNotice('')
    try {
      await api(`/api/projects/${encodeURIComponent(selectedId)}/members/${encodeURIComponent(userId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ role: nextRole }),
      })
      await loadMembers(selectedId)
      setNotice('项目权限已更新')
    } catch (e: any) {
      setError(friendlyApiError(e, '更新项目权限失败'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(260px,360px)_1fr]">
      <section className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-card)] p-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>项目权限</h3>
            <p className="mt-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>管理员可在这里管理任意项目的成员角色。</p>
          </div>
          <button type="button" onClick={() => void loadProjects()} disabled={loading} title="刷新项目" className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-color)] text-[var(--text-secondary)] disabled:opacity-50"><RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} /></button>
        </div>
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索项目名称或 ID" className="mb-3 h-8 w-full rounded-md border px-2.5 text-[length:var(--fs-md)]" style={{ background: 'var(--input-bg)', borderColor: 'var(--input-border)', color: 'var(--text-primary)' }} />
        <div className="max-h-[540px] overflow-y-auto space-y-1">
          {visibleProjects.map((project) => (
            <button key={project.id} type="button" onClick={() => setSelectedId(project.id)} className="w-full rounded-md border px-3 py-2 text-left transition-colors" style={{ borderColor: selectedId === project.id ? 'rgba(96,165,250,0.55)' : 'transparent', background: selectedId === project.id ? 'rgba(59,130,246,0.12)' : 'transparent' }}>
              <div className="truncate text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>{project.name || project.id}</div>
              <div className="mt-0.5 truncate text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>{project.kind || 'default'} · {project.created_by_name || project.created_by || '未知创建者'}</div>
            </button>
          ))}
          {!visibleProjects.length && <div className="py-6 text-center text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>暂无可管理项目</div>}
        </div>
      </section>

      <section className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-card)] p-4">
        {selectedProject ? (
          <>
            <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0"><h3 className="truncate text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>{selectedProject.name || selectedProject.id}</h3><div className="mt-1 truncate text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{selectedProject.bind_path || '未绑定路径'} · 创建者 {selectedProject.created_by_name || selectedProject.created_by || '未知'}</div>
                {membersLoaded && currentUser && !selfInProject && <button type="button" onClick={() => void joinSelf()} disabled={busy} title="把自己加为项目开发者" className="mt-1 text-[length:var(--fs-xs)] hover:underline disabled:opacity-50" style={{ color: 'var(--accent-primary)' }}>把{currentUser.display_name || currentUser.username}自己加入该项目</button>}
              </div>
            </div>
            {(error || notice) && <div className={`mb-3 rounded-md border px-3 py-2 text-[length:var(--fs-sm)] ${error ? 'border-red-500/25 bg-red-500/10 text-red-400' : 'border-emerald-500/25 bg-emerald-500/10 text-emerald-400'}`}>{error || notice}</div>}
            <div className="mb-4 flex flex-wrap items-end gap-2 rounded-md border p-3" style={{ borderColor: 'var(--input-border)', background: 'var(--input-bg)' }}>
              <label className="min-w-[220px] flex-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>添加用户<input value={candidateId} onChange={(e) => setCandidateId(e.target.value)} onBlur={() => void findCandidates()} placeholder="输入用户 ID 或姓名" className="mt-1 h-8 w-full rounded-md border px-2 text-[length:var(--fs-md)]" style={{ background: 'var(--modal-bg)', borderColor: 'var(--input-border)', color: 'var(--text-primary)' }} /></label>
              <select value={role} onChange={(e) => setRole(e.target.value as typeof role)} className="h-8 rounded-md border px-2 text-[length:var(--fs-sm)]" style={{ background: 'var(--modal-bg)', borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}><option value="viewer">项目访客</option><option value="developer">项目开发者</option><option value="none">不显示</option></select>
              <button type="button" onClick={() => void addMember()} disabled={busy || !candidateId} className="h-8 rounded-md px-3 text-[length:var(--fs-sm)] btn-primary disabled:opacity-50">添加成员</button>
            </div>
            {candidates.length > 0 && <div className="mb-3 flex flex-wrap gap-1.5">{candidates.filter((c) => !c.already_member).slice(0, 8).map((c) => <button key={c.id} type="button" onClick={() => setCandidateId(c.id)} className="rounded border px-2 py-1 text-[length:var(--fs-xs)]" style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}>{c.display_name} ({c.id})</button>)}</div>}
            <div className="overflow-x-auto rounded-md border" style={{ borderColor: 'var(--input-border)' }}><table className="w-full border-collapse text-left text-[length:var(--fs-sm)]"><thead><tr style={{ background: 'var(--input-bg)' }}><th className="px-3 py-2" style={{ color: 'var(--text-muted)' }}>成员</th><th className="px-3 py-2" style={{ color: 'var(--text-muted)' }}>角色</th></tr></thead><tbody>{members.map((member) => <tr key={member.user_id} className="border-t" style={{ borderColor: 'var(--input-border)' }}><td className="px-3 py-2"><div style={{ color: 'var(--text-primary)' }}>{member.display_name || member.user_id}</div><div className="font-mono text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>{member.user_id}</div></td><td className="px-3 py-2">{member.role === 'owner' ? <span style={{ color: 'var(--accent-primary)' }}>项目所有者</span> : <select value={member.role} disabled={busy} onChange={(e) => void updateRole(member.user_id, e.target.value)} className="h-7 rounded border px-1.5" style={{ background: 'var(--input-bg)', borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}><option value="developer">项目开发者</option><option value="viewer">项目访客</option><option value="none">不显示</option></select>}</td></tr>)}</tbody></table>{!members.length && <div className="py-6 text-center" style={{ color: 'var(--text-muted)' }}>暂无项目成员</div>}</div>
          </>
        ) : <div className="py-10 text-center" style={{ color: 'var(--text-muted)' }}>请先选择项目</div>}
      </section>
    </div>
  )
}

// =====================================================================
// 个人安全: 登录 IP 白名单 (per-user). 每个用户只配置自己的账号, 管理员也一样.
// 服务端从 X-Forwarded-For 最右项取真实客户端 IP (前置 nginx 追加), 这里展示检测结果
// 并支持「加入当前 IP」, 防止把自己锁在门外.
// =====================================================================
type IpWhitelistPayload = {
  enabled: boolean
  entries: string[]
  clientIp: string | null
  remoteAddress: string | null
  viaProxy: boolean
  currentIpInWhitelist: boolean
}

function PersonalSecurityPanel() {
  const [enabled, setEnabled] = useState(false)
  const [entriesText, setEntriesText] = useState('')
  const [meta, setMeta] = useState<IpWhitelistPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [savedFlash, setSavedFlash] = useState(false)
  const [error, setError] = useState('')

  const applyPayload = (next: IpWhitelistPayload) => {
    setMeta(next)
    setEnabled(next.enabled)
    setEntriesText((next.entries || []).join('\n'))
  }

  const load = async () => {
    setLoading(true)
    try {
      const next = await api('/api/profile/ip-whitelist') as IpWhitelistPayload
      applyPayload(next)
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void load() }, [])

  const parseEntries = () => entriesText.split('\n').map((line) => line.trim()).filter(Boolean)

  const addCurrentIp = () => {
    const ip = meta?.clientIp
    if (!ip) return
    const lines = parseEntries()
    if (lines.includes(ip)) return
    lines.push(ip)
    setEntriesText(lines.join('\n'))
  }

  const save = async () => {
    const entries = parseEntries()
    if (enabled && entries.length === 0) {
      setError('启用白名单前至少填写一条 IP 或网段')
      return
    }
    setSaving(true)
    setError('')
    try {
      const next = await api('/api/profile/ip-whitelist', {
        method: 'PUT',
        body: JSON.stringify({ enabled, entries }),
      }) as IpWhitelistPayload
      applyPayload(next)
      setSavedFlash(true)
      window.setTimeout(() => setSavedFlash(false), 1500)
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  const lockedOut = enabled && !!meta && !loading && !meta.currentIpInWhitelist

  return (
    <div className="flex flex-col gap-3">
      <section className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-card)] p-4">
        <div className="mb-3 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="flex items-center gap-2 text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>
              <KeyRound className="h-4 w-4" style={{ color: 'var(--accent-primary)' }} />
              登录 IP 白名单
            </h3>
            <p className="mt-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              开启后，只有名单中的 IP 或网段可以登录你的账号。支持单个 IP（如 1.2.3.4）和 CIDR 网段（如 223.104.40.0/24），每行一条。
            </p>
          </div>
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading || saving}
            title="刷新"
            className="inline-flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md border border-[var(--border-color)] text-[var(--text-secondary)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        <div className="mb-3 rounded-md border px-3 py-2 text-[length:var(--fs-sm)]" style={{ borderColor: 'var(--input-border)', background: 'var(--input-bg)', color: 'var(--text-secondary)' }}>
          <div>
            服务端识别到的当前访问 IP：
            <span className="ml-1 font-mono" style={{ color: 'var(--text-primary)' }}>{loading ? '检测中…' : (meta?.clientIp || '未知')}</span>
            {meta?.viaProxy && meta.remoteAddress && (
              <span style={{ color: 'var(--text-muted)' }}>（经代理 {meta.remoteAddress} 转发）</span>
            )}
          </div>
          {!loading && meta && (
            <div className="mt-1" style={{ color: meta.currentIpInWhitelist ? 'var(--text-muted)' : '#f59e0b' }}>
              {meta.currentIpInWhitelist ? '该 IP 已在当前名单内' : '该 IP 不在当前名单内'}
            </div>
          )}
        </div>

        {lockedOut && (
          <div className="mb-3 flex items-start gap-2 rounded-md border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[length:var(--fs-sm)] text-amber-400">
            <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />
            <span>警告：白名单已启用，但当前访问 IP 不在名单内，下次登录会被拒绝。请点「加入当前 IP」后保存。</span>
          </div>
        )}

        {error && <div className="mb-3 rounded-md border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-sm)] text-red-400">{error}</div>}

        <label className="mb-3 flex items-center gap-2 text-[length:var(--fs-md)]" style={{ color: 'var(--text-primary)' }}>
          <input type="checkbox" checked={enabled} disabled={loading || saving} onChange={(e) => setEnabled(e.target.checked)} />
          启用登录 IP 白名单
        </label>

        <label className="block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
          白名单（每行一条 IP 或 CIDR 网段）
          <textarea
            value={entriesText}
            onChange={(e) => { setEntriesText(e.target.value); setError('') }}
            rows={8}
            spellCheck={false}
            placeholder={'223.104.40.0/24\n111.196.165.0/24'}
            className="mt-1 w-full rounded-md border px-2.5 py-2 font-mono text-[length:var(--fs-md)]"
            style={{ background: 'var(--input-bg)', borderColor: 'var(--input-border)', color: 'var(--text-primary)' }}
          />
        </label>

        <div className="mt-3 flex items-center gap-2">
          <button type="button" onClick={() => void save()} disabled={loading || saving} className="h-8 rounded-md px-3 text-[length:var(--fs-sm)] btn-primary disabled:opacity-50">
            {saving ? '保存中…' : '保存'}
          </button>
          <button type="button" onClick={addCurrentIp} disabled={loading || saving || !meta?.clientIp} className="h-8 rounded-md border border-[var(--border-color)] px-3 text-[length:var(--fs-sm)] disabled:opacity-50" style={{ color: 'var(--text-secondary)' }}>
            加入当前 IP
          </button>
          {savedFlash && <span className="inline-flex items-center gap-1 text-[length:var(--fs-sm)] text-emerald-400"><Check className="h-3.5 w-3.5" />已保存</span>}
        </div>
      </section>
    </div>
  )
}

export type AdminPanelTab = 'users' | 'project-permissions' | 'runtime' | 'others' | 'settings' | 'assistant' | 'models' | 'migration' | 'sandboxes' | 'personal-security'

const ADMIN_PANEL_TABS: { key: AdminPanelTab; label: string; icon: ReactNode }[] = [
  { key: 'users', label: '用户管理', icon: <UsersIcon className="h-3.5 w-3.5" /> },
  { key: 'project-permissions', label: '项目权限', icon: <Shield className="h-3.5 w-3.5" /> },
  { key: 'runtime', label: '运行监控', icon: <LayoutDashboard className="h-3.5 w-3.5" /> },
  { key: 'settings', label: '系统设置', icon: <Settings className="h-3.5 w-3.5" /> },
  { key: 'models', label: '模型接入', icon: <Terminal className="h-3.5 w-3.5" /> },
  { key: 'migration', label: 'Skill与Memory管理', icon: <Package className="h-3.5 w-3.5" /> },
  { key: 'assistant', label: '管理员小莫配置', icon: <Sparkles className="h-3.5 w-3.5" /> },
  { key: 'others', label: '其他设置', icon: <SlidersHorizontal className="h-3.5 w-3.5" /> },
  { key: 'personal-security', label: '个人安全', icon: <KeyRound className="h-3.5 w-3.5" /> },
  { key: 'sandboxes', label: '容器管理', icon: <Container className="h-3.5 w-3.5" /> },
]

// 普通用户能进的 tab: 「Skill与Memory管理」只管自己的用户级条目与自己做主的项目,
// 「其他设置」是浏览器本地设置 (Logo / 名称 / 文本遮蔽规则),「个人安全」只读写自己的
// IP 白名单, 都不涉及全站数据. 其余 tab 全是全站管理面, 对普通用户既不显示也不可达.
const NON_ADMIN_PANEL_TAB_KEYS: readonly AdminPanelTab[] = ['migration', 'others', 'personal-security']

export function AdminPanel({ onClose, initialTab }: { onClose: () => void; initialTab?: AdminPanelTab }) {
  const isAdmin = useStore((s) => s.user?.role === 'admin')
  // docker 用户隔离才显示「容器管理」tab: 挂载时探一次 method (landlock 模式静默隐藏)
  const [sbxDocker, setSbxDocker] = useState(false)
  useEffect(() => {
    if (!isAdmin) return
    let alive = true
    api('/api/admin/sandboxes').then((d: { method?: string }) => { if (alive) setSbxDocker(d?.method === 'docker') }).catch(() => {})
    return () => { alive = false }
  }, [isAdmin])
  const tabs = useMemo(
    () => {
      const base = isAdmin ? ADMIN_PANEL_TABS : ADMIN_PANEL_TABS.filter((tab) => NON_ADMIN_PANEL_TAB_KEYS.includes(tab.key))
      return isAdmin && !sbxDocker ? base.filter((tab) => tab.key !== 'sandboxes') : base
    },
    [isAdmin, sbxDocker],
  )
  // 初次渲染时取 initialTab (外部 openAdminOverlay(tab) 传入, 通常用于「监控」按钮直接落在「运行监控」tab);
  // 普通用户拿到不可达的 initialTab (如引导脚本传 'runtime') 时回落到自己的首个 tab.
  const [activeTab, setActiveTab] = useState<AdminPanelTab>(() => {
    const first = isAdmin ? 'users' : 'migration'
    if (!initialTab) return first
    const allowed = isAdmin || NON_ADMIN_PANEL_TAB_KEYS.includes(initialTab)
    return allowed ? initialTab : first
  })
  const [data, setData] = useState<AdminTmuxPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [closingKey, setClosingKey] = useState<string | null>(null)
  const [showClosedWindows, setShowClosedWindows] = useState(false)

  const refresh = async (quiet = false, signal?: AbortSignal) => {
    if (!quiet) setLoading(true)
    try {
      const next = await api('/api/admin/tmux', { signal })
      setData(next)
      setError('')
    } catch (e: any) {
      if (e?.name === 'AbortError') return // 轮询超时/卸载放弃, 不算错误
      setError(friendlyApiError(e, '加载用户列表失败'))
    } finally {
      if (!quiet) setLoading(false)
    }
  }

  useEffect(() => {
    // 运行监控接口仅管理员可读; 普通用户开这页只为 Skill/Memory 与其他设置, 不发这次请求.
    if (!isAdmin) return undefined
    refresh()
    // 自递归轮询: 上一次返回(或超时放弃)后才排下一次, 10s 超时主动 abort, 卡顿时不堆积.
    const stop = pollRecursive((signal) => refresh(true, signal), 5_000, 10_000, { startImmediately: false })
    return () => stop()
  }, [isAdmin])

  const totals = useMemo(() => ({
    questions: data?.question_count ?? 0,
    codexQuestions: data?.questions_by_backend?.codex ?? 0,
    claudeQuestions: data?.questions_by_backend?.claude_code ?? 0,
    harnessQuestions: data?.questions_by_backend?.deepseek_harness ?? 0,
    codexQuestions2min: data?.questions_by_backend_2min?.codex ?? 0,
    claudeQuestions2min: data?.questions_by_backend_2min?.claude_code ?? 0,
    harnessQuestions2min: data?.questions_by_backend_2min?.deepseek_harness ?? 0,
    activeWindows: data?.active_tmux_window_count ?? 0,
    codexActiveWindows: data?.active_windows_by_backend?.codex ?? data?.backends?.codex?.active_window_count ?? 0,
    claudeActiveWindows: data?.active_windows_by_backend?.claude_code ?? data?.backends?.claude_code?.active_window_count ?? 0,
    harnessActiveWindows: data?.active_windows_by_backend?.deepseek_harness ?? data?.backends?.deepseek_harness?.active_window_count ?? 0,
    windows: data?.window_count ?? 0,
    working: data?.working_window_count ?? 0,
    closed: data?.closed_window_count ?? 0,
  }), [data])

  const closeWindow = async (backendKey: 'codex' | 'claude_code' | 'deepseek_harness', sessionId: string) => {
    const ok = window.confirm(`关闭 ${backendKey} 运行实例 ${sessionId}？`)
    if (!ok) return
    const key = `${backendKey}:${sessionId}`
    setClosingKey(key)
    try {
      await api(`/api/admin/tmux/${encodeURIComponent(backendKey)}/${encodeURIComponent(sessionId)}`, { method: 'DELETE' })
      await refresh(true)
      setError('')
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setClosingKey(null)
    }
  }

  const activeTabLabel = tabs.find((tab) => tab.key === activeTab)?.label || '管理中心'

  return (
    <div className="flex h-screen min-w-0 flex-1 flex-col" style={{ background: 'var(--bg-secondary)' }}>
      <div className="flex h-14 flex-shrink-0 items-center justify-between border-b border-[var(--border-color)] px-5">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            title="返回"
            onClick={onClose}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div className="min-w-0" data-tour="admin-center-header">
            <h2 className="truncate text-[length:var(--fs-2xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>管理中心</h2>
            <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              {activeTabLabel}{activeTab === 'runtime' ? ` · 5s 刷新 · 统计窗口 ${data?.window_hours || 5} 小时` : ''}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {/* 全项目仅剩的引导路线: 在这里手动重温管理中心各模块讲解 (首触时由 TourController 自动启动).
              讲解覆盖的是全站管理面, 普通用户的这一页只有两个 tab, 不提供入口. */}
          {isAdmin && (
            <button
              type="button"
              title="重温管理中心引导"
              aria-label="重温管理中心引导"
              onClick={() => { void startSceneTour('admin-center') }}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border-color)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <CircleQuestionMark className="h-4 w-4" />
            </button>
          )}
          {activeTab === 'runtime' && (
            <button
              type="button"
              title="刷新运行监控"
              onClick={() => refresh()}
              disabled={loading}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border-color)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-60"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-5 py-5">
        <div className="mx-auto flex max-w-7xl flex-col gap-4">
          <div className="flex flex-wrap gap-2 rounded-lg border border-[var(--border-color)] bg-[var(--bg-card)] p-2" data-tour="admin-tab-bar">
            {tabs.map((tab) => {
              const active = activeTab === tab.key
              return (
                <button
                  key={tab.key}
                  type="button"
                  data-tour={`admin-tab-${tab.key}`}
                  onClick={() => setActiveTab(tab.key)}
                  className="inline-flex h-9 items-center gap-1.5 rounded-md px-3 text-[length:var(--fs-md)] font-medium transition-colors"
                  style={{
                    background: active ? 'var(--bg-hover)' : 'transparent',
                    color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                    border: `1px solid ${active ? 'var(--border-color)' : 'transparent'}`,
                  }}
                >
                  {tab.icon}
                  {tab.label}
                </button>
              )
            })}
          </div>

          {activeTab === 'users' && <AdminUsersPanel />}

          {/* 原「拓展管理」tab 已并入「项目权限」: 已隐藏的拓展同样按 项目×用户 维度管理. */}
          {activeTab === 'project-permissions' && (
            <div className="flex flex-col gap-3">
              <AdminProjectPermissionsPanel />
              <HiddenExtensionsCard />
            </div>
          )}

          {activeTab === 'others' && (
            <div className="flex flex-col gap-3">
              <AdminCustomLogoCard />
              <AdminBrandNameCard />
              <AdminTextRedactionPanel />
            </div>
          )}

          {activeTab === 'settings' && (
            <div className="flex flex-col gap-3">
              <ModelPromptLimitsCard />
              <AdminProxyFilesCard />
            </div>
          )}

          {activeTab === 'models' && <AdminModelsPanel />}

          {activeTab === 'assistant' && (
            <div className="flex flex-col gap-3">
              <AdminAssistantCallbacksPanel />
              <AdminDoubaoVoiceCard />
              <AdminLightModelApiCard />
            </div>
          )}

          {activeTab === 'migration' && <SkillMemoryMigrationPanel />}
          {activeTab === 'personal-security' && <PersonalSecurityPanel />}
          {activeTab === 'sandboxes' && <AdminSandboxesPanel />}

          {activeTab === 'runtime' && error && (
            <div className="flex items-start gap-2 rounded-lg border border-red-500/25 bg-red-500/10 px-4 py-3 text-[length:var(--fs-lg)] text-red-400">
              <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />
              <span className="break-all">{error}</span>
            </div>
          )}

          {activeTab === 'runtime' && (
            <>
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4 2xl:grid-cols-6">
                <StatTile
                  icon={<MessageSquare className="h-4 w-4 text-cyan-400" />}
                  label="5小时提问"
                  value={totals.questions}
                  sub={data?.since ? `自 ${formatAbsolute(data.since)}` : undefined}
                />
                <StatTile
                  icon={<Terminal className="h-4 w-4 text-sky-400" />}
                  label="Codex 提问"
                  value={totals.codexQuestions}
                  sub="tmux-codex"
                />
                <StatTile
                  icon={<Terminal className="h-4 w-4 text-violet-400" />}
                  label="Claude 提问"
                  value={totals.claudeQuestions}
                  sub="tmux-claude-code"
                />
                <StatTile
                  icon={<Server className="h-4 w-4 text-emerald-400" />}
                  label="Harness 提问"
                  value={totals.harnessQuestions}
                  sub="deepseek-harness"
                />
                <StatTile
                  icon={<Terminal className="h-4 w-4 text-sky-400" />}
                  label="Codex 2分钟"
                  value={totals.codexQuestions2min}
                  sub="tmux-codex · 近2分钟"
                />
                <StatTile
                  icon={<Terminal className="h-4 w-4 text-violet-400" />}
                  label="Claude 2分钟"
                  value={totals.claudeQuestions2min}
                  sub="tmux-claude-code · 近2分钟"
                />
                <StatTile
                  icon={<Server className="h-4 w-4 text-emerald-400" />}
                  label="Harness 2分钟"
                  value={totals.harnessQuestions2min}
                  sub="deepseek-harness · 近2分钟"
                />
                <StatTile
                  icon={<Terminal className="h-4 w-4 text-sky-400" />}
                  label="Codex 活跃窗口"
                  value={totals.codexActiveWindows}
                  sub="当前 tmux-codex"
                />
                <StatTile
                  icon={<Terminal className="h-4 w-4 text-violet-400" />}
                  label="Claude 活跃窗口"
                  value={totals.claudeActiveWindows}
                  sub="当前 tmux-claude-code"
                />
                <StatTile
                  icon={<Server className="h-4 w-4 text-emerald-400" />}
                  label="Harness 活跃进程"
                  value={totals.harnessActiveWindows}
                  sub="当前 deepseek-harness"
                />
                <StatTile
                  icon={<Server className="h-4 w-4 text-amber-400" />}
                  label="Agent 运行实例"
                  value={totals.windows}
                  sub={`活跃 ${totals.activeWindows} · 不含 hub root`}
                />
                <StatTile
                  icon={<Activity className="h-4 w-4 text-emerald-400" />}
                  label="执行中"
                  value={totals.working}
                  sub={<span className="inline-flex items-center gap-1"><Clock className="h-3 w-3" />实时状态</span>}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-color)] bg-[var(--bg-card)] px-3 py-2">
                <div className="flex min-w-0 items-center gap-2 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
                  {showClosedWindows ? <Eye className="h-3.5 w-3.5 text-sky-400" /> : <EyeOff className="h-3.5 w-3.5 text-[var(--text-muted)]" />}
                  <span>已关闭实例</span>
                  <span className="rounded-md border border-[var(--border-color)] px-2 py-0.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-primary)' }}>
                    {totals.closed}
                  </span>
                </div>
                <ToggleSwitch
                  checked={showClosedWindows}
                  onChange={setShowClosedWindows}
                  switchPosition="end"
                  activeColor="#0ea5e9"
                  className="inline-flex h-8 items-center gap-2 rounded-md border border-[var(--border-color)] bg-[var(--bg-primary)] px-2.5 text-[length:var(--fs-md)] transition-colors hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-secondary)' }}
                  title="显示或隐藏已关闭的 Agent 运行实例">
                  显示已关闭
                </ToggleSwitch>
              </div>

              <BackendSection
                title="Codex"
                accent="#38bdf8"
                backend={data?.backends?.codex}
                closingKey={closingKey}
                showClosedWindows={showClosedWindows}
                onCloseWindow={closeWindow}
              />
              <BackendSection
                title="Claude Code"
                accent="#a78bfa"
                backend={data?.backends?.claude_code}
                closingKey={closingKey}
                showClosedWindows={showClosedWindows}
                onCloseWindow={closeWindow}
              />
              <BackendSection
                title="DeepSeek Harness"
                accent="#34d399"
                backend={data?.backends?.deepseek_harness}
                closingKey={closingKey}
                showClosedWindows={showClosedWindows}
                onCloseWindow={closeWindow}
              />
            </>
          )}
        </div>
      </div>
    </div>
  )
}
