// Mobius文件浏览器

import { lazy, Suspense, useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { FileCode2, Loader2, AlertTriangle, ExternalLink, Save, Search, X, Sun, Moon, FolderOpen, Download, Copy, ClipboardPaste, Pencil, FolderTree, FilePlus2, FolderPlus, RefreshCw, Eye, EyeOff, WrapText, Plus, Check, DraftingCompass, ChevronLeft, PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import type { EditorView } from '@codemirror/view'
import { api, HIDDEN_FOLDER_NAME } from '../../store'
import { useRemoteDeviceNames } from '../../services/remote-device-names'
import { ResizablePanel, useIsMobile } from '../resizable-panel'
import { RemoteComputeMemoryModal } from '../memories'
import { FileTreeLevel, FileTypeIcon, formatSize, buildVscodeUrl, type Entry, type DirState } from '../project-files'
import { FileTreeContextMenu, type ContextMenuItem } from './file-tree-context-menu'
import { InlineRenameInput } from './inline-rename-input'
import { HubProjectFileSource, LocalProjectFileSource, RemoteProjectFileSource, type ProjectFileSource, type DesktopFileBridge, type FileCreateKind } from './project-file-source'
import {
  type FileTreeTarget,
  type FileClipboardItem,
  type FileOperationErrorCode,
  FileOperationError,
  targetDirForPaste,
  canPaste,
  errorCodeToMessage,
  isNameValidClient,
  migrateExpandedPaths,
  dirnameRel,
} from './file-tree-ops'
import { copyTextToClipboard } from '../../utils/clipboard'
import type { CodeSkinKey } from './code-mirror-editor'
import { MarkdownWysiwygEditor } from './markdown-wysiwyg-editor'
import { inlinePreviewAssets, projectFileDataUrl } from './preview-assets'
import { blueprintRelativePath, blueprintStorageKey } from '../project-page/blueprint-navigation'

const LazyCodeMirrorEditor = lazy(() => import('./code-mirror-editor').then(module => ({ default: module.CodeMirrorEditor })))

// =====================================================================
// CodeConversationPane - 代码对话模式 v2 的主体 (左文件浏览器 + 中代码编辑器).
// 右侧 AI 对话 (ChatArea) 由 IssuePage 渲染, 本组件只负责左+中两栏.
//
// 与 v1 (editor-chat: 左 code-server iframe + 右对话) 的区别:
//   v2 用原生文件树 + CodeMirror 嵌入式编辑器 (高亮+编辑+搜索+撤销+括号匹配),
//   轻量、更像 Cursor. 文件树复用 ProjectFilesCard 的 FileTreeLevel;
//   读 /api/projects/:id/file, 保存 POST /api/projects/:id/file.
//
// ★ 代码编辑区明暗独立于全局主题: 只用 CodeMirror 自带两套标准主题
//   (dark=oneDark / light=默认), 背景与高亮配套, 不跟随 var(--bg-*),
//   避免为每种全局主题适配代码配色的麻烦. 由中栏右上角按钮独立切换, localStorage 持久化.
//
// 根 className="contents", 让内部 [文件浏览器 ResizablePanel] + [代码编辑器 flex-1]
// 直接成为 IssuePage flex row 成员, 与右侧 ChatArea 平级 -> 三栏布局.
// =====================================================================
type CodeConversationPaneProps = {
  projectId: string
  bindPath: string
  vscodeWebUrl?: string
  // 当前会话 id: 用于后端把该会话绑定的 aimux bridge 设备 (元素1) 注入远程文件源 (元素2)。
  sessionId?: string
  // 当前会话的运行设备 (绑定的 aimux bridge 设备 id, 空 = 中枢).
  // 设备一换, 远程文件源就得重拉 —— 否则文件树还停在上一台设备的目录上.
  sessionDeviceId?: string
  // variant='page' (默认): 整页代码对话 v2 的左+中两栏, 编辑器列宽度可拖.
  // variant='sidebar': 嵌入窄容器 (简易模式右侧文件栏). 宽度记忆与 page 模式分开,
  // 编辑器列改 flex-1 占满剩余宽度 (拖拽由外层侧栏承担), 文件树范围收窄一档.
  variant?: 'page' | 'sidebar'
  // ★ 蓝图变体 (mode='blueprint'): 文件树根锁定 <HIDDEN_FOLDER_NAME>/blueprints、仅中枢源、
  // 空目录引导初始化、一级目录自动展开。项目设置的「项目蓝图」页复用本组件的树+编辑器+HTML 预览。
  mode?: 'workspace' | 'blueprint'
  // Optional durable request supplied by the chat shell while this lazy pane mounts.
  openFileRequest?: OpenFileRequest
}

type FileSource = 'hub' | 'local' | 'remote'
type OpenFileRequest = { projectId: string; sessionId?: string; path: string; remote?: string; root?: string }

type ProjectRemoteFileSource = {
  name: string
  status: string
  remote_path: string
  hostname?: string
  hardware?: string
  // 会话绑定的 aimux bridge 设备 (元素1 注入, 后端标 bridge:true), 第一优先。
  bridge?: boolean
}

type DesktopBridge = {
  isDesktop?: boolean
  pickDirectory?: () => Promise<string | null>
  confirmProjectPath?: (projectId: string, path: string) => Promise<{ ok?: boolean; error?: string } | null>
  getProjectLocalPath?: (projectId: string) => Promise<string | null>
  listProjectLocalFiles?: (projectId: string, path: string) => Promise<{ ok?: boolean; error?: string; code?: string; bind_path?: string; entries?: Entry[] }>
  readProjectLocalFile?: (projectId: string, path: string) => Promise<({ ok?: boolean; error?: string } & Partial<FileContent>)>
  writeProjectLocalFile?: (projectId: string, path: string, content: string) => Promise<{ ok?: boolean; error?: string; saved?: boolean; size?: number }>
  // 右键菜单本机操作 (preload 已暴露)
  downloadProjectLocalFile?: (projectId: string, path: string) => Promise<{ ok?: boolean; error?: string; code?: string; savedTo?: string }>
  copyProjectLocalEntry?: (projectId: string, sourcePath: string, targetDir: string) => Promise<{ ok?: boolean; error?: string; code?: string; path?: string; type?: string }>
  renameProjectLocalEntry?: (projectId: string, path: string, newName: string) => Promise<{ ok?: boolean; error?: string; code?: string; oldPath?: string; path?: string; name?: string }>
}

function getDesktopBridge(): DesktopBridge | undefined {
  return typeof window !== 'undefined'
    ? (window as { mobiusDesktop?: DesktopBridge }).mobiusDesktop
    : undefined
}

function fileSourceStorageKey(projectId: string) {
  return `mobius:ui:cc-file-source:${projectId}`
}

function remoteMachineStorageKey(projectId: string) {
  return `mobius:ui:cc-remote-machine:${projectId}`
}

// 文件位置下拉框里中枢/本地的合成值 (远程机器直接用机器名, 天然不冲突)。
// Synthetic option values for hub/local in the location select; remote machines use their own names
const LOCATION_HUB = '__hub__'
const LOCATION_LOCAL = '__local__'

function loadFileSource(projectId: string): FileSource {
  try {
    const saved = localStorage.getItem(fileSourceStorageKey(projectId))
    if (saved === 'remote') return 'remote'
    if (saved === 'local' && getDesktopBridge()?.isDesktop) return 'local'
    return 'hub'
  } catch {
    return 'hub'
  }
}

function loadRemoteMachine(projectId: string): string {
  try { return localStorage.getItem(remoteMachineStorageKey(projectId)) || '' }
  catch { return '' }
}

// 「远程」模式下用户手动更改的根目录覆盖值 (按 项目+远程机器 记忆)。空 = 用项目注册的 remote_path。
// Browse-root override typed in remote mode, remembered per project + remote machine; empty = use remote_path
function remoteRootStorageKey(projectId: string, remoteName: string) {
  return `mobius:ui:cc-remote-root:${projectId}:${remoteName}`
}

function loadRemoteRoot(projectId: string, remoteName: string): string {
  try { return localStorage.getItem(remoteRootStorageKey(projectId, remoteName)) || '' }
  catch { return '' }
}

function isAbsoluteRemotePath(value: string): boolean {
  return value.startsWith('/') || value.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(value)
}

// Responsive middle truncation: the leading span shrinks while the identifying
// leaf suffix stays visible. The title on the parent still exposes the full path.
function MiddleEllipsisPath({ value }: { value: string }) {
  const text = String(value || '')
  if (text.length <= 32) return <>{text}</>
  const tailLength = 14
  return (
    <span className="flex min-w-0 items-center">
      <span className="min-w-0 flex-1 overflow-hidden whitespace-nowrap">{text.slice(0, -tailLength)}</span>
      <span className="flex-shrink-0 whitespace-nowrap">…{text.slice(-tailLength)}</span>
    </span>
  )
}

// 远程文件源 API 统一附加 ?session= (或 &session=), 让后端把当前会话绑定的
// aimux bridge 设备解析成合法远程文件源 (元素1 → 元素2 自动挂载)。
function sessionQuery(sessionId?: string): string {
  return sessionId ? `session=${encodeURIComponent(sessionId)}` : ''
}

type FileContent = {
  path: string
  name: string
  abs_path: string
  size: number
  content: string
  truncated: boolean
  binary: boolean
}

// ★ 多 Tab 编辑: 每个打开的文件一个 Tab, 各自独立保留 内容/未保存(dirty)/保存进度/WYSIWYG 态.
// key = entry.abs_path (同一数据源下唯一; 切换数据源时全部关闭, 不存在跨源同 key).
type EditorTab = {
  key: string
  entry: Entry
  fileData: FileContent | null
  loading: boolean
  error: string
  // doc = 该 Tab 编辑器当前内容; dirty = doc 与磁盘 content 不一致. 保存成功复位 dirty.
  doc: string
  dirty: boolean
  saving: boolean
  saveError: string
  saveOk: boolean
  mdPreview: boolean
  htmlPreview: boolean
}

// 中栏 (含头部工具栏) 的两套固定配色 — 与对应 CodeMirror 主题背景严格匹配, 独立于全局主题.
// dark 取 oneDark 背景的前景色族; light 取白底深字. 这样头部工具栏与编辑区视觉一体.
const main_text_color_dark = '#c9c9c9'
const CODE_SKINS: Record<CodeSkinKey, { bg: string; fg: string; muted: string; border: string; accent: string; hover: string }> = {
  dark: { bg: '#121419', fg: main_text_color_dark, muted: '#7d8799', border: '#1f222a', accent: main_text_color_dark, hover: 'hover:bg-white/10' },
  light: { bg: '#ffffff', fg: '#2c2c2c', muted: '#9a9a9a', border: '#e6e6e6', accent: '#2563eb', hover: 'hover:bg-black/5' },
}
const CODE_SKIN_STORAGE_KEY = 'mobius:ui:code-editor-skin'
function loadCodeSkin(): CodeSkinKey {
  try {
    const v = localStorage.getItem(CODE_SKIN_STORAGE_KEY)
    return v === 'light' ? 'light' : 'dark'
  } catch { return 'dark' }
}

// 自动换行持久化: 默认关 (一行就是一行, 长行横向滚动), Alt+Z / 工具栏按钮切换.
const CODE_WORD_WRAP_STORAGE_KEY = 'mobius:ui:code-editor-word-wrap'
function loadCodeWordWrap(): boolean {
  try { return localStorage.getItem(CODE_WORD_WRAP_STORAGE_KEY) === '1' } catch { return false }
}

export function CodeConversationPane({ projectId, bindPath, vscodeWebUrl, sessionId, sessionDeviceId, variant = 'page', mode = 'workspace', openFileRequest }: CodeConversationPaneProps) {
  const { formatName } = useRemoteDeviceNames()
  const compact = variant === 'sidebar'
  const blueprint = mode === 'blueprint'
  const isMobile = useIsMobile()
  // 移动端 + 侧栏变体: 文件树 / 编辑器 二选一全宽展示 (适合手机的单列交互),
  // 而不是桌面端并排的 190px 树 + 窄编辑器. 打开文件时切到编辑器, 点「返回」回到文件树.
  const mobileListMode = isMobile && compact
  const [mobileShowTree, setMobileShowTree] = useState(true)
  const [fileTreeHidden, setFileTreeHidden] = useState(false)
  // 保留文件树挂载及栏宽；手机仍使用原有的列表 / 编辑器切换。
  const hideFileTree = fileTreeHidden && !isMobile
  // 蓝图变体的树根: <HIDDEN_FOLDER_NAME>/blueprints (相对 bind_path); 工作区模式仍为项目根.
  const treeRoot = blueprint ? `/${HIDDEN_FOLDER_NAME}/blueprints` : '/'
  const desktop = getDesktopBridge()
  const isDesktop = !!desktop?.isDesktop
  // 蓝图只存在于中枢 bind_path 下, 忽略 localStorage 里保存的本地/远程选择, 强制中枢源.
  const [source, setSourceState] = useState<FileSource>(() => blueprint ? 'hub' : loadFileSource(projectId))
  const [localBindPath, setLocalBindPath] = useState('')
  const [localPathBusy, setLocalPathBusy] = useState(false)
  const [remoteSources, setRemoteSources] = useState<ProjectRemoteFileSource[]>([])
  const [remoteSourcesLoaded, setRemoteSourcesLoaded] = useState(false)
  const [remoteAccessStatus, setRemoteAccessStatus] = useState<Record<string, string>>({})
  useEffect(() => { setRemoteAccessStatus({}) }, [projectId, sessionId, sessionDeviceId])
  const [remoteSourcesError, setRemoteSourcesError] = useState('')
  const manualRemoteRef = useRef(false)
  useEffect(() => { manualRemoteRef.current = false }, [projectId, sessionId, sessionDeviceId])
  const [remoteSourcesVersion, setRemoteSourcesVersion] = useState(0)
  const [remoteAddOpen, setRemoteAddOpen] = useState(false)
  const [remoteName, setRemoteName] = useState(() => loadRemoteMachine(projectId))
  // 远程根目录: 用户改过的覆盖值 (空 = 用项目注册的 remote_path) 与内联编辑态。
  const [remoteRoot, setRemoteRoot] = useState(() => loadRemoteRoot(projectId, loadRemoteMachine(projectId)))
  // Backend-resolved absolute root. Bridge metadata may only contain ".", while
  // file.list resolves it against the reverse client's cwd.
  const [resolvedRemoteRoot, setResolvedRemoteRoot] = useState('')
  const [remoteRootEditing, setRemoteRootEditing] = useState(false)
  const [remoteRootDraft, setRemoteRootDraft] = useState('')
  const [remoteRootError, setRemoteRootError] = useState('')

  // ★ 代码区明暗: 独立于全局主题, 自带持久化.
  const [skin, setSkin] = useState<CodeSkinKey>(() => loadCodeSkin())
  const toggleSkin = useCallback(() => {
    setSkin(prev => {
      const next = prev === 'dark' ? 'light' : 'dark'
      try { localStorage.setItem(CODE_SKIN_STORAGE_KEY, next) } catch { /* 静默 */ }
      return next
    })
  }, [])
  // ★ 自动换行: 默认关 (一行就是一行), Alt+Z 或工具栏按钮切换, 自带持久化 (仅 CodeMirror 代码编辑器生效).
  const [wordWrap, setWordWrap] = useState<boolean>(() => loadCodeWordWrap())
  const toggleWordWrap = useCallback(() => {
    setWordWrap(prev => {
      const next = !prev
      try { localStorage.setItem(CODE_WORD_WRAP_STORAGE_KEY, next ? '1' : '0') } catch { /* 静默 */ }
      return next
    })
  }, [])
  const cc = CODE_SKINS[skin]
  // ----- 文件树状态 (复用 ProjectFilesCard 的 loadDir/toggleDir 逻辑) -----
  const [dirs, setDirs] = useState<Record<string, DirState>>({})
  const [expanded, setExpanded] = useState<Set<string>>(new Set([treeRoot]))
  const [rootLoaded, setRootLoaded] = useState(false)
  const [rootError, setRootError] = useState('')
  const treeLoadKeyRef = useRef('')
  // 蓝图变体: 初始加载只自动打开第一张蓝图一次 (树重建/目录初始化后复位).
  const blueprintAutoOpenedRef = useRef(false)
  const restoringBlueprintRef = useRef('')
  const [filter, setFilter] = useState('')
  const [showFileFilter, setShowFileFilter] = useState(false)

  const toggleFileFilter = useCallback(() => {
    if (showFileFilter) setFilter('')
    setShowFileFilter(visible => !visible)
  }, [showFileFilter])

  // ----- 代码浏览/编辑状态 (多 Tab) -----
  const [tabs, setTabs] = useState<EditorTab[]>([])
  const [activeKey, setActiveKey] = useState('')
  const [openRequest, setOpenRequest] = useState<OpenFileRequest | null>(null)
  // tabs 镜像: 异步流程 (保存/重命名前自动保存) 里读最新 doc, 不受闭包过期影响.
  const tabsRef = useRef<EditorTab[]>([])
  tabsRef.current = tabs
  // 双击/连点同一文件时 React 尚未重渲染, 用该集合挡住重复开 Tab.
  const openingRef = useRef<Set<string>>(new Set())
  // 每个 Tab 的 CodeMirror 实例 (Tab 保活 => 撤销栈/滚动保留); Tab 切回可见时 requestMeasure.
  const editorViewsRef = useRef<Map<string, EditorView>>(new Map())
  // 从磁盘刷新当前文件中 (按钮转圈 + 防重复点击).
  // Reloading the active file from disk (spinner + re-entry guard)
  const [reloading, setReloading] = useState(false)

  // 局部更新某个 Tab 的字段 (函数式 patch 可读旧值).
  const patchTab = useCallback((key: string, patch: Partial<EditorTab> | ((tab: EditorTab) => Partial<EditorTab>)) => {
    setTabs(prev => prev.map(t => t.key === key ? { ...t, ...(typeof patch === 'function' ? patch(t) : patch) } : t))
  }, [])

  // 当前激活 Tab (派生); selected/fileData/dirty 等别名保持旧渲染代码可读.
  const activeTab = useMemo(() => tabs.find(t => t.key === activeKey) || null, [tabs, activeKey])
  const selected: Entry | null = activeTab?.entry || null
  const fileData: FileContent | null = activeTab?.fileData || null
  const dirty = !!activeTab?.dirty
  const saving = !!activeTab?.saving
  const saveError = activeTab?.saveError || ''
  const saveOk = !!activeTab?.saveOk
  const mdPreview = !!activeTab?.mdPreview
  const anyDirty = tabs.some(t => t.dirty)

  // 蓝图面板在工位上是「填满父容器」的固定分区 (高度=父容器, 宽度=父容器):
  // 左树与预览各自铺满并内部滚动, 面板本身不随内容增高/缩短.

  // ----- 右键菜单 / 文件操作状态 (设计文档 §9) -----
  // writable: 数据源是否可写 (hub 用 bind_path_writable; local 默认 true, 写权限由主进程 W_OK 兜底)。
  const [writable, setWritable] = useState(true)
  const [menu, setMenu] = useState<{ x: number; y: number; target: FileTreeTarget | null; blankDirRelPath?: string } | null>(null)
  // 应用内文件剪贴板 (页面生命周期内有效, 不写 localStorage; 切换项目/数据源清空)。
  const [clipboard, setClipboard] = useState<FileClipboardItem | null>(null)
  const [rename, setRename] = useState<{ target: FileTreeTarget; submitting?: boolean; error?: string } | null>(null)
  const [creating, setCreating] = useState<{ kind: FileCreateKind; parentPath: string; name: string; submitting?: boolean; error?: string } | null>(null)
  // 正在粘贴的目录集合, 同一目录禁止并发粘贴 (设计文档 §15)。
  const [pastingDirs, setPastingDirs] = useState<Set<string>>(new Set())
  // 正在移动的源条目集合, 同一源禁止并发移动 (设计同 pastingDirs)。
  const [movingRels, setMovingRels] = useState<Set<string>>(new Set())
  const [toast, setToast] = useState<{ text: string; kind: 'info' | 'error' } | null>(null)
  const toastTimerRef = useRef<number | null>(null)

  const selectedRemote = useMemo(
    () => remoteSources.find(remote => remote.name === remoteName) || null,
    [remoteName, remoteSources],
  )

  useEffect(() => {
    // 蓝图变体固定中枢源, 不拉远程算力清单.
    if (blueprint) return
    let cancelled = false
    setRemoteSourcesLoaded(false)
    setRemoteSourcesError('')
    const q = sessionQuery(sessionId)
    api(`/api/projects/${projectId}/remote-file-sources${q ? `?${q}` : ''}`)
      .then((data: any) => {
        if (cancelled) return
        const rows = Array.isArray(data?.remotes) ? data.remotes.filter((row: any) => row?.name) : []
        setRemoteSources(rows)
        // 会话绑定的 bridge 设备恒在列表首位 (后端标 bridge:true), 自动挂载且第一优先。
        const bridgeName = rows[0]?.bridge === true ? rows[0].name : ''
        setRemoteName(current => {
          const stored = loadRemoteMachine(projectId)
          const next = manualRemoteRef.current && rows.some((row: ProjectRemoteFileSource) => row.name === current)
            ? current
            : bridgeName
            ? bridgeName
            : rows.some((row: ProjectRemoteFileSource) => row.name === current)
              ? current
              : (rows.some((row: ProjectRemoteFileSource) => row.name === stored) ? stored : (rows[0]?.name || ''))
          try {
            if (next) localStorage.setItem(remoteMachineStorageKey(projectId), next)
            else localStorage.removeItem(remoteMachineStorageKey(projectId))
          } catch { /* 静默 */ }
          return next
        })
        // 会话绑定 bridge 设备时, 文件源 (中枢/本地/远程) 默认落到「远程」; 仅在用户从未
        // 显式选择过文件源时生效 (不覆盖已有手动选择)。
        if (bridgeName) {
          let explicitSource = false
          try { explicitSource = localStorage.getItem(fileSourceStorageKey(projectId)) !== null } catch { /* 静默 */ }
          if (!explicitSource) {
            setSourceState('remote')
            try { localStorage.setItem(fileSourceStorageKey(projectId), 'remote') } catch { /* 静默 */ }
          }
        }
        setRemoteSourcesLoaded(true)
      })
      .catch((e: any) => {
        if (cancelled) return
        setRemoteSources([])
        setRemoteSourcesError(e?.message || '读取项目远程算力失败')
        setRemoteSourcesLoaded(true)
      })
    return () => { cancelled = true }
    // sessionDeviceId 也在依赖里: 运行设备一换, 后端注入的 bridge 远程文件源就换了人,
    // 不重拉的话文件树还停在上一台设备的目录上.
  }, [projectId, remoteSourcesVersion, sessionId, sessionDeviceId, blueprint])

  // 运行设备变了 → 文件树跟着走 (强绑定).
  // 远程文件源是「会话绑定的设备」这一条线, 用户换设备就是要换工作机; 设备变了还留在
  // 上一台机器的目录上, 看着像没切换成功. 绑了设备就落到「远程」(由上面的 bridge 优先
  // 规则选中新设备); 解绑回中枢就落回「中枢」—— 这时远程源里已经没有这台设备了,
  // 硬留在「远程」会选到一个空值.
  const prevDeviceIdRef = useRef<string | undefined>(sessionDeviceId)
  useEffect(() => {
    const prev = prevDeviceIdRef.current
    prevDeviceIdRef.current = sessionDeviceId
    if (prev === undefined || prev === sessionDeviceId) return
    const next: FileSource = sessionDeviceId ? 'remote' : 'hub'
    setSourceState(next)
    try { localStorage.setItem(fileSourceStorageKey(projectId), next) } catch { /* 静默 */ }
  }, [sessionDeviceId, projectId])

  // 切换远程机器时换用该机器记住的根目录覆盖值 (按 项目+机器 隔离), 并退出编辑态。
  // Switching remote machines swaps in that machine's remembered root and leaves edit mode
  useEffect(() => {
    setRemoteRoot(remoteName ? loadRemoteRoot(projectId, remoteName) : '')
    setResolvedRemoteRoot('')
    setRemoteRootEditing(false)
    setRemoteRootError('')
  }, [projectId, remoteName])

  // 远端接口统一带上用户覆盖的根目录 (空则不传, 后端回落项目注册的 remote_path)。
  // Every remote API call carries the overridden root; when empty the backend falls back to remote_path
  const effectiveRemoteRoot = resolvedRemoteRoot || remoteRoot
  const remoteRootParam = effectiveRemoteRoot ? `&root=${encodeURIComponent(effectiveRemoteRoot)}` : ''

  // 提交用户输入的远程目录: 留空 = 恢复默认 (项目注册的 remote_path)。
  // Commit the typed remote dir; an empty value restores the project's registered remote_path
  const commitRemoteRoot = useCallback(() => {
    const next = remoteRootDraft.trim()
    if (next.split(/[\\/]/).some(part => part === '.' || part === '..')) {
      setRemoteRootError('远程目录不能包含 . 或 ..')
      return
    }
    if (next === remoteRoot) { setRemoteRootEditing(false); setRemoteRootError(''); return }
    // 换目录会重建文件树并关闭全部 Tab, 有未保存修改时先确认
    // Changing the dir rebuilds the tree and closes all tabs, so confirm unsaved edits first
    if (anyDirty && !window.confirm(`有 ${tabs.filter(t => t.dirty).length} 个文件存在未保存的修改，更改远程目录将丢弃。确定更改？`)) return
    setRemoteRoot(next)
    setResolvedRemoteRoot('')
    try {
      if (next) localStorage.setItem(remoteRootStorageKey(projectId, remoteName), next)
      else if (remoteName) localStorage.removeItem(remoteRootStorageKey(projectId, remoteName))
    } catch { /* 静默 */ }
    setRemoteRootEditing(false)
    setRemoteRootError('')
  }, [anyDirty, tabs, projectId, remoteName, remoteRoot, remoteRootDraft])

  const loadDir = useCallback(async (relPath: string) => {
    if (source === 'remote') setRemoteAccessStatus(prev => ({ ...prev, [remoteName]: 'checking' }))
    setDirs(prev => ({ ...prev, [relPath]: { ...prev[relPath], loading: true, error: undefined } }))
    try {
      const data = source === 'local'
        ? await desktop?.listProjectLocalFiles?.(projectId, relPath)
        : source === 'remote'
          ? await api(`/api/projects/${projectId}/remote-files?remote=${encodeURIComponent(remoteName)}&path=${encodeURIComponent(relPath)}${remoteRootParam}${sessionId ? `&session=${encodeURIComponent(sessionId)}` : ''}`)
          : await api(`/api/projects/${projectId}/files?path=${encodeURIComponent(relPath)}`)
      if (source === 'local' && !data?.ok) throw new Error(data?.error || '加载本地文件失败')
      if (source === 'remote') setRemoteAccessStatus(prev => ({ ...prev, [remoteName]: 'connected' }))
      if (relPath === treeRoot) {
        setRootError('')
        setRootLoaded(true)
        if (source === 'local') {
          setLocalBindPath(data?.bind_path || '')
          // 本地数据源默认可写 (主进程 IPC 用 W_OK 兜底真实权限)。
          setWritable(!!data?.bind_path)
          if (!data?.bind_path) setRootError('未绑定本地工作路径')
        } else if (source === 'remote') {
          setResolvedRemoteRoot(typeof data?.absolute_root_path === 'string' ? data.absolute_root_path : '')
          // 远程文件正文可通过 aimux 保存；树级复制/移动/重命名暂不开放。
          setWritable(false)
          if (!remoteName) setRootError('当前项目未注册远程算力')
        } else {
          // 中枢: 用后端返回的 bind_path_writable 决定粘贴/重命名是否可用。
          setWritable(!!data?.bind_path_writable)
          if (!data.bind_path) setRootError('项目未绑定路径')
        }
      }
      setDirs(prev => ({ ...prev, [relPath]: { loading: false, entries: data.entries || [] } }))
    } catch (e: any) {
      if (source === 'remote') {
        const offline = /连接已失效|not found in ~\/\.ssh\/config or bridge registry|remote_disconnected/i.test(e?.message || '')
        setRemoteAccessStatus(prev => ({ ...prev, [remoteName]: offline ? 'offline' : 'unknown' }))
      }
      setDirs(prev => ({ ...prev, [relPath]: { loading: false, error: e?.message || '加载失败' } }))
      if (relPath === treeRoot) { setRootLoaded(true); setRootError(e?.message || '加载失败') }
    }
  }, [desktop, projectId, remoteName, remoteRootParam, source, sessionId, treeRoot])

  useEffect(() => {
    let cancelled = false
    if (!isDesktop) { setSourceState(current => current === 'local' ? 'hub' : current); setLocalBindPath(''); return }
    desktop?.getProjectLocalPath?.(projectId)
      .then(path => { if (!cancelled) setLocalBindPath(path || '') })
      .catch(() => { if (!cancelled) setLocalBindPath('') })
    return () => { cancelled = true }
  }, [desktop, isDesktop, projectId])

  // 关闭全部 Tab (切换数据源/项目时调用; 调用方负责先确认未保存修改).
  const clearEditorState = useCallback(() => {
    setTabs([])
    setActiveKey('')
    editorViewsRef.current.clear()
  }, [])

  useEffect(() => {
    if (source === 'remote' && !remoteSourcesLoaded) return
    const treeLoadKey = source === 'remote'
      ? `${projectId}\0${source}\0${remoteName}\0${remoteRoot}\0${remoteSourcesError}\0${treeRoot}`
      : `${projectId}\0${source}\0${treeRoot}`
    // 远程清单加载等旁路状态不应重建当前文件树，否则会清掉刚由文件卡片打开的 Tab
    // Side-state such as remote inventory loading must not rebuild the active tree and erase a card-opened tab
    if (treeLoadKeyRef.current === treeLoadKey) return
    treeLoadKeyRef.current = treeLoadKey
    blueprintAutoOpenedRef.current = false
    if (source === 'remote' && (!remoteName || remoteSourcesError)) {
      setDirs({})
      setExpanded(new Set([treeRoot]))
      setRootLoaded(true)
      setRootError(remoteSourcesError || '当前项目未注册远程算力')
      clearEditorState()
      return
    }
    setDirs({})
    setExpanded(new Set([treeRoot]))
    setRootLoaded(false)
    setRootError('')
    setFilter('')
    clearEditorState()
    loadDir(treeRoot)
  }, [loadDir, clearEditorState, remoteName, remoteSourcesError, remoteSourcesLoaded, source, treeRoot])

  // 蓝图变体: 根目录就绪后自动展开并加载全部一级目录 (module 层), 二级树一屏即完整清单.
  // Blueprint variant: auto-expand every first-level dir once the root loads
  useEffect(() => {
    if (!blueprint) return
    const entries = dirs[treeRoot]?.entries
    if (!entries) return
    const children = entries
      .filter(e => e.type === 'dir')
      .map(e => treeRoot === '/' ? `/${e.name}` : `${treeRoot}/${e.name}`)
    setExpanded(prev => {
      let changed = false
      const next = new Set(prev)
      for (const p of children) { if (!next.has(p)) { next.add(p); changed = true } }
      return changed ? next : prev
    })
    for (const p of children) { if (!dirs[p]) loadDir(p) }
  }, [blueprint, treeRoot, dirs, loadDir])

  const toggleDir = (relPath: string) => {
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(relPath)) next.delete(relPath)
      else { next.add(relPath); if (!dirs[relPath]) loadDir(relPath) }
      return next
    })
  }

  // 统一位置选择 (原「中枢/本地/远程」tab 与「远程机器」下拉合并后唯一入口):
  // 值为 LOCATION_HUB / LOCATION_LOCAL 或远程机器名, 一次完成来源与机器切换。
  // Unified location picker after merging the source tabs into the select: one value
  // switches both the file source and the remote machine, with a single unsaved-confirm
  const chooseLocation = useCallback((next: string) => {
    const nextSource: FileSource = next === LOCATION_HUB ? 'hub' : (next === LOCATION_LOCAL ? 'local' : 'remote')
    if (nextSource === 'local' && !isDesktop) return
    if (nextSource === source && (nextSource !== 'remote' || next === remoteName)) return
    if (anyDirty) {
      const action = nextSource === source ? '切换远程机器' : '切换文件来源'
      if (!window.confirm(`有 ${tabs.filter(t => t.dirty).length} 个文件存在未保存的修改，${action}将丢弃。确定切换？`)) return
    }
    if (nextSource !== source) {
      setSourceState(nextSource)
      try { localStorage.setItem(fileSourceStorageKey(projectId), nextSource) } catch { /* 静默 */ }
    }
    if (nextSource === 'remote' && next && next !== remoteName) {
      setRemoteName(next)
      try { localStorage.setItem(remoteMachineStorageKey(projectId), next) } catch { /* 静默 */ }
    }
  }, [anyDirty, tabs, isDesktop, projectId, remoteName, source])

  const chooseLocalPath = useCallback(async () => {
    if (!desktop?.pickDirectory || !desktop.confirmProjectPath) return
    const picked = await desktop.pickDirectory()
    if (!picked) return
    setLocalPathBusy(true)
    setRootError('')
    try {
      const result = await desktop.confirmProjectPath(projectId, picked)
      if (!result?.ok) throw new Error(result?.error || '绑定本地路径失败')
      setLocalBindPath(picked)
      if (source === 'local') {
        setDirs({})
        setExpanded(new Set(['/']))
        setRootLoaded(false)
        clearEditorState()
        loadDir('/')
      }
    } catch (e: any) {
      setRootError(e?.message || '绑定本地路径失败')
    } finally {
      setLocalPathBusy(false)
    }
  }, [clearEditorState, desktop, loadDir, projectId, source])

  const onSelectFile = useCallback(async (entry: Entry) => {
    if (entry.type !== 'file') return
    const key = entry.abs_path
    // 移动端单列交互: 选中文件后从「文件树」切到「编辑器」全宽
    if (mobileListMode) setMobileShowTree(false)
    // 已打开的文件 → 仅激活对应 Tab (内容/未保存修改都留在各自 Tab 里, 不再需要切换确认)
    if (tabsRef.current.some(t => t.key === key) || openingRef.current.has(key)) {
      setActiveKey(key)
      return
    }
    openingRef.current.add(key)
    const tab: EditorTab = {
      key,
      entry,
      fileData: null,
      loading: true,
      error: '',
      doc: '',
      dirty: false,
      saving: false,
      saveError: '',
      saveOk: false,
      mdPreview: false,
      htmlPreview: /\.html?$/i.test(entry.name),
    }
    // ✨ 同步写 ref + state: 双击/连点在同一渲染周期内也不会开出重复 Tab
    tabsRef.current = [...tabsRef.current, tab]
    setTabs(tabsRef.current)
    setActiveKey(key)
    try {
      const root = source === 'local' ? localBindPath : bindPath
      const rel = source === 'remote' ? (entry.rel_path || '/') : relPathUnderBind(entry.abs_path, root)
      const data = source === 'local'
        ? await desktop?.readProjectLocalFile?.(projectId, rel)
        : source === 'remote'
          ? await api(`/api/projects/${projectId}/remote-file?remote=${encodeURIComponent(remoteName)}&path=${encodeURIComponent(rel)}${remoteRootParam}${sessionId ? `&session=${encodeURIComponent(sessionId)}` : ''}`)
          : await api(`/api/projects/${projectId}/file?path=${encodeURIComponent(rel)}`)
      if (source === 'local' && !data?.ok) throw new Error(data?.error || '读取本地文件失败')
      // Tab 可能已在读取期间被关闭: patchTab 对不存在的 key 是 no-op
      patchTab(key, { loading: false, fileData: data as FileContent, doc: (data as FileContent).content || '' })
      if (restoringBlueprintRef.current === key) restoringBlueprintRef.current = ''
    } catch (e: any) {
      if (blueprint && restoringBlueprintRef.current === key) {
        restoringBlueprintRef.current = ''
        blueprintAutoOpenedRef.current = false
        try { localStorage.removeItem(blueprintStorageKey(projectId)) } catch {}
        setTabs(previous => previous.filter(tab => tab.key !== key))
        setActiveKey(previous => previous === key ? '' : previous)
        return
      }
      patchTab(key, { loading: false, error: e?.message || '读取文件失败' })
    } finally {
      openingRef.current.delete(key)
    }
  }, [desktop, projectId, bindPath, localBindPath, remoteName, remoteRootParam, source, sessionId, patchTab, mobileListMode, blueprint])

  // 蓝图变体: 仅初始加载时自动打开第一张蓝图 (根下直连 .html 优先, 否则第一个 module 的首张),
  // 打开即有内容, 消除右侧大片空白; 用户手动关掉全部 Tab 后不再强开.
  // Blueprint variant: open the first blueprint once on initial load so the reader never lands on a blank pane
  useEffect(() => {
    if (!blueprint || !rootLoaded || openFileRequest || openRequest || blueprintAutoOpenedRef.current || tabsRef.current.length > 0) return
    let rememberedPath: string | null = null
    try { rememberedPath = blueprintRelativePath(localStorage.getItem(blueprintStorageKey(projectId)) || '', bindPath, HIDDEN_FOLDER_NAME) } catch {}
    if (rememberedPath) {
      blueprintAutoOpenedRef.current = true
      restoringBlueprintRef.current = `${bindPath.replace(/\/$/, '')}/${rememberedPath}`
      setOpenRequest({ projectId, path: rememberedPath })
      return
    }
    const rootEntries = dirs[treeRoot]?.entries
    if (!rootEntries) return
    const isHtml = (e: Entry | undefined | null): e is Entry => !!e && e.type === 'file' && /\.html?$/i.test(e.name)
    const children = rootEntries.filter(e => e.type === 'dir').map(e => `${treeRoot}/${e.name}`)
    const target = rootEntries.find(isHtml)
      || children.map(p => (dirs[p]?.entries || []).find(isHtml)).find(Boolean)
    if (target) { blueprintAutoOpenedRef.current = true; void onSelectFile(target) }
  }, [blueprint, rootLoaded, openFileRequest, openRequest, projectId, bindPath, treeRoot, dirs, onSelectFile])

  useEffect(() => {
    if (!blueprint) return
    const tab = tabs.find(candidate => candidate.key === activeKey)
    if (!tab || tab.loading || tab.error) return
    const path = blueprintRelativePath(tab.entry.abs_path, bindPath, HIDDEN_FOLDER_NAME)
    if (path) {
      try { localStorage.setItem(blueprintStorageKey(projectId), path) } catch {}
    }
  }, [blueprint, projectId, bindPath, tabs, activeKey])

  useEffect(() => {
    if (blueprint) return
    const onOpen = (event: Event) => {
      const request = (event as CustomEvent<OpenFileRequest>).detail
      if (!request || request.projectId !== projectId || (request.sessionId && request.sessionId !== sessionId)) return
      setOpenRequest(request)
    }
    window.addEventListener('mobius:open-file-in-sidebar', onOpen)
    return () => window.removeEventListener('mobius:open-file-in-sidebar', onOpen)
  }, [projectId, sessionId, blueprint])

  // The chat shell keeps this request in state so lazy mounting cannot lose it.
  useEffect(() => {
    if (openFileRequest) setOpenRequest(openFileRequest)
  }, [openFileRequest])

  useEffect(() => {
    if (!openRequest || openRequest.projectId !== projectId || (openRequest.sessionId && openRequest.sessionId !== sessionId)) return
    // 蓝图变体只认中枢蓝图文件, 远程打开请求直接丢弃.
    if (blueprint && (openRequest.remote || !blueprintRelativePath(openRequest.path, bindPath, HIDDEN_FOLDER_NAME))) { setOpenRequest(null); return }
    const nextSource: FileSource = openRequest.remote ? 'remote' : 'hub'
    const targetRemote = openRequest.remote || ''
    const needsSourceChange = nextSource !== source || (nextSource === 'remote' && targetRemote !== remoteName)
    if (anyDirty && needsSourceChange && !window.confirm('有未保存的修改，切换文件来源将丢弃。确定切换？')) {
      setOpenRequest(null)
      return
    }
    if (anyDirty && needsSourceChange) clearEditorState()
    if (nextSource !== source) {
      setRootLoaded(false)
      setSourceState(nextSource)
      try { localStorage.setItem(fileSourceStorageKey(projectId), nextSource) } catch { /* 静默 */ }
      return
    }
    if (nextSource === 'remote' && targetRemote !== remoteName) {
      setRootLoaded(false)
      setRemoteName(targetRemote)
      try { localStorage.setItem(remoteMachineStorageKey(projectId), targetRemote) } catch { /* 静默 */ }
      return
    }
    if (nextSource === 'remote') {
      const root = openRequest.root || ''
      if (root !== remoteRoot) {
        setRootLoaded(false)
        setRemoteRoot(root)
        setResolvedRemoteRoot('')
        try {
          if (root) localStorage.setItem(remoteRootStorageKey(projectId, targetRemote), root)
          else localStorage.removeItem(remoteRootStorageKey(projectId, targetRemote))
        } catch { /* 静默 */ }
        return
      }
    }
    // 文件树初始化会清空编辑状态；等根目录就绪后再开文件，避免懒加载侧栏把目标 Tab 擦掉
    // Tree initialization clears editor state, so wait for its root before opening the requested tab
    if (!rootLoaded) return
    setOpenRequest(null)
    const path = openRequest.path
    if (nextSource === 'remote' && (openRequest.path.startsWith('/') || openRequest.path.split(/[\\/]/).some(part => part === '..'))) {
      setOpenRequest(null)
      return
    }
    const entry: Entry = {
      name: path.split('/').filter(Boolean).pop() || path,
      type: 'file',
      size: null,
      modified: '',
      abs_path: nextSource === 'remote' ? path : (path.startsWith('/') ? path : `${bindPath.replace(/\/$/, '')}/${path}`),
      ...(nextSource === 'remote' ? { rel_path: `/${path}` } : {}),
    }
    void onSelectFile(entry)
  }, [openRequest, projectId, sessionId, anyDirty, source, remoteName, remoteRoot, rootLoaded, bindPath, onSelectFile, clearEditorState, blueprint])

  // 关闭 Tab: 有未保存修改先确认; 关闭的是当前 Tab 时激活右侧相邻 (无则左侧) Tab.
  const closeTab = useCallback((key: string) => {
    const list = tabsRef.current
    const tab = list.find(t => t.key === key)
    if (!tab) return
    if (tab.dirty && !window.confirm(`「${tab.entry.name}」有未保存的修改，关闭将丢弃。确定关闭？`)) return
    editorViewsRef.current.delete(key)
    const idx = list.findIndex(t => t.key === key)
    const rest = list.filter(t => t.key !== key)
    tabsRef.current = rest
    setTabs(rest)
    if (activeKey === key) setActiveKey(rest[Math.min(idx, rest.length - 1)]?.key || '')
  }, [activeKey])

  // 保存指定 Tab: 写回磁盘, 复位该 Tab dirty. 返回是否成功 (供 Ctrl+S 与 重命名/移动前自动保存共用).
  const saveTabByKey = useCallback(async (key: string): Promise<boolean> => {
    const tab = tabsRef.current.find(t => t.key === key)
    if (!tab || !tab.fileData || !tab.dirty || tab.saving) return false
    const { entry, doc } = tab
    patchTab(key, { saving: true, saveError: '', saveOk: false })
    try {
      const root = source === 'local' ? localBindPath : bindPath
      const rel = source === 'remote' ? (entry.rel_path || tab.fileData.path || '/') : relPathUnderBind(entry.abs_path, root)
      if (source === 'local') {
        const result = await desktop?.writeProjectLocalFile?.(projectId, rel, doc)
        if (!result?.ok) throw new Error(result?.error || '保存本地文件失败')
      } else if (source === 'remote') {
        await api(`/api/projects/${projectId}/remote-file${sessionId ? `?session=${encodeURIComponent(sessionId)}` : ''}`, {
          method: 'POST',
          body: JSON.stringify({ remote: remoteName, path: rel, content: doc, root: effectiveRemoteRoot || undefined }),
        })
      } else {
        await api(`/api/projects/${projectId}/file`, {
          method: 'POST',
          body: JSON.stringify({ path: rel, content: doc }),
        })
      }
      // ✨ 保存成功: 复位 dirty, 磁盘基准内容更新为刚写入的 doc
      patchTab(key, t => ({
        saving: false,
        dirty: false,
        saveOk: true,
        saveError: '',
        fileData: t.fileData ? { ...t.fileData, content: doc, size: new Blob([doc]).size } : t.fileData,
      }))
      window.setTimeout(() => patchTab(key, t => (t.saveOk ? { saveOk: false } : {})), 1500)
      return true
    } catch (e: any) {
      patchTab(key, { saving: false, saveError: e?.message || '保存失败' })
      return false
    }
  }, [desktop, projectId, bindPath, localBindPath, remoteName, effectiveRemoteRoot, source, sessionId, patchTab])

  // 保存当前激活 Tab (Ctrl+S / 工具栏保存按钮).
  const save = useCallback((): Promise<boolean> => saveTabByKey(activeKey), [activeKey, saveTabByKey])

  // Tab 从 hidden 切回可见时让 CodeMirror 重新测量 (display:none 期间测得高度为 0, 不刷新会空白/错位).
  useEffect(() => {
    editorViewsRef.current.get(activeKey)?.requestMeasure()
  }, [activeKey])

  /*
   * 重命名/移动节点后迁移受影响的编辑 Tab: 按 abs_path 前缀把 Tab 的 entry/fileData
   * 路径与 key 迁到新位置, activeKey 与 CodeMirror 实例表同步换 key (编辑器不重建).
   */
  const remapTabsForNodeMove = useCallback((nodeOldAbs: string, nodeNewAbs: string, oldRel: string, newRel: string, newName: string) => {
    const remapAbs = (abs: string): string | null => {
      if (abs === nodeOldAbs) return nodeNewAbs
      if (abs.startsWith(nodeOldAbs + '/') || abs.startsWith(nodeOldAbs + '\\')) return nodeNewAbs + abs.slice(nodeOldAbs.length)
      return null
    }
    const remapRel = (rel: string): string => {
      if (rel === oldRel) return newRel
      if (rel.startsWith(oldRel + '/')) return newRel + rel.slice(oldRel.length)
      return rel
    }
    setTabs(prev => prev.map(tab => {
      const nextAbs = remapAbs(tab.entry.abs_path)
      if (!nextAbs) return tab
      const isSelf = tab.entry.abs_path === nodeOldAbs
      return {
        ...tab,
        key: nextAbs,
        entry: { ...tab.entry, name: isSelf ? newName : tab.entry.name, abs_path: nextAbs },
        fileData: tab.fileData
          ? { ...tab.fileData, name: isSelf ? newName : tab.fileData.name, path: remapRel(tab.fileData.path), abs_path: nextAbs }
          : tab.fileData,
      }
    }))
    setActiveKey(cur => remapAbs(cur) || cur)
    // editorViewsRef 的 key 同步迁移 (value 是同一 EditorView 实例)
    for (const [k, view] of Array.from(editorViewsRef.current.entries())) {
      const nk = remapAbs(k)
      if (nk) { editorViewsRef.current.delete(k); editorViewsRef.current.set(nk, view) }
    }
  }, [])

  // Ctrl/Cmd+S 拦截: 触发保存, 阻止浏览器默认另存对话框.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
        e.preventDefault()
        e.stopPropagation()
        if (dirty && !saving) save()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [dirty, saving, save])

  const openInVscode = () => {
    if (source !== 'hub' || !vscodeWebUrl || !bindPath || !selected) return
    const url = buildVscodeUrl(vscodeWebUrl, bindPath, selected.abs_path)
    if (url) window.open(url, '_blank', 'noopener,noreferrer')
  }

  // 离开页面 (关闭/路由切换) 时任一 Tab 有未保存改动, 浏览器原生提示.
  useEffect(() => {
    if (!anyDirty) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [anyDirty])

  // ===== 右键菜单数据源 (统一 hub REST / local IPC, 设计文档 §10) =====
  const fileSource = useMemo<ProjectFileSource>(() => {
    const root = source === 'local' ? localBindPath : (source === 'remote' ? (remoteRoot || selectedRemote?.remote_path || '.') : bindPath)
    if (source === 'local' && desktop && desktop.copyProjectLocalEntry && desktop.downloadProjectLocalFile && desktop.renameProjectLocalEntry) {
      return new LocalProjectFileSource(projectId, root, writable, desktop as DesktopFileBridge)
    }
    if (source === 'remote') return new RemoteProjectFileSource(projectId, root, remoteName, sessionId, effectiveRemoteRoot || undefined)
    return new HubProjectFileSource(projectId, root, writable)
  }, [source, localBindPath, selectedRemote, remoteRoot, effectiveRemoteRoot, bindPath, writable, projectId, desktop, remoteName, sessionId])

  const showToast = useCallback((text: string, kind: 'info' | 'error' = 'info') => {
    setToast({ text, kind })
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => setToast(null), kind === 'error' ? 5000 : 2400)
  }, [])
  useEffect(() => () => { if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current) }, [])

  // 异常归一成 { code, msg }。CANCELLED 静默 (保存对话框取消等)。
  function opErrorMessage(e: unknown): { code?: FileOperationErrorCode; msg: string } {
    if (e instanceof FileOperationError) return { code: e.code, msg: e.message || errorCodeToMessage(e.code) }
    return { msg: (e as Error)?.message || '操作失败' }
  }

  // 局部刷新某目录 (复用 loadDir, 保留 expanded/选中/滚动)。
  const refreshDir = useCallback(async (relPath: string) => { await loadDir(relPath) }, [loadDir])
  const refreshTree = useCallback(async () => {
    setRemoteSourcesVersion(version => version + 1)
    const paths = Array.from(expanded)
    if (!paths.includes(treeRoot)) paths.unshift(treeRoot)
    await Promise.all(paths.map(path => loadDir(path)))
  }, [expanded, loadDir, treeRoot])

  // 刷新当前文件: 从磁盘重新读取内容并覆盖 Tab (有未保存修改先确认丢弃).
  // Reload the active file from disk, confirming before discarding unsaved edits
  const reload = useCallback(async () => {
    const tab = tabsRef.current.find(t => t.key === activeKey)
    if (!tab || tab.loading || tab.saving || reloading) return
    if (tab.dirty && !window.confirm(`「${tab.entry.name}」有未保存的修改，刷新将丢弃。确定刷新？`)) return
    const key = tab.key
    const entry = tab.entry
    setReloading(true)
    try {
      const root = source === 'local' ? localBindPath : bindPath
      const rel = source === 'remote' ? (entry.rel_path || tab.fileData?.path || '/') : relPathUnderBind(entry.abs_path, root)
      const data = source === 'local'
        ? await desktop?.readProjectLocalFile?.(projectId, rel)
        : source === 'remote'
          ? await api(`/api/projects/${projectId}/remote-file?remote=${encodeURIComponent(remoteName)}&path=${encodeURIComponent(rel)}${remoteRootParam}${sessionId ? `&session=${encodeURIComponent(sessionId)}` : ''}`)
          : await api(`/api/projects/${projectId}/file?path=${encodeURIComponent(rel)}`)
      if (source === 'local' && !data?.ok) throw new Error(data?.error || '读取本地文件失败')
      // ✨ 用磁盘上的最新内容覆盖该 Tab, 同时清除脏标记与旧提示
      patchTab(key, { fileData: data as FileContent, doc: (data as FileContent).content || '', dirty: false, saveError: '', saveOk: false })
    } catch (e: any) {
      showToast(e?.message || '刷新失败', 'error')
    } finally {
      setReloading(false)
    }
  }, [activeKey, desktop, projectId, bindPath, localBindPath, remoteName, remoteRootParam, source, sessionId, patchTab, reloading, showToast])

  // ── 蓝图变体: 蓝图目录不存在时的「初始化蓝图目录」(mkdir 单层, 逐级创建, 409=已存在视为成功) ──
  const [blueprintInitBusy, setBlueprintInitBusy] = useState(false)
  const [blueprintInitError, setBlueprintInitError] = useState('')
  const initBlueprintRoot = useCallback(async () => {
    if (blueprintInitBusy) return
    setBlueprintInitBusy(true)
    setBlueprintInitError('')
    const mkdirIgnoreConflict = async (parentPath: string, name: string) => {
      try {
        await api(`/api/projects/${projectId}/files/mkdir`, { method: 'POST', body: JSON.stringify({ parentPath, name }) })
      } catch (e: any) {
        if (!String(e?.message || '').includes('已存在')) throw e
      }
    }
    try {
      await mkdirIgnoreConflict('/', HIDDEN_FOLDER_NAME)
      await mkdirIgnoreConflict(`/${HIDDEN_FOLDER_NAME}`, 'blueprints')
      setDirs({})
      setExpanded(new Set([treeRoot]))
      setRootLoaded(false)
      setRootError('')
      blueprintAutoOpenedRef.current = false
      loadDir(treeRoot)
    } catch (e: any) {
      setBlueprintInitError(e?.message || '初始化蓝图目录失败')
    } finally {
      setBlueprintInitBusy(false)
    }
  }, [blueprintInitBusy, projectId, treeRoot, loadDir])

  // 切换项目/数据源立即清空菜单/重命名/内部剪贴板 (设计文档 §9)。
  useEffect(() => {
    setMenu(null); setRename(null); setCreating(null); setClipboard(null); setPastingDirs(new Set())
  }, [projectId, source])

  function targetDirForMenu(target: FileTreeTarget | null, blankDirRelPath?: string): string {
    return blankDirRelPath || targetDirForPaste(target)
  }

  function canPasteIntoDir(targetDir: string): { ok: boolean; reason?: string } {
    if (!clipboard) return { ok: false, reason: '剪贴板为空' }
    if (!writable) return { ok: false, reason: '当前数据源只读' }
    if (clipboard.projectId !== projectId || clipboard.source !== source) {
      return { ok: false, reason: '暂不支持跨项目或跨数据源粘贴' }
    }
    if (clipboard.type === 'dir' && (clipboard.relPath === targetDir || targetDir.startsWith(clipboard.relPath + '/'))) {
      return { ok: false, reason: '不能将目录复制到自身或其子目录' }
    }
    return { ok: true }
  }

  async function onCopyAbs(target: FileTreeTarget) {
    const ok = await copyTextToClipboard(target.entry.abs_path)
    const label = source === 'local' ? '本地' : (source === 'remote' ? '远程' : '中枢')
    showToast(ok ? `已复制${label}绝对路径` : '浏览器未允许访问剪贴板，请手动复制', ok ? 'info' : 'error')
  }
  function onCopy(target: FileTreeTarget) {
    setClipboard({ projectId, source, relPath: target.relPath, type: target.entry.type, name: target.entry.name })
    showToast(`已复制「${target.entry.name}」，请选择目标目录粘贴`)
  }
  async function onDownload(target: FileTreeTarget) {
    // 大文件预警 (>100MB), 设计文档 §8.1/§15。
    const size = target.entry.size
    if (size !== null && size > 100 * 1024 * 1024) {
      if (!window.confirm(`文件较大（${formatSize(size)}），确认下载？`)) return
    }
    showToast(`正在下载「${target.entry.name}」`)
    try {
      await fileSource.downloadFile(target.relPath)
    } catch (e) {
      const { code, msg } = opErrorMessage(e)
      if (code === 'CANCELLED') return
      showToast(msg, 'error')
      if (code === 'NOT_FOUND') refreshDir(target.parentRelPath)
    }
  }
  async function onPaste(target: FileTreeTarget | null, blankDirRelPath?: string) {
    if (!clipboard) return
    const targetDir = targetDirForMenu(target, blankDirRelPath)
    if (pastingDirs.has(targetDir)) return // 同一目录禁止并发粘贴
    setPastingDirs(prev => new Set(prev).add(targetDir))
    try {
      const res = await fileSource.copyEntry(clipboard.relPath, targetDir)
      await refreshDir(targetDir)
      showToast(`已复制到「${res.path || targetDir}」`)
    } catch (e) {
      const { code, msg } = opErrorMessage(e)
      if (code !== 'CANCELLED') showToast(msg, 'error')
      if (code === 'NOT_FOUND') refreshDir(targetDir)
      // 失败不清空剪贴板, 允许修正目标后重试 (设计文档 §9)。
    } finally {
      setPastingDirs(prev => { const n = new Set(prev); n.delete(targetDir); return n })
    }
  }
  function onStartRename(target: FileTreeTarget) {
    setRename({ target })
  }
  function onStartCreate(kind: FileCreateKind, target: FileTreeTarget | null, blankDirRelPath?: string) {
    if (!writable) return
    setCreating({ kind, parentPath: targetDirForMenu(target, blankDirRelPath), name: '' })
  }
  async function onSubmitCreate() {
    if (!creating || creating.submitting) return
    const name = creating.name.trim()
    if (!isNameValidClient(name)) {
      setCreating(prev => prev ? { ...prev, error: '名称不合法' } : prev)
      return
    }
    setCreating(prev => prev ? { ...prev, submitting: true, error: undefined } : prev)
    try {
      const res = await fileSource.createEntry(creating.parentPath, name, creating.kind)
      await refreshDir(creating.parentPath)
      if (creating.kind === 'dir') {
        setExpanded(prev => new Set([...Array.from(prev), creating.parentPath]))
      }
      setCreating(null)
      showToast(`已创建「${res.name || name}」`)
    } catch (e) {
      const { code, msg } = opErrorMessage(e)
      if (code === 'CANCELLED') { setCreating(null); return }
      setCreating(prev => prev ? { ...prev, submitting: false, error: msg } : prev)
      showToast(msg, 'error')
      if (code === 'NOT_FOUND') refreshDir(creating.parentPath)
    }
  }
  async function onSubmitRename(newNameRaw: string) {
    const target = rename?.target
    if (!target) return
    const newName = newNameRaw.trim()
    if (!isNameValidClient(newName)) { setRename(r => (r ? { ...r, error: '名称不合法' } : r)); return }
    if (newName === target.entry.name) { setRename(null); return }
    // 重命名节点本身或其子树内有未保存修改的 Tab: 先逐个保存; 任一失败则中止 (设计文档 §18.3)。
    for (const tab of tabsRef.current.filter(t => t.dirty && isUnderNodeAbs(t.entry.abs_path, target.entry.abs_path))) {
      const saved = await saveTabByKey(tab.key)
      if (!saved) {
        setRename(r => (r ? { ...r, submitting: false, error: '保存未完成，已取消重命名' } : r))
        showToast('保存未完成，已取消重命名', 'error')
        return
      }
    }
    setRename(r => (r ? { ...r, submitting: true, error: undefined } : r))
    try {
      const res = await fileSource.renameEntry(target.relPath, newName)
      await applyRename(target, res)
      setRename(null)
      showToast(`已重命名为「${res.name}」`)
    } catch (e) {
      const { code, msg } = opErrorMessage(e)
      if (code === 'CANCELLED') { setRename(null); return }
      setRename(r => (r ? { ...r, submitting: false, error: msg } : r))
      showToast(msg, 'error')
      if (code === 'NOT_FOUND') refreshDir(target.parentRelPath)
    }
  }
  // 重命名成功后同步状态: 刷新父目录; 目录迁移 expanded/dirs 缓存; 受影响 Tab 迁移路径 (编辑器不重建, 保留撤销栈)。
  async function applyRename(target: FileTreeTarget, res: { path: string; name: string }) {
    const oldRel = target.relPath
    const newRel = res.path
    const isDir = target.entry.type === 'dir'
    await refreshDir(target.parentRelPath)
    if (isDir) {
      setExpanded(prev => migrateExpandedPaths(prev, oldRel, newRel))
      setDirs(prev => {
        const next: Record<string, DirState> = {}
        for (const [k, v] of Object.entries(prev)) {
          if (k === oldRel) next[newRel] = v
          else if (k.startsWith(oldRel + '/')) next[newRel + k.slice(oldRel.length)] = v
          else next[k] = v
        }
        return next
      })
    }
    // 被重命名节点本身或其子树内的 Tab -> 迁移 entry/fileData 路径与 Tab key
    const oldAbs = target.entry.abs_path
    const sepIdx = Math.max(oldAbs.lastIndexOf('/'), oldAbs.lastIndexOf('\\'))
    const nodeNewAbs = sepIdx >= 0 ? oldAbs.slice(0, sepIdx + 1) + res.name : res.name
    remapTabsForNodeMove(oldAbs, nodeNewAbs, oldRel, newRel, res.name)
  }

  // 移动成功后同步状态: 刷新新旧父目录; 目录迁移 expanded/dirs 缓存; 受影响 Tab 用 root + newRel
  // 计算新绝对路径 (跨目录移动, 不同于 rename 的同父目录假设)。
  async function applyMove(target: FileTreeTarget, res: { path: string; name: string }) {
    const oldRel = target.relPath
    const newRel = res.path
    const isDir = target.entry.type === 'dir'
    const oldParent = target.parentRelPath
    const newParent = dirnameRel(newRel)
    await refreshDir(oldParent)
    if (newParent !== oldParent) await refreshDir(newParent)
    setExpanded(prev => new Set([...Array.from(prev), newParent]))
    if (isDir) {
      setExpanded(prev => migrateExpandedPaths(prev, oldRel, newRel))
      setDirs(prev => {
        const next: Record<string, DirState> = {}
        for (const [k, v] of Object.entries(prev)) {
          if (k === oldRel) next[newRel] = v
          else if (k.startsWith(oldRel + '/')) next[newRel + k.slice(oldRel.length)] = v
          else next[k] = v
        }
        return next
      })
    }
    const root = (source === 'local' ? localBindPath : bindPath).replace(/\/+$/, '')
    remapTabsForNodeMove(target.entry.abs_path, root + newRel, oldRel, newRel, res.name)
  }

  // 拖拽移动: 客户端前置校验 -> 必要时先保存当前编辑文件 -> fileSource.moveEntry -> applyMove。
  async function onMoveEntry(source0: FileTreeTarget, targetDir: string) {
    if (!source0) return
    const srcRel = source0.relPath
    const srcName = source0.entry.name
    // 不能移动到自身/子目录; 已在目标目录则视为无操作 (与服务端语义一致)。
    if (source0.entry.type === 'dir' && (targetDir === srcRel || targetDir.startsWith(srcRel + '/'))) {
      showToast('不能移动到自身或其子目录', 'error'); return
    }
    if (dirnameRel(srcRel) === targetDir) { showToast(`「${srcName}」已在该目录中`); return }
    if (movingRels.has(srcRel)) return
    // 移动节点本身或其祖先目录前, 子树内 Tab 若有未保存改动先逐个保存 (路径将变化, 避免写回旧路径)。
    for (const tab of tabsRef.current.filter(t => t.dirty && isUnderNodeAbs(t.entry.abs_path, source0.entry.abs_path))) {
      const saved = await saveTabByKey(tab.key)
      if (!saved) { showToast('保存未完成，已取消移动', 'error'); return }
    }
    setMovingRels(prev => new Set(prev).add(srcRel))
    try {
      const res = await fileSource.moveEntry(srcRel, targetDir)
      await applyMove(source0, res)
      showToast(`已移动「${srcName}」`)
    } catch (e) {
      const { code, msg } = opErrorMessage(e)
      if (code !== 'CANCELLED') showToast(msg, 'error')
      if (code === 'NOT_FOUND') { await refreshDir(source0.parentRelPath); if (targetDir !== source0.parentRelPath) await refreshDir(targetDir) }
    } finally {
      setMovingRels(prev => { const n = new Set(prev); n.delete(srcRel); return n })
    }
  }

  // 内联重命名渲染器 (传给 FileTreeLevel)。
  const renderRenameInput = (target: FileTreeTarget) => (
    <InlineRenameInput
      defaultName={target.entry.name}
      submitting={rename?.target?.relPath === target.relPath ? rename.submitting : undefined}
      error={rename?.target?.relPath === target.relPath ? rename.error : undefined}
      onSubmit={(v: string) => onSubmitRename(v)}
      onCancel={() => setRename(null)}
    />
  )

  // 构建右键菜单项 (设计文档 §5.1, §5.3)。target=null 为目录空白区域, blankDirRelPath 缺省时落根目录。
  function buildMenuItems(target: FileTreeTarget | null, blankDirRelPath?: string): ContextMenuItem[] {
    const iconCls = 'w-3.5 h-3.5 flex-shrink-0'
    const createDisabled = !writable || source !== 'hub'
    const createDisabledReason = source === 'remote'
      ? '远程文件当前仅支持浏览与编辑'
      : (!writable ? '只读数据源' : (source !== 'hub' ? '本地文件创建暂未接入桌面端' : undefined))
    const createItems: ContextMenuItem[] = [
      { type: 'item', key: 'createFile', label: '新建文件', icon: <FilePlus2 className={iconCls} />,
        disabled: createDisabled, disabledReason: createDisabledReason,
        onRun: () => onStartCreate('file', target, blankDirRelPath) },
      { type: 'item', key: 'createDir', label: '新建目录', icon: <FolderPlus className={iconCls} />,
        disabled: createDisabled, disabledReason: createDisabledReason,
        onRun: () => onStartCreate('dir', target, blankDirRelPath) },
    ]
    if (!target) {
      const targetDir = targetDirForMenu(null, blankDirRelPath)
      const paste = canPasteIntoDir(targetDir)
      return [
        ...createItems,
        { type: 'separator' },
        {
        type: 'item', key: 'paste', label: '粘贴', icon: <ClipboardPaste className={iconCls} />,
        disabled: !paste.ok || pastingDirs.has(targetDir),
        disabledReason: !paste.ok ? paste.reason : (pastingDirs.has(targetDir) ? '正在粘贴…' : undefined),
        onRun: () => onPaste(null, blankDirRelPath),
      }]
    }
    const type = target.entry.type
    const paste = canPaste(clipboard, target, projectId, source, writable)
    const targetDir = targetDirForPaste(target)
    return [
      ...createItems,
      { type: 'separator' },
      { type: 'item', key: 'download', label: '下载', icon: <Download className={iconCls} />,
        disabled: type === 'dir',
        disabledReason: type === 'dir' ? '目录打包下载将在后续版本支持' : undefined,
        onRun: () => onDownload(target) },
      { type: 'separator' },
      { type: 'item', key: 'copy', label: '复制', icon: <Copy className={iconCls} />, onRun: () => onCopy(target) },
      { type: 'item', key: 'paste', label: '粘贴', icon: <ClipboardPaste className={iconCls} />,
        disabled: !paste.ok || pastingDirs.has(targetDir),
        disabledReason: !paste.ok ? paste.reason : (pastingDirs.has(targetDir) ? '正在粘贴…' : undefined),
        onRun: () => onPaste(target) },
      { type: 'separator' },
      { type: 'item', key: 'copyAbs', label: '复制绝对路径', icon: <FolderTree className={iconCls} />, onRun: () => onCopyAbs(target) },
      { type: 'separator' },
      { type: 'item', key: 'rename', label: '重命名', icon: <Pencil className={iconCls} />,
        disabled: !writable, disabledReason: source === 'remote' ? '远程文件当前仅支持浏览与编辑' : (!writable ? '只读数据源' : undefined),
        onRun: () => onStartRename(target) },
    ]
  }

  function openTreeContextMenu(e: React.MouseEvent, target: FileTreeTarget | null, blankDirRelPath?: string) {
    // 节点右键阻止冒泡, 根空白区域在此打开 (target=null)。
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: e.clientX, y: e.clientY, target, blankDirRelPath })
  }

  // 文件浏览器默认宽度 ≈ 视口 18%, 留够空间给代码编辑 + 对话.
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const filesDefaultWidth = Math.max(180, Math.min(320, Math.floor(vw * 0.18)))
  // 中栏代码编辑器宽度可拖拽 (ResizablePanel side=left → 手柄贴其右缘 = 与右栏 ChatArea 的分界;
  // 拖动即调整代码区与对话区的相对宽度, 解决「原生文件编辑器下无法调整对话区大小」).
  // 上限给左栏文件树(至多 360)+右栏对话区(至少 280)留出空间, 避免拖到一端挤死另一端.
  const codeEditorMinWidth = 320
  const codeEditorMaxWidth = Math.max(codeEditorMinWidth + 160, vw - 360 - 280)
  const codeEditorDefaultWidth = Math.max(codeEditorMinWidth, Math.min(codeEditorMaxWidth, Math.floor(vw * 0.44)))
  const configuredRemoteRoot = remoteRoot || selectedRemote?.remote_path || ''
  const activeRootPath = source === 'local'
    ? localBindPath
    : (source === 'remote'
      ? (resolvedRemoteRoot
        || (isAbsoluteRemotePath(configuredRemoteRoot)
          ? configuredRemoteRoot
          : (rootLoaded && rootError ? '远程绝对路径解析失败' : '正在解析远程绝对路径…')))
      : bindPath)
  // 是否为可预览的 Markdown 文件 (非二进制/未截断) — 控制右上角预览切换按钮的显示.
  const mdFile = !!selected && /\.(md|markdown)$/i.test(selected.name) && !!fileData && !fileData.binary && !fileData.truncated
  const htmlFile = !!selected && /\.html?$/i.test(selected.name) && !!fileData && !fileData.binary && !fileData.truncated
  // 收起文件树后的「显示文件列表」恢复入口: 有打开文件时并进标签栏最左侧 (不再单独占一行),
  // 没有标签栏时退回原来的独立一行, 保证入口始终在.
  // Restore button for the collapsed file tree: merged into the left edge of the tab bar when
  // tabs exist (no dedicated row), falling back to its own row when there are no tabs.
  function renderShowFileTreeButton(inTabBar: boolean) {
    return (
      <button
        type="button"
        onClick={() => setFileTreeHidden(false)}
        title="显示文件列表"
        aria-label="显示文件列表"
        aria-expanded={false}
        autoFocus
        className={inTabBar
          ? `inline-flex h-8 flex-shrink-0 items-center gap-1.5 border-r px-2 text-[length:var(--fs-sm)] transition-colors ${cc.hover}`
          : `inline-flex h-6 items-center gap-1.5 rounded px-1.5 text-[length:var(--fs-sm)] transition-colors ${cc.hover}`}
        style={{
          color: cc.fg,
          ...(inTabBar ? { borderColor: cc.border } : {}),
        }}
      >
        <PanelLeftOpen className="h-3.5 w-3.5" strokeWidth={1.8} />
        显示文件列表
      </button>
    )
  }

  return (
    <div className={blueprint ? 'flex h-full min-h-0 w-full' : `contents${mobileListMode ? (mobileShowTree ? ' cc-mobile-list' : ' cc-mobile-editor') : ''}`}>
      {/* ===== 左: 文件浏览器 ===== */}
      <ResizablePanel
        storageKey={`mobius:ui:${blueprint ? 'blueprint-tree' : (compact ? 'easy-files-tree' : 'split:cc-files')}:${projectId}`}
        defaultWidth={compact ? 190 : filesDefaultWidth}
        minWidth={compact ? 140 : 160}
        maxWidth={compact ? 300 : 360}
        side="left"
        // 简易模式文件侧栏嵌在右侧抽屉里, 内层文件树不能再抽屉化 (否则作为关闭的抽屉渲染到屏幕外)
        noMobileDrawer={compact}
        className="border-r flex flex-col"
        style={{ borderColor: 'var(--border-color)', background: 'var(--bg-primary)', ...(hideFileTree ? { display: 'none' } : {}) }}>
        <div className="flex h-8 flex-shrink-0 items-center gap-1.5 border-b px-2.5" style={{ borderColor: 'var(--border-color)' }}>
          <FileCode2 className="w-3.5 h-3.5 flex-shrink-0" style={{ color: 'var(--accent-primary)' }} />
          <span className="truncate text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }} title={activeRootPath}>
            {blueprint ? '项目蓝图' : (source === 'local' ? '本地文件' : (source === 'remote' ? `远程文件${remoteName ? ` · ${formatName(remoteName)}` : ''}` : '中枢文件'))}
          </span>
          <div className="flex-1" />
          <button
            type="button"
            onClick={toggleFileFilter}
            title={showFileFilter ? '隐藏文件名过滤' : '过滤文件名'}
            aria-label={showFileFilter ? '隐藏文件名过滤' : '过滤文件名'}
            aria-pressed={showFileFilter}
            className="inline-flex h-6 w-6 flex-shrink-0 items-center justify-center rounded transition-colors hover:bg-[var(--bg-card-hover)]"
            style={{ color: showFileFilter ? 'var(--accent-primary)' : 'var(--text-muted)' }}
          >
            <Search className="h-3.5 w-3.5" strokeWidth={1.8} />
          </button>
          <button
            type="button"
            onClick={refreshTree}
            disabled={!rootLoaded}
            title="刷新文件列表"
            aria-label="刷新文件列表"
            className="inline-flex h-6 w-6 flex-shrink-0 items-center justify-center rounded transition-colors hover:bg-[var(--bg-card-hover)] disabled:cursor-not-allowed disabled:opacity-45"
            style={{ color: 'var(--text-muted)' }}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${dirs['/']?.loading ? 'animate-spin' : ''}`} strokeWidth={1.8} />
          </button>
          {!isMobile && (
            <button
              type="button"
              onClick={() => setFileTreeHidden(true)}
              title="隐藏文件列表"
              aria-label="隐藏文件列表"
              aria-expanded={true}
              className="inline-flex h-6 w-6 flex-shrink-0 items-center justify-center rounded transition-colors hover:bg-[var(--bg-card-hover)]"
              style={{ color: 'var(--text-muted)' }}
            >
              <PanelLeftClose className="h-3.5 w-3.5" strokeWidth={1.8} />
            </button>
          )}
        </div>
        {/* 蓝图变体隐藏位置选择 (固定中枢源), 改显蓝图路径提示 */}
        {!blueprint && (
        <div className="flex-shrink-0 border-b px-2 py-1.5" style={{ borderColor: 'var(--border-color)' }} data-tour="workspace-file-source-tabs">
            {/* 文件位置统一入口: 中枢 / 本地(桌面) / 远程机器 合并在同一个下拉框 (原 tab 行已并入) */}
            <div className="flex items-center gap-1.5">
              <select
                value={source === 'remote' ? remoteName : (source === 'local' ? LOCATION_LOCAL : LOCATION_HUB)}
                onChange={event => { manualRemoteRef.current = true; chooseLocation(event.target.value) }}
                aria-label="文件来源"
                data-tour="workspace-remote-machine-select"
                className="h-7 min-w-0 flex-1 rounded-md border px-2 text-[length:var(--fs-sm)] focus:outline-none"
                style={{ background: 'var(--input-bg)', borderColor: 'var(--input-border)', color: 'var(--text-primary)' }}
              >
                <option value={LOCATION_HUB}>中枢</option>
                {isDesktop && <option value={LOCATION_LOCAL}>本地</option>}
                <optgroup label="远程机器">
                  {!remoteSourcesLoaded && <option value="" disabled>加载中…</option>}
                  {remoteSourcesLoaded && remoteSources.length === 0 && <option value="" disabled>未注册远程机器</option>}
                  {remoteSources.map(remote => (
                    <option key={remote.name} value={remote.name}>
                      {formatName(remote.name)} · {({ connected: '在线', offline: '离线', checking: '检测中', unknown: '未检测' } as Record<string, string>)[remoteAccessStatus[remote.name] || 'unknown']}
                    </option>
                  ))}
                </optgroup>
              </select>
              <button
                type="button"
                onClick={() => setRemoteAddOpen(true)}
                title="打开项目设置 · 添加远程算力"
                aria-label="打开项目设置 · 添加远程算力"
                data-tour="workspace-remote-machine-add"
                className="inline-flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md border transition-colors hover:bg-[var(--bg-card-hover)]"
                style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={1.8} />
              </button>
            </div>
            <div className="mt-1.5 flex items-center gap-1.5">
              {source === 'remote' && remoteRootEditing ? (
                <input
                  autoFocus
                  value={remoteRootDraft}
                  onChange={event => { setRemoteRootDraft(event.target.value); setRemoteRootError('') }}
                  onKeyDown={event => {
                    if (event.key === 'Enter') { event.preventDefault(); commitRemoteRoot() }
                    else if (event.key === 'Escape') { event.preventDefault(); setRemoteRootEditing(false); setRemoteRootError('') }
                  }}
                  placeholder="留空用默认目录, 回车确认"
                  aria-label="远程目录"
                  className="h-6 min-w-0 flex-1 rounded-md border px-1.5 font-mono text-[length:var(--fs-xs)] focus:outline-none"
                  style={{ background: 'var(--input-bg)', borderColor: 'var(--input-border)', color: 'var(--text-primary)' }}
                />
              ) : (
                <div className="min-w-0 flex-1 overflow-hidden whitespace-nowrap font-mono text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }} title={activeRootPath || undefined}>
                  {activeRootPath
                    ? <MiddleEllipsisPath value={activeRootPath} />
                    : (source === 'local' ? '未绑定本地工作路径' : (source === 'remote' ? '未配置远程工作路径' : '未绑定项目路径'))}
                </div>
              )}
              {source === 'remote' && (remoteRootEditing ? (
                <button
                  type="button"
                  onClick={commitRemoteRoot}
                  className="inline-flex h-6 flex-shrink-0 items-center gap-1 rounded-md border px-1.5 text-[length:var(--fs-xs)] transition-colors hover:bg-[var(--bg-card-hover)]"
                  style={{ borderColor: 'var(--accent-primary)', color: 'var(--text-primary)' }}
                  title="保存远程目录 (留空恢复默认)"
                >
                  <Check className="h-3 w-3" />
                  确定
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => { setRemoteRootDraft(activeRootPath === '默认登录目录' ? '' : (activeRootPath || '')); setRemoteRootError(''); setRemoteRootEditing(true) }}
                  disabled={!remoteName}
                  className="inline-flex h-6 flex-shrink-0 items-center gap-1 rounded-md border px-1.5 text-[length:var(--fs-xs)] transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-50"
                  style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}
                  title={remoteRoot ? '更改远程目录' : '选择远程目录'}
                >
                  <FolderOpen className="h-3 w-3" />
                  {remoteRoot ? '更改' : '选择'}
                </button>
              ))}
              {source === 'local' && (
                <button
                  type="button"
                  onClick={chooseLocalPath}
                  disabled={localPathBusy}
                  className="inline-flex h-6 flex-shrink-0 items-center gap-1 rounded-md border px-1.5 text-[length:var(--fs-xs)] transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-50"
                  style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}
                  title={localBindPath ? '更改本地绑定路径' : '选择本地绑定路径'}
                >
                  {localPathBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <FolderOpen className="h-3 w-3" />}
                  {localBindPath ? '更改' : '选择'}
                </button>
              )}
            </div>
            {source === 'remote' && remoteRootError && (
              <div className="mt-1 text-[length:var(--fs-xs)] text-red-400">{remoteRootError}</div>
            )}
          </div>
        )}
        {blueprint && !rootError && (
          <div className="flex-shrink-0 border-b px-2.5 py-1.5 text-[length:var(--fs-xs)] leading-4" style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}>
            {`${HIDDEN_FOLDER_NAME}/blueprints · 会话内让智能体「制作蓝图」或右键新建`}
          </div>
        )}
        {/* 文件名搜索过滤 (仅覆盖已展开加载过的目录) */}
        {showFileFilter && (
          <div className="flex-shrink-0 border-b px-2 py-1.5" style={{ borderColor: 'var(--border-color)' }}>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2" style={{ color: 'var(--text-muted)' }} />
              <input
                autoFocus
                value={filter}
                onChange={e => setFilter(e.target.value)}
                placeholder="过滤文件名…"
                className="h-7 w-full rounded-md border pl-7 pr-6 text-[length:var(--fs-md)] focus:outline-none"
                style={{ background: 'var(--input-bg)', borderColor: 'var(--input-border)', color: 'var(--text-primary)' }}
              />
              {filter && (
                <button type="button" onClick={() => setFilter('')} className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 hover:bg-[var(--bg-card-hover)]" style={{ color: 'var(--text-muted)' }}>
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>
        )}
        <div
          className="flex-1 overflow-y-auto px-1.5 py-1.5"
          onContextMenu={(e) => openTreeContextMenu(e, null)}
        >
          {!rootLoaded ? (
            <div className="text-[length:var(--fs-md)] py-4 text-center" style={{ color: 'var(--text-muted)' }}>加载中...</div>
          ) : rootError ? (
            blueprint ? (
              /* 蓝图目录缺失/加载失败的专属空态: 引导初始化目录或交给智能体生成 */
              <div className="flex flex-col items-center justify-center gap-2 px-5 py-10 text-center" style={{ color: 'var(--text-muted)' }}>
                <DraftingCompass className="w-8 h-8" strokeWidth={1.5} />
                <div className="text-[length:var(--fs-lg)]" style={{ color: 'var(--text-primary)' }}>暂无项目蓝图</div>
                <div className="text-[length:var(--fs-sm)] leading-5 max-w-[300px]">
                  {`蓝图是给人类快速阅读的项目设计文稿，存放于 ${HIDDEN_FOLDER_NAME}/blueprints/<模块>/<名称>.html。在会话中让智能体「制作 XX 蓝图」即可生成，也可初始化目录后手动创建。`}
                </div>
                {blueprintInitError && (
                  <div className="text-[length:var(--fs-sm)] text-red-400">{blueprintInitError}</div>
                )}
                {rootError && rootError !== 'Not found' && (
                  <div className="text-[length:var(--fs-sm)] text-amber-400">{rootError}</div>
                )}
                <div className="mt-1 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={initBlueprintRoot}
                    disabled={blueprintInitBusy}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-blue-500 px-3 text-[length:var(--fs-md)] text-white transition-colors hover:bg-blue-600 disabled:opacity-50"
                  >
                    {blueprintInitBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FolderPlus className="w-3.5 h-3.5" />}
                    初始化蓝图目录
                  </button>
                  <button
                    type="button"
                    onClick={() => loadDir(treeRoot)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[length:var(--fs-md)] transition-colors hover:bg-[var(--bg-card-hover)]"
                    style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    重试
                  </button>
                </div>
              </div>
            ) : (
            <div className="px-2 py-4 text-center">
              <div className="text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>{rootError}</div>
              {source === 'local' && isDesktop && (
                <button
                  type="button"
                  onClick={chooseLocalPath}
                  disabled={localPathBusy}
                  className="mt-2 inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-[length:var(--fs-sm)] transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-50"
                  style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}
                >
                  {localPathBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FolderOpen className="h-3.5 w-3.5" />}
                  选择本地路径
                </button>
              )}
            </div>
            )
          ) : (
            <FilteredFileTree
              dirs={dirs}
              expanded={expanded}
              onToggleDir={toggleDir}
              onSelectFile={onSelectFile}
              selectedAbsPath={selected?.abs_path}
              filter={filter}
              rootRelPath={treeRoot}
              onContextMenu={(e, target) => openTreeContextMenu(e, target)}
              onBlankContextMenu={(e, relPath) => openTreeContextMenu(e, null, relPath)}
              renamingRelPath={rename?.target.relPath}
              renderRenameInput={renderRenameInput}
              onMoveEntry={writable ? onMoveEntry : undefined}
            />
          )}
        </div>
      </ResizablePanel>

      {/* ===== 中: 代码编辑器 (明暗独立于全局主题, 用 cc 固定配色).
            page: width 可拖拽 (ResizablePanel side=left, 手柄贴右缘 = 与右栏 ChatArea 的分界)
                  → 用户可在此调整代码区与对话区(右栏)的相对宽度.
            sidebar: fill 模式占满侧栏剩余宽度 (宽度调整由外层侧栏面板承担),
                     宽度记忆与 page 模式分开, 互不污染. ===== */}
      <ResizablePanel
        fill={compact}
        storageKey={`mobius:ui:${blueprint ? 'blueprint-editor' : (compact ? 'easy-files-editor' : 'split:cc-editor')}:${projectId}`}
        defaultWidth={compact ? 0 : codeEditorDefaultWidth}
        minWidth={compact ? 0 : codeEditorMinWidth}
        maxWidth={compact ? 0 : codeEditorMaxWidth}
        side="left"
        // 简易模式文件侧栏嵌在底部抽屉里, 编辑器也不能抽屉化 —— 否则作为关闭的抽屉渲染到屏幕外,
        // 只看到文件树看不到文件内容 (与左侧文件浏览器同款 noMobileDrawer 处理).
        noMobileDrawer={compact}
        className="flex flex-col"
        // 蓝图变体: 预览区吃掉文件树之外的剩余宽度, 否则固定宽度会在卡片右侧留一条空带
        // Blueprint variant: the preview swallows the width left over by the tree, so no empty strip
        style={{ background: cc.bg, color: cc.fg, ...(blueprint ? { flexGrow: 1, flexBasis: 0, maxWidth: 'none' } : {}) }}
      >
        {/* 文件树收起且没有任何打开文件 (无标签栏) 时才单独占一行; 有标签栏时按钮并到其最左侧. */}
        {hideFileTree && tabs.length === 0 && (
          <div className="flex h-8 flex-shrink-0 items-center border-b px-2" style={{ borderColor: cc.border }}>
            {renderShowFileTreeButton(false)}
          </div>
        )}
        {/* 移动端单列交互: 从编辑器返回文件树 (顶部左侧返回按钮) */}
        {mobileListMode && (
          <button
            type="button"
            onClick={() => setMobileShowTree(true)}
            aria-label="返回文件列表"
            title="返回文件列表"
            className="inline-flex h-8 flex-shrink-0 items-center gap-1 border-b px-2 text-[length:var(--fs-md)] transition-colors hover:bg-[var(--bg-card-hover)]"
            style={{ color: 'var(--text-secondary)', borderColor: cc.border }}
          >
            <ChevronLeft className="h-4 w-4" strokeWidth={2} />
            文件
          </button>
        )}
        {/* ★ 多 Tab 标签栏: 每个打开的文件一个 Tab; 点击切换, 中键或 × 关闭, 圆点 = 未保存 */}
        {tabs.length > 0 && (
          <div
            className="flex h-8 flex-shrink-0 items-stretch border-b"
            style={{ borderColor: cc.border, background: skin === 'dark' ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.03)' }}
          >
            {/* 「显示文件列表」固定在标签栏最左侧 (不随 Tab 横向滚动). */}
            {hideFileTree && renderShowFileTreeButton(true)}
            <div
              role="tablist"
              aria-label="打开的文件"
              className="flex min-w-0 flex-1 items-stretch overflow-x-auto"
            >
              {tabs.map(tab => {
                const isActive = tab.key === activeKey
                return (
                  <div
                    key={tab.key}
                    role="tab"
                    aria-selected={isActive}
                    title={tab.entry.abs_path}
                    onClick={() => setActiveKey(tab.key)}
                    // ✨ 中键关闭必须在 mousedown 处理: 标签多到横向溢出后容器可滚动, Chromium 会在 auxclick 之前于 mousedown 启动中键自动滚动手势并吞掉事件, auxclick 收不到 → 这里 preventDefault 阻止手势并按下即关 (VS Code 同款做法).
                    // ✨ Middle-click close must be handled on mousedown: once tabs overflow and the bar scrolls, Chromium starts the autoscroll gesture on mousedown before auxclick and swallows the event → preventDefault here to stop it and close on press (same approach as VS Code).
                    onMouseDown={e => { if (e.button === 1) { e.preventDefault(); closeTab(tab.key) } }}
                    className={`group relative flex min-w-0 max-w-[220px] flex-shrink-0 cursor-pointer select-none items-center gap-1.5 border-r pl-2.5 pr-1.5 transition-colors ${cc.hover}`}
                    style={{
                      borderColor: cc.border,
                      background: isActive ? cc.bg : undefined,
                      color: isActive ? cc.fg : cc.muted,
                      boxShadow: isActive ? 'inset 0 2px 0 0 #3b82f6' : undefined,
                    }}
                  >
                    <FileTypeIcon name={tab.entry.name} className="h-4 w-4" />
                    <span className="truncate text-[length:var(--fs-md)]">{tab.entry.name}</span>
                    {tab.dirty && (
                      <span className="h-1.5 w-1.5 flex-shrink-0 rounded-full group-hover:opacity-0" style={{ background: cc.accent }} title="已修改未保存" />
                    )}
                    <button
                      type="button"
                      onClick={e => { e.stopPropagation(); closeTab(tab.key) }}
                      title="关闭标签页"
                      aria-label={`关闭 ${tab.entry.name}`}
                      className={`inline-flex h-4 w-4 flex-shrink-0 items-center justify-center rounded transition-opacity ${cc.hover} ${tab.dirty ? 'opacity-0 group-hover:opacity-100' : 'opacity-60 hover:opacity-100'}`}
                      style={{ color: isActive ? cc.fg : cc.muted }}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {/* 头部工具栏 */}
        <div
          className="flex h-8 flex-shrink-0 items-center gap-1.5 border-b px-2.5"
          style={{ borderColor: cc.border }}
        >
          {selected ? (
            <>
              {/* 文件名已上移到 Tab 标签栏; 这里显示所在目录作定位提示 (根目录文件省略) */}
              {fileData && dirnameRel(fileData.path || '/') !== '/' && (
                <span className="truncate font-mono text-[length:var(--fs-xs)]" style={{ color: cc.muted }} title={selected.abs_path}>
                  {dirnameRel(fileData.path)}
                </span>
              )}
              {fileData && (
                <span className="flex-shrink-0 text-[length:var(--fs-xs)]" style={{ color: cc.muted }}>
                  {formatSize(fileData.size)}{fileData.truncated ? ' · 截断' : ''}
                </span>
              )}
              <div className="flex-1" />
              {saveOk && <span className="flex-shrink-0 text-[length:var(--fs-xs)] text-emerald-400">已保存</span>}
              {saveError && <span className="flex-shrink-0 text-[length:var(--fs-xs)] text-red-400" title={saveError}>保存失败</span>}
              {/* ★ 刷新: 从磁盘重新读取当前文件, 丢弃本 Tab 的未保存修改 (有修改时先确认) */}
              {fileData && (
                <button type="button" onClick={reload} disabled={reloading || saving}
                  title="从磁盘刷新当前文件"
                  className={`inline-flex h-6 w-6 items-center justify-center rounded transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${cc.hover}`}
                  style={{ color: cc.muted }}>
                  <RefreshCw className={`w-3.5 h-3.5 ${reloading ? 'animate-spin' : ''}`} />
                </button>
              )}
              {fileData && !fileData.binary && !fileData.truncated && (
                <button type="button" onClick={save} disabled={!dirty || saving} title="保存 (Ctrl+S)"
                  className={`inline-flex h-6 items-center gap-1 rounded px-1.5 text-[length:var(--fs-sm)] transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${cc.hover}`}
                  style={{ color: dirty ? cc.accent : cc.muted }}>
                  {saving ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
                  保存
                </button>
              )}
              {/* ★ Markdown 编辑模式切换: 源码编辑 <-> 富文本(WYSIWYG)编辑 (仅 .md 文件, 右上角) */}
              {mdFile && (
                <button type="button" onClick={() => activeKey && patchTab(activeKey, t => ({ mdPreview: !t.mdPreview }))}
                  title={mdPreview ? '切换为源码编辑' : '切换为 Markdown 富文本编辑'}
                  className={`inline-flex h-6 items-center gap-1 rounded px-1.5 text-[length:var(--fs-sm)] transition-colors ${cc.hover}`}
                  style={{ color: mdPreview ? cc.accent : cc.muted }}>
                  {mdPreview ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  {mdPreview ? '源码' : '富文本'}
                </button>
              )}
              {htmlFile && (
                <button type="button" onClick={() => activeKey && patchTab(activeKey, t => ({ htmlPreview: !t.htmlPreview }))}
                  title={activeTab?.htmlPreview ? '切换为源码编辑' : '预览 HTML'}
                  className={`inline-flex h-6 items-center gap-1 rounded px-1.5 text-[length:var(--fs-sm)] transition-colors ${cc.hover}`}
                  style={{ color: activeTab?.htmlPreview ? cc.accent : cc.muted }}>
                  {activeTab?.htmlPreview ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  {activeTab?.htmlPreview ? '源码' : '预览'}
                </button>
              )}
              {/* ★ 自动换行开关: 仅代码编辑器 (CodeMirror) 生效, WYSIWYG 富文本模式不显示. Alt+Z 也可切换. */}
              {fileData && !fileData.binary && !fileData.truncated && !(mdFile && mdPreview) && (
                <button type="button" onClick={toggleWordWrap}
                  title={wordWrap ? '自动换行: 开 (Alt+Z 切换)' : '自动换行: 关 (Alt+Z 切换)'}
                  className={`inline-flex h-6 w-6 items-center justify-center rounded transition-colors ${cc.hover}`}
                  style={{ color: wordWrap ? cc.accent : cc.muted }}>
                  <WrapText className="w-3.5 h-3.5" />
                </button>
              )}
              {/* ★ 代码区独立明暗切换 (不随全局主题) */}
              <button type="button" onClick={toggleSkin} title={skin === 'dark' ? '切换为浅色代码区' : '切换为深色代码区'}
                className={`inline-flex h-6 w-6 items-center justify-center rounded transition-colors ${cc.hover}`}
                style={{ color: cc.muted }}>
                {skin === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
              </button>
              {source === 'hub' && vscodeWebUrl && !blueprint && (
                <button type="button" onClick={openInVscode} title="在 VSCode 中打开"
                  className={`inline-flex h-6 w-6 items-center justify-center rounded transition-colors ${cc.hover}`}
                  style={{ color: cc.muted }}>
                  <ExternalLink className="w-3.5 h-3.5" />
                </button>
              )}
            </>
          ) : (
            <span className="text-[length:var(--fs-md)]" style={{ color: cc.muted }}>代码浏览</span>
          )}
        </div>

        {/* 编辑器/占位区: 每个打开的 Tab 一份内容常驻挂载 (仅激活 Tab 可见) — 切换 Tab 保留撤销栈与滚动位置. */}
        <div className="relative flex-1 min-h-0 overflow-hidden" style={{ background: cc.bg }}>
          {tabs.length === 0 ? (
            blueprint ? (
              /* 蓝图空阅读区: 用全局主题配色 (不随代码区固定明暗), 与左侧空态同一气质 */
              <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center" style={{ color: 'var(--text-muted)' }}>
                <DraftingCompass className="w-10 h-10" strokeWidth={1.2} />
                <div className="text-[length:var(--fs-xl)]" style={{ color: 'var(--text-primary)' }}>从左侧选择一张蓝图开始阅读</div>
                <div className="max-w-[420px] text-[length:var(--fs-sm)] leading-6">
                  蓝图是随项目演进不断更新的设计文稿；可切「源码」直接编辑保存，也可在会话中让智能体随时生成新的蓝图。
                </div>
              </div>
            ) : (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center" style={{ color: cc.muted }}>
              <FileCode2 className="w-8 h-8" />
              <div className="text-[length:var(--fs-lg)]" style={{ color: cc.fg }}>从左侧选择一个文件</div>
              <div className="text-[length:var(--fs-sm)]">语法高亮 + 可编辑，Ctrl+S 保存 · 可同时打开多个文件</div>
            </div>
            )
          ) : tabs.map(tab => {
            const isActive = tab.key === activeKey
            const tabMd = /\.(md|markdown)$/i.test(tab.entry.name) && !!tab.fileData && !tab.fileData.binary && !tab.fileData.truncated
            const onDocChange = (val: string) => patchTab(tab.key, t => ({ doc: val, dirty: val !== (t.fileData?.content || ''), saveOk: false }))
            return (
              <div key={tab.key} className={isActive ? 'absolute inset-0' : 'hidden'}>
                {tab.loading ? (
                  <div className="flex h-full flex-col items-center justify-center gap-2" style={{ color: cc.muted }}>
                    <Loader2 className="w-5 h-5 animate-spin" />
                    <div className="text-[length:var(--fs-md)]">正在读取文件…</div>
                  </div>
                ) : tab.error ? (
                  <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center" style={{ color: cc.muted }}>
                    <AlertTriangle className="w-6 h-6 text-amber-400" />
                    <div className="text-[length:var(--fs-md)] text-red-400">{tab.error}</div>
                  </div>
                ) : tab.fileData?.binary ? (
                  source === 'hub' && IMAGE_PREVIEW_RE.test(tab.entry.name) ? (
                    /* 蓝图里的图片资产: 直接显示, 方便核对引用是否指对文件 */
                    /* Image assets referenced by a blueprint: show them so the ref can be checked */
                    <BinaryImagePreview
                      projectId={projectId}
                      relPath={relPathUnderBind(tab.entry.abs_path, bindPath)}
                      name={tab.entry.name}
                      size={tab.fileData.size}
                      background={cc.bg}
                    />
                  ) : (
                    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center" style={{ color: cc.muted }}>
                      <AlertTriangle className="w-6 h-6 text-amber-400" />
                      <div className="text-[length:var(--fs-lg)]" style={{ color: cc.fg }}>二进制文件，不提供预览</div>
                      <div className="text-[length:var(--fs-sm)]">{formatSize(tab.fileData.size)}</div>
                    </div>
                  )
                ) : tab.fileData?.truncated ? (
                  <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center" style={{ color: cc.muted }}>
                    <AlertTriangle className="w-6 h-6 text-amber-400" />
                    <div className="text-[length:var(--fs-lg)]" style={{ color: cc.fg }}>文件过大（&gt; 1.5MB），已截断不提供编辑</div>
                    <div className="text-[length:var(--fs-sm)]">可下载完整文件；如需编辑请在 VSCode 中打开</div>
                    <button
                      type="button"
                      onClick={() => {
                        const root = source === 'local' ? localBindPath : bindPath
                        const relPath = source === 'remote'
                          ? (tab.entry.rel_path || tab.fileData?.path || '/')
                          : relPathUnderBind(tab.entry.abs_path, root)
                        void onDownload({ entry: tab.entry, relPath, parentRelPath: dirnameRel(relPath) })
                      }}
                      className={`mt-2 inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-[length:var(--fs-sm)] transition-colors ${cc.hover}`}
                      style={{ borderColor: cc.border, color: cc.fg }}
                      title="下载完整文件"
                      aria-label={`下载完整文件 ${tab.entry.name}`}
                    >
                      <Download className="h-3.5 w-3.5" />
                      下载完整文件
                    </button>
                  </div>
                ) : tab.fileData ? (
                  /\.html?$/i.test(tab.entry.name) && tab.htmlPreview ? (
                    source === 'hub' ? (
                      /* 中枢文件: 蓝图里的相对图片先在父页面读成 data URI 再送入沙箱 iframe */
                      /* Hub files: relative images are inlined in the parent page before the sandbox iframe */
                      <HtmlPreviewFrame
                        html={tab.doc}
                        title={`HTML 预览: ${tab.entry.name}`}
                        projectId={projectId}
                        baseDir={dirnameRel(relPathUnderBind(tab.entry.abs_path, bindPath))}
                      />
                    ) : (
                      <iframe
                        key={`${tab.key}:${tab.doc}`}
                        title={`HTML 预览: ${tab.entry.name}`}
                        sandbox="allow-scripts"
                        srcDoc={tab.doc}
                        referrerPolicy="no-referrer"
                        className="h-full w-full border-0 bg-white"
                      />
                    )
                  ) : tabMd && tab.mdPreview ? (
                    <MarkdownWysiwygEditor value={tab.doc} skin={skin} onChange={onDocChange} />
                  ) : (
                    <Suspense
                      fallback={(
                        <div className="flex h-full flex-col items-center justify-center gap-2" style={{ color: cc.muted }}>
                          <Loader2 className="w-5 h-5 animate-spin" />
                          <div className="text-[length:var(--fs-md)]">代码编辑器按需加载中…</div>
                        </div>
                      )}
                    >
                      <LazyCodeMirrorEditor
                        fileName={tab.entry.name}
                        value={tab.doc}
                        skin={skin}
                        onChange={onDocChange}
                        wrap={wordWrap}
                        onToggleWrap={toggleWordWrap}
                        onEditorReady={view => { editorViewsRef.current.set(tab.key, view) }}
                      />
                    </Suspense>
                  )
                ) : null}
              </div>
            )
          })}
        </div>
      </ResizablePanel>

      {/* ===== 新建文件/目录弹窗 ===== */}
      {creating && (
        <div
          className="mobius-sheet-overlay fixed inset-0 z-[65] flex items-center justify-center px-4"
          onClick={() => !creating.submitting && setCreating(null)}
        >
          <div className="absolute inset-0 bg-black/45 backdrop-blur-sm" />
          <div
            role="dialog"
            aria-modal="true"
            className="mobius-sheet-panel relative w-full max-w-[380px] rounded-xl border shadow-2xl overflow-hidden"
            style={{ background: 'var(--modal-bg)', borderColor: 'var(--border-color)' }}
            onClick={event => event.stopPropagation()}
          >
            <div className="px-4 py-3 border-b flex items-center gap-2" style={{ borderColor: 'var(--border-color)' }}>
              {creating.kind === 'dir'
                ? <FolderPlus className="h-4 w-4 text-emerald-400" strokeWidth={1.8} />
                : <FilePlus2 className="h-4 w-4 text-blue-400" strokeWidth={1.8} />}
              <div className="min-w-0">
                <div className="text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {creating.kind === 'dir' ? '新建目录' : '新建文件'}
                </div>
                <div className="truncate text-[length:var(--fs-sm)] font-mono" title={creating.parentPath} style={{ color: 'var(--text-muted)' }}>
                  {creating.parentPath}
                </div>
              </div>
            </div>
            <form
              className="space-y-3 p-4"
              onSubmit={event => {
                event.preventDefault()
                onSubmitCreate()
              }}
            >
              <input
                autoFocus
                value={creating.name}
                disabled={creating.submitting}
                onChange={event => setCreating(prev => prev ? { ...prev, name: event.target.value, error: undefined } : prev)}
                placeholder={creating.kind === 'dir' ? '目录名' : '文件名'}
                className="h-9 w-full rounded-lg border bg-[var(--bg-primary)] px-3 text-[length:var(--fs-lg)] outline-none focus:border-blue-500/60 disabled:opacity-60"
                style={{ borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
              />
              {creating.error && (
                <div className="rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[length:var(--fs-md)] text-red-300">
                  {creating.error}
                </div>
              )}
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={creating.submitting}
                  onClick={() => setCreating(null)}
                  className="h-8 rounded-lg border px-3 text-[length:var(--fs-md)] transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-60"
                  style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={creating.submitting}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-blue-500 px-3 text-[length:var(--fs-md)] text-white transition-colors hover:bg-blue-600 disabled:opacity-60"
                >
                  {creating.submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  创建
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ===== 右键菜单浮层 (定位/键盘/关闭由组件自理) ===== */}
      {menu && (
        <FileTreeContextMenu
          x={menu.x}
          y={menu.y}
          items={buildMenuItems(menu.target, menu.blankDirRelPath)}
          onClose={() => setMenu(null)}
        />
      )}

      {/* ===== 操作 Toast (设计文档 §7.4, §16) ===== */}
      {toast && (
        <div
          className="mobius-file-toast"
          role="status"
          aria-live={toast.kind === 'error' ? 'assertive' : 'polite'}
          style={{
            position: 'fixed',
            bottom: '24px',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 55,
            padding: '8px 16px',
            borderRadius: '8px',
            fontSize: 'var(--fs-md)',
            color: '#fff',
            background: toast.kind === 'error' ? 'rgba(239, 68, 68, 0.95)' : 'rgba(16, 185, 129, 0.95)',
            boxShadow: '0 8px 24px rgba(0,0,0,0.35)',
            maxWidth: '80vw',
            pointerEvents: 'none',
          }}
        >
          {toast.text}
        </div>
      )}

      {/* 添加远程算力: 复用项目设置 Memory 的添加远程算力弹窗 (memory 模式), 保存后刷新本下拉 */}
      {remoteAddOpen && (
        <RemoteComputeMemoryModal
          baseUrl={`/api/projects/${projectId}/memories`}
          mode="memory"
          onClose={() => setRemoteAddOpen(false)}
          onSaved={() => setRemoteSourcesVersion(v => v + 1)}
        />
      )}
    </div>
  )
}

// =====================================================================
// FilteredFileTree - 文件名过滤包装. 无 filter 直接渲染 FileTreeLevel;
// 有 filter 时把已加载目录里命中过滤的文件扁平展示 (带相对路径前缀).
// 注意: 过滤只覆盖已加载进 dirs 的目录 (懒加载, 未展开过的目录不参与),
// 避免递归拉全树打爆大仓库; 用户先展开感兴趣的目录再过滤.
// =====================================================================
function FilteredFileTree({ dirs, expanded, onToggleDir, onSelectFile, selectedAbsPath, filter, rootRelPath = '/', onContextMenu, onBlankContextMenu, renamingRelPath, renderRenameInput, onMoveEntry }: {
  dirs: Record<string, DirState>
  expanded: Set<string>
  onToggleDir: (relPath: string) => void
  onSelectFile: (entry: Entry) => void
  selectedAbsPath?: string
  filter: string
  // 树根相对路径 (工作区 '/', 蓝图变体为 <HIDDEN>/blueprints); 过滤扁平列表展示时剥掉该前缀.
  rootRelPath?: string
  onContextMenu?: (event: React.MouseEvent, target: FileTreeTarget) => void
  onBlankContextMenu?: (event: React.MouseEvent, relPath: string) => void
  renamingRelPath?: string
  renderRenameInput?: (target: FileTreeTarget) => React.ReactNode
  onMoveEntry?: (source: FileTreeTarget, targetDir: string) => void
}) {
  const q = filter.trim().toLowerCase()
  // 相对树根的显示路径 (剥掉树根前缀, 蓝图列表更干净).
  const displayRel = (relPath: string) => relPath === rootRelPath ? '' : (rootRelPath !== '/' && relPath.startsWith(rootRelPath + '/') ? relPath.slice(rootRelPath.length) : relPath)
  if (!q) {
    return (
      <FileTreeLevel
        relPath={rootRelPath}
        depth={0}
        dirs={dirs}
        expanded={expanded}
        onToggleDir={onToggleDir}
        onOpenFile={onSelectFile}
        vscodeReady={true}
        selectedAbsPath={selectedAbsPath}
        fileActionLabel="预览/编辑文件"
        onContextMenu={onContextMenu}
        onBlankContextMenu={onBlankContextMenu}
        renamingRelPath={renamingRelPath}
        renderRenameInput={renderRenameInput}
        onMoveEntry={onMoveEntry}
      />
    )
  }
  // 收集所有已加载目录里命中过滤的文件, 扁平展示 (带相对路径).
  const hits: Entry[] = []
  for (const [relPath, state] of Object.entries(dirs)) {
    if (!state.entries) continue
    for (const e of state.entries) {
      if (e.type === 'file' && e.name.toLowerCase().includes(q)) {
        hits.push({ ...e, name: `${displayRel(relPath)}/${e.name}`.replace(/^\//, '') })
      }
    }
  }
  hits.sort((a, b) => a.name.localeCompare(b.name))
  if (hits.length === 0) {
    return <div className="text-[length:var(--fs-sm)] py-3 text-center" style={{ color: 'var(--text-muted)' }}>无匹配文件</div>
  }
  return (
    <div>
      {hits.slice(0, 200).map((e, i) => {
        const sel = selectedAbsPath === e.abs_path
        return (
          <button
            key={`${e.abs_path}-${i}`}
            type="button"
            onClick={() => onSelectFile(e)}
            title={e.abs_path}
            className={`w-full text-left flex items-center gap-1.5 px-2 py-1 rounded transition-colors text-[length:var(--fs-md)] ${sel ? '' : 'hover:bg-[var(--bg-card-hover)]'}`}
            style={{ paddingLeft: '8px', color: 'var(--text-primary)', background: sel ? 'color-mix(in srgb, var(--accent-primary) 16%, transparent)' : undefined }}>
            <FileTypeIcon name={e.name} />
            <span className="truncate flex-1">{e.name}</span>
          </button>
        )
      })}
      {hits.length > 200 && <div className="text-[length:var(--fs-xs)] py-1 text-center" style={{ color: 'var(--text-muted)' }}>仅显示前 200 个，请细化过滤…</div>}
    </div>
  )
}

// abs 是否位于节点本身或其子树内 (兼容 / 与 \ 两种分隔符).
function isUnderNodeAbs(abs: string, nodeAbs: string): boolean {
  return abs === nodeAbs || abs.startsWith(nodeAbs + '/') || abs.startsWith(nodeAbs + '\\')
}

// abs_path 是绝对路径, 后端 resolveProjectPath 以 bind_path 为根做 path.resolve.
// 为避免不同平台 path.resolve 歧义, 这里把 abs_path 转成相对 bindPath 的 posix 路径再传.
function relPathUnderBind(absPath: string, bindPath: string): string {
  const root = bindPath.replace(/\/+$/, '')
  if (absPath === root) return '/'
  if (absPath.startsWith(root + '/')) return '/' + absPath.slice(root.length + 1).replace(/\\/g, '/')
  return absPath.replace(/\\/g, '/')
}

// 可直接预览的图片扩展名 (蓝图资产最常见的是截图)
// Image extensions the pane can render in place (blueprint assets are screenshots)
const IMAGE_PREVIEW_RE = /\.(png|jpe?g|gif|webp|bmp|ico|svg)$/i

/*
 * HtmlPreviewFrame — sandboxed HTML preview with blueprint assets inlined.
 *
 * The iframe keeps `sandbox="allow-scripts"` (opaque origin), so relative image
 * refs cannot be fetched by the document itself. Assets are read here in the
 * trusted parent page and handed over as data URIs; the saved HTML stays small.
 */
function HtmlPreviewFrame({ html, title, projectId, baseDir }: {
  html: string
  title: string
  projectId: string
  baseDir: string
}) {
  const [doc, setDoc] = useState(html)
  const [busy, setBusy] = useState(true)
  useEffect(() => {
    let cancelled = false
    setBusy(true)
    // ✨ 相对图片一次性读成 data URI 后再交给 iframe
    // ✨ Inline relative images as data URIs, then hand the document to the iframe
    inlinePreviewAssets(html, { projectId, baseDir })
      .then(next => { if (!cancelled) setDoc(next) })
      .catch(() => { if (!cancelled) setDoc(html) })
      .finally(() => { if (!cancelled) setBusy(false) })
    return () => { cancelled = true }
  }, [html, projectId, baseDir])

  if (busy) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2" style={{ background: '#fff', color: '#6b7280' }}>
        <Loader2 className="w-5 h-5 animate-spin" />
        <div className="text-[length:var(--fs-sm)]">正在准备预览…</div>
      </div>
    )
  }
  return (
    <iframe
      key={doc}
      title={title}
      sandbox="allow-scripts"
      srcDoc={doc}
      referrerPolicy="no-referrer"
      className="h-full w-full border-0 bg-white"
    />
  )
}

/* BinaryImagePreview — render an image asset opened from the file tree. */
function BinaryImagePreview({ projectId, relPath, name, size, background }: {
  projectId: string
  relPath: string
  name: string
  size: number
  background: string
}) {
  const [src, setSrc] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    let cancelled = false
    setSrc('')
    setError('')
    projectFileDataUrl(projectId, relPath)
      .then(url => { if (!cancelled) setSrc(url) })
      .catch(e => { if (!cancelled) setError(e?.message || '读取失败') })
    return () => { cancelled = true }
  }, [projectId, relPath])

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center" style={{ color: '#9ca3af' }}>
        <AlertTriangle className="w-6 h-6 text-amber-400" />
        <div className="text-[length:var(--fs-lg)]">图片加载失败</div>
        <div className="text-[length:var(--fs-sm)]">{error}</div>
      </div>
    )
  }
  if (!src) {
    return (
      <div className="flex h-full items-center justify-center gap-2" style={{ color: '#9ca3af' }}>
        <Loader2 className="w-5 h-5 animate-spin" />
        <div className="text-[length:var(--fs-md)]">正在读取图片…</div>
      </div>
    )
  }
  return (
    <div className="flex h-full w-full flex-col overflow-auto" style={{ background }}>
      <div className="flex items-center justify-between gap-2 border-b px-3 py-1.5 text-[length:var(--fs-sm)]" style={{ borderColor: 'rgba(127,127,127,0.25)', color: '#9ca3af' }}>
        <span className="truncate">{name}</span>
        <span className="flex-shrink-0">{formatSize(size)}</span>
      </div>
      <div className="flex flex-1 items-center justify-center overflow-auto p-4">
        <img src={src} alt={name} className="max-h-full max-w-full object-contain" />
      </div>
    </div>
  )
}
