import { closeMobileSheet } from '../services/mobile-sheet'
import { boundAimuxDeviceId } from '../components/aimux-link-indicator'
import { lazy, Suspense, useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { CircleDot, ChevronDown, ChevronRight, FlaskConical, MessageSquarePlus, PanelTopClose, PanelTopOpen, Plus } from 'lucide-react'
import { useStore, api } from '../store'
import { TopNav, timeAgo } from '../components/shell'
import { ResizablePanel, useIsMobile } from '../components/resizable-panel'
import { usePagination, PaginationControls } from '../components/pagination'
import {
  RenameSessionModal, RenameIssueModal, ConfirmModal,
} from '../components/modals'
// 「新建会话」入口已由传统 NewSessionModal (第 1 步 / 共 2 步) 换成新建快捷会话菜单 (含 预览 → 传统第 2 步)
import { CreateSessionForm } from '../components/quick-create-session'
import { ChatArea, SessionRow } from '../components/chat'
import { AgentStatusDot } from '../components/AgentStatusDot'
import { ProjectFilesCard } from '../components/project-files'
import { Loading } from '../components/shell'
import { TruncatedText } from '../components/truncated-text'
import { RecentSessionGroupList } from '../components/recent-session-group-list'
import { useEditorAvailability } from '../components/workspace/use-editor-availability'
import { buildRecentSessionTreeGroups, isRecentSessionActive } from '../services/recent-session-tree'
import { normalizeRecentSessions, recentSessionTarget, RECENT_SESSION_LIMIT, type RecentSession } from '../services/recent-sessions'
import { RecentSessionRow } from '../components/recent-session-row'
import { useLayoutMode } from '../services/layout-mode'
import { useListReorderAnimation } from '../services/list-reorder-animation'

const EditorPane = lazy(() => import('../components/workspace/editor-pane').then(m => ({ default: m.EditorPane })))
const CodeConversationPane = lazy(() => import('../components/workspace/code-conversation-pane').then(m => ({ default: m.CodeConversationPane })))

const SESSION_SIDEBAR_PAGE_SIZE = 16  // sidebar 会话列表每页 16, 超过即分页
const ISSUE_SUMMARY_COLLAPSED_KEY = 'mobius:ui:sidebar:issue-summary:collapsed'
const SESSION_LIST_MODE_KEY = 'mobius:ui:sidebar:session-list-mode'

type SessionListMode = 'issue' | 'recent'

// Electron 桌面端 (window.mobiusDesktop 由 preload 注入) 与浏览器端打开链接的方式不同:
// 桌面端只有单窗口原地跳转, Web 端可以新开标签页。全站判定统一走这里。
function isDesktopShell() {
  return typeof window !== 'undefined' && !!(window as { mobiusDesktop?: { isDesktop?: boolean } }).mobiusDesktop?.isDesktop
}

// =====================================================================
// Issue 处理页 /u/:user/p/:project/i/:issue?session=<id>
// 左侧 sidebar：当前 issue 元数据 + sessions 清单（顶部"+ 新会话"）
// 右侧：?session=<id> 时是 ChatArea；否则是 SessionOverview
// =====================================================================
export default function IssuePage() {
  const params = useParams()
  const [search, setSearch] = useSearchParams()
  const navigate = useNavigate()
  const { projects, setProjects, setCurrentProject, setCurrentIssue,
          issuesMap, setIssuesMap, sessionsMap, setSessionsMap, currentSession, setCurrentSession, setCurrentTask,
          workspaceLayoutMode, applySessionWorkspaceLayout } = useStore()
  const userParam = params.user || ''
  const projectId = params.project || ''
  const issueId = params.issue || ''
  const sessionParam = search.get('session') || ''
  const autoOpenNewSession = search.get('newSession') === '1'
  // 会话内呈现密度 (极简/专业): 原地切换 ChatArea 的 layout, 不导航不卸载,
  // 代码对话编辑器等工作区状态全部保留. 与全局 layout_mode (决定落在哪个页面) 解耦.
  const layoutMode = useLayoutMode()

  // ===== 「代码对话」模式: 左 code-server 编辑器 + 右 Session 对话 =====
  const isMobile = useIsMobile()
  // 有 currentSession 时才查询 (顶栏按钮也查同一缓存), 拿到 bind_path + VSCODE_WEB_URL.
  const { bindPath: editorBindPath, vscodeWebUrl: editorVscodeUrl, codeServerAllowed: editorCodeServerAllowed } = useEditorAvailability(projectId, !!currentSession)
  // code-server 全页布局 (editor-chat) 对无权限用户 (landlock 隔离下普通用户) 不提供.
  const editorAvailable = !!currentSession && !!editorBindPath && !!editorVscodeUrl && editorCodeServerAllowed
  // v1 代码对话仅桌面端; 移动端强制走会话模式 (避免 ResizablePanel side=left 在窄屏变抽屉).
  const useEditorChat = workspaceLayoutMode === 'editor-chat' && editorAvailable && !isMobile
  // v2 代码对话: 左原生文件浏览器 + 中代码浏览 + 右对话. 只需 bind_path, 不依赖 code-server.
  const ccAvailable = !!currentSession && !!editorBindPath && !isMobile
  const useCodeConversation = workspaceLayoutMode === 'code-conversation' && ccAvailable
  // editorMounted: 首次进入代码对话后置 true, 此后切回会话模式仅 hidden 保活 iframe (不卸载).
  // 切项目时重置 (新项目重新按需挂载). 用 {editorMounted && ...} 占住稳定 React 槽位,
  // 保证 ChatArea 兄弟索引恒定 → 切换布局时 ChatArea 不重挂 (SSE/草稿/Agent 全不动).
  const [editorMounted, setEditorMounted] = useState(false)
  const [v2Mounted, setV2Mounted] = useState(false)
  useEffect(() => { setEditorMounted(false); setV2Mounted(false) }, [projectId])
  useEffect(() => { if (useEditorChat) setEditorMounted(true) }, [useEditorChat])
  useEffect(() => { if (useCodeConversation) setV2Mounted(true) }, [useCodeConversation])
  // 编辑器默认宽度 ≈ 视口 60% (留 ≥360px 给右侧对话); clamp 在 [min, max], max 不超过 视口-360 保对话最小宽.
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const editorMinWidth = 480
  const editorMaxWidth = Math.max(editorMinWidth + 240, vw - 360)
  const editorDefaultWidth = Math.max(editorMinWidth, Math.min(editorMaxWidth, Math.floor(vw * 0.6)))

  const [issueState, setIssueState] = useState<any>(null)
  // 优先用从 ProjectPage 缓存的 issuesMap 命中；命中不上才等 GET /api/issues/:id 回来
  const issue = useMemo(() => {
    const cached = (issuesMap[projectId] || []).find((i: any) => i.id === issueId)
    return cached || issueState
  }, [issuesMap, projectId, issueId, issueState])
  const [showNewSession, setShowNewSession] = useState(false)
  const [editingSession, setEditingSession] = useState<any>(null)
  const [editingIssue, setEditingIssue] = useState(false)
  const [deletingSession, setDeletingSession] = useState<any>(null)
  const [sessionsLoaded, setSessionsLoaded] = useState(false)
  // 侧栏"任务会话 / 近期会话"选择存本浏览器, 换项目/换会话/刷新都保持上次选择.
  const [sessionListMode, setSessionListMode] = useState<SessionListMode>(() => {
    try { return localStorage.getItem(SESSION_LIST_MODE_KEY) === 'recent' ? 'recent' : 'issue' } catch { return 'issue' }
  })
  const selectSessionListMode = useCallback((mode: SessionListMode) => {
    setSessionListMode(mode)
    try { localStorage.setItem(SESSION_LIST_MODE_KEY, mode) } catch {}
  }, [])
  const [recentSessions, setRecentSessions] = useState<RecentSession[]>([])
  const [recentSessionsLoading, setRecentSessionsLoading] = useState(false)
  const [recentSessionsError, setRecentSessionsError] = useState('')
  const [recentReloadVersion, setRecentReloadVersion] = useState(0)
  // 轮询闭包里读最新列表用于决定快慢节奏, 避免把 recentSessions 放进 effect 依赖.
  // The poll closure reads the latest list to pick its cadence without re-subscribing.
  const recentSessionsRef = useRef<RecentSession[]>([])
  recentSessionsRef.current = recentSessions
  // 当前会话的实时状态按 id 存档, 连同"记录时快照里是什么值": 切走后只要快照还是那个旧值,
  // 就说明源没给新信息, 继续用实时值; 快照一旦变了才让位, 于是不会瞬间退回错误状态.
  // Archive each open session's live status together with the snapshot value it was recorded
  // against: after switching away the live value wins until the source actually changes, so the
  // row never snaps back to a status the source merely repeated.
  const liveStatusRef = useRef<Map<string, { status: string; snapshotStatus?: string }>>(new Map())
  const [collapsedRecentGroups, setCollapsedRecentGroups] = useState<Set<string>>(() => new Set())
  // Issue 元数据区 (data-tour="issue-created-summary") 可隐藏: 收起后只留标题行,
  // 偏好存本浏览器 (与 sidebar 宽度/隐藏等 ui 偏好同族), 换项目/换会话都保持.
  const [summaryCollapsed, setSummaryCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem(ISSUE_SUMMARY_COLLAPSED_KEY) === '1' } catch { return false }
  })
  const toggleSummaryCollapsed = useCallback(() => {
    setSummaryCollapsed(prev => {
      const next = !prev
      try { localStorage.setItem(ISSUE_SUMMARY_COLLAPSED_KEY, next ? '1' : '0') } catch {}
      return next
    })
  }, [])

  useEffect(() => {
    if (!autoOpenNewSession || !issue) return
    setShowNewSession(true)
    const next = new URLSearchParams(search)
    next.delete('newSession')
    setSearch(next, { replace: true })
  }, [autoOpenNewSession, issue, search, setSearch])

  // 必须 useMemo，否则每次渲染都生成新 [] 引用，会让下面 sessionParam 同步 effect 死循环
  const sessions = useMemo<any[]>(() => sessionsMap[issueId] || [], [sessionsMap, issueId])
  const project = projects.find((p: any) => p.id === projectId)
  const selectedSession = currentSession?.session_id === sessionParam ? currentSession : null
  const issueSummary = ((issue?.description || issue?.title || '') as string).trim()
  const selectedSessionName = ((selectedSession?.name || '') as string).trim()
  const selectedSessionPurpose = ((selectedSession?.description || '') as string).trim()

  useEffect(() => {
    if (!projects.length) api('/api/projects').then(setProjects).catch(() => {})
  }, [])

  useEffect(() => {
    if (project) setCurrentProject(project)
  }, [project?.id])

  useEffect(() => {
    if (!issueId) return
    let cancelled = false
    setSessionsLoaded(false)
    api(`/api/issues/${issueId}`).then((iss: any) => {
      if (iss && !iss.error) { setIssueState(iss); setCurrentIssue(iss) }
    }).catch(() => {})
    api(`/api/issues/${issueId}/sessions`).then((arr: any) => {
      if (cancelled) return
      setSessionsMap(issueId, arr)
    }).catch(() => {}).finally(() => {
      if (!cancelled) setSessionsLoaded(true)
    })
    return () => { cancelled = true }
  }, [issueId])

  useEffect(() => {
    if (sessionListMode !== 'recent') return
    const controller = new AbortController()
    setRecentSessionsLoading(true)
    setRecentSessionsError('')
    api(`/api/tasks/recent?limit=${RECENT_SESSION_LIMIT}`, { signal: controller.signal })
      .then((value: unknown) => {
        if (controller.signal.aborted) return
        setRecentSessions(normalizeRecentSessions(value))
      })
      .catch((error: any) => {
        if (error?.name === 'AbortError') return
        setRecentSessionsError(error?.message || '近期会话加载失败')
      })
      .finally(() => {
        if (!controller.signal.aborted) setRecentSessionsLoading(false)
      })
    return () => controller.abort()
  }, [sessionListMode, userParam, recentReloadVersion])

  // 只在挂载时拉一次的话, 徽章会一直停在那一刻的库值: 别的会话状态变了也看不见, 只有把它切成
  // 当前会话 (ChatArea 2s 轮询覆写) 才动, 切走又立刻退回旧值. 这里按需轮询: 有活跃会话 3s,
  // 全空闲 10s, 页面不可见时跳过请求; 只合并状态/时间/消息数, 不重排也不增删行, 免得列表乱跳.
  // The recent list was fetched only on mount, so a badge froze unless that session was the open one.
  // Poll adaptively (3s while anything is active, 10s otherwise) and merge only volatile fields in
  // place — no reorder or insert — so the list stays put while the badges stay honest.
  useEffect(() => {
    if (sessionListMode !== 'recent') return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const tick = async () => {
      if (cancelled) return
      if (document.visibilityState === 'visible') {
        try {
          const value = await api(`/api/tasks/recent?limit=${RECENT_SESSION_LIMIT}`)
          if (!cancelled && Array.isArray(value)) {
            const incoming = normalizeRecentSessions(value)
            const byId = new Map(incoming.map(session => [session.session_id, session]))
            setRecentSessionsError('')
            setRecentSessions(prev => {
              let changed = false
              const merged = prev.map(row => {
                const next = byId.get(row.session_id)
                if (!next) return row
                if (row.agent_status === next.agent_status
                  && row.last_active === next.last_active
                  && row.message_count === next.message_count) return row
                changed = true
                return {
                  ...row,
                  agent_status: next.agent_status,
                  last_active: next.last_active,
                  message_count: next.message_count,
                }
              })
              return changed ? merged : prev
            })
          }
        } catch { /* 网络抖动/超时忽略, 下一轮再来 */ }
      }
      if (cancelled) return
      // ✨ 决定下一轮间隔: 有活跃会话就追紧, 全空闲就放宽.
      // ✨ Pick the next cadence: tight while anything is active, relaxed when everything is idle.
      const active = recentSessionsRef.current.some(isRecentSessionActive)
      timer = setTimeout(tick, active ? 3000 : 10000)
    }
    timer = setTimeout(tick, 3000)
    return () => { cancelled = true; if (timer) clearTimeout(timer) }
  }, [sessionListMode])

  // URL ?session= 是唯一选中真理源：有则进入对话，无则清空展示概览.
  // 优先级:
  //   1. sessions 列表已有该 ID → 直接 setCurrentSession
  //   2. 列表尚未到 / 没该 ID → 走 GET /api/tasks/:id 单条命中, 不等列表
  //      (这样刷新带 ?session=xxx 时秒进对话, 不再先闪 SessionOverview)
  //   3. /api/tasks/:id 也 404 → 清掉 ?session= 参数, 回退概览
  useEffect(() => {
    const cur = useStore.getState().currentSession
    if (!sessionParam) {
      if (cur !== null) { setCurrentSession(null); setCurrentTask(null) }
      return
    }
    if (cur?.session_id === sessionParam) return
    const fromList = sessions.find((s: any) => s.session_id === sessionParam)
    if (fromList) {
      setCurrentSession(fromList)
      setCurrentTask(fromList as any)
      return
    }
    // 列表里没命中: 直接拉单条 (不阻塞渲染 Loading)
    let cancelled = false
    api(`/api/tasks/${sessionParam}`).then((s: any) => {
      if (cancelled) return
      if (s && !s.error && s.session_id === sessionParam) {
        setCurrentSession(s)
        setCurrentTask(s as any)
      } else if (sessionsLoaded) {
        // 列表已到但里面也没这条 → 真失效, 清参数
        const next = new URLSearchParams(search)
        next.delete('session')
        setSearch(next, { replace: true })
      }
    }).catch(() => {
      if (cancelled) return
      if (sessionsLoaded) {
        const next = new URLSearchParams(search)
        next.delete('session')
        setSearch(next, { replace: true })
      }
    })
    return () => { cancelled = true }
  }, [sessionParam, sessions, sessionsLoaded])

  // 布局按会话独立: 切换到某会话时恢复它保存的布局模式, 未保存过或回到概览(无会话)则回落默认.
  // 只依赖 session_id, 不随会话其它字段(如 agent_status 周期刷新)重跑, 也不覆盖用户手动切换.
  useEffect(() => {
    applySessionWorkspaceLayout(currentSession?.session_id || null)
  }, [currentSession?.session_id])

  // 刷新 sessions 列表. 合并而非直接覆盖: 当前会话的 agent_status 由 ChatArea 2s 轮询
  // 实时维护 (并写回 DB), 这里保留本地值, 避免周期刷新用 DB 滞后值覆盖 -> 当前会话小圆点
  // 闪烁 (尤其点"终止"后的 3s 抑制窗内 DB 仍报 running). 其余会话取后端最新值.
  const refreshSessions = useCallback(() => {
    return api(`/api/issues/${issueId}/sessions`).then((arr: any) => {
      const list = Array.isArray(arr) ? arr : []
      const store = useStore.getState()
      const cur = store.currentSession
      const prevById = new Map((store.sessionsMap[issueId] || []).map((s: any) => [s.session_id, s]))
      const merged = list.map((s: any) => {
        if (cur && s.session_id === cur.session_id) {
          const local = prevById.get(s.session_id)
          if (local && local.agent_status) return { ...s, agent_status: local.agent_status }
        }
        return s
      })
      setSessionsMap(issueId, merged)
    }).catch(() => {})
  }, [issueId, setSessionsMap])

  // 列表接口已按需实时重算 agent_status (见 backend/services/session-live-status.ts), 所以
  // 这里的轮询间隔就是侧栏状态点的唯一迟滞来源. 自适应: 有会话在跑就 3s 拉, 全空闲回落 10s —
  // 忙时跟得上, 闲时不空转. 仅页面可见时轮询, 切走/最小化时停.
  // The list API now recomputes agent_status on demand, so this interval alone bounds the sidebar
  // lag. Adaptive: 3s while anything runs, back to 10s when everything is idle.
  const anySessionRunning = useMemo(() => (
    sessions.some((s: any) => s.agent_status === 'running')
    || currentSession?.agent_status === 'running'
  ), [sessions, currentSession?.agent_status])
  const anySessionRunningRef = useRef(anySessionRunning)
  anySessionRunningRef.current = anySessionRunning

  useEffect(() => {
    if (!issueId) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const tick = () => {
      if (cancelled) return
      if (document.visibilityState === 'visible') refreshSessions()
      timer = setTimeout(tick, anySessionRunningRef.current ? 3000 : 10000)
    }
    const onVis = () => {
      if (cancelled || document.visibilityState !== 'visible') return
      if (timer) { clearTimeout(timer); timer = null }
      tick()
    }
    document.addEventListener('visibilitychange', onVis)
    timer = setTimeout(tick, 10000)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [issueId, refreshSessions])

  const toggleIssueStar = (iss: any) => {
    if (!iss) return
    const next = !iss.starred
    // 乐观更新本地
    setIssueState((prev: any) => prev ? { ...prev, starred: next ? 1 : 0 } : prev)
    const cur = useStore.getState().currentIssue as any
    if (cur && cur.id === iss.id) setCurrentIssue({ ...cur, starred: next ? 1 : 0 } as any)
    // 同时更新 ProjectPage 传下来的缓存
    setIssuesMap(projectId, (issuesMap[projectId] || []).map((i: any) => i.id === iss.id ? { ...i, starred: next ? 1 : 0 } : i))
    api(`/api/issues/${iss.id}/star`, { method: 'PATCH', body: JSON.stringify({ starred: next }) })
      .then((updated: any) => { if (updated && !updated.error) { setIssueState(updated); setCurrentIssue(updated) } })
      .catch(() => {})
  }

  const goToSession = (sid: string) => {
    const next = new URLSearchParams(search)
    next.set('session', sid)
    setSearch(next, { replace: false })
  }

  const goToOverview = () => {
    const next = new URLSearchParams(search)
    next.delete('session')
    setSearch(next, { replace: false })
  }

  const onSelectSession = (s: any) => goToSession(s.session_id)

  // 当前会话的 agent_status 由 ChatArea 的 /status 轮询 (2s) 直接探测真相源, 比
  // /api/tasks/recent 的库值新; 每变一次就按 id 存档一份 (含当时的快照值), 供行渲染时覆盖.
  // The open session's agent_status is probed live by ChatArea's /status poll (2s); archive it
  // per session id together with the snapshot value at that moment.
  useEffect(() => {
    const sid = currentSession?.session_id
    const status = currentSession?.agent_status
    if (!sid || !status) return
    const snapshotStatus = recentSessionsRef.current
      .find(session => session.session_id === sid)?.agent_status
    liveStatusRef.current.set(sid, { status, snapshotStatus })
  }, [currentSession?.session_id, currentSession?.agent_status])

  // 实时状态覆盖: 当前会话永远用实时值; 刚切走的会话, 只要快照还是记录时那个值 (源没有变化,
  // 只是把旧值又报了一遍), 就继续用实时值, 避免"切走瞬间退回错误状态"; 快照真变了则以快照为准.
  // Overlay: the open session always uses its live value. A just-left session keeps its live value
  // while the snapshot still reports the same value it did when recorded — the source changing is
  // the only thing that wins back control, so there is no snap-back flash.
  const recentWithLiveStatus = useMemo(() => {
    const liveId = currentSession?.session_id
    const liveStatus = currentSession?.agent_status
    let changed = false
    const merged = recentSessions.map(session => {
      let status: string | undefined
      if (session.session_id === liveId && liveStatus) {
        status = liveStatus
      } else {
        const archived = liveStatusRef.current.get(session.session_id)
        if (archived
          && archived.status !== session.agent_status
          && session.agent_status === archived.snapshotStatus) {
          status = archived.status
        }
      }
      if (!status || status === session.agent_status) return session
      changed = true
      return { ...session, agent_status: status }
    })
    return changed ? merged : recentSessions
  }, [recentSessions, currentSession?.session_id, currentSession?.agent_status])

  // 当前会话可能压根不在 /api/tasks/recent 里 (50 条上限把它挤掉, 或太久没动被过滤掉), 这时补一条,
  // 保证「近期会话」永远能列出用户正打开的这个会话. 项目名/任务名取本页已加载的, 跨项目会话留空回落 id.
  // The open session may be missing from /api/tasks/recent entirely (crowded out by its 50-row limit),
  // so backfill one row — the sidebar must always list the session the user is actually in.
  const currentSessionEntry = useMemo<RecentSession | null>(() => {
    const session: any = currentSession
    if (!session?.session_id) return null
    if (recentSessions.some(item => item.session_id === session.session_id)) return null
    const isResearch = session.scope_type === 'research'
    return {
      session_id: session.session_id,
      name: session.name,
      project_id: session.project_id ?? null,
      project_name: session.project_id && session.project_id === projectId ? project?.name ?? null : null,
      issue_id: session.issue_id ?? null,
      issue_title: !isResearch && session.issue_id === issueId ? issue?.title ?? null : null,
      research_id: session.research_id ?? null,
      research_title: null,
      scope_type: isResearch ? 'research' : 'issue',
      agent_status: session.agent_status,
      message_count: session.message_count,
      last_active: session.last_active,
      status: session.status,
    }
  }, [currentSession, recentSessions, projectId, issueId, project?.name, issue?.title])

  const liveRecentSessions = useMemo(
    () => (currentSessionEntry ? [...recentWithLiveStatus, currentSessionEntry] : recentWithLiveStatus),
    [recentWithLiveStatus, currentSessionEntry],
  )

  // 补进来的当前会话 last_active 最旧, 按活动排序会沉到列表最底等于没显示: 提到组内首位, 所属分组提到最前.
  // The backfilled row has the oldest last_active, so hoist it and its group to the top of the tree.
  const recentSessionGroups = useMemo(() => {
    const groups = buildRecentSessionTreeGroups(liveRecentSessions)
    const pinnedId = currentSessionEntry?.session_id
    if (!pinnedId) return groups
    const index = groups.findIndex(group => group.sessions.some(session => session.session_id === pinnedId))
    if (index < 0) return groups
    const pinned = groups[index]
    return [
      { ...pinned, sessions: [...pinned.sessions].sort((a, b) => Number(b.session_id === pinnedId) - Number(a.session_id === pinnedId)) },
      ...groups.slice(0, index),
      ...groups.slice(index + 1),
    ]
  }, [liveRecentSessions, currentSessionEntry])

  const toggleRecentGroup = (groupKey: string) => {
    setCollapsedRecentGroups(current => {
      const next = new Set(current)
      if (next.has(groupKey)) next.delete(groupKey)
      else next.add(groupKey)
      return next
    })
  }

  const handleDeleteSession = async () => {
    if (!deletingSession) return
    const deletedSessionId = deletingSession.session_id
    let resp: any = null
    try {
      resp = await api(`/api/sessions/${deletedSessionId}`, { method: 'DELETE' })
    } catch (e: any) { alert(e?.message || '删除失败'); return }
    setSessionsMap(issueId, sessions.filter((s: any) => s.session_id !== deletedSessionId))
    if (currentSession?.session_id === deletedSessionId || sessionParam === deletedSessionId) {
      setCurrentSession(null); setCurrentTask(null)
      const next = new URLSearchParams(search)
      next.delete('session')
      setSearch(next, { replace: true })
    }
    setDeletingSession(null)
    refreshSessions()
    // 抛出提醒: 后端检测到并清理了该 session 的后台 claude code 时, 弹窗告知用户.
    if (resp?.message) alert(resp.message)
  }

  const sortedSessions = useMemo(() => {
    return [...sessions].sort((a: any, b: any) => {
      const aActive = a.status === 'active' ? 0 : 1
      const bActive = b.status === 'active' ? 0 : 1
      if (aActive !== bActive) return aActive - bActive
      return new Date(b.last_active).getTime() - new Date(a.last_active).getTime()
    })
  }, [sessions])

  // sidebar 会话分页: 超过 16 个时每页 16; 选中会话 (activeId) 变化自动翻到它所在页, 保证高亮项始终可见.
  const sidebarPagination = usePagination(sortedSessions, SESSION_SIDEBAR_PAGE_SIZE, {
    activeId: currentSession?.session_id,
    getId: (s: any) => s.session_id,
  })
  // 换页后把列表区滚回顶部; 否则用户滚到底点"下一页", 新页会停在中段 (列表区 scrollTop 不重置),
  // 视觉上像翻页没生效 (带 session 时 sidebar 列表被 issue 详情挤压, 滚动更深, 错位最明显).
  const sessionListRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (sessionListRef.current) sessionListRef.current.scrollTop = 0
  }, [sidebarPagination.page, sessionListMode])

  // 列表顺序变化 (活跃会话上浮 / last_active 刷新 / 增删 / 翻页) 时让会话行滑动到位, 而不是瞬间跳位.
  // 只有这份 key 拼接串变化才测量位置, 其余重渲染零开销 (见 services/list-reorder-animation.ts).
  const sessionListOrderKey = useMemo(() => {
    if (sessionListMode === 'issue') {
      return `issue:${sidebarPagination.pagedItems.map((s: any) => s.session_id).join('|')}`
    }
    return `recent:${recentSessionGroups
      .map(group => `${group.key}[${group.sessions.map(session => session.session_id).join(',')}]`)
      .join('|')}`
  }, [sessionListMode, sidebarPagination.pagedItems, recentSessionGroups])
  useListReorderAnimation(sessionListRef, sessionListOrderKey)

  return (
    <div
      className="flex flex-col h-screen"
      style={{ background: 'var(--bg-primary)' }}
    >
      <TopNav />
      <div className="flex flex-1 min-h-0">
        {/* 左侧 sidebar — 仅「会话模式」可见; contents 让内部 ResizablePanel 仍是 flex 直接子元素 (会话模式零回归) */}
        <div className={(useEditorChat || useCodeConversation) ? 'hidden' : 'contents'}>
        <ResizablePanel
          storageKey="mobius:ui:sidebar:issue-sessions"
          defaultWidth={288}
          minWidth={200}
          maxWidth={480}
          side="left"
          data-testid="issue-sessions-sidebar"
          className="border-r flex flex-col"
          style={{ borderColor: 'var(--border-color)', background: 'var(--bg-primary)' }}>
          {/* Issue 元数据 (可整体隐藏: 隐藏后靠会话范围栏的「显示任务信息」按钮恢复).
              隐藏时保留节点 (display:none), 引导流程依赖的 data-tour 锚点不消失. */}
          <div id="issue-created-summary" data-tour="issue-created-summary" hidden={summaryCollapsed}
            className="border-b px-4 py-3" style={{ borderColor: 'var(--border-color)' }}>
            <div className="flex items-start gap-2 mb-2">
              <button type="button" onClick={toggleSummaryCollapsed}
                aria-expanded={!summaryCollapsed}
                aria-controls="issue-created-summary"
                data-testid="issue-summary-toggle"
                title="隐藏任务信息"
                aria-label="隐藏任务信息"
                className="flex h-4 items-center justify-center px-0.5 rounded hover:bg-[var(--bg-hover)] transition-colors flex-shrink-0"
                style={{ color: issue?.status === 'completed' ? '#22c55e' : '#60a5fa' }}>
                <PanelTopClose className="w-3.5 h-3.5" />
              </button>
              {!!issue?.pinned && <svg className="w-3 h-3 mt-0.5 flex-shrink-0" style={{ color: '#38bdf8' }} fill="currentColor" viewBox="0 0 24 24"><path d="M16 3l5 5-3 1-2 4-3 1-3-3-3 1-2-2 6-6-1-3 3-3-3-2 4-1z" /></svg>}
              <div className="flex-1 min-w-0">
                <button onClick={goToOverview}
                  data-tour="issue-overview-link"
                  className={`block w-full text-left text-[length:var(--fs-lg)] font-semibold leading-tight hover:text-blue-400 transition-colors truncate ${issue?.status === 'completed' ? 'line-through' : ''}`}
                  style={{ color: issue?.status === 'completed' ? 'var(--text-muted)' : 'var(--text-primary)' }}
                  title="返回会话列表">
                  {issue?.title || '加载中...'}
                </button>
                {project && (
                  <Link to={`/u/${userParam}/p/${projectId}`}
                    data-tour="project-back-link"
                    className="text-[length:var(--fs-sm)] hover:text-blue-400 transition-colors truncate" style={{ color: 'var(--text-muted)' }}>
                    ← {project.name}
                  </Link>
                )}
              </div>
              <button onClick={() => toggleIssueStar(issue)} title={issue?.starred ? '取消收藏' : '收藏'}
                className="flex h-4 items-center justify-center px-1 rounded hover:bg-[var(--bg-hover)] transition-colors flex-shrink-0" style={{ color: issue?.starred ? '#f59e0b' : 'var(--text-muted)' }}>
                <svg className="w-3.5 h-3.5" fill={issue?.starred ? 'currentColor' : 'none'} stroke="currentColor" viewBox="0 0 24 24"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" /></svg>
              </button>
              <button onClick={() => setEditingIssue(true)} title="编辑任务"
                className="flex h-4 items-center justify-center px-1 rounded hover:bg-[var(--bg-hover)] transition-colors flex-shrink-0" style={{ color: 'var(--text-muted)' }}>
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" /></svg>
              </button>
            </div>
            {selectedSession ? (
              <div className="space-y-1.5 text-[length:var(--fs-sm)] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                <TruncatedText
                  text={issueSummary || '暂无描述'}
                  lines={2}
                  prefix={<span className="font-medium" style={{ color: 'var(--text-muted)' }}>任务现状: </span>}
                />
                <TruncatedText
                  text={selectedSessionName || '未命名会话'}
                  lines={1}
                  prefix={<span className="font-medium" style={{ color: 'var(--text-muted)' }}>会话名称: </span>}
                />
                <TruncatedText
                  text={selectedSessionPurpose || '未填写'}
                  lines={2}
                  prefix={<span className="font-medium" style={{ color: 'var(--text-muted)' }}>会话目的: </span>}
                />
              </div>
            ) : issue?.description && (
              <TruncatedText
                text={issue.description}
                lines={3}
                className="text-[length:var(--fs-sm)] leading-relaxed"
              />
            )}
            {issue && (
              <div className="text-[length:var(--fs-xs)] mt-2" style={{ color: 'var(--text-muted)' }}>
                {issue.message_count || 0} 消息 · 活跃 {timeAgo(issue.last_active)}
              </div>
            )}
          </div>

          {/* 当前任务会话与当前用户近期会话共用侧栏空间。 */}
          <div className="flex items-center gap-1.5 px-2 py-2"
               data-testid="issue-session-scope-switcher">
            <div className="flex min-w-0 flex-1 rounded-md p-0.5" role="tablist" aria-label="会话列表范围"
                 style={{ background: 'var(--bg-secondary)' }}>
              {([
                ['issue', '任务会话'],
                ['recent', '近期会话'],
              ] as const).map(([mode, label]) => {
                const active = sessionListMode === mode
                return (
                  <button
                    key={mode}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    aria-controls="issue-sidebar-session-list"
                    onClick={() => selectSessionListMode(mode)}
                    className="min-w-0 flex-1 truncate rounded px-1 py-1.5 text-[length:var(--fs-sm)] font-medium leading-none transition-colors hover:text-[var(--text-primary)]"
                    style={{
                      color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                      background: active ? 'var(--bg-active)' : 'transparent',
                      boxShadow: active ? '0 1px 2px rgba(0,0,0,0.14)' : undefined,
                    }}
                    title={label}
                  >
                    {label}
                  </button>
                )
              })}
            </div>
            {summaryCollapsed && (
              <button
                type="button"
                onClick={toggleSummaryCollapsed}
                title="显示任务信息"
                aria-label="显示任务信息"
                aria-expanded={false}
                aria-controls="issue-created-summary"
                data-testid="issue-summary-restore"
                className="inline-flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-muted)' }}
              >
                <PanelTopOpen className="h-3.5 w-3.5" strokeWidth={2} />
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowNewSession(true)}
              title="新建当前任务会话"
              aria-label="新建当前任务会话"
              data-tour="issue-sidebar-new-session"
              className="inline-flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md transition-colors hover:bg-blue-500/10"
              style={{ color: 'var(--accent-primary)' }}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2} />
            </button>
          </div>

          <div ref={sessionListRef} id="issue-sidebar-session-list" role="tabpanel"
               className={`min-h-0 flex-1 overflow-y-auto ${sessionListMode === 'recent' ? 'p-2' : 'px-2 py-1'}`}>
            {sessionListMode === 'issue' ? (
              sortedSessions.length === 0 ? (
                <button onClick={() => setShowNewSession(true)}
                  className="mt-2 w-full rounded-xl border border-dashed px-3 py-5 text-center transition-colors hover:border-blue-500/35 hover:bg-blue-500/5"
                  style={{ borderColor: 'var(--border-color)' }}>
                  <MessageSquarePlus className="mx-auto mb-2 h-5 w-5 text-blue-400" strokeWidth={1.8} />
                  <div className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>创建第一个会话</div>
                  <div className="mt-1 text-[length:var(--fs-xs)] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    为当前 Issue 开启一次智能体执行
                  </div>
                </button>
              ) : sidebarPagination.pagedItems.map((s: any) => {
                return (
                  <SessionRow key={s.session_id}
                    session={s}
                    isSelected={currentSession?.session_id === s.session_id}
                    onSelect={onSelectSession}
                    onEdit={(s) => setEditingSession(s)}
                    onDelete={(s) => setDeletingSession(s)}
                  />
                )
              })
            ) : recentSessionsLoading ? (
              <div className="px-3 py-8 text-center text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>加载中...</div>
            ) : recentSessionsError ? (
              <div className="px-3 py-8 text-center">
                <div className="text-[length:var(--fs-md)]" style={{ color: '#f87171' }}>{recentSessionsError}</div>
                <button type="button" onClick={() => setRecentReloadVersion(value => value + 1)}
                  className="mt-2 rounded-md border px-2 py-1 text-[length:var(--fs-sm)] transition-colors hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-secondary)', borderColor: 'var(--border-color)' }}>
                  重新加载
                </button>
              </div>
            ) : liveRecentSessions.length === 0 ? (
              <div className="px-3 py-8 text-center text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>暂无近期会话</div>
            ) : (
              <div aria-label="按项目与任务分组的近期会话" data-testid="issue-recent-session-tree">
                {recentSessionGroups.map(group => {
                  const collapsed = collapsedRecentGroups.has(group.key)
                  const isResearch = group.scopeType === 'research'
                  const groupContainsCurrent = group.sessions.some(session => session.session_id === sessionParam)
                  const groupDomId = `issue-recent-session-group-${encodeURIComponent(group.key).replace(/%/g, '-')}`
                  return (
                    <section
                      key={group.key}
                      className="mb-1.5"
                      data-flip-key={`group:${group.key}`}
                      data-testid="issue-recent-session-group"
                      data-project-id={group.projectId}
                      data-subject-id={group.subjectId}
                      data-scope-type={group.scopeType}
                    >
                      <button
                        type="button"
                        aria-expanded={!collapsed}
                        aria-controls={groupDomId}
                        onClick={() => toggleRecentGroup(group.key)}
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
                          <span className="block truncate text-[length:var(--fs-2xs)] leading-3" style={{ color: 'var(--text-muted)' }}>{group.projectName}</span>
                          <span className="block truncate text-[length:var(--fs-sm)] font-semibold leading-4" style={{ color: 'var(--text-primary)' }}>{group.subjectTitle}</span>
                        </span>
                        <span className="flex flex-shrink-0 flex-col items-end gap-0.5">
                          <span className="text-[length:var(--fs-2xs)] font-medium" style={{ color: isResearch ? '#c084fc' : '#60a5fa' }}>{isResearch ? '研究' : '任务'}</span>
                          <span className="text-[length:var(--fs-2xs)] tabular-nums" style={{ color: group.activeCount ? '#4ade80' : 'var(--text-muted)' }}>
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
                          const target = recentSessionTarget(userParam, session)
                          return (
                            <RecentSessionRow
                              key={session.session_id}
                              dataFlipKey={`recent:${session.session_id}`}
                              session={session}
                              active={session.session_id === sessionParam}
                              disabled={!target}
                              onClick={() => {
                                if (!target) return
                                // 研究智能体: 浏览器端新开窗口打开, 不打断当前页面; 桌面端 (单窗口) 仍原地跳转.
                                if (session.scope_type === 'research' && !isDesktopShell()) {
                                  window.open(target, '_blank', 'noopener,noreferrer')
                                  return
                                }
                                navigate(target)
                              }}
                            />
                          )
                        })}
                      </RecentSessionGroupList>
                    </section>
                  )
                })}
              </div>
            )}
          </div>
          {sessionListMode === 'issue' && (
            <PaginationControls
              compact
              page={sidebarPagination.page}
              totalPages={sidebarPagination.totalPages}
              pageStart={sidebarPagination.pageStart}
              pageEnd={sidebarPagination.pageEnd}
              totalItems={sortedSessions.length}
              onPageChange={sidebarPagination.goToPage}
            />
          )}
        </ResizablePanel>
        </div>

        {/* 左侧编辑器 — 「代码对话」模式可见.
            editorMounted 首次进入后置 true, 此后切回会话模式仅 hidden 保活 iframe (不卸载/不重连 WS);
            {!isMobile && ...} 避免 ResizablePanel side=left 在窄屏 portal 成抽屉. 该 {editorMounted && ...}
            表达式恒占一个 React 子槽位 → ChatArea 兄弟索引恒定 → 切换布局时 ChatArea 不重挂. */}
        {editorMounted && !isMobile && (
          <div className={useEditorChat ? 'contents' : 'hidden'}>
            <ResizablePanel
              storageKey={`mobius:ui:split:editor-chat:${projectId}`}
              defaultWidth={editorDefaultWidth}
              minWidth={editorMinWidth}
              maxWidth={editorMaxWidth}
              side="left"
              className="border-r flex flex-col"
              style={{ borderColor: 'var(--border-color)', background: 'var(--bg-primary)' }}>
              <Suspense fallback={<WorkspacePaneLoading label="正在加载代码对话 v1..." />}>
                <EditorPane
                  projectName={project?.name || projectId}
                  bindPath={editorBindPath}
                  vscodeWebUrl={editorVscodeUrl}
                  leading={
                    <SessionSwitcher
                      sessions={sortedSessions}
                      currentId={currentSession?.session_id}
                      onPick={goToSession}
                    />
                  }
                />
              </Suspense>
            </ResizablePanel>
          </div>
        )}

        {/* 中+左: 「代码对话 v2」三栏主体 (文件浏览器 + 代码浏览). 右侧 ChatArea 由下方渲染.
            v2Mounted 保活文件树展开/选中状态; 切回会话/v1 仅 hidden. */}
        {v2Mounted && !isMobile && (
          <div className={useCodeConversation ? 'contents' : 'hidden'}>
            <Suspense
              fallback={
                <div
                  className="flex flex-1 items-center justify-center border-r"
                  style={{ borderColor: 'var(--border-color)', background: 'var(--bg-primary)' }}
                >
                  <WorkspacePaneLoading label="正在加载代码对话 v2..." />
                </div>
              }
            >
              <CodeConversationPane
                projectId={projectId}
                bindPath={editorBindPath}
                vscodeWebUrl={editorVscodeUrl}
                sessionId={currentSession?.session_id}
                sessionDeviceId={boundAimuxDeviceId(currentSession)}
              />
            </Suspense>
          </div>
        )}

        {/* 右侧:
              - 已选中 session → ChatArea (代码对话模式 layout=stacked; 同一 ChatArea 实例, 切换布局仅改修饰类, 不重挂)
              - URL 有 ?session 但 currentSession 还没对上 (拉取中) → Loading, 不闪 SessionOverview
              - 否则 → SessionOverview */}
        {currentSession ? (
          <ChatArea
            layout={(useEditorChat || useCodeConversation) ? 'stacked' : layoutMode === 'easy_mode' ? 'easy' : 'default'}
            onNewSession={(useEditorChat || useCodeConversation) ? () => setShowNewSession(true) : undefined}
          />
        ) : sessionParam ? (
          <Loading text="正在加载会话..." />
        ) : (
          <SessionOverview
            sessions={sortedSessions}
            onNewSession={() => setShowNewSession(true)}
            projectId={projectId}
          />
        )}
      </div>

      {showNewSession && <CreateSessionForm onClose={() => setShowNewSession(false)}
        onDone={(s: any) => {
          setShowNewSession(false)
          // 先用创建响应直接进入会话, 不等列表/详情接口 (后端忙碌时可达数秒, 期间页面只显示"正在加载会话").
          // Enter with the create response immediately instead of waiting for the list/detail refetch.
          if (s?.session_id) {
            setCurrentSession(s)
            setCurrentTask(s)
            goToSession(s.session_id)
          }
          refreshSessions()
        }}
        defaultProjectId={projectId}
        defaultIssueId={issueId}
        initialPrompt={issue?.description || ''}
        projectKind={project?.kind}
        successMode="external"
      />}
      {editingSession && <RenameSessionModal session={editingSession} onClose={() => closeMobileSheet(() => setEditingSession(null))}
        onRenamed={(updated: any) => {
          setEditingSession(null)
          refreshSessions()
          if (currentSession && currentSession.session_id === updated.session_id) setCurrentSession({ ...currentSession, name: updated.name })
        }} />}
      {editingIssue && issue && <RenameIssueModal issue={issue} onClose={() => closeMobileSheet(() => setEditingIssue(false))}
        onRenamed={(updated: any) => {
          setEditingIssue(false)
          setIssueState(updated)
          setCurrentIssue(updated)
        }} />}
      {deletingSession && <ConfirmModal
        title="删除会话"
        message={`确定删除会话「${deletingSession.name}」？删除后将立即永久删除，不再保留。`}
        onConfirm={handleDeleteSession}
        onClose={() => setDeletingSession(null)}
        confirmText="删除"
        confirmClass="bg-red-500 hover:bg-red-600" />}
    </div>
  )
}

function WorkspacePaneLoading({ label }: { label: string }) {
  return (
    <div className="flex h-full min-h-[160px] w-full flex-col items-center justify-center gap-2" style={{ color: 'var(--text-muted)' }}>
      <div className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />
      <div className="text-[length:var(--fs-md)]">{label}</div>
    </div>
  )
}

// =====================================================================
// SessionOverview — 没有选中 session 时的右侧主区
// 会话导航统一收敛到左侧 SessionRow 列表 (master-detail 的 master), 这里只做
// 任务概览: 统计摘要 + 状态统计卡 + 新建会话入口. 不再与左侧列表并列展示同一批
// 会话卡片 (消除冗余).
// =====================================================================
function SessionOverview({ sessions, onNewSession, projectId }: {
  sessions: any[]
  onNewSession: () => void
  projectId: string
}) {
  // 状态分类复用 agent_status 单一真相源 (与 AgentStatusDot 同源), 颜色语义一致.
  const stats = useMemo(() => {
    let running = 0, completed = 0, failed = 0
    sessions.forEach((s: any) => {
      const st = s.agent_status || 'idle'
      if (st === 'running') running++
      else if (st === 'completed') completed++
      else if (st === 'failed') failed++
    })
    return {
      total: sessions.length,
      running, completed, failed,
      idle: sessions.length - running - completed - failed,
    }
  }, [sessions])

  return (
    <main className="flex-1 overflow-y-auto" style={{ background: 'var(--bg-secondary)' }}>
      <div className="max-w-5xl mx-auto p-6">
        <div className="mb-5">
          <h1 className="text-[length:var(--fs-2xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>任务概览</h1>
          <p className="text-[length:var(--fs-md)] mt-1" style={{ color: 'var(--text-muted)' }}>
            {sessions.length === 0
              ? '当前任务还没有会话，新建一个开始执行'
              : `共 ${stats.total} 个会话${stats.running ? ` · ${stats.running} 个执行中` : ''}${stats.completed ? ` · ${stats.completed} 个已完成` : ''} · 从左侧选择会话进入对话`}
          </p>
        </div>

        {sessions.length === 0 ? (
          <div className="rounded-2xl border-dashed border-2 p-12 text-center" style={{ borderColor: 'var(--border-color)' }}>
            <div className="text-[length:var(--fs-xl)] mb-3" style={{ color: 'var(--text-muted)' }}>当前任务还没有会话</div>
            <button onClick={onNewSession}
              data-tour="issue-empty-create-session"
              className="h-10 px-4 rounded-xl text-[length:var(--fs-lg)] btn-primary transition-colors inline-flex items-center gap-2 shadow-lg shadow-black/10">
              <MessageSquarePlus className="h-4 w-4" strokeWidth={2} />
              创建第一个Session
            </button>
          </div>
        ) : (
          <>
            {/* 状态统计卡 — agent_status 单一真相源, 圆点颜色复用 AgentStatusDot 语义 */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-5">
              <OverviewStatCard label="总会话" value={stats.total} />
              <OverviewStatCard label="执行中" value={stats.running} agentStatus="running" />
              <OverviewStatCard label="已完成" value={stats.completed} agentStatus="completed" />
              <OverviewStatCard label="失败" value={stats.failed} agentStatus="failed" />
            </div>

            {/* 新建会话入口 */}
            <div className="rounded-2xl border p-6 mb-6 flex items-center justify-between gap-4"
              style={{ borderColor: 'var(--border-color)', background: 'var(--bg-primary)' }}>
              <div className="min-w-0">
                <div className="text-[length:var(--fs-xl)] font-medium" style={{ color: 'var(--text-primary)' }}>开启一次智能体执行</div>
                <div className="text-[length:var(--fs-md)] mt-1" style={{ color: 'var(--text-muted)' }}>从左侧选择已有会话进入对话，或新建会话</div>
              </div>
              <button onClick={onNewSession}
                data-tour="issue-overview-create-session"
                className="h-10 px-4 rounded-xl text-[length:var(--fs-lg)] btn-primary transition-colors inline-flex items-center gap-2 shadow-lg shadow-black/10 flex-shrink-0">
                <MessageSquarePlus className="h-4 w-4" strokeWidth={2} />
                新建会话
              </button>
            </div>
          </>
        )}

        {projectId && (
          <div className="mt-6">
            <ProjectFilesCard projectId={projectId} />
          </div>
        )}
      </div>
    </main>
  )
}

// OverviewStatCard — 任务概览的状态统计小卡: 标签 + 计数, 可选状态圆点 (颜色复用 AgentStatusDot).
function OverviewStatCard({ label, value, agentStatus }: {
  label: string
  value: number
  agentStatus?: string
}) {
  return (
    <div className="rounded-xl border p-4" style={{ borderColor: 'var(--border-color)', background: 'var(--bg-primary)' }}>
      <div className="flex items-center gap-1.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
        {agentStatus && <AgentStatusDot agentStatus={agentStatus} />}
        {label}
      </div>
      <div className="text-[length:var(--fs-2xl)] font-semibold mt-1 tabular-nums" style={{ color: 'var(--text-primary)' }}>{value}</div>
    </div>
  )
}

// =====================================================================
// SessionSwitcher — 「代码对话」模式下 (左侧 Session 侧栏已隐藏) 的轻量 Session 切换下拉.
// 复用 NavSwitcherPanel 的视觉语言 (menu-bg / border / 圆角 / hover); 点击外部关闭.
// 仅用于 EditorPane 工具栏 leading 插槽. 不做抽屉 / 焦点管理 (v1).
// =====================================================================
function SessionSwitcher({ sessions, currentId, onPick }: {
  sessions: any[]
  currentId?: string
  onPick: (sid: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  useEffect(() => {
    if (!open) return
    const close = () => setOpen(false)
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [open])
  const current = sessions.find(s => s?.session_id === currentId)
  const ql = q.trim().toLowerCase()
  const filtered = ql ? sessions.filter(s => String(s?.name || '').toLowerCase().includes(ql)) : sessions
  return (
    <div className="relative flex-shrink-0">
      <button
        type="button"
        onClick={e => { e.stopPropagation(); setOpen(o => !o) }}
        title="切换会话"
        aria-haspopup="menu"
        aria-expanded={open}
        className="inline-flex h-6 max-w-[180px] items-center gap-1 rounded px-1.5 transition-colors hover:bg-[var(--bg-card-hover)]">
        <span className="truncate text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>{current?.name || '选择会话'}</span>
        <ChevronDown className="w-3 h-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
      </button>
      {open && (
        <div
          className="absolute left-0 top-8 z-50 flex max-h-[50vh] w-[240px] flex-col rounded-lg p-1.5 shadow-xl"
          style={{ background: 'var(--menu-bg)', border: '1px solid var(--border-color)' }}
          onClick={e => e.stopPropagation()}>
          <input
            autoFocus
            value={q}
            onChange={e => setQ(e.target.value)}
            placeholder="搜索会话..."
            className="mb-1 h-7 w-full rounded-md px-2 text-[length:var(--fs-md)] focus:outline-none"
            style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }}
          />
          <div className="overflow-y-auto">
            {filtered.length === 0 ? (
              <div className="px-2 py-2 text-center text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>无匹配会话</div>
            ) : filtered.map(s => (
              <button
                key={s.session_id}
                type="button"
                onClick={() => { onPick(s.session_id); setOpen(false) }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                style={{ background: s.session_id === currentId ? 'var(--bg-active)' : undefined }}>
                <span className="h-1.5 w-1.5 flex-shrink-0 rounded-full" style={{ background: s.agent_status === 'completed' ? '#4ade80' : 'var(--accent-primary)' }} />
                <span className="truncate text-[length:var(--fs-md)]" style={{ color: 'var(--text-primary)' }}>{s.name}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
