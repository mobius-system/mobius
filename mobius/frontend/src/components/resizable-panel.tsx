import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useLocation } from 'react-router-dom'
import { PanelRightClose } from 'lucide-react'
import { useStore } from '../store'

// 移动端默认断点 (px). 窗口 ≤ 此值即进入「最小移动端」(汉堡菜单 + 抽屉侧栏 +
// 顶栏次要按钮隐藏). 内容密集的页面 (如 ProjectPage) 可通过 useMobileNavBreakpoint(1024)
// 进一步调大, 让平板宽度也进入抽屉/堆叠态.
const DEFAULT_MOBILE_BREAKPOINT = 900

// 读取当前视口是否进入移动端. 断点来自全局 store (mobileNavBreakpoint),
// 这样 TopNav 汉堡按钮的显隐与 ResizablePanel 抽屉态永远用同一个值, 不会错位.
export function useIsMobile() {
  const breakpoint = useStore(s => s.mobileNavBreakpoint)
  const [mobile, setMobile] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    return window.matchMedia(`(max-width: ${breakpoint}px)`).matches
  })
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia(`(max-width: ${breakpoint}px)`)
    const onChange = (e: MediaQueryListEvent) => setMobile(e.matches)
    // 断点变化 (切换页面) 时立即重算一次, 避免状态停留在旧断点的结果.
    setMobile(mql.matches)
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange)
      return () => mql.removeEventListener('change', onChange)
    }
    // 旧版 Safari 兜底
    mql.addListener(onChange)
    return () => mql.removeListener(onChange)
  }, [breakpoint])
  return mobile
}

// 页面级断点声明. 内容密集的页面在挂载时调大断点, 卸载时还原默认值,
// 保证切回普通页面后不会残留过大的断点.
export function useMobileNavBreakpoint(px: number) {
  const setBreakpoint = useStore(s => s.setMobileNavBreakpoint)
  useEffect(() => {
    setBreakpoint(px)
    return () => setBreakpoint(DEFAULT_MOBILE_BREAKPOINT)
  }, [px, setBreakpoint])
}

// 元素级断点: 元素自身宽度 < breakpoint 即算「窄容器」.
// 与 useIsMobile 的视口断点互补 —— 侧栏 / 右侧文件编辑栏占位后, 元素拿到的是被挤剩的
// 宽度, 视口很宽容器也可能很窄, 这时视口媒体查询不会触发.
// 用 ResizeObserver 实测而非 CSS 容器查询: container-type 会附带 layout containment,
// 把子树里的 fixed 弹层改成相对本元素定位 (会话区的知识/skill 弹窗就挂在树里).
export function useNarrowContainer(ref: RefObject<HTMLElement | null>, breakpoint: number) {
  const [narrow, setNarrow] = useState(false)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const apply = (width: number) => setNarrow(prev => {
      const next = width < breakpoint
      return prev === next ? prev : next
    })
    // 布局期先量一次: 首帧直接是窄态, 避免宽态跳窄态的闪动.
    apply(element.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      const entry = entries[0]
      const width = entry?.borderBoxSize?.[0]?.inlineSize ?? entry?.contentRect.width ?? element.getBoundingClientRect().width
      apply(width)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref, breakpoint])
  return narrow
}

// 通用可拖拽宽度面板. 用法:
//   <ResizablePanel storageKey="..." defaultWidth={288} minWidth={200} maxWidth={480} side="left">
//     ...内容...
//   </ResizablePanel>
//
// 行为:
// - 桌面端: 初始宽度从 localStorage 读取 (clamp 到 [min,max]); 否则用 defaultWidth
//   side='left' 时拖拽手柄贴右边, side='right' 时贴左边; mousedown 拖拽, 双击 reset
// - 移动端 (side='left'): 不再占位, 改成从左侧滑入的「抽屉」, 由 TopNav 汉堡按钮触发
//   (store.mobileNavOpen); 点遮罩 / 关闭按钮 / 路由切换都会收起. 主内容因此拿到整屏宽度.
type Side = 'left' | 'right'

type ResizablePanelProps = {
  storageKey: string
  defaultWidth: number
  minWidth: number
  maxWidth: number
  side?: Side
  // fill: 填满父容器剩余宽度 (flex:1, 无拖拽手柄、无宽度记忆). 用于嵌入窄容器里的
  // 次级面板 — 宽度调整交给外层面板, 自己只占满剩余空间. fill 生命周期内应保持不变.
  fill?: boolean
  className?: string
  style?: CSSProperties
  'data-tour'?: string
  'data-testid'?: string
  children: ReactNode
  // 右侧栏在移动端也走抽屉 (从左/右侧滑入覆盖内容, 不占位). 左侧栏的开合由 store.mobileNavOpen
  // 统一驱动 (汉堡按钮); 右侧栏 (如简易模式文件编辑栏) 的开合各自不同, 由调用方传入.
  mobileOpen?: boolean
  onMobileClose?: () => void
  // 嵌套在另一个移动端抽屉里的面板要关掉抽屉化: 否则内外两层都变抽屉,
  // 内层 (如文件侧栏里的文件树) 会作为「关闭的抽屉」渲染到屏幕外, 打开外抽屉什么也看不到.
  noMobileDrawer?: boolean
  // 桌面端右侧栏改为覆盖式抽屉: position:absolute 贴在父容器右侧, 不占文档流,
  // 打开时不再压缩聊天/主内容宽度. 父容器需 position:relative. 移动端仍走底部抽屉.
  overlay?: boolean
  /** 覆盖式抽屉的关闭回调 (桌面右上角关闭按钮)。未传时回落到 onMobileClose。 */
  onClose?: () => void
}

function clampWidth(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.round(value)))
}

function readStoredWidth(storageKey: string, fallback: number, min: number, max: number) {
  try {
    const raw = localStorage.getItem(storageKey)
    if (!raw) return fallback
    const parsed = Number(raw)
    return clampWidth(parsed, min, max)
  } catch (_) {
    return fallback
  }
}

export function ResizablePanel({
  storageKey,
  defaultWidth,
  minWidth,
  maxWidth,
  side = 'left',
  fill = false,
  className,
  style,
  'data-tour': dataTour,
  'data-testid': dataTestId,
  children,
  mobileOpen,
  onMobileClose,
  noMobileDrawer = false,
  overlay = false,
  onClose,
}: ResizablePanelProps) {
  const [width, setWidth] = useState<number>(() => readStoredWidth(storageKey, defaultWidth, minWidth, maxWidth))
  const isMobile = useIsMobile()
  const mobileNavOpen = useStore(s => s.mobileNavOpen)
  const setMobileNavOpen = useStore(s => s.setMobileNavOpen)
  const panelRef = useRef<HTMLElement>(null)
  const handleRef = useRef<HTMLDivElement>(null)
  // 宽度走 imperative DOM, 不进 React inline style:
  //  - 拖拽时直接写 style.width ⇒ 零 React rerender ⇒ 不卡顿 (旧实现每帧 setWidth
  //    重渲染整个 children 子树, 重面板会爆帧)
  //  - 任何 React rerender (父级轮询 tick 等) 也不会用 stale width 覆盖拖拽中的实时值,
  //    因为 width 根本不在 React 控制的 inline style 里
  const dragStateRef = useRef<{
    startX: number
    startWidth: number
    currentWidth: number
    lastPersist: number
    pendingPersist: number | null
  } | null>(null)

  // state 宽度 (mount / mouseup commit / 双击 / 切 storageKey) 同步进 DOM.
  // useLayoutEffect 在 paint 前同步执行, 首屏无「无宽度」闪烁.
  useLayoutEffect(() => {
    if (panelRef.current) panelRef.current.style.width = `${width}px`
  }, [width])

  // storageKey 变化时重新读取 (例如切换页面但仍想保留各自的偏好)
  useEffect(() => {
    setWidth(readStoredWidth(storageKey, defaultWidth, minWidth, maxWidth))
    // 故意不把 defaultWidth/min/max 放进 deps, 避免父组件每次 render 都 reset
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey])

  // 路由变化 (例如在抽屉里点了一个项目) 时自动收起抽屉.
  // 简易模式的面板/会话切换只改 ?panel= / ?session= 等 query (pathname 不变),
  // 所以这里必须同时监听 search, 否则点了「新任务/全局纵观/跨设备」抽屉还开着.
  const location = useLocation()
  useEffect(() => {
    setMobileNavOpen(false)
  }, [location.pathname, location.search, setMobileNavOpen])

  // Esc 键收起抽屉
  useEffect(() => {
    if (!mobileNavOpen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMobileNavOpen(false) }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [mobileNavOpen, setMobileNavOpen])

  const persistWidth = useCallback((next: number) => {
    try {
      localStorage.setItem(storageKey, String(next))
    } catch (_) {
      /* localStorage 可能不可用 (隐私模式 / 配额满) — 静默忽略 */
    }
  }, [storageKey])

  const handleMouseMove = useCallback((e: MouseEvent) => {
    const drag = dragStateRef.current
    if (!drag) return
    e.preventDefault()
    const delta = e.clientX - drag.startX
    // side='left': 拖向右 (delta>0) 增宽; side='right': 拖向左 (delta<0) 增宽
    const candidate = side === 'left' ? drag.startWidth + delta : drag.startWidth - delta
    const next = clampWidth(candidate, minWidth, maxWidth)
    drag.currentWidth = next
    handleRef.current?.classList.toggle(
      'mobius-resizable-handle--limit',
      candidate <= minWidth || candidate >= maxWidth,
    )
    // 拖拽期间直接写 DOM, 不进 React state ⇒ 零 rerender ⇒ 不卡顿
    if (panelRef.current) panelRef.current.style.width = `${next}px`
    const now = Date.now()
    if (now - drag.lastPersist > 100) {
      persistWidth(next)
      drag.lastPersist = now
    } else if (drag.pendingPersist === null) {
      drag.pendingPersist = window.setTimeout(() => {
        const d = dragStateRef.current
        if (d) {
          persistWidth(d.currentWidth)
          d.pendingPersist = null
        }
      }, 150) as unknown as number
    }
  }, [minWidth, maxWidth, side, persistWidth])

  const handleMouseUp = useCallback(() => {
    const drag = dragStateRef.current
    if (!drag) return
    if (drag.pendingPersist !== null) clearTimeout(drag.pendingPersist)
    const final = drag.currentWidth
    persistWidth(final)
    dragStateRef.current = null
    document.removeEventListener('mousemove', handleMouseMove)
    document.removeEventListener('mouseup', handleMouseUp)
    document.body.classList.remove('mobius-resizing')
    handleRef.current?.classList.remove('mobius-resizable-handle--limit')
    // 收尾: 把最终宽度同步进 React state (仅这一次 rerender), 后续渲染沿用
    setWidth(final)
  }, [handleMouseMove, persistWidth])

  const handleDoubleClick = useCallback(() => {
    handleRef.current?.classList.remove('mobius-resizable-handle--limit')
    setWidth(defaultWidth)
    persistWidth(defaultWidth)
  }, [defaultWidth, persistWidth])

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return
    // 第一次按下会开启 body.mobius-resizing 并禁用命中测试；用第二次 mousedown
    // 的 detail 保证双击复位不被该全局保护样式吞掉。
    if (e.detail >= 2) {
      e.preventDefault()
      handleDoubleClick()
      return
    }
    e.preventDefault()
    handleRef.current?.classList.remove('mobius-resizable-handle--limit')
    dragStateRef.current = {
      startX: e.clientX,
      startWidth: width,
      currentWidth: width,
      lastPersist: 0,
      pendingPersist: null,
    }
    document.body.classList.add('mobius-resizing')
    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)
  }, [width, handleMouseMove, handleMouseUp, handleDoubleClick])

  // 卸载时清理 (避免拖到一半组件被卸载残留监听器)
  useEffect(() => {
    return () => {
      if (dragStateRef.current) {
        document.removeEventListener('mousemove', handleMouseMove)
        document.removeEventListener('mouseup', handleMouseUp)
        document.body.classList.remove('mobius-resizing')
        handleRef.current?.classList.remove('mobius-resizable-handle--limit')
      }
    }
  }, [handleMouseMove, handleMouseUp])

  // ===== 移动端 + 左侧栏: 渲染成从左滑入的抽屉 (portal 到 body, 避免被父级 overflow/transform 裁切) =====
  if (isMobile && side === 'left' && !noMobileDrawer) {
    const drawer = (
      <>
        {mobileNavOpen && (
          <div
            className="mobius-drawer-backdrop"
            onClick={() => setMobileNavOpen(false)}
            aria-hidden="true"
          />
        )}
        <aside
          data-tour={dataTour}
          className={[
            'mobius-resizable',
            'mobius-drawer',
            mobileNavOpen ? 'mobius-drawer--open' : '',
            className || '',
          ].filter(Boolean).join(' ')}
          style={{ width: 'min(340px, 86vw)', ...style }}
          aria-hidden={!mobileNavOpen}
        >
          <button
            type="button"
            className="mobius-drawer-close"
            onClick={() => setMobileNavOpen(false)}
            aria-label="关闭侧栏"
            title="关闭"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
          {children}
        </aside>
      </>
    )
    return createPortal(drawer, document.body)
  }

  // ===== 移动端 + 右侧栏: 从底部滑出的半弹窗 (覆盖内容不占位), 开合由调用方 mobileOpen 驱动.
  // 桌面端右侧栏仍走固定宽度 flex 面板; 手机上固定宽度的文件栏会把对话挤到只剩一条缝,
  // 所以改成底部半弹窗 (issue 2026-10-29). =====
  if (isMobile && side === 'right' && !noMobileDrawer) {
    const open = mobileOpen ?? false
    const close = onMobileClose ?? (() => {})
    const drawer = (
      <>
        {open && (
          <div className="mobius-drawer-backdrop" onClick={close} aria-hidden="true" />
        )}
        <aside
          data-tour={dataTour}
          data-testid={dataTestId}
          className={[
            'mobius-resizable',
            'mobius-drawer',
            'mobius-drawer--bottom',
            open ? 'mobius-drawer--open' : '',
            className || '',
          ].filter(Boolean).join(' ')}
          style={{ ...style }}
          aria-hidden={!open}
        >
          <button
            type="button"
            className="mobius-drawer-close"
            onClick={close}
            aria-label="关闭文件编辑栏"
            title="关闭"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
          {children}
        </aside>
      </>
    )
    return createPortal(drawer, document.body)
  }

  // ===== fill 模式: 填满父容器剩余宽度, 无手柄无记忆 (宽窄交给外层面板) =====
  if (fill) {
    return (
      <aside
        data-tour={dataTour}
        data-testid={dataTestId}
        className={['mobius-resizable', 'mobius-resizable--fill', className || ''].filter(Boolean).join(' ')}
        style={{ flex: '1 1 0%', minWidth: 0, position: 'relative', ...style }}
      >
        {children}
      </aside>
    )
  }

  // ===== 桌面端 / 右侧栏: 原本的可拖拽固定宽度面板 =====
  const handleStyle: CSSProperties = {
    position: 'absolute',
    top: 0,
    bottom: 0,
    [side === 'left' ? 'right' : 'left']: -2,
    width: 4,
    cursor: 'col-resize',
    zIndex: 10,
    transition: 'background-color .15s ease',
  }
  const handleClass = 'mobius-resizable-handle'
  return (
    <aside
      ref={panelRef}
      data-tour={dataTour}
      data-testid={dataTestId}
      className={['mobius-resizable', className || ''].filter(Boolean).join(' ')}
      style={{
        // width 不在此处: 由 panelRef + useLayoutEffect / 拖拽直接写 DOM 控制
        ...(overlay && side === 'right'
          ? {
              top: 0,
              right: 0,
              bottom: 0,
              zIndex: 40,
              background: 'var(--bg-secondary)',
              boxShadow: '-18px 0 48px rgba(0, 0, 0, 0.28)',
            }
          : {}),
        minWidth,
        maxWidth,
        flexShrink: 0,
        position: overlay && side === 'right' ? 'absolute' : 'relative',
        ...style,
      }}
    >
      {children}
      {overlay && side === 'right' && (onClose || onMobileClose) ? (
        <button
          type="button"
          onClick={onClose || onMobileClose}
          aria-label="收起文件浏览栏"
          title="收起文件浏览栏（Esc）"
          data-testid="files-sidebar-close"
          className="absolute right-1.5 top-1.5 z-[60] inline-flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-[var(--bg-card-hover)] hover:text-[var(--text-secondary)]"
          style={{ color: 'var(--text-muted)' }}
        >
          <PanelRightClose className="h-3.5 w-3.5" strokeWidth={1.8} />
        </button>
      ) : null}
      <div
        ref={handleRef}
        className={handleClass}
        style={handleStyle}
        onMouseDown={handleMouseDown}
        onDoubleClick={handleDoubleClick}
        title="拖拽调整宽度 · 双击恢复默认"
      />
    </aside>
  )
}
