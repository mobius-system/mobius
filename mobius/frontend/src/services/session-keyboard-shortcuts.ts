import { SHEET_SELECTOR } from './mobile-sheet'

/**
 * Any mounted layer pauses the chat shortcuts, wherever the focus is: modal dialogs
 * (role/aria-modal), the unified sheet overlays and the popover menus listed in
 * mobile-sheet.ts. A panel mid-exit-animation is still mounted, so the shortcuts
 * resume only after the layer is really gone.
 */
const OPEN_LAYER_SELECTOR = `[aria-modal="true"], [role="dialog"], .mobius-sheet-overlay, ${SHEET_SELECTOR}`

// Inputs, editors and terminals keep their own keys, Insert included.
const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], .cm-editor, .monaco-editor, .xterm'

function hasOpenLayer(): boolean {
  // A layer that is mounted but hidden (display: none) blocks nothing.
  return Array.from(document.querySelectorAll(OPEN_LAYER_SELECTOR))
    .some(node => node.getClientRects().length > 0)
}

/** Session navigation uses fixed distances, independent of viewport size. */
export function installSessionKeyboardShortcuts(options: {
  getList: () => HTMLElement | null
  getInput: () => HTMLTextAreaElement | null
  onListScroll: (awayFromBottom: boolean, reason: string) => void
}) {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229
      || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    if (!['Insert', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) return
    const list = options.getList()
    if (!list || !list.getClientRects().length) return
    const target = event.target instanceof Element ? event.target : null
    // Modals, sheets and popover menus own the keyboard while they are open.
    if (hasOpenLayer()) return
    if (event.key === 'Insert') {
      const input = options.getInput()
      if (!input || input.disabled || !input.getClientRects().length) return
      // Insert inside another editable control (search box, editor, terminal) stays there.
      if (target && target !== input && target.closest(EDITABLE_SELECTOR)) return
      event.preventDefault()
      event.stopPropagation()
      // One physical press toggles once, even when Insert is held down.
      if (event.repeat) return
      if (document.activeElement === input) input.blur()
      else input.focus({ preventScroll: true })
      return
    }
    if (target?.closest(EDITABLE_SELECTOR)) return

    event.preventDefault()
    // Capture before the list's legacy key listener can mark an inner-card scroll
    // as a request to stop following the conversation.
    event.stopPropagation()
    if (event.key === 'Home' || event.key === 'End') {
      const next = Math.max(0, Math.min(list.scrollHeight - list.clientHeight,
        list.scrollTop + (event.key === 'Home' ? -400 : 400)))
      options.onListScroll(list.scrollHeight - list.clientHeight - next > 4, `shortcut ${event.key}`)
      list.scrollTo({ top: next, behavior: 'instant' })
      return
    }

    const cards = list.querySelectorAll<HTMLElement>('.jsonl-entry-card')
    const card = cards[cards.length - 1]
    if (!card) return
    // Do not fall back to an earlier card or the outer list at a scroll boundary.
    const scroller = [card, ...card.querySelectorAll<HTMLElement>('*')].find(node => {
      const overflow = getComputedStyle(node).overflowY
      return node.getClientRects().length > 0 && (overflow === 'auto' || overflow === 'scroll')
        && node.scrollHeight > node.clientHeight
    })
    scroller?.scrollBy({ top: event.key === 'PageUp' ? -200 : 200, behavior: 'instant' })
  }
  document.addEventListener('keydown', onKeyDown, true)
  return () => document.removeEventListener('keydown', onKeyDown, true)
}
