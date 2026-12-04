import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { BookOpen, Brain, BrainCircuit, CheckCircle2, ChevronDown, ChevronRight, Clock3, Eye, GitBranch, GitFork, Loader2, MonitorPlay, Package, Plus, Puzzle, RefreshCw, Rocket, Search, Settings2, Upload, X } from 'lucide-react'
import { api } from '../store'
import { useRemoteDeviceNames } from '../services/remote-device-names'
import { closeMobileSheet } from '../services/mobile-sheet'
import { DevPortsBar } from './dev-ports-bar'
import { normalizeGithubSkillInput } from './skills'
import { MARKET_TONE_STYLE, skillMarketBadge, groupSkillsBySuite, suiteMemberFolder, getSkillMarketArtifact, type MarketArtifact } from '../services/skill-market'
import { Network } from 'lucide-react'
const SkillMarketModal = lazy(() => import('./skill-market-panel').then(module => ({ default: module.SkillMarketModal })))
const SkillGraphPanel = lazy(() => import('./skill-graph-panel').then(module => ({ default: module.SkillGraphPanel })))

import { ButtonVisibilitySwitchList, type VisibilityOption, UnifiedButton, useUnifiedButtonGroup } from './unified-button-group'

const TimeConsumePanel = lazy(() => import('./time-consume-panel'))

const AUTO_CONFIRM_SECONDS = 4

// =====================================================================
// SessionStartModal — Session 还没有任何消息时, 进入对话界面就跳出
// 一个居中弹窗, 直接展示 Session 元数据中的 name / description 作为
// "目的 / 待解决的问题", 不需要用户再次输入:
//   - 「立即执行!」 -> 触发 onConfirm(), 由 ChatArea 把元数据拼成消息发出去
//   - 「暂不执行」 -> 触发 onDismiss(), 仅关闭弹窗, 保留欢迎屏供浏览
// =====================================================================
export function SessionStartModal({
  sessionName,
  sessionDescription,
  onConfirm,
  onDismiss,
  autoConfirm = true,
}: {
  sessionName?: string
  sessionDescription?: string
  onConfirm: () => Promise<void> | void
  onDismiss: () => void
  autoConfirm?: boolean
}) {
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState('')
  const [countdown, setCountdown] = useState(AUTO_CONFIRM_SECONDS)
  const [autoPending, setAutoPending] = useState(autoConfirm)
  const submittingRef = useRef(false)
  const onConfirmRef = useRef(onConfirm)
  onConfirmRef.current = onConfirm

  const handleConfirm = useCallback(async () => {
    if (submittingRef.current) return
    submittingRef.current = true
    setAutoPending(false)
    setLoading(true); setErr('')
    try {
      await onConfirmRef.current()
    } catch (e: any) {
      setErr(e?.message || '发送失败')
    } finally {
      submittingRef.current = false
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!autoConfirm) {
      setAutoPending(false)
      return
    }
    if (!autoPending) return
    setCountdown(AUTO_CONFIRM_SECONDS)
    const startedAt = Date.now()
    const interval = setInterval(() => {
      const elapsedSeconds = Math.floor((Date.now() - startedAt) / 1000)
      setCountdown(Math.max(AUTO_CONFIRM_SECONDS - elapsedSeconds, 0))
    }, 250)
    const timer = setTimeout(() => {
      setAutoPending(false)
      void handleConfirm()
    }, AUTO_CONFIRM_SECONDS * 1000)

    return () => {
      clearInterval(interval)
      clearTimeout(timer)
    }
  }, [autoConfirm, autoPending, handleConfirm])

  const modalHint = loading
    ? '正在发送开始执行指令'
    : autoConfirm && autoPending
      ? `本次会话的目的 / 待解决的问题如下, ${countdown} 秒后自动执行`
      : '本次会话的目的 / 待解决的问题如下'

  return (
    <div
      className="flex w-full items-center justify-center msg-enter"
      role="dialog"
      aria-labelledby="session-start-modal-title"
    >
      <div
        data-tour="session-start-modal"
        className="rounded-2xl border max-w-md w-full p-6 shadow-2xl"
        style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border-color)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3 mb-4">
          <div className="w-10 h-10 rounded-2xl flex items-center justify-center flex-shrink-0"
            style={{ background: 'var(--bg-card-hover)', color: 'var(--text-primary)' }}>
            <Rocket className="w-5 h-5" strokeWidth={1.75} />
          </div>
          <div className="flex-1 min-w-0">
            <div id="session-start-modal-title" className="text-[length:var(--fs-2xl)] font-semibold mb-0.5" style={{ color: 'var(--text-primary)' }}>
              是否开始执行?
            </div>
            <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              {modalHint}
            </div>
          </div>
        </div>
        <div
          className="rounded-lg border p-3 mb-5 max-h-[40vh] overflow-auto"
          style={{ borderColor: 'var(--border-color)', background: 'rgba(255,255,255,0.02)' }}
        >
          {sessionName && (
            <div className="mb-2">
              <div
                className="text-[length:var(--fs-md)] font-medium mb-1"
                style={{ color: 'var(--text-muted)' }}
              >
                Session 目的
              </div>
              <div className="text-[length:var(--fs-lg)] font-medium" style={{ color: 'var(--text-primary)' }}>
                {sessionName}
              </div>
            </div>
          )}
          {sessionDescription ? (
            <div className={sessionName ? 'mt-2 pt-2 border-t' : ''} style={{ borderColor: 'var(--border-color)' }}>
              <div
                className="text-[length:var(--fs-md)] font-medium mb-1"
                style={{ color: 'var(--text-muted)' }}
              >
                待解决的问题
              </div>
              <div className="text-[length:var(--fs-md)] whitespace-pre-wrap" style={{ color: 'var(--text-secondary)' }}>
                {sessionDescription}
              </div>
            </div>
          ) : (
            !sessionName && (
              <div className="text-[length:var(--fs-md)] italic" style={{ color: 'var(--text-muted)' }}>
                当前 Session 暂未填写目的与描述
              </div>
            )
          )}
        </div>
        {err && (
          <div className="mb-3 text-[length:var(--fs-sm)] text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">
            {err}
          </div>
        )}
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onDismiss}
            disabled={loading}
            className="px-4 py-2 text-[length:var(--fs-md)] rounded-lg border transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-40"
            style={{ color: 'var(--text-muted)', borderColor: 'var(--border-color)' }}
          >
            暂不执行
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={loading}
            data-tour="session-start-confirm"
            className="px-5 py-2 text-[length:var(--fs-md)] font-medium rounded-full btn-primary transition-colors shadow-sm disabled:opacity-60 disabled:cursor-wait"
          >
            {loading ? '发送中...' : autoConfirm && autoPending ? `立即执行 (${countdown}s)` : '立即执行!'}
          </button>
        </div>
      </div>
    </div>
  )
}

// =====================================================================
// SessionWelcomeCards — Session 对话尚未开始时（无消息、未注入上下文）
// 的欢迎屏：展示当前 Session 范围内可用的 Memory / Skill 列表，
// 并标注每个条目属于 用户级、项目级还是内置。
//
// 数据来源:
//   - 用户级 memory : GET /api/memories
//   - 项目级 memory : GET /api/projects/<projectId>/memories
//   - 用户级 skill  : GET /api/skills
//   - 项目级 skill  : GET /api/projects/<projectId>/skills
// 后端返回的列表项里已带 scope/owner_id 字段, 这里前端为安全起见再次标注.
// =====================================================================

type Scope = 'user' | 'project' | 'builtin' | 'issue'

type Item = {
  id: string
  name: string
  description?: string
  scope?: Scope
}

const SCOPE_STYLE: Record<Scope, { label: string; color: string; bg: string; border: string }> = {
  project: { label: '项目级', color: '#22c55e', bg: 'rgba(34,197,94,0.08)', border: 'rgba(34,197,94,0.25)' },
  user: { label: '用户级', color: '#60a5fa', bg: 'rgba(96,165,250,0.08)', border: 'rgba(96,165,250,0.25)' },
  builtin: { label: '内置', color: '#c084fc', bg: 'rgba(168,85,247,0.08)', border: 'rgba(168,85,247,0.25)' },
  issue: { label: '任务级', color: '#f59e0b', bg: 'rgba(245,158,11,0.08)', border: 'rgba(245,158,11,0.25)' },
}

// 排序: 项目级 → 用户级 → 内置
const scopeOrder = (s?: Scope) => (s === 'project' ? 0 : (s === 'user' ? 1 : 2))

function ScopeBadge({ scope }: { scope: Scope }) {
  const s = SCOPE_STYLE[scope] || SCOPE_STYLE.user
  return (
    <span
      className="text-[length:var(--fs-xs)] px-1.5 py-0.5 rounded flex-shrink-0 border"
      style={{ color: s.color, background: s.bg, borderColor: s.border }}
    >
      {s.label}
    </span>
  )
}

function CardList({
  title,
  hint,
  loading,
  items,
  emptyText,
  icon,
}: {
  title: string
  hint: string
  loading: boolean
  items: Item[]
  emptyText: string
  icon: React.ReactNode
}) {
  return (
    <div
      className="flex flex-col rounded-xl border overflow-hidden"
      style={{ background: 'var(--bg-tertiary, rgba(255,255,255,0.02))', borderColor: 'var(--border-color)' }}
    >
      <div className="px-4 py-3 border-b flex items-center justify-between" style={{ borderColor: 'var(--border-color)' }}>
        <div className="flex items-center gap-2 min-w-0">
          {icon}
          <div className="min-w-0">
            <div className="text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>{title}</div>
            <div className="text-[length:var(--fs-sm)] truncate" style={{ color: 'var(--text-muted)' }}>{hint}</div>
          </div>
        </div>
        <span
          className="text-[length:var(--fs-xs)] px-1.5 py-0.5 rounded flex-shrink-0"
          style={{ color: 'var(--text-muted)', background: 'rgba(255,255,255,0.04)' }}
        >
          {loading ? '...' : items.length}
        </span>
      </div>
      <div className="flex-1 max-h-72 overflow-auto p-2 space-y-1.5">
        {loading ? (
          <div className="text-[length:var(--fs-md)] py-4 text-center" style={{ color: 'var(--text-muted)' }}>加载中...</div>
        ) : items.length === 0 ? (
          <div className="text-[length:var(--fs-md)] py-4 text-center" style={{ color: 'var(--text-muted)' }}>{emptyText}</div>
        ) : (
          items.map((it) => (
            <div
              key={it.id}
              className="p-2 rounded-lg border"
              style={{ background: 'rgba(255,255,255,0.015)', borderColor: 'rgba(255,255,255,0.04)' }}
            >
              <div className="flex items-center gap-2 mb-0.5">
                <span className="text-[length:var(--fs-md)] font-medium truncate" style={{ color: 'var(--text-primary)' }}>
                  {it.name}
                </span>
                <ScopeBadge scope={it.scope ?? 'user'} />
              </div>
              {it.description && (
                <p className="text-[length:var(--fs-sm)] line-clamp-2" style={{ color: 'var(--text-secondary)' }}>
                  {it.description}
                </p>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  )
}

// =====================================================================
// SessionSkillMemoryEditor — 右栏底部, 只读展示当前 session 创建时定型的
// skill / memory 选择快照. 创建后不再读取全局列表计算勾选状态, 避免全局
// Skill/Memory 后续变化导致本 Session 展示漂移.
// =====================================================================
type EditorItem = {
  id: string
  name: string
  description?: string
  scope: Scope
  body?: string
  enabled?: boolean
  /** 技能市场来源/投稿状态 (本地技能为 null) */
  market?: {
    slug?: string
    version?: string
    submission_status?: string
    submission_error?: string
    suite?: { slug?: string; name?: string; path?: string; version?: string; folder_md?: string } | null
    [key: string]: unknown
  } | null
}

interface SelectionSnapshotResponse {
  snapshot: {
    skills?: EditorItem[]
    memories?: EditorItem[]
    all_skills?: EditorItem[]
    all_memories?: EditorItem[]
    totals?: { skills?: number; memories?: number }
  }
  snapshot_at?: string | null
  source?: 'created' | 'context' | 'live'
  legacy?: boolean
}

// =====================================================================
// 非精简模式会话资源标签展开状态持久化 (localStorage).
// 用户主动关闭或切换 tab 后, 下次进入任意会话侧栏按记忆恢复, 而非每次回到默认.
// 'closed' 表示用户主动收起两个 tab (区别于"从未设置"的缺失键 → 走 initialPanel 默认).
// 仅在 persistActivePanel=true 时读写; 精简模式弹窗由用户点哪个按钮决定, 不持久化.
// =====================================================================
const ACTIVE_PANEL_STORAGE_KEY = 'mobius:skill-memory-active-panel'

type SessionResourcePanel = 'skill' | 'memory' | 'git' | 'ports' | 'time' | 'search' | 'display-settings'

export type SessionSearchHit = {
  role: string
  snippet: string
  timestamp?: string | null
  uuid?: string | null
}

function readStoredActivePanel(): null | SessionResourcePanel | undefined {
  if (typeof window === 'undefined') return undefined
  try {
    const value = window.localStorage.getItem(ACTIVE_PANEL_STORAGE_KEY)
    if (value === 'skill' || value === 'memory' || value === 'git' || value === 'ports' || value === 'time' || value === 'search' || value === 'display-settings') return value
    if (value === 'closed') return null
    return undefined
  } catch {
    return undefined
  }
}

function writeStoredActivePanel(panel: null | SessionResourcePanel): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(ACTIVE_PANEL_STORAGE_KEY, panel === null ? 'closed' : panel)
  } catch {
    /* 忽略隐私模式 / 配额满等写入失败 */
  }
}

// 文件名安全化: 非 [A-Za-z0-9._-] 替为 '-', 兜底 'item'.
function safeFilenamePart(name: string): string {
  const s = (name || '').trim().replace(/[^A-Za-z0-9._-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  return (s || 'item').slice(0, 64)
}

// 若 body 已以 YAML frontmatter 开头则原样返回, 否则补一行 `name: <name>` frontmatter.
function ensureSkillFrontmatter(name: string, body: string): string {
  const raw = body.replace(/\r\n/g, '\n')
  if (/^\s*---\s*\n/.test(raw)) return raw
  return `---\nname: ${name}\n---\n\n${raw}`
}

// =====================================================================
// AddSkillMemoryBar — Skill/Memory 面板顶部的"快速添加"入口.
// 收起态是一个 "+ 添加" 虚线按钮; 展开态是内联精简表单:
//   - skill: ① 粘贴 SKILL.md (name + 正文, 可含 frontmatter) 或上传 .md/.zip
//            ② 从 GitHub 装 (owner/repo -> 后端 npx skills add)
//   - memory: 写一条 (name + 正文) 或上传 .md/.zip (memory 无 GitHub 分发概念)
// 装到"当前项目"级 (项目内所有会话共享); 无项目上下文时回退用户级.
// 成功后调 onAdded() 触发外层重新拉取 selection-snapshot, 新条目立刻出现在下方列表,
// 用户再点"追加/强调"即可注入当前会话 (对后续对话回合生效).
// =====================================================================
function AddSkillMemoryBar({ kind, projectId, onAdded }: { kind: 'skill' | 'memory'; projectId?: string; onAdded: () => void }) {
  const isSkill = kind === 'skill'
  // 有项目上下文时走项目级路由, 否则回退用户级
  // Prefer the project-scoped route when a project is in context, else user scope
  const scopedProjectId = (projectId || '').trim()
  const resourcePath = isSkill ? 'skills' : 'memories'
  const baseUrl = scopedProjectId ? `/api/projects/${scopedProjectId}/${resourcePath}` : `/api/${resourcePath}`
  const accent = isSkill ? '#60a5fa' : '#22d3ee'
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<'manual' | 'github'>('manual')
  const [name, setName] = useState('')
  const [body, setBody] = useState('')
  const [ghName, setGhName] = useState('')
  const [ghHint, setGhHint] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [marketOpen, setMarketOpen] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const reset = () => { setName(''); setBody(''); setGhName(''); setGhHint(''); setErr('') }

  const submitManual = async () => {
    const n = name.trim()
    if (!n) { setErr('名称不能为空'); return }
    if (isSkill && !body.trim()) { setErr('SKILL.md 正文不能为空'); return }
    setErr(''); setBusy(true)
    try {
      if (isSkill) {
        const content = ensureSkillFrontmatter(n, body)
        await api(`${baseUrl}/import-file`, {
          method: 'POST',
          body: JSON.stringify({ name: n, content, filename: `${safeFilenamePart(n)}.md` }),
        })
      } else {
        await api(baseUrl, { method: 'POST', body: JSON.stringify({ name: n, body }) })
      }
      reset(); setOpen(false); onAdded()
    } catch (e: any) {
      setErr(e?.message || '添加失败')
    } finally { setBusy(false) }
  }

  const submitGithub = async () => {
    const n = ghName.trim()
    if (!n) { setErr('请输入 owner/repo (如 vercel-labs/agent-skills)'); return }
    setErr(''); setBusy(true)
    try {
      await api(baseUrl, { method: 'POST', body: JSON.stringify({ name: n }) })
      reset(); setOpen(false); onAdded()
    } catch (e: any) {
      setErr(e?.message || '安装失败 (若本机 GitHub 不通, 需先在 .env 配置 MOBIUS_SKILLS_PROXY)')
    } finally { setBusy(false) }
  }

  const uploadFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setErr(''); setBusy(true)
    try {
      const fd = new FormData()
      fd.append('file', file)
      await api(`${baseUrl}/import-file`, { method: 'POST', body: fd })
      reset(); setOpen(false); onAdded()
    } catch (e: any) {
      setErr(e?.message || '上传导入失败')
    } finally { setBusy(false) }
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        data-tour={isSkill ? 'session-skill-add' : 'session-memory-add'}
        className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed px-2 py-1.5 text-[length:var(--fs-sm)] transition-colors hover:bg-[var(--bg-card-hover)]"
        style={{ borderColor: 'var(--border-color-strong)', color: accent }}
      >
        <Plus className="h-3.5 w-3.5" strokeWidth={2} />
        添加 {isSkill ? 'Skill' : 'Memory'}
      </button>
    )
  }

  return (
    <>
    <div className="space-y-1.5 rounded-lg border p-2" style={{ borderColor: 'var(--border-color-strong)', background: 'rgba(255,255,255,0.02)' }}>
      <div className="flex flex-wrap items-center gap-1">
        {isSkill ? (
          <>
            <SegBtn active={mode === 'manual'} onClick={() => { setMode('manual'); setErr('') }} color={accent}>粘贴 / 上传</SegBtn>
            <SegBtn active={mode === 'github'} onClick={() => { setMode('github'); setErr('') }} color={accent}>从 GitHub 装</SegBtn>
          </>
        ) : (
          <span className="text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>写一条 Memory 或上传文件</span>
        )}
        {isSkill && (
          <button type="button" onClick={() => setMarketOpen(true)} className="ml-auto text-[length:var(--fs-xs)] text-emerald-400 hover:underline" data-testid="session-skill-market-import">
            从技能市场导入
          </button>
        )}
        <button type="button" onClick={() => { reset(); setOpen(false) }} className={`${isSkill ? '' : 'ml-auto'} text-[length:var(--fs-xs)] hover:underline`} style={{ color: 'var(--text-muted)' }}>收起</button>
      </div>

      {mode === 'github' && isSkill ? (
        <>
          <input
            value={ghName}
            onChange={e => {
              const raw = e.target.value
              const clean = normalizeGithubSkillInput(raw)
              if (clean && clean !== raw.trim()) {
                setGhName(clean)
                setGhHint(`已从粘贴的命令 / URL 自动提取为: ${clean}`)
              } else {
                setGhName(raw)
                setGhHint('')
              }
              setErr('')
            }}
            placeholder="可直接粘贴安装命令或 GitHub URL (自动提取); 例: owner/repo 或 owner/repo@skill-name"
            className="w-full rounded border px-2 py-1 text-[length:var(--fs-sm)] outline-none"
            style={{ background: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
          />
          {ghHint && (
            <div className="break-words text-[length:var(--fs-xs)] leading-snug" style={{ color: '#fbbf24' }}>{ghHint}</div>
          )}
          <div className="text-[length:var(--fs-xs)] leading-snug" style={{ color: 'var(--text-muted)' }}>
            后端执行 <code className="font-mono">npx skills add</code>, 从 GitHub 拉取并写为{scopedProjectId ? '项目级' : '用户级'} Skill.
          </div>
        </>
      ) : (
        <>
          <input
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder={isSkill ? 'Skill 名称 (如 my-skill)' : 'Memory 名称'}
            className="w-full rounded border px-2 py-1 text-[length:var(--fs-sm)] outline-none"
            style={{ background: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
          />
          <textarea
            value={body}
            onChange={e => setBody(e.target.value)}
            rows={isSkill ? 4 : 3}
            placeholder={isSkill ? 'SKILL.md 正文 (可含 --- frontmatter ---, 否则自动补 name)' : 'Memory 正文'}
            data-text-redaction-ignore="true"
            className="w-full resize-y rounded border px-2 py-1 font-mono text-[length:var(--fs-sm)] outline-none"
            style={{ background: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
          />
          <input
            ref={fileRef}
            type="file"
            className="hidden"
            accept=".md,.markdown,.zip,.tar,.tar.gz,.tgz,.tbz,.tbz2,.tar.bz2,.txz,.tar.xz,application/zip,application/x-tar,application/gzip,text/markdown"
            onChange={uploadFile}
          />
        </>
      )}

      {err && <div className="break-words text-[length:var(--fs-xs)] text-red-400">{err}</div>}

      <div className="flex items-center gap-1.5">
        {mode === 'manual' && (
          <button
            type="button"
            disabled={busy}
            onClick={() => fileRef.current?.click()}
            className="inline-flex items-center gap-1 rounded border px-2 py-1 text-[length:var(--fs-xs)] disabled:opacity-50"
            style={{ borderColor: 'var(--border-color-strong)', color: 'var(--text-secondary)' }}
          >
            <Upload className="h-3 w-3" strokeWidth={1.9} /> 上传文件
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={mode === 'github' ? submitGithub : submitManual}
          className="btn-primary ml-auto rounded px-3 py-1 text-[length:var(--fs-xs)] disabled:opacity-60"
        >
          {busy ? '处理中...' : (mode === 'github' ? '安装' : '添加')}
        </button>
      </div>
      <div className="text-[length:var(--fs-xs)] leading-snug" style={{ color: 'var(--text-muted)' }}>
        {scopedProjectId
          ? '添加到当前项目 (项目内所有会话共享). 添加后在下方列表点「追加」即可注入当前会话, 对后续对话生效.'
          : '作为用户级添加 (对你所有任务可用). 添加后在下方列表点「追加」即可注入当前会话, 对后续对话生效.'}
      </div>
    </div>
    {marketOpen && (
      <Suspense fallback={null}>
        <SkillMarketModal onClose={() => { setMarketOpen(false); onAdded() }} />
      </Suspense>
    )}
    </>
  )
}

function SegBtn({ active, onClick, color, children }: { active: boolean; onClick: () => void; color: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded border px-2 py-0.5 text-[length:var(--fs-xs)] transition-colors"
      style={{
        color: active ? '#fff' : 'var(--text-secondary)',
        borderColor: active ? color : 'var(--border-color)',
        background: active ? color : 'transparent',
      }}
    >
      {children}
    </button>
  )
}

type GitSource = {
  id: string
  kind: 'hub' | 'local' | 'remote'
  label: string
  available: boolean
  branch?: string | null
  head?: string | null
  path: string
  dirty?: boolean
  dirty_count?: number
  status?: string
  hostname?: string
  bridge?: boolean
  reason?: string
  cache_expires_at?: number
}

// 资源 tab 由 activePanel 单一状态控制：展开一个 Tab 时其余 Tab 必然收起。
function ResourceTabButton({
  buttonId,
  label,
  icon,
  active,
  activeClass,
  idleClass,
  onClick,
  dataTour,
  badge,
}: {
  buttonId?: string
  label: string
  icon: ReactNode
  active: boolean
  activeClass: string
  idleClass: string
  onClick: () => void
  dataTour?: string
  badge?: ReactNode
}) {
  return (
    <UnifiedButton
      kind="expand-tab"
      buttonId={buttonId}
      label={label}
      tooltip={label}
      icon={icon}
      accent={buttonId === 'git' ? 'amber' : buttonId === 'memory' ? 'cyan' : buttonId === 'ports' ? 'emerald' : buttonId === 'time' ? 'blue' : 'blue'}
      active={active}
      activeClassName={activeClass}
      inactiveClassName={idleClass}
      onClick={onClick}
      badge={badge}
      {...(dataTour ? { 'data-tour': dataTour } : {})}
      style={{ color: active ? 'var(--text-primary)' : 'var(--text-muted)' }}
    />
  )
}

function SessionSearchPanel({
  sessionId,
  onSelectHits,
}: {
  sessionId?: string
  onSelectHits?: (hits: SessionSearchHit[], selectedIndex: number) => void
}) {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SessionSearchHit[]>([])
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [searched, setSearched] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setQuery('')
    setHits([])
    setSelectedIndex(null)
    setSearched(false)
    setError('')
  }, [sessionId])

  const runSearch = async () => {
    const term = query.trim()
    if (!sessionId || term.length < 2 || loading) return
    setLoading(true)
    setError('')
    setSearched(true)
    setSelectedIndex(null)
    try {
      const params = new URLSearchParams({
        q: term,
        session_id: sessionId,
        range: 'all',
        limit: '1',
        max_fragments: '100',
      })
      const response = await api(`/api/search?${params.toString()}`)
      const nextHits = Array.isArray(response?.results?.[0]?.fragments)
        ? response.results[0].fragments.filter((hit: SessionSearchHit) => hit && (hit.uuid || hit.timestamp))
        : []
      setHits(nextHits)
    } catch (e: any) {
      setHits([])
      setError(e?.message || '搜索失败')
    } finally {
      setLoading(false)
    }
  }

  const selectHit = (index: number) => {
    setSelectedIndex(index)
    onSelectHits?.(hits, index)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="session-search-panel">
      <form
        className="flex items-center gap-1.5"
        onSubmit={(event) => { event.preventDefault(); void runSearch() }}
      >
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2" style={{ color: 'var(--text-muted)' }} />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索当前会话"
            aria-label="搜索当前会话"
            className="h-8 w-full rounded-md border bg-transparent pl-7 pr-2 text-[length:var(--fs-sm)] outline-none focus:border-red-400/70"
            style={{ color: 'var(--text-primary)', borderColor: 'var(--border-color)' }}
          />
        </div>
        <button
          type="submit"
          disabled={!sessionId || query.trim().length < 2 || loading}
          className="inline-flex h-8 flex-shrink-0 items-center gap-1 rounded-md border px-2.5 text-[length:var(--fs-sm)] font-medium transition-colors hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-45"
          style={{ color: '#f87171', borderColor: 'rgba(248,113,113,0.45)' }}
        >
          {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
          搜索
        </button>
      </form>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" aria-label="会话内搜索结果">
        {error ? (
          <div className="py-5 text-center text-[length:var(--fs-sm)] text-red-400">{error}</div>
        ) : loading ? (
          <div className="flex items-center justify-center gap-1.5 py-5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> 正在搜索当前会话...
          </div>
        ) : searched && hits.length === 0 ? (
          <div className="py-5 text-center text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>当前会话没有命中</div>
        ) : hits.length > 0 ? (
          <>
            <div className="mb-1 px-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>找到 {hits.length} 个命中，点击定位</div>
            <div className="space-y-1">
              {hits.map((hit, index) => (
                <button
                  key={`${hit.uuid || ''}:${hit.timestamp || ''}:${index}`}
                  type="button"
                  data-session-search-result={index}
                  aria-label={`查看第 ${index + 1} 个命中`}
                  onClick={() => selectHit(index)}
                  className={`w-full rounded-md border px-2 py-1.5 text-left transition-colors hover:bg-red-500/10 ${selectedIndex === index ? 'border-red-500/80 bg-red-500/10' : ''}`}
                  style={{ borderColor: selectedIndex === index ? undefined : 'var(--border-color)' }}
                >
                  <div className="mb-0.5 flex items-center gap-1.5 text-[length:var(--fs-xs)]">
                    <span className="rounded bg-red-500/15 px-1 py-0.5 text-red-300">{hit.role || '消息'}</span>
                    <span style={{ color: 'var(--text-muted)' }}>{hit.timestamp ? new Date(hit.timestamp).toLocaleString('zh-CN') : `命中 ${index + 1}`}</span>
                  </div>
                  <div className="line-clamp-3 break-all text-[length:var(--fs-sm)] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>{hit.snippet}</div>
                </button>
              ))}
            </div>
          </>
        ) : (
          <div className="py-5 text-center text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>输入至少 2 个字符搜索本会话全部内容</div>
        )}
      </div>
    </div>
  )
}

export function SessionSkillMemoryEditor({
  sessionId,
  projectId,
  initialPanel = null,
  persistActivePanel = false,
  onOpenKnowledge,
  onSessionSearchHits,
  leadingControls,
  vscodeSubPath,
  onRequestRunProject,
  visibilityOptions = [],
  modalStyle = false,
}: {
  sessionId?: string
  projectId?: string
  initialPanel?: null | SessionResourcePanel
  persistActivePanel?: boolean
  onOpenKnowledge?: () => void
  onSessionSearchHits?: (hits: SessionSearchHit[], selectedIndex: number) => void
  leadingControls?: ReactNode
  vscodeSubPath?: string | null
  onRequestRunProject?: (mainProjectPortPath: string) => void
  visibilityOptions?: VisibilityOption[]
  /** 弹窗形态: 隐藏窄侧栏的图标 tab, 改用与欢迎页一致的 Skill / Memory 文字 Tab + 搜索. */
  modalStyle?: boolean
}) {
  const { formatName } = useRemoteDeviceNames()
  const [memories, setMemories] = useState<EditorItem[]>([])
  const [skills, setSkills] = useState<EditorItem[]>([])
  const [totals, setTotals] = useState({ skills: 0, memories: 0 })
  const [error, setError] = useState('')
  // 注入成功提示与操作错误分开存放: 成功不再复用加载错误态 (否则整列表被红字替换).
  const [notice, setNotice] = useState('')
  const [actionError, setActionError] = useState('')
  const [loading, setLoading] = useState(true)
  // 按钮三态: idle / sending / done. key = `${kind}:${itemId}`
  const [emphasizeState, setEmphasizeState] = useState<Record<string, 'idle' | 'sending' | 'done'>>({})
  const [gitSources, setGitSources] = useState<GitSource[]>([])
  const [gitLoading, setGitLoading] = useState(false)
  const [gitError, setGitError] = useState('')
  const [gitRefreshKey, setGitRefreshKey] = useState(0)
  const [gitScanMeta, setGitScanMeta] = useState<{ cached: boolean; scannedAt: string }>({ cached: false, scannedAt: '' })
  const controlsRef = useRef<HTMLDivElement | null>(null)
  const [controlColumns, setControlColumns] = useState(1)
  const [activePanel, setActivePanel] = useState<null | SessionResourcePanel>(() => {
    if (persistActivePanel) {
      const stored = readStoredActivePanel()
      if (stored !== undefined) return stored
    }
    return initialPanel
  })
  // 切换/收起 tab 时同步写回 localStorage (仅 persistActivePanel=true 的非精简侧栏).
  const setActivePanelAndPersist = useCallback((next: null | SessionResourcePanel) => {
    setActivePanel(next)
    if (persistActivePanel) writeStoredActivePanel(next)
  }, [persistActivePanel])
  const buttonGroup = useUnifiedButtonGroup()

  useLayoutEffect(() => {
    const controls = controlsRef.current
    if (!controls) return
    const updateColumns = () => {
      const buttonCount = controls.querySelectorAll(':scope > button').length
      if (buttonCount === 0 || controls.clientWidth === 0) return
      const gap = Number.parseFloat(window.getComputedStyle(controls).columnGap) || 6
      const maxColumns = Math.max(1, Math.floor((controls.clientWidth + gap) / (36 + gap)))
      const rows = Math.ceil(buttonCount / maxColumns)
      const columns = Math.ceil(buttonCount / rows)
      setControlColumns(previous => previous === columns ? previous : columns)
    }
    const resizeObserver = new ResizeObserver(updateColumns)
    const mutationObserver = new MutationObserver(updateColumns)
    resizeObserver.observe(controls)
    mutationObserver.observe(controls, { childList: true })
    updateColumns()
    return () => {
      resizeObserver.disconnect()
      mutationObserver.disconnect()
    }
  }, [])

  useEffect(() => {
    if (activePanel && buttonGroup?.hiddenIds.has(activePanel)) setActivePanelAndPersist(null)
  }, [activePanel, buttonGroup?.hiddenIds, setActivePanelAndPersist])

  useEffect(() => {
    if (activePanel !== 'git' || !projectId) return
    let cancelled = false
    setGitLoading(true)
    setGitError('')
    const desktop = typeof window !== 'undefined' ? (window as any).mobiusDesktop : null
    // 带 ?session= 后, 后端会把当前会话绑定的 aimux bridge 设备解析成合法远程源 (与远程文件浏览器同款).
    const gitQuery = new URLSearchParams()
    if (sessionId) gitQuery.set('session', sessionId)
    if (gitRefreshKey > 0) gitQuery.set('refresh', '1')
    const hubRequest = api(`/api/projects/${projectId}/git-sources${gitQuery.size ? `?${gitQuery}` : ''}`)
      .then((res: any) => ({
        sources: (Array.isArray(res?.sources) ? res.sources as GitSource[] : []).filter((source) => (
          source.kind !== 'remote'
          || (Array.isArray(res?.registered_remote_names) && res.registered_remote_names.includes(source.label))
        )),
        cached: !!res?.cached,
        scannedAt: typeof res?.scanned_at === 'string' ? res.scanned_at : '',
      }))
    const localRequest = desktop?.isDesktop && typeof desktop.getProjectGitStatus === 'function'
      ? Promise.resolve(desktop.getProjectGitStatus(projectId)).then((local: any) => local?.available ? [{
        id: `local:${projectId}`,
        kind: 'local' as const,
        available: true,
        label: 'Electron 本地',
        branch: local.branch || null,
        head: local.head || null,
        path: local.path || '',
        dirty: !!local.dirty,
        dirty_count: Number(local.dirty_count || 0),
      }] : [])
      : Promise.resolve([] as GitSource[])
    Promise.allSettled([hubRequest, localRequest])
      .then(([hubResult, localResult]) => {
        if (cancelled) return
        const hubData = hubResult.status === 'fulfilled' ? hubResult.value : { sources: [], cached: false, scannedAt: '' }
        const localSources = localResult.status === 'fulfilled' ? localResult.value : []
        setGitSources([...hubData.sources, ...localSources])
        setGitScanMeta({ cached: hubData.cached, scannedAt: hubData.scannedAt })
        if (hubResult.status === 'rejected' && localResult.status === 'rejected') {
          setGitError('中枢与 Electron 本机 Git 扫描均失败')
        }
      })
      .finally(() => { if (!cancelled) setGitLoading(false) })
    return () => { cancelled = true }
  }, [activePanel, projectId, gitRefreshKey])
  const [previewItem, setPreviewItem] = useState<null | { kind: 'skill' | 'memory'; item: EditorItem }>(null)
  // Skill 面板按套件分组, 与主技能列表保持一致的层级.
  const [collapsedSuites, setCollapsedSuites] = useState<Set<string>>(new Set())
  const [contextQuery, setContextQuery] = useState('')
  // 列表筛选: 只看已注入 / 按 scope 看 (20+ 条时快速复核"已注入了什么")
  const [onlyInjected, setOnlyInjected] = useState(false)
  const [contextScopeFilter, setContextScopeFilter] = useState<'all' | 'user' | 'project' | 'builtin'>('all')
  // 主从双栏 (弹窗形态): 当前选中的技能 + 套件筛选 ('all' | '__standalone__' | slug)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selectedSuite, setSelectedSuite] = useState('all')
  const [suiteMenuOpen, setSuiteMenuOpen] = useState(false)
  const [contextMarketOpen, setContextMarketOpen] = useState(false)
  const [contextGraphOpen, setContextGraphOpen] = useState(false)
  // 正文按需读取: 列表只带名字与描述, 点「浏览」时才向后端要这一条的正文.
  const [previewBody, setPreviewBody] = useState('')
  const [previewLoading, setPreviewLoading] = useState(false)
  const previewReqRef = useRef(0)
  // 添加 skill/memory 成功后: 让后端用当前 live 数据重建该会话的 selection 记录, 再重新拉取.
  const [reloadKey, setReloadKey] = useState(0)
  const reload = useCallback(async () => {
    try {
      if (sessionId) {
        await api(`/api/sessions/${sessionId}/refresh-selection-snapshot`, { method: 'POST', body: '{}' })
      }
    } catch {
      // 刷新失败不阻塞: 仍重新拉取一次, 兜底显示当前已持久化的快照.
    }
    setReloadKey(k => k + 1)
  }, [sessionId])

  // 面板没打开就不读 Skill / Memory (按需读取); 打开对应 tab 时才拉实时目录.
  const resourcesActive = activePanel === 'skill' || activePanel === 'memory'
  useEffect(() => {
    let cancelled = false
    if (!sessionId) {
      setMemories([])
      setSkills([])
      setTotals({ skills: 0, memories: 0 })
      setPreviewItem(null)
      setLoading(false)
      return () => { cancelled = true }
    }
    if (!resourcesActive) return () => { cancelled = true }
    setLoading(true)
    setError('')
    api(`/api/sessions/${sessionId}/selection-snapshot`)
      .then((res: SelectionSnapshotResponse) => {
        if (cancelled) return
        const snap = res.snapshot || {}
        const skillItems = (snap.all_skills && snap.all_skills.length > 0 ? snap.all_skills : snap.skills || [])
          .map((it) => ({ ...it, enabled: it.enabled !== false }))
        const memoryItems = (snap.all_memories && snap.all_memories.length > 0 ? snap.all_memories : snap.memories || [])
          .map((it) => ({ ...it, enabled: it.enabled !== false }))
        const sortFn = (a: EditorItem, b: EditorItem) => {
          if (!!a.enabled !== !!b.enabled) return a.enabled ? -1 : 1
          if (a.scope !== b.scope) return scopeOrder(a.scope) - scopeOrder(b.scope)
          return (a.name || '').localeCompare(b.name || '')
        }
        setSkills(skillItems.sort(sortFn))
        setMemories(memoryItems.sort(sortFn))
        setTotals({
          skills: snap.totals?.skills ?? skillItems.length,
          memories: snap.totals?.memories ?? memoryItems.length,
        })
      })
      .catch((e: any) => {
        if (cancelled) return
        setError(e?.message || '加载失败')
        setSkills([])
        setMemories([])
        setTotals({ skills: 0, memories: 0 })
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [sessionId, reloadKey, resourcesActive])

  // Quick Palette 里注入/强调后广播此事件 → 完整面板同步刷新, 两处显示不会打架.
  useEffect(() => {
    if (!sessionId) return
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent).detail
      if (detail?.sessionId && detail.sessionId !== sessionId) return
      setReloadKey(k => k + 1)
    }
    window.addEventListener('mobius:session-skills-changed', onChanged)
    return () => window.removeEventListener('mobius:session-skills-changed', onChanged)
  }, [sessionId])

  const handleEmphasize = useCallback(async (kind: 'skill' | 'memory', itemId: string, itemName?: string) => {
    if (!sessionId) return
    const key = `${kind}:${itemId}`
    setActionError('')
    setEmphasizeState((prev) => ({ ...prev, [key]: 'sending' }))
    try {
      await api(`/api/sessions/${sessionId}/emphasize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, id: itemId }),
      })
      // 注入成功即本地视为「已启用」: enabled 来自创建时的静态快照, 不随注入变化,
      // 不改的话按钮无法反映是否已注入过.
      if (kind === 'skill') {
        setSkills(prev => prev.map(it => it.id === itemId ? { ...it, enabled: true } : it))
      } else {
        setMemories(prev => prev.map(it => it.id === itemId ? { ...it, enabled: true } : it))
      }
      setNotice(`已注入${itemName ? `「${itemName}」` : ` 1 个${kind === 'skill' ? '技能' : '记忆'}`}`)
      setTimeout(() => setNotice(''), 2600)
      setEmphasizeState((prev) => ({ ...prev, [key]: 'done' }))
      setTimeout(() => {
        setEmphasizeState((prev) => {
          if (prev[key] !== 'done') return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
      }, 1500)
    } catch (e: any) {
      setEmphasizeState((prev) => {
        const next = { ...prev }
        delete next[key]
        return next
      })
      // 非阻塞错误提示: 错误显示在列表上方, 不打断操作, 也不清空列表.
      setActionError(e?.message || '注入失败，请重试')
      setTimeout(() => setActionError(''), 5000)
    }
  }, [sessionId])

  // 套件整体强调/追加 (2026-11-15): 一次批量请求全部成员, 后端只发一条汇总消息.
  // 按钮态沿用 emphasizeState, key 用 suite:suiteKey —— 与单条按钮同一套视觉反馈.
  const handleEmphasizeSuite = useCallback(async (suiteKey: string, memberIds: string[]) => {
    if (!sessionId || memberIds.length === 0) return
    const key = `suite:${suiteKey}`
    setActionError('')
    setEmphasizeState((prev) => ({ ...prev, [key]: 'sending' }))
    try {
      const result: any = await api(`/api/sessions/${sessionId}/emphasize-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'skill', ids: memberIds }),
      })
      // 同单条: 注入成功后本地标记已启用.
      // 只认后端实际注入成功的 id (不可用成员会被跳过, 不能一起翻成已注入).
      const injectedIds = Array.isArray(result?.injected_ids) && result.injected_ids.length > 0
        ? result.injected_ids.map(String)
        : memberIds
      const injected = new Set(injectedIds)
      setSkills(prev => prev.map(it => injected.has(it.id) ? { ...it, enabled: true } : it))
      setEmphasizeState((prev) => ({ ...prev, [key]: 'done' }))
      const skipped = Array.isArray(result?.skipped) && result.skipped.length > 0
        ? ` (跳过 ${result.skipped.length} 个不可用成员)` : ''
      // 成功走独立的绿色提示 —— 绝不能写进加载错误态, 否则列表会被红字整体替换.
      setNotice(`已注入套件 ${result?.count ?? memberIds.length} 个技能${skipped}`)
      setTimeout(() => setNotice(''), 3000)
      setTimeout(() => {
        setEmphasizeState((prev) => {
          if (prev[key] !== 'done') return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
      }, 1500)
    } catch (e: any) {
      setEmphasizeState((prev) => {
        const next = { ...prev }
        delete next[key]
        return next
      })
      setActionError(e?.message || '注入套件失败，请重试')
      setTimeout(() => setActionError(''), 5000)
    }
  }, [sessionId])

  // 打开正文预览: 先出弹窗, 正文按需向后端读取 (列表里不再携带全文).
  const openPreview = useCallback(async (kind: 'skill' | 'memory', item: EditorItem) => {
    setPreviewItem({ kind, item })
    setPreviewBody('')
    const seq = previewReqRef.current + 1
    previewReqRef.current = seq
    if (!sessionId) return
    setPreviewLoading(true)
    try {
      const res = await api(`/api/sessions/${sessionId}/context-item?kind=${kind}&item_id=${encodeURIComponent(item.id)}`)
      if (previewReqRef.current !== seq) return
      setPreviewBody(typeof res?.body === 'string' && res.body ? res.body : '')
    } catch (e: any) {
      if (previewReqRef.current !== seq) return
      setPreviewBody(`读取失败：${e?.message || '未知错误'}`)
    } finally {
      if (previewReqRef.current === seq) setPreviewLoading(false)
    }
  }, [sessionId])

  const closePreview = useCallback(() => {
    previewReqRef.current += 1
    setPreviewItem(null)
    setPreviewBody('')
    setPreviewLoading(false)
  }, [])

  const toggleSuite = (slug: string) => {
    setCollapsedSuites(previous => {
      const next = new Set(previous)
      if (next.has(slug)) next.delete(slug)
      else next.add(slug)
      return next
    })
  }

  const renderItem = (it: EditorItem, kind: 'skill' | 'memory', nested = false) => {
    const enabled = it.enabled !== false
    const scopeStyle = SCOPE_STYLE[it.scope] || SCOPE_STYLE.user
    const stateKey = `${kind}:${it.id}`
    const btnState = emphasizeState[stateKey] || 'idle'
    // 状态与动作分离: 「已注入/未注入」用独立 chip 表达, 按钮承担动作 —— 强调 / 追加.
    const btnLabel = btnState === 'sending' ? '发送中…' : btnState === 'done' ? '✓' : (enabled ? '强调' : '追加')
    const btnDisabled = !sessionId || btnState === 'sending' || btnState === 'done'
    const marketBadge = kind === 'skill' ? skillMarketBadge(it.market) : null
    const folder = kind === 'skill' && nested ? suiteMemberFolder(it.market) : ''
    const showBadge = kind === 'skill' && (!nested || marketBadge?.tone !== 'purple')
    return (
      <div key={it.id}
        onClick={() => setSelectedId(it.id)}
        className={`flex cursor-pointer items-start gap-2 rounded-md py-2 pl-2 pr-1.5 text-[length:var(--fs-sm)] transition-colors hover:bg-[var(--bg-card-hover)] ${nested ? 'ml-4 pl-3' : ''}`}
        // 状态用左侧色条 + 浅底表达: 未注入的条目恰恰是用户要读来决定是否加入的,
        // 用 opacity 压正文会让描述只剩 ~2.7:1.
        style={{
          ...(nested ? { borderLeft: '1px solid var(--border-color)' } : {}),
          ...(it.id === selectedId
            ? { borderLeft: nested ? '1px solid var(--border-color)' : '2px solid var(--accent-primary)', background: 'color-mix(in srgb, var(--accent-primary) 7%, transparent)' }
            : enabled
              ? { borderLeft: nested ? '1px solid var(--border-color)' : '2px solid var(--text-success)', background: 'color-mix(in srgb, var(--text-success) 5%, transparent)' }
              : { borderLeft: nested ? '1px solid var(--border-color)' : '2px solid transparent' }),
        }}>
        <span className="mt-[9px] h-1.5 w-1.5 flex-shrink-0 rounded-full" style={{ background: nested ? 'var(--accent-suite)' : 'var(--text-muted)' }} aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate" style={{ color: 'var(--text-primary)' }}>{it.name}</span>
              {nested && folder && (
                <span className="shrink-0 rounded px-1 py-px text-[length:var(--fs-xs)]" style={MARKET_TONE_STYLE.muted} title={it.market?.suite?.path}>{folder}</span>
              )}
              <span
                className="text-[length:var(--fs-xs)] px-1 py-px rounded flex-shrink-0 border"
                style={{ color: scopeStyle.color, background: scopeStyle.bg, borderColor: scopeStyle.border }}>
                {scopeStyle.label}
              </span>
              {showBadge && marketBadge && marketBadge.tone !== 'muted' && (
                <span
                  className="max-w-[12rem] shrink-0 truncate rounded px-1 py-px text-[length:var(--fs-xs)]"
                  style={MARKET_TONE_STYLE[marketBadge.tone]}
                  title={it.market?.submission_error || undefined}
                >{marketBadge.label}</span>
              )}
              {sessionId && (
                <span
                  className="shrink-0 rounded px-1 py-px text-[length:var(--fs-xs)]"
                  style={enabled
                    ? { color: '#22c55e', background: 'rgba(34,197,94,0.12)' }
                    : { color: 'var(--text-muted)', background: 'var(--bg-card-hover)' }}
                  title={enabled ? '当前会话已注入该条目' : '当前会话尚未注入该条目'}
                >
                  {enabled ? '已注入' : '未注入'}
                </span>
              )}
            </div>
            {it.description && (
              <div className="text-[length:var(--fs-sm)] truncate mt-0.5" style={{ color: 'var(--text-secondary)' }} title={it.description}>{it.description}</div>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={event => { event.stopPropagation(); void openPreview(kind, it) }}
          className="inline-flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-card-hover)] sm:h-6 sm:w-6"
          style={{ color: 'var(--text-muted)' }}
          title={`浏览 ${it.name} 的快照正文`}
          aria-label={`浏览 ${it.name} 的快照正文`}
        >
          <Eye className="h-3.5 w-3.5" strokeWidth={1.9} />
        </button>
        <button
          type="button"
          disabled={btnDisabled}
          onClick={event => { event.stopPropagation(); handleEmphasize(kind, it.id, it.name) }}
          title={enabled
            ? '已在当前会话上下文中；强调会再次提示该技能'
            : '追加到当前会话上下文'}
          className="h-8 flex-shrink-0 rounded-md border px-2.5 text-[length:var(--fs-sm)] transition-colors disabled:opacity-50 disabled:cursor-wait sm:h-6 sm:px-2 sm:text-[length:var(--fs-xs)]"
          style={{
            color: btnState === 'done' ? 'var(--text-success)' : 'var(--text-primary)',
            borderColor: btnState === 'done' ? 'rgba(34,197,94,0.25)' : 'var(--border-color-strong)',
            background: btnState === 'done' ? 'rgba(34,197,94,0.08)' : 'rgba(255,255,255,0.04)',
          }}
        >
          {btnLabel}
        </button>
      </div>
    )
  }

  const renderList = (
    items: EditorItem[],
    emptyText: string,
    kind: 'skill' | 'memory',
  ) => {
    if (loading) return <div className="text-[length:var(--fs-sm)] py-2 text-center" style={{ color: 'var(--text-muted)' }}>加载中...</div>
    if (error) return <div className="text-[length:var(--fs-sm)] py-2 text-center text-red-400">{error}</div>
    if (items.length === 0) return <div className="text-[length:var(--fs-sm)] py-2 text-center" style={{ color: 'var(--text-muted)' }}>{emptyText}</div>
    const groups = kind === 'skill'
      ? groupSkillsBySuite(items)
      : items.map(it => ({ key: `item:${it.id}`, suite: null as any, skills: [it] }))
    return (
      <div className="space-y-1">
        {groups.map(group => (
          <div key={group.key}>
            {group.suite ? (
              <>
                {/* 套件头: 外层用 div, 折叠按钮与批量动作按钮是兄弟节点 ——
                    旧实现是 button 里套 button (HTML 不合法, 键盘/读屏焦点语义混乱). */}
                <div
                  className="flex w-full items-center gap-2 rounded-lg border px-2 py-1.5"
                  style={{ borderColor: 'var(--border-color)', background: 'color-mix(in srgb, var(--accent-suite) 6%, transparent)' }}
                >
                  <button
                    type="button"
                    onClick={() => toggleSuite(group.suite.slug)}
                    data-testid={`session-suite-group-${group.suite.slug}`}
                    aria-expanded={!collapsedSuites.has(group.suite.slug)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:bg-[var(--bg-card-hover)]"
                  >
                    {collapsedSuites.has(group.suite.slug) ? <ChevronRight className="h-3.5 w-3.5 flex-shrink-0" /> : <ChevronDown className="h-3.5 w-3.5 flex-shrink-0" />}
                    <Package className="h-3.5 w-3.5 flex-shrink-0" style={{ color: 'var(--accent-suite)' }} />
                    <span className="min-w-0 flex-1 truncate text-[length:var(--fs-sm)] font-medium" style={{ color: 'var(--text-primary)' }}>{group.suite.name || group.suite.slug}</span>
                    <span className="shrink-0 rounded px-1 py-px text-[length:var(--fs-xs)]" style={{ color: 'var(--accent-suite)', background: 'color-mix(in srgb, var(--accent-suite) 16%, transparent)' }}>套件</span>
                    <span className="shrink-0 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>{group.skills.length}</span>
                  </button>
                  {/* 套件整体 强调/追加: 一次注入全部成员 (issue 2026-11-15) */}
                  {(() => {
                    const suiteKey = `suite:${group.suite.slug}`
                    const sState = emphasizeState[suiteKey] || 'idle'
                    const allEnabled = group.skills.every(it => it.enabled !== false)
                    const sLabel = sState === 'sending' ? '发送中…' : sState === 'done' ? '✓' : (allEnabled ? '强调' : '追加')
                    return (
                      <button
                        type="button"
                        disabled={!sessionId || sState !== 'idle'}
                        onClick={(event) => {
                          event.stopPropagation()
                          void handleEmphasizeSuite(group.suite.slug, group.skills.map(it => it.id))
                        }}
                        className="h-8 flex-shrink-0 rounded-md border px-2.5 text-[length:var(--fs-sm)] transition-colors disabled:opacity-50 disabled:cursor-wait sm:h-6 sm:px-2 sm:text-[length:var(--fs-xs)]"
                        style={{
                          color: sState === 'done' ? 'var(--text-success)' : 'var(--text-primary)',
                          borderColor: sState === 'done' ? 'color-mix(in srgb, var(--text-success) 25%, transparent)' : 'var(--border-color-strong)',
                          background: sState === 'done' ? 'color-mix(in srgb, var(--text-success) 8%, transparent)' : 'var(--bg-card-hover)',
                        }}
                        title={allEnabled ? `强调整个套件 (${group.skills.length} 个技能)` : `追加整个套件 (${group.skills.length} 个技能)`}
                      >{sLabel}</button>
                    )
                  })()}
                </div>
                {!collapsedSuites.has(group.suite.slug) && (
                  <div className="space-y-1">
                    {group.skills.map(it => renderItem(it, kind, true))}
                  </div>
                )}
              </>
            ) : (
              group.skills.map(it => renderItem(it, kind, false))
            )}
          </div>
        ))}
      </div>
    )
  }

  const enabledSkills = skills.filter(it => it.enabled !== false).length
  const enabledMemories = memories.filter(it => it.enabled !== false).length
  const skillTotal = totals.skills || skills.length
  const memoryTotal = totals.memories || memories.length
  const skillActive = activePanel === 'skill'
  const memActive = activePanel === 'memory'
  const gitActive = activePanel === 'git'
  const portsActive = activePanel === 'ports'
  const timeActive = activePanel === 'time'
  const searchActive = activePanel === 'search'
  const displaySettingsActive = activePanel === 'display-settings'
  const resourceKind: 'skill' | 'memory' | null = skillActive ? 'skill' : memActive ? 'memory' : null
  const normalizedQuery = contextQuery.trim().toLowerCase()
  const contextScopeOptions = useMemo(() => {
    const set = new Set(skills.map(item => item.scope))
    return (['all', 'user', 'project', 'builtin'] as const).filter(key => key === 'all' || set.has(key))
  }, [skills])
  const visibleSkills = useMemo(() => skills.filter(item => {
    if (normalizedQuery && !`${item.name} ${item.description || ''}`.toLowerCase().includes(normalizedQuery)) return false
    if (contextScopeFilter !== 'all' && item.scope !== contextScopeFilter) return false
    if (onlyInjected && item.enabled === false) return false
    return true
  }), [skills, normalizedQuery, contextScopeFilter, onlyInjected])
  const visibleMemories = useMemo(() => memories.filter(item => {
    if (normalizedQuery && !`${item.name} ${item.description || ''}`.toLowerCase().includes(normalizedQuery)) return false
    if (onlyInjected && item.enabled === false) return false
    return true
  }), [memories, normalizedQuery, onlyInjected])
  useEffect(() => { setContextQuery('') }, [activePanel])

  // ── 主从双栏派生值 (弹窗形态): 套件筛选 + 选中项 + 套件介绍 ──
  const listKind: 'skill' | 'memory' = skillActive ? 'skill' : 'memory'
  const visibleItems = skillActive ? visibleSkills : visibleMemories
  const groupedItems = useMemo(() => (
    listKind === 'skill'
      ? groupSkillsBySuite(visibleItems)
      : visibleItems.map(it => ({ key: `item:${it.id}`, suite: null as any, skills: [it] }))
  ), [visibleItems, listKind])
  const suiteOptions = useMemo(() => (
    listKind === 'skill'
      ? groupedItems.filter(g => g.suite).map(g => ({ slug: g.suite.slug, name: g.suite.name || g.suite.slug, count: g.skills.length }))
      : []
  ), [groupedItems, listKind])
  const hasStandalone = listKind === 'skill' && groupedItems.some(g => !g.suite)
  const displayedItems = useMemo(() => {
    const rows: EditorItem[] = []
    for (const g of groupedItems) {
      const matches = selectedSuite === 'all' || (g.suite ? g.suite.slug === selectedSuite : selectedSuite === '__standalone__')
      if (!matches) continue
      rows.push(...g.skills)
    }
    return rows
  }, [groupedItems, selectedSuite])
  const selectedItem = displayedItems.find(it => it.id === selectedId) ?? displayedItems[0] ?? null
  const selectedSuiteGroup = selectedSuite !== 'all' && selectedSuite !== '__standalone__'
    ? (groupedItems.find(g => g.suite?.slug === selectedSuite) ?? null)
    : null
  const suiteMenuOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [{ value: 'all', label: '全部' }]
    for (const s of suiteOptions) opts.push({ value: s.slug, label: `${s.name} (${s.count})` })
    if (hasStandalone) opts.push({ value: '__standalone__', label: '非套件' })
    return opts
  }, [suiteOptions, hasStandalone])
  const currentSuiteLabel = selectedSuite === 'all' ? '全部'
    : selectedSuite === '__standalone__' ? '非套件'
    : (suiteOptions.find(s => s.slug === selectedSuite)?.name || '全部')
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
  const suiteStages: { key: string; num: string; name: string; skills: EditorItem[] }[] = []
  if (selectedSuiteGroup) {
    const map = new Map<string, { num: string; name: string; skills: EditorItem[] }>()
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
  useEffect(() => { setSelectedSuite('all'); setSelectedId(null) }, [activePanel])

  return (
    <>
      <div className="session-resource-editor flex min-h-0 flex-1 flex-col gap-3">
        {modalStyle && (
          <>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1 rounded-lg p-0.5" style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)' }}>
              <button
                type="button"
                onClick={() => setActivePanelAndPersist('skill')}
                className="h-7 rounded-md px-3 text-[length:var(--fs-md)] transition-colors"
                style={skillActive ? { background: 'rgba(59,130,246,0.18)', color: '#60a5fa' } : { color: 'var(--text-muted)' }}
                data-testid="session-context-tab-skill"
                title={`当前会话已启用 ${enabledSkills}/${skillTotal}；创建后新增的技能不会自动注入`}
              >
                Skill <span className="tabular-nums">{enabledSkills}/{skillTotal}</span>
              </button>
              <button
                type="button"
                onClick={() => setActivePanelAndPersist('memory')}
                className="h-7 rounded-md px-3 text-[length:var(--fs-md)] transition-colors"
                style={memActive ? { background: 'rgba(34,211,238,0.16)', color: '#22d3ee' } : { color: 'var(--text-muted)' }}
                data-testid="session-context-tab-memory"
                title={`当前会话已启用 ${enabledMemories}/${memoryTotal}`}
              >
                Memory <span className="tabular-nums">{enabledMemories}/{memoryTotal}</span>
              </button>
            </div>
            <div className="ml-auto flex items-center gap-1">
              <button
                type="button"
                onClick={() => setContextGraphOpen(true)}
                className="h-7 rounded-lg border px-2 text-[length:var(--fs-sm)] text-violet-400 transition-colors hover:bg-violet-500/10"
                style={{ borderColor: 'rgba(168,85,247,.3)' }}
                data-testid="session-context-graph-entry"
                title="查看当前会话技能的关系: 目录归属 / 套件成员 / 市场来源"
              >
                技能图谱
              </button>
              <button
                type="button"
                onClick={() => setContextMarketOpen(true)}
                className="h-7 rounded-lg border px-2 text-[length:var(--fs-sm)] text-emerald-400 transition-colors hover:bg-emerald-500/10"
                style={{ borderColor: 'rgba(16,185,129,.3)' }}
                data-testid="session-context-market-entry"
              >
                技能市场
              </button>
            </div>
          </div>
          {/* 模式条: 与欢迎页的"创建会话前选择"区分开 —— 这里改的是当前会话上下文 */}
          <div
            className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[length:var(--fs-xs)]"
            style={{ background: 'color-mix(in srgb, var(--text-success) 8%, transparent)', color: 'var(--text-secondary)' }}
            data-testid="session-context-mode-bar"
          >
            <CheckCircle2 className="h-3 w-3 flex-shrink-0" style={{ color: 'var(--text-success)' }} />
            <span>当前会话 · 操作即时注入</span>
          </div>
          {((skillActive && skills.length > enabledSkills) || (memActive && memories.length > enabledMemories)) && (
            <p className="text-[length:var(--fs-sm)] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
              当前会话已注入 {skillActive ? `${enabledSkills}/${skills.length}` : `${enabledMemories}/${memories.length}`}；
              其余 {skillActive ? skills.length - enabledSkills : memories.length - enabledMemories} 个为会话创建后新增，未自动注入，点「追加」加入。
            </p>
          )}
          </>
        )}
        {/* 常规布局内联侧栏 (critique P1): 补齐与弹窗一致的计数/图谱/市场/说明,
            不再是一个只有图标 tab 的阉割版. */}
        {!modalStyle && resourceKind && (
          <>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1" data-testid="session-context-summary">
              <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>
                Skill <span className="font-medium tabular-nums" style={{ color: 'var(--text-secondary)' }}>{enabledSkills}/{skillTotal}</span>
              </span>
              <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>
                Memory <span className="font-medium tabular-nums" style={{ color: 'var(--text-secondary)' }}>{enabledMemories}/{memoryTotal}</span>
              </span>
              <div className="ml-auto flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setContextGraphOpen(true)}
                  className="h-7 rounded-md border px-2 text-[length:var(--fs-xs)] text-violet-400 transition-colors hover:bg-violet-500/10"
                  style={{ borderColor: 'rgba(168,85,247,.3)' }}
                  title="查看技能关系图谱: 目录归属 / 套件成员 / 市场来源"
                >
                  技能图谱
                </button>
                <button
                  type="button"
                  onClick={() => setContextMarketOpen(true)}
                  className="h-7 rounded-md border px-2 text-[length:var(--fs-xs)] text-emerald-400 transition-colors hover:bg-emerald-500/10"
                  style={{ borderColor: 'rgba(16,185,129,.3)' }}
                  title="打开技能市场, 导入或更新技能"
                >
                  市场
                </button>
              </div>
            </div>
            {((skillActive && skills.length > enabledSkills) || (memActive && memories.length > enabledMemories)) && (
              <p className="px-1 text-[length:var(--fs-sm)] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                当前会话已注入 {skillActive ? `${enabledSkills}/${skills.length}` : `${enabledMemories}/${memories.length}`}；
                其余 {skillActive ? skills.length - enabledSkills : memories.length - enabledMemories} 个为会话创建后新增，未自动注入，点「追加」加入。
              </p>
            )}
          </>
        )}
        {/* 所有会话操作共用一个流式按钮带。隐藏按钮或侧栏变窄时，浏览器按真实可用空间自动回填与换行。 */}
        {/* 按钮间隔 0.3rem = 4.8px (原 gap-1.5 的 6px 减 20%); 改这里必须同步改 index.css 里
            .session-resource-tabs--balanced > button 的列宽算式, 否则列宽与真实间距不匹配. */}
        {!modalStyle && (
        <div
          ref={controlsRef}
          className="advanced-session-actions mobius-chat-input-actions session-resource-tabs session-resource-tabs--balanced flex flex-wrap content-start justify-center gap-[0.3rem]"
          style={{ '--session-control-columns': controlColumns } as CSSProperties}
          data-testid="advanced-session-actions"
          aria-label="高级会话按钮组"
        >
          {leadingControls}
          {!modalStyle && (
            <ResourceTabButton
              buttonId="skill"
              label="Skill"
              icon={<Puzzle className="h-3.5 w-3.5 text-blue-400" strokeWidth={1.9} />}
              active={skillActive}
              activeClass="border-blue-400/60 bg-blue-500/15 text-blue-200 shadow-sm"
              idleClass="border-transparent"
              onClick={() => setActivePanelAndPersist(activePanel === 'skill' ? null : 'skill')}
              badge={<span className="tabular-nums">{enabledSkills}/{skillTotal}</span>}
            />
          )}
          {!modalStyle && (
            <ResourceTabButton
              buttonId="memory"
              label="Memory"
              icon={<Brain className="h-3.5 w-3.5 text-cyan-400" strokeWidth={1.9} />}
              active={memActive}
              activeClass="border-cyan-400/60 bg-cyan-500/15 text-cyan-100 shadow-sm"
              idleClass="border-transparent"
              onClick={() => setActivePanelAndPersist(activePanel === 'memory' ? null : 'memory')}
              dataTour="session-memory-toggle"
              badge={<span className="tabular-nums">{enabledMemories}/{memoryTotal}</span>}
            />
          )}
          <ResourceTabButton
            buttonId="git"
            label="Git"
            icon={<GitFork className="h-3.5 w-3.5 text-amber-400" strokeWidth={1.9} />}
            active={gitActive}
            activeClass="border-amber-400/60 bg-amber-500/15 text-amber-100 shadow-sm"
            idleClass="border-transparent"
            onClick={() => setActivePanelAndPersist(activePanel === 'git' ? null : 'git')}
            dataTour="session-git-toggle"
            badge={gitSources.length > 0 ? <span className="text-[length:var(--fs-xs)] text-amber-300">{gitSources.length}</span> : undefined}
          />
          <ResourceTabButton
            buttonId="ports"
            label="端口"
            icon={<MonitorPlay className="h-3.5 w-3.5 text-emerald-400" strokeWidth={1.9} />}
            active={portsActive}
            activeClass="border-emerald-400/60 bg-emerald-500/15 text-emerald-100 shadow-sm"
            idleClass="border-transparent"
            onClick={() => setActivePanelAndPersist(activePanel === 'ports' ? null : 'ports')}
            dataTour="session-ports-toggle"
          />
          <ResourceTabButton
            buttonId="time"
            label="定时任务与耗时"
            icon={<Clock3 className="h-3.5 w-3.5 text-sky-400" strokeWidth={1.9} />}
            active={timeActive}
            activeClass="border-sky-400/60 bg-sky-500/15 text-sky-100 shadow-sm"
            idleClass="border-transparent"
            onClick={() => setActivePanelAndPersist(activePanel === 'time' ? null : 'time')}
            dataTour="session-time-toggle"
          />
          <ResourceTabButton
            buttonId="search"
            label="会话内搜索"
            icon={<Search className="h-3.5 w-3.5 text-red-400" strokeWidth={1.9} />}
            active={searchActive}
            activeClass="border-red-400/60 bg-red-500/15 text-red-100 shadow-sm"
            idleClass="border-transparent"
            onClick={() => setActivePanelAndPersist(activePanel === 'search' ? null : 'search')}
            dataTour="session-search-toggle"
          />
          <ResourceTabButton
            label="显示设置"
            icon={<Settings2 className="h-3.5 w-3.5 text-blue-400" strokeWidth={1.9} />}
            active={displaySettingsActive}
            activeClass="border-blue-400/60 bg-blue-500/15 text-blue-100 shadow-sm"
            idleClass="border-transparent"
            onClick={() => setActivePanelAndPersist(activePanel === 'display-settings' ? null : 'display-settings')}
          />
        </div>
        )}

        {/* 内联菜单: 直接占据 tab 下方剩余空间, 无独立背景/边框/圆角, 无缝融入侧栏 */}
        {activePanel && (
          <div className="flex min-h-0 flex-1 flex-col">
            {resourceKind && (
              <>
              <div className="mb-2 flex items-center gap-2">
              <div className="flex h-9 flex-1 items-center gap-1.5 rounded-lg border px-2.5" style={{ borderColor: 'var(--input-border)', background: 'var(--input-bg)' }}>
                <Search className="h-3.5 w-3.5 flex-shrink-0" style={{ color: 'var(--text-muted)' }} />
                <input
                  value={contextQuery}
                  onChange={event => setContextQuery(event.target.value)}
                  placeholder={`搜索 ${resourceKind === 'skill' ? 'Skill' : 'Memory'} 名称或描述…`}
                  className="min-w-0 flex-1 bg-transparent text-[length:var(--fs-sm)] focus:outline-none"
                  style={{ color: 'var(--text-primary)' }}
                  data-testid="session-context-search"
                />
                {contextQuery && (
                  <button type="button" onClick={() => setContextQuery('')} className="flex-shrink-0 text-[length:var(--fs-xs)] hover:underline" style={{ color: 'var(--text-secondary)' }}>清除</button>
                )}
              </div>
              <button type="button" onClick={() => { void reload() }} disabled={loading} className="h-9 flex-shrink-0 rounded-lg border px-2.5 text-[length:var(--fs-sm)] transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-50" style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}>
                刷新
              </button>
              </div>
              {/* 筛选行: scope + 只看已注入 —— 20+ 条时快速复核"当前会话已注入什么" */}
              <div className="mb-2 flex flex-wrap items-center gap-1" data-testid="session-context-filters">
                {resourceKind === 'skill' && contextScopeOptions.map(key => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setContextScopeFilter(key)}
                    aria-pressed={contextScopeFilter === key}
                    className="h-8 rounded-full px-2.5 text-[length:var(--fs-xs)] transition-colors"
                    style={contextScopeFilter === key
                      ? { background: 'color-mix(in srgb, var(--accent-primary) 16%, transparent)', color: 'var(--accent-primary)' }
                      : { color: 'var(--text-muted)' }}
                  >
                    {key === 'all' ? '全部' : SCOPE_STYLE[key as 'user' | 'project' | 'builtin']?.label || key}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setOnlyInjected(v => !v)}
                  aria-pressed={onlyInjected}
                  className="h-8 rounded-full px-2.5 text-[length:var(--fs-xs)] transition-colors"
                  style={onlyInjected
                    ? { background: 'color-mix(in srgb, var(--text-success) 16%, transparent)', color: 'var(--text-success)' }
                    : { color: 'var(--text-muted)' }}
                >
                  只看已注入
                </button>
              </div>
              </>
            )}
            {/* 操作反馈: 成功=绿色 status, 失败=红色 alert. 两者都不替换列表. */}
            {resourceKind && (actionError || notice) && (
              <div
                role={actionError ? 'alert' : 'status'}
                aria-live={actionError ? 'assertive' : 'polite'}
                className="mb-2 rounded-lg border px-2.5 py-1.5 text-[length:var(--fs-xs)]"
                style={actionError
                  ? { borderColor: 'rgba(239,68,68,.35)', background: 'rgba(239,68,68,.08)', color: '#fca5a5' }
                  : { borderColor: 'rgba(34,197,94,.3)', background: 'rgba(34,197,94,.08)', color: '#86efac' }}
                data-testid="session-inject-feedback"
              >
                {actionError || notice}
              </div>
            )}
            {/* "快速添加"入口作为列表的第一项, 与列表项同处一个滚动容器、共用 space-y-1 间距,
                风格统一(虚线 border 区分其为操作入口, 其余为数据项). 添加成功后 reload() 立即
                把新条目刷进下方列表, 用户可点"追加/强调"注入当前会话 (对后续对话生效). */}
            <div className="min-h-0 flex-1">
              {modalStyle && resourceKind ? (
                <div className="flex h-full min-h-0">
                  <div className="flex h-full w-[320px] flex-shrink-0 flex-col border-r" style={{ borderColor: 'var(--border-color)', background: 'var(--bg-secondary)' }}>
                    <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-3">
                      {listKind === 'skill' && suiteOptions.length > 0 && (
                        <div className="relative mb-2">
                          <button type="button" onClick={() => setSuiteMenuOpen(v => !v)} aria-haspopup="listbox" aria-expanded={suiteMenuOpen}
                            className="flex h-8 w-full items-center justify-between gap-1 rounded-lg border px-2 text-[length:var(--fs-sm)]"
                            style={{ borderColor: 'var(--input-border)', color: 'var(--text-primary)', background: 'var(--input-bg)' }}>
                            <span className="truncate">套件: {currentSuiteLabel}</span>
                            <ChevronDown className="h-3.5 w-3.5 flex-shrink-0" style={{ color: 'var(--text-muted)' }} />
                          </button>
                          {suiteMenuOpen && (
                            <>
                              <div className="fixed inset-0 z-[5]" onClick={() => setSuiteMenuOpen(false)} />
                              <div role="listbox" className="absolute left-0 right-0 top-full z-[6] mt-1 max-h-56 overflow-y-auto rounded-lg border p-1 shadow-xl" style={{ background: 'var(--modal-bg)', borderColor: 'var(--border-color)' }}>
                                {suiteMenuOptions.map(opt => (
                                  <button key={opt.value} type="button" role="option" aria-selected={selectedSuite === opt.value}
                                    onClick={() => { setSelectedSuite(opt.value); setSuiteMenuOpen(false); setSelectedId(null) }}
                                    className="flex w-full items-center justify-between gap-1 rounded-md px-2 py-1.5 text-left text-[length:var(--fs-sm)] transition-colors hover:bg-[var(--bg-card-hover)]"
                                    style={{ color: selectedSuite === opt.value ? 'var(--accent-primary)' : 'var(--text-primary)' }}>
                                    <span className="truncate">{opt.label}</span>
                                    {selectedSuite === opt.value && <CheckCircle2 className="h-3.5 w-3.5 flex-shrink-0" style={{ color: 'var(--accent-primary)' }} />}
                                  </button>
                                ))}
                              </div>
                            </>
                          )}
                        </div>
                      )}
                      {selectedSuiteGroup && (() => {
                        const suiteKey = `suite:${selectedSuiteGroup.suite.slug}`
                        const sState = emphasizeState[suiteKey] || 'idle'
                        const allEnabled = selectedSuiteGroup.skills.every(it => it.enabled !== false)
                        const sLabel = sState === 'sending' ? '发送中…' : sState === 'done' ? '✓' : (allEnabled ? '强调套件' : '追加套件')
                        return (
                          <button type="button" disabled={!sessionId || sState !== 'idle'}
                            onClick={() => handleEmphasizeSuite(selectedSuiteGroup.suite.slug, selectedSuiteGroup.skills.map(it => it.id))}
                            className="mb-2 flex h-7 w-full items-center justify-center gap-1 rounded-lg border text-[length:var(--fs-xs)] transition-colors disabled:opacity-50"
                            style={{ borderColor: 'var(--border-color-strong)', color: sState === 'done' ? 'var(--text-success)' : 'var(--text-primary)', background: 'var(--bg-card-hover)' }}>
                            <Package className="h-3 w-3" style={{ color: 'var(--accent-suite)' }} /> {sLabel} ({selectedSuiteGroup.skills.length})
                          </button>
                        )
                      })()}
                      {displayedItems.map(it => renderItem(it, listKind, false))}
                    </div>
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
                                <button type="button" onClick={() => setSelectedId(it.id)} className="w-full rounded-md px-2 py-1.5 text-left transition-colors hover:bg-[var(--bg-card-hover)]">
                                  <div className="flex items-center gap-1.5">
                                    <span className="truncate text-[length:var(--fs-sm)] font-medium" style={{ color: 'var(--text-primary)' }}>{it.name}</span>
                                    <span className="shrink-0 rounded px-1 py-px text-[length:var(--fs-2xs)]" style={{ color: it.enabled !== false ? 'var(--text-success)' : 'var(--text-muted)', background: 'var(--bg-card-hover)' }}>{it.enabled !== false ? '已注入' : '未注入'}</span>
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
                            <pre className="mt-1.5 whitespace-pre-wrap break-words rounded-lg p-3 text-[length:var(--fs-sm)] leading-relaxed" style={{ color: 'var(--text-primary)', background: 'var(--bg-secondary)', border: '1px solid var(--border-color)' }}>{suiteBody}</pre>
                          </div>
                        )}
                      </div>
                    ) : selectedItem ? (
                      <div>
                        {selectedItem?.market?.suite?.slug && (
                          <button type="button" onClick={() => { setSelectedSuite(selectedItem.market?.suite?.slug || 'all'); setSelectedId(null) }} className="mb-3 inline-flex items-center gap-1 text-[length:var(--fs-sm)] transition-colors hover:underline" style={{ color: 'var(--accent-suite)' }}>
                            ← 返回套件介绍
                          </button>
                        )}
                        <div className="flex items-start gap-2">
                          <BrainCircuit className="mt-0.5 h-4 w-4 flex-shrink-0" strokeWidth={1.8} style={{ color: 'var(--accent-primary)' }} />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <h4 className="text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>{selectedItem.name}</h4>
                              {(() => { const mb = listKind === 'skill' ? skillMarketBadge(selectedItem.market) : null; return mb && mb.tone !== 'muted' ? <span className="rounded px-1.5 py-0.5 text-[length:var(--fs-xs)]" style={MARKET_TONE_STYLE[mb.tone]}>{mb.label}</span> : null })()}
                            </div>
                            <div className="mt-0.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                              {SCOPE_STYLE[selectedItem.scope]?.label || selectedItem.scope}
                              {sessionId && <span> · {selectedItem.enabled !== false ? '已注入' : '未注入'}</span>}
                            </div>
                          </div>
                        </div>
                        <div className="mt-4">
                          <div className="text-[length:var(--fs-xs)] font-medium tracking-wide" style={{ color: 'var(--text-muted)' }}>作用</div>
                          <p className="mt-1 whitespace-pre-wrap text-[length:var(--fs-sm)] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>{selectedItem.description || '未填写描述'}</p>
                        </div>
                        <div className="mt-5 flex items-center gap-2">
                          <button type="button" onClick={() => openPreview(listKind, selectedItem)} className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[length:var(--fs-sm)] transition-colors hover:bg-[var(--bg-card-hover)]" style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}>
                            <Eye className="h-3.5 w-3.5" strokeWidth={1.8} /> 查看全文
                          </button>
                          {(() => {
                            const stateKey = `${listKind}:${selectedItem.id}`
                            const st = emphasizeState[stateKey] || 'idle'
                            const lbl = st === 'sending' ? '发送中…' : st === 'done' ? '✓' : (selectedItem.enabled !== false ? '强调' : '追加')
                            return (
                              <button type="button" disabled={!sessionId || st !== 'idle'} onClick={() => handleEmphasize(listKind, selectedItem.id, selectedItem.name)}
                                className="inline-flex h-8 items-center rounded-lg border px-2.5 text-[length:var(--fs-sm)] font-medium transition-colors disabled:opacity-50"
                                style={{ color: st === 'done' ? 'var(--text-success)' : 'var(--text-primary)', borderColor: st === 'done' ? 'color-mix(in srgb, var(--text-success) 25%, transparent)' : 'var(--border-color-strong)', background: st === 'done' ? 'color-mix(in srgb, var(--text-success) 8%, transparent)' : 'var(--bg-card-hover)' }}>
                                {lbl}
                              </button>
                            )
                          })()}
                        </div>
                      </div>
                    ) : (
                      <div className="flex h-full items-center justify-center text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>从左侧列表选择一个条目查看详情</div>
                    )}
                  </div>
                </div>
              ) : (
                <div className="h-full space-y-1 overflow-y-auto p-2">
                  {resourceKind && !modalStyle && <AddSkillMemoryBar kind={resourceKind} projectId={projectId} onAdded={reload} />}
              {memActive && onOpenKnowledge && (
                <button
                  type="button"
                  aria-label="查看当前项目知识/任务知识"
                  onClick={onOpenKnowledge}
                  className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed px-2 py-1.5 text-[length:var(--fs-sm)] transition-colors hover:bg-cyan-500/10"
                  style={{ borderColor: 'var(--border-color-strong)', color: '#22d3ee' }}
                >
                  <BookOpen className="h-3.5 w-3.5" strokeWidth={1.9} />
                  查看当前项目知识/任务知识
                </button>
              )}
              {skillActive ? renderList(visibleSkills, '暂无 Skill', 'skill')
                : memActive ? renderList(visibleMemories, '暂无 Memory', 'memory')
                  : portsActive ? (
                    <DevPortsBar
                      projectId={projectId}
                      subPath={vscodeSubPath}
                      onRequestRunProject={onRequestRunProject}
                      variant="panel"
                    />
                  )
                    : timeActive ? (
                      <Suspense fallback={<div className="py-6 text-center text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>正在加载耗时面板...</div>}>
                        <TimeConsumePanel sessionId={sessionId} />
                      </Suspense>
                    )
                    : searchActive ? <SessionSearchPanel sessionId={sessionId} onSelectHits={onSessionSearchHits} />
                    : displaySettingsActive ? <ButtonVisibilitySwitchList options={visibilityOptions} />
                    : (
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-2 px-1 py-0.5">
                        <span className="min-w-0 flex-1 truncate text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>
                          {gitScanMeta.scannedAt ? `${gitScanMeta.cached ? '缓存' : '刚刚扫描'} · ${new Date(gitScanMeta.scannedAt).toLocaleTimeString()}` : '按需扫描中枢、本机与远端'}
                        </span>
                        <button
                          type="button"
                          onClick={() => setGitRefreshKey(key => key + 1)}
                          disabled={gitLoading}
                          className="inline-flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md border transition-colors hover:bg-[var(--bg-card-hover)] disabled:cursor-wait disabled:opacity-50"
                          style={{ color: 'var(--text-secondary)', borderColor: 'var(--border-color)' }}
                          title="刷新 Git 仓库状态"
                          aria-label="刷新 Git 仓库状态"
                        >
                          <RefreshCw className={`h-3.5 w-3.5 ${gitLoading ? 'animate-spin' : ''}`} strokeWidth={1.9} />
                        </button>
                      </div>
                      {gitLoading && (
                        <div className="flex items-center justify-center gap-2 py-5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" /> 扫描 Git 仓库...
                        </div>
                      )}
                      {!gitLoading && gitError && <div className="py-4 text-center text-[length:var(--fs-sm)] text-red-400">{gitError}</div>}
                      {!gitLoading && !gitError && gitSources.length === 0 && (
                        <div className="rounded-lg border border-dashed px-3 py-5 text-center text-[length:var(--fs-sm)]" style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}>
                          当前中枢、本机和已登记远程计算机都没有检测到 Git 仓库
                        </div>
                      )}
                      {!gitLoading && gitSources.map(source => {
                        const dirtyFresh = !!source.dirty
                          && typeof source.cache_expires_at === 'number'
                          && source.cache_expires_at - Date.now() < 10 * 60 * 1000
                        return (
                        <div key={source.id} className="rounded-lg border px-2.5 py-2" style={{ borderColor: source.available ? 'var(--border-color)' : 'rgba(148,163,184,0.28)', background: source.available ? 'rgba(245,158,11,0.04)' : 'rgba(148,163,184,0.04)' }}>
                          <div className="flex min-w-0 items-center gap-2">
                            <GitBranch className={`h-3.5 w-3.5 flex-shrink-0 ${source.available ? 'text-amber-400' : 'text-slate-400'}`} strokeWidth={1.9} />
                            <span className="min-w-0 flex-1 truncate text-[length:var(--fs-sm)] font-medium" style={{ color: 'var(--text-primary)' }}>{source.kind === 'remote' ? formatName(source.label) : source.label}</span>
                            {source.available && source.branch && <span className="flex-shrink-0 rounded border border-amber-400/25 bg-amber-400/10 px-1.5 py-0.5 font-mono text-[length:var(--fs-xs)] text-amber-300">{source.branch}</span>}
                            {!source.available && <span className="flex-shrink-0 rounded border border-slate-400/25 bg-slate-400/10 px-1.5 py-0.5 text-[length:var(--fs-xs)] text-slate-300">无 Git 仓库</span>}
                            {source.available && !source.branch && source.head && <span className="flex-shrink-0 rounded border border-amber-400/25 bg-amber-400/10 px-1.5 py-0.5 font-mono text-[length:var(--fs-xs)] text-amber-300">游离 HEAD {source.head}</span>}
                          </div>
                          <div className="mt-1 truncate font-mono text-[length:var(--fs-xs)]" title={source.path} style={{ color: 'var(--text-muted)' }}>{source.bridge && source.path === '.' ? '客户端默认工作目录' : (source.path || '路径未知')}</div>
                          <div className="mt-1 flex items-center gap-2 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
                            <span>{source.kind === 'hub' ? '中枢仓库' : source.kind === 'local' ? 'Electron 本地仓库' : `远程仓库${source.bridge ? ' · 会话绑定设备' : source.hostname ? ` · ${source.hostname}` : ''}`}</span>
                            {dirtyFresh && <span className="text-amber-300">· {source.dirty_count || 0} 项未提交</span>}
                            {source.status && <span>· {source.status}</span>}
                            {!source.available && source.reason && <span className="truncate text-slate-400" title={source.reason}>· {source.reason}</span>}
                            {source.available && !source.branch && !source.head && source.reason && <span className="truncate text-amber-300" title={source.reason}>· {source.reason}</span>}
                          </div>
                        </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {previewItem && (
        <div className="mobius-sheet-overlay fixed inset-0 z-[110] flex items-center justify-center px-4" role="dialog" aria-modal="true">
          <button
            type="button"
            className="absolute inset-0 bg-black/60 backdrop-blur-sm"
            aria-label="关闭正文浏览"
            onClick={closePreview}
          />
          <div
            className="mobius-sheet-panel relative flex w-full max-w-[860px] flex-col overflow-hidden rounded-2xl shadow-2xl"
            style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)', maxHeight: 'min(760px, calc(100vh - 48px))' }}
            onClick={e => e.stopPropagation()}
          >
            <header className="flex items-start justify-between gap-3 border-b px-5 py-4" style={{ borderColor: 'var(--border-color)' }}>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  {previewItem.kind === 'skill'
                    ? <Puzzle className="h-4 w-4 flex-shrink-0 text-blue-400" strokeWidth={1.9} />
                    : <BookOpen className="h-4 w-4 flex-shrink-0 text-cyan-400" strokeWidth={1.9} />}
                  <h3 className="min-w-0 text-[length:var(--fs-2xl)] font-semibold leading-6 break-words" style={{ color: 'var(--text-primary)' }}>
                    {previewItem.item.name}
                  </h3>
                  <ScopeBadge scope={previewItem.item.scope} />
                  <span
                    className="shrink-0 rounded border px-1.5 py-0.5 text-[length:var(--fs-xs)]"
                    style={{ color: 'var(--text-muted)', borderColor: 'var(--border-color)', background: 'rgba(255,255,255,0.04)' }}
                  >
                    {previewLoading ? '读取中' : (previewBody || previewItem.item.body || '').length > 0 ? `${(previewBody || previewItem.item.body || '').length} 字` : '0 字'}
                  </span>
                </div>
                {previewItem.item.description && (
                  <p className="mt-1 text-[length:var(--fs-md)] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    {previewItem.item.description}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={closePreview}
                className="inline-flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg border transition-colors hover:bg-[var(--bg-card-hover)]"
                style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}
                aria-label="关闭正文浏览"
                title="关闭"
              >
                <X className="h-4 w-4" />
              </button>
            </header>

            <div className="min-h-0 flex-1 overflow-auto p-5">
              <pre
                className="m-0 min-h-[360px] whitespace-pre-wrap break-words rounded-xl border p-4 text-[length:var(--fs-md)] leading-relaxed"
                style={{
                  background: 'var(--bg-primary)',
                  borderColor: 'var(--border-color)',
                  color: 'var(--text-primary)',
                  fontFamily: 'ui-monospace,SFMono-Regular,"Noto Sans SC",monospace',
                }}
              >
                {previewLoading ? '正在读取正文...' : (previewBody || previewItem.item.body || '这个条目没有可浏览的正文。')}
              </pre>
            </div>
          </div>
        </div>
      )}
      {contextGraphOpen && (
        <Suspense fallback={null}>
          <SkillGraphPanel
            onClose={() => setContextGraphOpen(false)}
            focusSkillIds={skills.map(item => item.id).filter(id => id && !id.startsWith('issue-knowledge'))}
            sessionId={sessionId}
          />
        </Suspense>
      )}
      {contextMarketOpen && (
        <Suspense fallback={null}>
          <SkillMarketModal onClose={() => { setContextMarketOpen(false); void reload() }} />
        </Suspense>
      )}
    </>
  )
}

export function SessionSkillMemoryModal({
  sessionId,
  projectId,
  initialPanel,
  onClose,
}: {
  sessionId?: string
  projectId?: string
  initialPanel: 'skill' | 'memory' | 'git'
  onClose: () => void
}) {
  const isGit = initialPanel === 'git'
  const title = isGit ? '项目 Git' : '记忆和技能'
  const subtitle = isGit ? '查看当前项目的 Git 仓库状态' : '管理当前会话使用的 Skill 与 Memory 上下文'
  // 传自己的遮罩根节点: closeMobileSheet 默认取全局首个 .mobius-sheet-panel,
  // 同页有别的弹层时退出动画会挂错元素 → 自己这层不淡出, 遮罩残留挡住页面.
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const close = () => closeMobileSheet(onClose, overlayRef.current)

  // 模态无障碍: Esc 关闭、Tab 焦点困在面板内、打开时聚焦搜索、关闭后归还触发器焦点.
  // (与欢迎页 SkillMemoryPicker 同一套行为, 两处弹窗不再一个能 Esc 一个不能.)
  useEffect(() => {
    const panel = panelRef.current
    const previouslyFocused = document.activeElement as HTMLElement | null
    const focusables = () => Array.from(panel?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    ) || []).filter(el => el.offsetParent !== null)
    const focusTimer = window.setTimeout(() => {
      const input = panel?.querySelector<HTMLInputElement>('input')
      ;(input || focusables()[0])?.focus()
    }, 0)
    // 技能市场/图谱等子弹层会再叠一层 .mobius-sheet-overlay:
    // 只有最上层的弹窗响应 Esc/Tab, 避免一次按键把两层一起关掉.
    const isTopmost = () => {
      const overlays = Array.from(document.querySelectorAll<HTMLElement>('.mobius-sheet-overlay'))
      return overlays.length > 0 && overlays[overlays.length - 1] === overlayRef.current
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopmost()) return
      if (event.key === 'Escape') { event.preventDefault(); close(); return }
      if (event.key !== 'Tab') return
      const list = focusables()
      if (list.length === 0) return
      const first = list[0]
      const last = list[list.length - 1]
      const active = document.activeElement as HTMLElement | null
      if (event.shiftKey) {
        if (active === first || !panel?.contains(active)) { event.preventDefault(); last.focus() }
      } else if (active === last || !panel?.contains(active)) {
        event.preventDefault(); first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      window.clearTimeout(focusTimer)
      document.removeEventListener('keydown', onKeyDown)
      if (previouslyFocused && previouslyFocused.isConnected && typeof previouslyFocused.focus === 'function') {
        previouslyFocused.focus()
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div ref={overlayRef} className="mobius-sheet-overlay easy-modal-overlay-in fixed inset-0 z-[100] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label={title}>
      <button
        type="button"
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
        aria-label="关闭记忆和技能弹窗"
        onClick={close}
      />
      <div
        ref={panelRef}
        className="mobius-sheet-panel easy-modal-panel-in relative flex h-[min(720px,calc(100vh-32px))] w-[min(920px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl shadow-2xl"
        style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)' }}
        onClick={event => event.stopPropagation()}
      >
        <header className="flex items-start justify-between gap-3 border-b px-5 py-3" style={{ borderColor: 'var(--border-color)' }}>
          <div className="flex min-w-0 items-start gap-2">
            {isGit
              ? <GitBranch className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-400" strokeWidth={1.9} />
              : <BrainCircuit className="mt-0.5 h-4 w-4 flex-shrink-0 text-violet-400" strokeWidth={1.9} />}
            <div className="min-w-0">
              <h3 className="truncate text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>{title}</h3>
              <p className="mt-0.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{subtitle}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={close}
            className="inline-flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg border transition-colors hover:bg-[var(--bg-card-hover)]"
            style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}
            aria-label="关闭记忆和技能弹窗"
            title="关闭"
          >
            <X className="h-4 w-4" />
          </button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col p-4">
          <SessionSkillMemoryEditor
            key={initialPanel}
            sessionId={sessionId}
            projectId={projectId}
            initialPanel={initialPanel}
            modalStyle={!isGit}
          />
        </div>
        <footer className="flex items-center justify-between gap-3 border-t px-5 py-3" style={{ borderColor: 'var(--border-color)' }}>
          {/* 执行页的注入是即时生效的, 与欢迎页的暂存选择语义不同 —— 明确写出来.
              摘要拆成技能/记忆两项, 让"当前会话带了什么"一眼可见. */}
          <span className="text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
            {isGit ? '' : '注入即时生效，无需保存'}
          </span>
          <button type="button" onClick={close} className="h-11 rounded-lg px-4 text-[length:var(--fs-md)] font-medium btn-primary sm:h-8 sm:text-[length:var(--fs-sm)]">
            完成
          </button>
        </footer>
      </div>
    </div>
  )
}

export function SessionWelcomeCards({ projectId }: { projectId?: string }) {
  const [memories, setMemories] = useState<Item[]>([])
  const [skills, setSkills] = useState<Item[]>([])
  const [memLoading, setMemLoading] = useState(true)
  const [skillLoading, setSkillLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setMemLoading(true)
    const memReqs: Promise<Item[]>[] = [
      api('/api/memories').then((arr: any[]) =>
        (Array.isArray(arr) ? arr : []).map((x) => ({ ...x, scope: 'user' as const })),
      ).catch(() => []),
    ]
    if (projectId) {
      memReqs.push(
        api(`/api/projects/${projectId}/memories`).then((arr: any[]) =>
          (Array.isArray(arr) ? arr : []).map((x) => ({ ...x, scope: 'project' as const })),
        ).catch(() => []),
      )
    }
    Promise.all(memReqs).then((lists) => {
      if (cancelled) return
      const merged = lists.flat()
      merged.sort((a, b) => {
        if (a.scope !== b.scope) return a.scope === 'project' ? -1 : 1
        return (a.name || '').localeCompare(b.name || '')
      })
      setMemories(merged)
      setMemLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [projectId])

  useEffect(() => {
    let cancelled = false
    setSkillLoading(true)
    const skillReqs: Promise<Item[]>[] = [
      api('/api/skills').then((arr: any[]) =>
        (Array.isArray(arr) ? arr : []).map((x) => ({ ...x, scope: 'user' as const })),
      ).catch(() => []),
    ]
    if (projectId) {
      skillReqs.push(
        api(`/api/projects/${projectId}/skills`).then((arr: any[]) =>
          (Array.isArray(arr) ? arr : []).map((x) => ({ ...x, scope: 'project' as const })),
        ).catch(() => []),
      )
    }
    Promise.all(skillReqs).then((lists) => {
      if (cancelled) return
      const merged = lists.flat()
      merged.sort((a, b) => {
        if (a.scope !== b.scope) return a.scope === 'project' ? -1 : 1
        return (a.name || '').localeCompare(b.name || '')
      })
      setSkills(merged)
      setSkillLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [projectId])

  return (
    <div className="msg-enter">
      <div className="mb-4 text-center">
        <div className="text-[length:var(--fs-lg)] font-medium mb-1" style={{ color: 'var(--text-primary)' }}>
          Session 尚未开始
        </div>
        <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
          发送第一条消息后, 以下 Memory 与 Skill 将随上下文一起注入到 prompt
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <CardList
          title="可用 Memory"
          hint="记忆片段 — 持久化的上下文与个人笔记"
          loading={memLoading}
          items={memories}
          emptyText="暂无 Memory"
          icon={
            <svg className="w-4 h-4 flex-shrink-0" style={{ color: 'var(--text-muted)' }} fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
            </svg>
          }
        />
        <CardList
          title="可用 Skill"
          hint="技能包 — 注入 SKILL.md 供智能体调用"
          loading={skillLoading}
          items={skills}
          emptyText="暂无 Skill"
          icon={
            <svg className="w-4 h-4 flex-shrink-0" style={{ color: 'var(--text-muted)' }} fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M13 10V3L4 14h7v7l9-11h-7z" />
            </svg>
          }
        />
      </div>
    </div>
  )
}
