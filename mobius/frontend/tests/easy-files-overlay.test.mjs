/**
 * 右侧文件浏览栏必须是覆盖式抽屉 (不占文档流)。
 *
 * 锁住:
 *   1. ResizablePanel 支持 overlay, 桌面右侧用 position:absolute + z-index;
 *   2. chat body 是定位上下文 (relative);
 *   3. 文件侧栏传 overlay, 且主内容 padding 不再随 easyFilesOpen 变化;
 *   4. Esc 可收起, 且不会抢上层模态弹窗的 Esc。
 *
 * 运行: node frontend/tests/easy-files-overlay.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = rel => fs.readFileSync(path.join(here, '..', rel), 'utf8')

const panel = read('src/components/resizable-panel.tsx')
const chat = read('src/components/chat.tsx')

assert.match(panel, /overlay\?: boolean/, 'ResizablePanel 应支持 overlay')
assert.match(panel, /position: overlay && side === 'right' \? 'absolute' : 'relative'/,
  'overlay 右侧栏应 absolute 定位')
assert.match(panel, /zIndex: 40/, '覆盖抽屉应有层级')
assert.match(panel, /boxShadow: '-18px 0 48px/, '覆盖抽屉应有左侧阴影')
assert.match(panel, /data-testid="files-sidebar-close"/, '覆盖抽屉应有明确的关闭按钮')
assert.match(panel, /aria-label="收起文件浏览栏"/, '关闭按钮应有可访问名称')
assert.match(panel, /PanelRightClose/, '关闭按钮应使用面板收起图标 (与 header 图标同款)')
assert.match(panel, /onClick=\{onClose \|\| onMobileClose\}/, '关闭按钮应调用 onClose/onMobileClose')

assert.match(chat, /mobius-chat-body relative/, 'chat body 应是定位上下文')
assert.match(chat, /side="right"[\s\S]{0,200}overlay/, '文件侧栏应传 overlay')
assert.match(chat, /paddingRight: isMobile \? '12px' : '10%'/,
  '主内容右 padding 不应随文件栏开合变化 (否则仍会重排)')
assert.doesNotMatch(chat, /paddingRight: isMobile \? '12px' : \(easyFilesOpen/,
  '不应保留旧的 padding 让位逻辑')

assert.match(chat, /layout === 'easy' \? easyFilesOpen : displayFilesOpen/,
  'Esc 应根据当前布局判断文件栏是否打开')
assert.match(chat, /document\.querySelector\('\[role="dialog"\]\[aria-modal="true"\]'\)/,
  'Esc 不应抢上层模态弹窗')
assert.match(chat, /const closeFilesPane = useCallback/, '应有统一的文件栏关闭回调')
assert.match(chat, /onClose=\{closeFilesPane\}/, '关闭按钮应接到统一回调')
assert.match(chat, /onMobileClose=\{closeFilesPane\}/, '移动端抽屉关闭也应接统一回调')
assert.match(chat, /if \(layout === 'easy'\) setEasyFilesOpen\(false\)/,
  'Esc/关闭应能收起简易模式文件栏')

console.log('easy-files-overlay: ok')
