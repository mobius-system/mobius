/**
 * 弹窗关闭后遮罩残留的回归测试.
 *
 * 背景: closeMobileSheet() 默认用 document.querySelector('.mobius-sheet-panel') 取
 * **全局首个**命中元素. 技能图谱是 createPortal(挂到 document.body), 而欢迎页的
 * 「正文浏览」「记忆和技能」等弹层是 inline 渲染 —— 同页存在多个弹层时, 退出动画会
 * 加到别的面板上, 技能图谱自己的遮罩不淡出, 关闭后仍盖住底部页面.
 *
 * 修复: closeMobileSheet(doClose, root) 支持传入调用方自己的遮罩根节点;
 *       技能图谱 / 技能市场 / 记忆和技能弹窗都把自己的 overlayRef 传进去.
 *
 * 运行: node tests/modal-overlay-close.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const readFrontend = relativePath => fs.readFileSync(path.join(here, '..', relativePath), 'utf8')

const mobileSheet = readFrontend('src/services/mobile-sheet.ts')
const graphPanel = readFrontend('src/components/skill-graph-panel.tsx')
const marketPanel = readFrontend('src/components/skill-market-panel.tsx')
const sessionWelcome = readFrontend('src/components/session-welcome.tsx')

// ── 1. closeMobileSheet 支持按 root 精确定位 ──
assert.match(mobileSheet, /export function closeMobileSheet\(doClose: \(\) => void, root\?: HTMLElement \| null\)/,
  'closeMobileSheet 应接受可选的 root 作用域')
assert.match(mobileSheet, /const scope = root \?\? document/, '有 root 时应在 root 内查找面板')
assert.match(mobileSheet, /scope\.querySelector<HTMLElement>\(SHEET_SELECTOR\)/, '查找应走 scope 而不是全局 document')
assert.match(mobileSheet, /panel\.closest<HTMLElement>\('\.mobius-sheet-overlay'\)/,
  '遮罩淡出类仍应加在面板所属的 overlay 上')

// ── 2. 技能图谱: 关闭只作用于自己的遮罩 ──
assert.match(graphPanel, /const overlayRef = useRef<HTMLDivElement \| null>\(null\)/, '技能图谱应持有 overlay ref')
assert.match(graphPanel, /closeMobileSheet\(onClose, overlayRef\.current\)/, '技能图谱关闭时应传自己的 overlay ref')
assert.match(graphPanel, /<div ref=\{overlayRef\} className="mobius-sheet-overlay/, 'overlay 根节点应挂上 ref')
assert.match(graphPanel, /aria-label="技能图谱"/, '技能图谱遮罩应保留 aria-label')

// ── 3. 同族弹窗同样处理 (技能市场 / 记忆和技能) ──
assert.match(marketPanel, /closeMobileSheet\(onClose, overlayRef\.current\)/, '技能市场弹窗应传自己的 overlay ref')
assert.match(marketPanel, /closeMobileSheet\(onCancel, overlayRef\.current\)/, '卸载套件弹窗应传自己的 overlay ref')
assert.match(sessionWelcome, /closeMobileSheet\(onClose, overlayRef\.current\)/, '记忆和技能弹窗应传自己的 overlay ref')

// ── 4. 遮罩必须真的能被关掉: 关闭动画类要落在 overlay 上 ──
assert.match(mobileSheet, /easy-sheet-fade--closing/, '遮罩应挂淡出类')
assert.match(mobileSheet, /easy-sheet--closing/, '面板应挂退出类')

// ── 5. 回归锁: 不得再出现"只加全局首个面板"的写法 ──
assert.doesNotMatch(mobileSheet, /document\.querySelector<HTMLElement>\(SHEET_SELECTOR\)/,
  '不得再无条件用全局 document.querySelector 找面板')

console.log('modal-overlay-close: ok')
