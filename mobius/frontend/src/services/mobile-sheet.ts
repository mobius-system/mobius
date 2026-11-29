/**
 * 弹窗统一关闭动画 (issue 2026-11-01 统一为全端, 2026-11-04).
 *
 * 弹窗都是 `{open && <div/>}` 条件渲染 —— React 卸载即消失, 关闭没有任何过渡.
 * 这里给关闭路径一个共享出口: 先给面板挂上退出动画类, 等动画播完再真正卸载.
 *   移动端 (≤768px): 面板下滑退场 (.18s) + 遮罩淡出
 *   桌面端:          面板轻缩放淡出 (.15s) + 遮罩淡出
 *
 * 用法: 把 `() => setOpen(false)` 换成 `() => closeMobileSheet(() => setOpen(false))`.
 * 多个弹层同时存在时取 DOM 里第一个命中的 (弹层互斥, 实际只有一个).
 */
// 弹层清单同时供聊天快捷键判定「有弹层打开就暂停」复用 (session-keyboard-shortcuts.ts).
// The layer list is shared with the chat shortcuts, which pause while any of these is open.
export const SHEET_SELECTOR = [
  '.mobius-sheet-panel',
  '[data-testid="easy-session-project-menu"]',
  '[data-testid="easy-session-model-picker"]',
  '[data-testid="easy-session-tool-menu"]',
  '[data-testid="easy-session-device-picker"]',
  '[data-testid="skill-memory-panel"]',
].join(', ')

const SHEET_EXIT_MS_MOBILE = 180
const SHEET_EXIT_MS_DESKTOP = 150

export function closeMobileSheet(doClose: () => void, root?: HTMLElement | null) {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    doClose()
    return
  }
  // root = 调用方自己的弹层根节点. 不传时退回全局首个命中 —— 但全局兜底在页面上同时存在
  // 多个弹层时会加错元素 (退出动画挂到别的面板上, 自己这层原地不动 → 遮罩残留).
  const scope = root ?? document
  const panel = scope.querySelector<HTMLElement>(SHEET_SELECTOR)
  if (!panel) {
    doClose()
    return
  }
  const isMobile = typeof window.matchMedia === 'function'
    ? window.matchMedia('(max-width: 768px)').matches
    : false
  panel.classList.add('easy-sheet--closing')
  // 遮罩 (居中模态的 overlay) 一起淡出; 选择器 popover 没有遮罩, 跳过
  panel.closest<HTMLElement>('.mobius-sheet-overlay')?.classList.add('easy-sheet-fade--closing')
  window.setTimeout(doClose, isMobile ? SHEET_EXIT_MS_MOBILE : SHEET_EXIT_MS_DESKTOP)
}
