/**
 * 移动端底部弹层的统一关闭动画 (issue 2026-11-01).
 *
 * 这些弹层 (选择器 popover + 会话工具弹窗) 都是 `{open && <div/>}` 条件渲染 —— React
 * 卸载即消失, 关闭没有任何过渡. 这里给关闭路径一个共享出口: 先给面板挂上退出动画类,
 * 等动画播完 (~180ms) 再真正卸载. 桌面端不播, 立即关.
 *
 * 用法: 把 `() => setOpen(false)` 换成 `() => closeMobileSheet(() => setOpen(false))`.
 * 多个弹层同时存在时取 DOM 里第一个命中的 (弹层互斥, 实际只有一个).
 */
const MOBILE_SHEET_SELECTOR = [
  '.mobius-sheet-panel',
  '[data-testid="easy-session-project-menu"]',
  '[data-testid="easy-session-model-picker"]',
  '[data-testid="easy-session-tool-menu"]',
  '[data-testid="easy-session-device-picker"]',
  '[data-testid="skill-memory-panel"]',
].join(', ')

const SHEET_EXIT_MS = 180

export function closeMobileSheet(doClose: () => void) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function'
    || !window.matchMedia('(max-width: 768px)').matches) {
    doClose()
    return
  }
  const panel = document.querySelector<HTMLElement>(MOBILE_SHEET_SELECTOR)
  if (!panel) {
    doClose()
    return
  }
  panel.classList.add('easy-sheet--closing')
  // 遮罩 (居中模态的 overlay / 抽屉遮罩) 一起淡出; 选择器 popover 没有遮罩, 跳过
  panel.closest<HTMLElement>('.mobius-sheet-overlay')?.classList.add('easy-sheet-fade--closing')
  window.setTimeout(doClose, SHEET_EXIT_MS)
}
