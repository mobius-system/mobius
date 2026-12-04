/**
 * 「记忆与技能」三处入口的 P1/P2 修复回归锁.
 *
 * 锁住:
 *   1. 欢迎页弹窗是真正的模态: role/aria-modal/aria-labelledby、Esc、焦点陷阱、焦点归还、可见焦点环;
 *   2. 执行页弹窗同样支持 Esc / 焦点陷阱 / 关闭归还焦点;
 *   3. 「强调/追加」改为「状态 chip + 注入动作」, 成功不再复用 error 态, 不再 window.alert;
 *   4. 常规布局内联侧栏补齐计数/搜索/市场/图谱, 窄屏有入口;
 *   5. 入口计数、默认 Tab、空态文案、技能市场位置、「完成」语义统一;
 *   6. 工具菜单不新增「记忆与技能」(用户明确要求).
 *
 * 运行: node frontend/tests/skill-memory-dialog-a11y.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const src = rel => fs.readFileSync(path.join(here, '..', rel), 'utf8')

const picker = src('src/components/global-create.tsx')
const editor = src('src/components/session-welcome.tsx')
const chat = src('src/components/chat.tsx')
const input = src('src/components/easy-session-chat-input.tsx')
const toolMenu = src('src/components/easy-session-tool-menu.tsx')
const configBar = src('src/components/easy-session-config-bar.tsx')

// ── 1. 欢迎页模态 ──
assert.match(picker, /role="dialog"/, '欢迎页面板应有 role=dialog')
assert.match(picker, /aria-modal="true"/, '欢迎页面板应有 aria-modal')
assert.match(picker, /aria-labelledby=\{pickerTitleId\}/, '欢迎页应有 aria-labelledby')
assert.match(picker, /id=\{pickerTitleId\}/, '标题应有可被 labelledby 指向的 id')
assert.match(picker, /if \(event\.key === 'Escape'\)/, '欢迎页应支持 Esc 关闭')
assert.match(picker, /if \(event\.key !== 'Tab'\) return/, '欢迎页应有 Tab 焦点陷阱')
assert.match(picker, /const opener = openerRef\.current[\s\S]*?opener\.focus\(\)/, '关闭时应把焦点归还打开它的入口')
assert.match(picker, /isPickerOpen, close\]/, '焦点管理只在开关时运行, Tab 切换不重跑')
assert.match(picker, /focus-within:outline-2/, '搜索框聚焦应有可见焦点环')
assert.match(picker, /aria-label=\{`全选当前 \$\{filtered\.length\} 项`\}/, '全选按钮应有可访问名称并标注作用域')
assert.match(picker, /aria-label="取消全选当前列表中的项"/, '全不选按钮应有可访问名称')
assert.match(picker, /emptySkillText = '暂无 Skill'/, '空态文案默认值应统一')
assert.match(picker, /emptyMemoryText = '暂无 Memory'/, '空态文案默认值应统一')
assert.match(picker, /onClick=\{\(\) => openPanel\('skill'\)\}/, '入口应记录 opener 后再打开')

// ── 2. 执行页弹窗无障碍 ──
assert.match(editor, /const isTopmost = \(\) =>/, '执行页弹窗应按最上层判断 Esc/Tab')
assert.match(editor, /document\.querySelectorAll<HTMLElement>\('\.mobius-sheet-overlay'\)/,
  '子弹层存在时不应把两层一起关掉')
assert.match(editor, /ref=\{panelRef\}/, '执行页面板应有 ref 供焦点陷阱使用')

// ── 3. 状态与动作分离 + 反馈 ──
assert.match(editor, /const \[notice, setNotice\] = useState\(''\)/, '应有独立的成功提示状态')
assert.match(editor, /const \[actionError, setActionError\] = useState\(''\)/, '应有独立的操作错误状态')
assert.doesNotMatch(editor, /window\.alert\?\.\(e\?\.message \|\| '发送失败'\)/, '不应再用阻塞式 alert')
assert.doesNotMatch(editor, /setError\(`已注入套件/, '成功提示不能写进加载错误态')
assert.match(editor, /'已注入' : '未注入'/, '行内应有 已注入/未注入 状态 chip')
// 状态由 chip 表达, 按钮回到动作文案「强调 / 追加」(用户 2026-11-19 指定)
assert.match(editor, /enabled \? '强调' : '追加'/, '按钮动作应为 强调 / 追加')
assert.match(editor, /data-testid="session-inject-feedback"/, '应有独立反馈条')
assert.match(editor, /role=\{actionError \? 'alert' : 'status'\}/, '反馈条应有正确的 ARIA role')

// ── 4. 常规布局内联侧栏 + 窄屏入口 ──
assert.match(editor, /data-testid="session-context-summary"/, '内联侧栏应有计数摘要')
assert.match(editor, /\{resourceKind && \(\n\s*<>\n\s*<div className="mb-2 flex items-center gap-2">/,
  '内联侧栏也应有搜索框')
assert.match(editor, /setContextMarketOpen\(true\)/, '内联侧栏应有技能市场入口')
assert.match(chat, /\(isMobile \|\| chatBodyNarrow\) && \(/, '窄屏常规模式应有记忆和技能入口')
assert.match(chat, /\{skillMemoryModal && \(\n\s*<SessionSkillMemoryModal/, '弹窗不应只在 easy 布局渲染')
assert.match(chat, /skillMemoryCounts=\{contextCounts\}/, '执行页入口应拿到计数')
assert.match(chat, /selection-snapshot/, '入口计数与面板应同源于 selection snapshot')

// ── 5. 一致性 ──
assert.match(input, /skillMemoryCounts\?:/, '输入区入口应接受计数')
assert.match(input, /smCounts\.skills\[0\]\}\/\{smCounts\.skills\[1\]/, '执行页入口应显示计数')
assert.match(configBar, /emptySkillText="暂无 Skill"/, '欢迎页空态应与执行页一致')
assert.match(chat, /initialPanel: 'skill'/, '默认 Tab 应统一为 Skill')
assert.match(picker, /将启用 \{enabledSkillCount\} 技能 · \{enabledMemoryCount\} 记忆 · 创建会话时生效/, '欢迎页应说明暂存语义并拆分摘要')
assert.match(picker, /完成选择/, '欢迎页按钮应表达暂存语义')
assert.match(editor, /注入即时生效，无需保存/, '执行页应说明即时生效语义')
assert.match(picker, /\{onOpenMarket && \(/, '技能市场入口不应只在 Skill Tab 显示')
// 布局: 技能图谱按钮放在技能市场左边 (与执行页面板头部顺序一致)
const graphEntryAt = picker.indexOf('data-testid="skill-memory-graph-entry"')
const marketEntryAt = picker.indexOf('data-testid="skill-picker-market-entry"')
assert.ok(graphEntryAt > 0 && marketEntryAt > graphEntryAt, '技能图谱按钮应在技能市场左侧')

// ── 6. 工具菜单保持现状 ──
assert.doesNotMatch(toolMenu, /label="记忆和技能"|label="记忆与技能"/, '工具菜单不新增记忆与技能入口')
assert.match(toolMenu, /label="技能图谱"/, '工具菜单应保留技能图谱入口')

console.log('skill-memory-dialog-a11y: ok')
