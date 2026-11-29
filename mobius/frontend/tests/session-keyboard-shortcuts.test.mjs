/**
 * 聊天页全局快捷键的隔离规则 — 弹层打开时暂停, 可编辑控件优先.
 *
 * 覆盖:
 *   1. 没有弹层时 Insert 切换聊天输入框聚焦, Home/End 滚动列表 400px, PageUp/PageDown 滚动最后一张卡片 200px
 *   2. 焦点在别的输入框 / 编辑器 / 终端里按 Insert, 焦点留在原处
 *   3. 任意弹层 (role=dialog, aria-modal, mobius-sheet, 弹出菜单) 挂载时, 所有聊天快捷键暂停, 不看焦点在哪
 *   4. 弹层退出动画期间 (仍挂载) 继续暂停; 挂载但 display:none 的弹层不算打开
 *
 * 运行: npx tsx frontend/tests/session-keyboard-shortcuts.test.mjs
 */
import assert from 'node:assert/strict'

// ── 极简 DOM: 只实现快捷键服务用到的 matches / closest / getClientRects / querySelectorAll ──
// Minimal DOM: only what the shortcut service touches.
class FakeElement {
  constructor(tagName, attrs = {}, { visible = true, parent = null } = {}) {
    this.tagName = tagName.toUpperCase()
    this.attrs = { ...attrs }
    this.visible = visible
    this.parentElement = parent
    this.children = []
    this.disabled = false
    this.scrollTop = 0
    this.scrollHeight = 0
    this.clientHeight = 0
    this.focusCalls = 0
    this.blurCalls = 0
    this.scrollCalls = []
    this.classList = { add: name => { (this._extraClasses ??= new Set()).add(name) } }
    const classes = (attrs.class ?? '').split(/\s+/).filter(Boolean)
    this._classes = new Set(classes)
    if (parent) parent.children.push(this)
  }
  get className() { return [...this._classes, ...(this._extraClasses ?? [])].join(' ') }
  matches(selector) {
    return selector.split(',').some(part => {
      const s = part.trim()
      if (s === '*') return true
      const not = s.match(/^(.+?):not\((.+?)\)$/)
      if (not) return new FakeElement(this.tagName, this.attrs).matches(not[1]) && !new FakeElement(this.tagName, this.attrs).matches(not[2])
      const attr = s.match(/^\[([a-zA-Z-]+)(?:="([^"]*)")?\]$/)
      if (attr) {
        if (!(attr[1] in this.attrs)) return false
        return attr[2] === undefined || String(this.attrs[attr[1]]) === attr[2]
      }
      if (s.startsWith('.')) return this._classes.has(s.slice(1)) || (this._extraClasses ?? new Set()).has(s.slice(1))
      return s.toUpperCase() === this.tagName
    })
  }
  closest(selector) {
    for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node
    return null
  }
  getClientRects() { return this.visible ? [{}] : [] }
  focus() { this.focusCalls += 1; document.activeElement = this }
  blur() { this.blurCalls += 1; document.activeElement = document.body }
  scrollTo(options) { this.scrollTop = options.top }
  scrollBy(options) { this.scrollCalls.push(options) }
  querySelectorAll(selector) {
    const found = []
    const walk = node => { for (const child of node.children) { if (child.matches(selector)) found.push(child); walk(child) } }
    walk(this)
    return found
  }
}

const listeners = new Map()
const document = {
  body: new FakeElement('body'),
  activeElement: null,
  addEventListener(type, handler) { (listeners.get(type) ?? listeners.set(type, new Set()).get(type)).add(handler) },
  removeEventListener(type, handler) { listeners.get(type)?.delete(handler) },
  querySelectorAll(selector) { return document.body.querySelectorAll(selector) },
}
document.activeElement = document.body
globalThis.document = document
globalThis.Element = FakeElement
globalThis.getComputedStyle = () => ({ overflowY: 'auto' })

const { installSessionKeyboardShortcuts } = await import('../src/services/session-keyboard-shortcuts.ts')

function fire(key, target, extra = {}) {
  const event = {
    key, target, repeat: false, isComposing: false, keyCode: 0,
    ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() { this.stopped = true },
    ...extra,
  }
  for (const handler of listeners.get('keydown') ?? []) handler(event)
  return event
}

// ── 场景搭建: 聊天列表 (含最后一张卡片的内部滚动区) + 聊天输入框 ──
const list = new FakeElement('div', { class: 'chat-list' }, { parent: document.body })
list.scrollHeight = 5000
list.clientHeight = 1000
list.scrollTop = 1000
const card = new FakeElement('div', { class: 'jsonl-entry-card' }, { parent: list })
const scroller = new FakeElement('div', {}, { parent: card })
scroller.scrollHeight = 800
scroller.clientHeight = 400
const input = new FakeElement('textarea', { 'data-session-input': '' }, { parent: document.body })
const scrollCalls = []
const uninstall = installSessionKeyboardShortcuts({
  getList: () => list,
  getInput: () => input,
  onListScroll: (away, reason) => scrollCalls.push([away, reason]),
})

// 1. 没有弹层: Insert 聚焦输入框, 再按一次取消聚焦
let event = fire('Insert', document.body)
assert.equal(event.defaultPrevented, true, 'Insert 应被聊天快捷键接管')
assert.equal(document.activeElement, input, 'Insert 应聚焦聊天输入框')
event = fire('Insert', input)
assert.equal(document.activeElement, document.body, '输入框内再按 Insert 应取消聚焦')

// Home/End 固定步长 400px, 并通知列表"用户离开了底部"
event = fire('Home', document.body)
assert.equal(event.defaultPrevented, true)
assert.equal(list.scrollTop, 600, 'Home 应上滚 400px')
assert.deepEqual(scrollCalls.pop(), [true, 'shortcut Home'])
event = fire('End', document.body)
assert.equal(list.scrollTop, 1000, 'End 应下滚 400px')

// PageUp/PageDown 只滚动最后一张卡片里的滚动区
event = fire('PageDown', document.body)
assert.equal(event.defaultPrevented, true)
assert.deepEqual(scroller.scrollCalls.pop(), { top: 200, behavior: 'instant' })
event = fire('PageUp', document.body)
assert.deepEqual(scroller.scrollCalls.pop(), { top: -200, behavior: 'instant' })

// 带修饰键或 IME 组合中一律不处理
event = fire('Home', document.body, { shiftKey: true })
assert.equal(event.defaultPrevented, false, 'Shift+Home 不归聊天快捷键')
event = fire('Home', document.body, { isComposing: true })
assert.equal(event.defaultPrevented, false, '输入法组合中不处理')
assert.equal(list.scrollTop, 1000)

// 2. 焦点在别的可编辑控件里: Insert 留在原处, Home/End 也不动列表
const otherTextarea = new FakeElement('textarea', {}, { parent: document.body })
document.activeElement = otherTextarea
event = fire('Insert', otherTextarea)
assert.equal(event.defaultPrevented, false, '别的 textarea 里的 Insert 不应被抢走')
assert.equal(document.activeElement, otherTextarea, '焦点应留在原输入框')
event = fire('End', otherTextarea)
assert.equal(event.defaultPrevented, false, '输入框内的 End 归输入框自己')
assert.equal(list.scrollTop, 1000)
const editorHost = new FakeElement('div', { class: 'cm-editor' }, { parent: document.body })
const editorLine = new FakeElement('div', { class: 'cm-line', contenteditable: 'true' }, { parent: editorHost })
event = fire('Insert', editorLine)
assert.equal(document.activeElement, otherTextarea, '编辑器里的 Insert 不应把焦点拉回聊天输入框')
const terminal = new FakeElement('div', { class: 'xterm' }, { parent: document.body })
event = fire('PageDown', terminal)
assert.equal(event.defaultPrevented, false, '终端里的 PageDown 归终端')

// 3. 任意弹层挂载 (无论焦点在哪): 所有聊天快捷键暂停
document.activeElement = document.body
const overlay = new FakeElement('div', { class: 'mobius-sheet-overlay' }, { parent: document.body })
const panel = new FakeElement('div', { class: 'mobius-sheet-panel' }, { parent: overlay })
const searchBox = new FakeElement('input', {}, { parent: panel })
for (const [key, target] of [['Insert', document.body], ['Insert', searchBox], ['Home', document.body], ['PageDown', searchBox]]) {
  event = fire(key, target)
  assert.equal(event.defaultPrevented, false, `${key} 在弹层打开时不应被聊天快捷键接管`)
}
assert.equal(document.activeElement, document.body, '弹层打开时 Insert 不应改变焦点')
assert.equal(list.scrollTop, 1000, '弹层打开时列表不应滚动')
assert.deepEqual(scroller.scrollCalls, [], '弹层打开时卡片内部不应滚动')

// 4. 退出动画期间 (面板仍挂载, 只多了 closing 类) 继续暂停; 卸载后恢复
panel.classList.add('easy-sheet--closing')
event = fire('End', document.body)
assert.equal(event.defaultPrevented, false, '退出动画未结束时仍应暂停')
overlay.parentElement.children.pop() // overlay (with panel) unmounts
event = fire('End', document.body)
assert.equal(event.defaultPrevented, true, '弹层卸载后聊天快捷键应恢复')
assert.equal(list.scrollTop, 1400, 'End 应下滚 400px')

// 只有 role=dialog / aria-modal 而没有 mobius-sheet 类的弹窗同样暂停
const plainDialog = new FakeElement('div', { role: 'dialog', 'aria-modal': 'true' }, { parent: document.body })
event = fire('Home', document.body)
assert.equal(event.defaultPrevented, false, 'role=dialog 弹窗打开时 Home 不应滚动聊天列表')
plainDialog.parentElement.children.pop()

// 非模态弹出菜单 (mobile-sheet.ts 清单) 打开期间也暂停
const toolMenu = new FakeElement('div', { 'data-testid': 'easy-session-tool-menu' }, { parent: document.body })
event = fire('Insert', document.body)
assert.equal(event.defaultPrevented, false, '工具菜单打开时 Insert 不应被抢走')
assert.equal(document.activeElement, document.body)
toolMenu.parentElement.children.pop()

// 挂载但 display:none 的弹层不算打开
const hiddenSheet = new FakeElement('div', { class: 'mobius-sheet-panel' }, { parent: document.body, visible: false })
event = fire('Home', document.body)
assert.equal(event.defaultPrevented, true, '隐藏的弹层不应暂停快捷键')
hiddenSheet.parentElement.children.pop()

// 卸载后不再响应
uninstall()
event = fire('Insert', document.body)
assert.equal(event.defaultPrevented, false, '卸载后快捷键应失效')

console.log('session keyboard shortcut isolation tests passed')
