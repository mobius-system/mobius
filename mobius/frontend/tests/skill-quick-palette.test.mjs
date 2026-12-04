/**
 * Skill / Memory Quick Palette 回归锁 (2026-11-28).
 *
 * 锁住:
 *   1. 共享数据层 services/session-skills.ts (取数 / 注入 / 读正文);
 *   2. 面板本身: 搜索、已注入快捷区、行内 查看/注入|强调、打开完整面板、键盘;
 *   3. 执行页入口: 桌面端开 palette, 移动端开完整面板;
 *   4. 状态同步: 注入后广播 mobius:session-skills-changed, 入口计数与完整面板都刷新;
 *   5. Esc 层级: 正文预览开着时 Esc 只关预览, 不关面板;
 *   6. 无障碍: 焦点环、进场动效、关闭后焦点归还触发按钮。
 *
 * 运行: node frontend/tests/skill-quick-palette.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = rel => fs.readFileSync(path.join(here, '..', rel), 'utf8')

const palette = read('src/components/skill-quick-palette.tsx')
const svc = read('src/services/session-skills.ts')
const input = read('src/components/easy-session-chat-input.tsx')
const chat = read('src/components/chat.tsx')
const editor = read('src/components/session-welcome.tsx')

// ── 1. 共享数据层 ──
assert.match(svc, /export async function fetchSessionSkills/, '应有取数函数')
assert.match(svc, /export async function injectSessionItem/, '应有注入函数')
assert.match(svc, /export async function fetchSessionItemBody/, '应有读正文函数')
assert.match(svc, /\/api\/sessions\/\$\{sessionId\}\/selection-snapshot/, '数据源应为 selection-snapshot')
assert.match(svc, /\/api\/sessions\/\$\{sessionId\}\/emphasize/, '注入应走 emphasize')
assert.match(svc, /\/api\/sessions\/\$\{sessionId\}\/context-item/, '正文应走 context-item')

// ── 2. 面板能力 ──
assert.match(palette, /data-testid="skill-quick-palette"/, '面板应有测试标识')
assert.match(palette, /data-testid="skill-quick-search"/, '应有搜索框')
assert.match(palette, /本会话已注入/, '应有已注入快捷区')
assert.match(palette, /data-testid="skill-quick-open-full"/, '应有打开完整面板入口')
assert.match(palette, /aria-label=\{`\$\{item\.enabled \? '强调' : '注入'\} \$\{item\.name\}`\}/, '行内动作按钮应区分 注入/强调')
assert.match(palette, /aria-label=\{`查看 \$\{item\.name\} 的正文`\}/, '应有查看正文按钮')
assert.match(palette, /event\.key === 'ArrowDown' \|\| event\.key === 'ArrowUp'/, '应支持 ↑↓ 选行')
assert.match(palette, /event\.key === 'Enter'/, '应支持 Enter 注入/强调')
assert.match(palette, /↑↓ 选择 · Enter 注入\/强调 · Esc 关闭/, '应有键盘提示')

// ── 3. 入口: 桌面 palette / 移动端面板 ──
assert.match(input, /setQuickPaletteOpen\(value => !value\)/, '桌面端入口应开 palette')
assert.match(input, /if \(isMobile\) \{\s*follow\.onInjectSkill\?\.\(\) \|\| follow\.onInjectMemory\?\.\(\)/, '移动端应走完整面板')
assert.match(input, /!isMobile && follow\?\.sessionId && quickPaletteOpen/, 'palette 只在桌面端渲染')
assert.match(input, /<SkillQuickPalette/, '应挂载 palette')

// ── 4. 状态同步 ──
assert.match(palette, /mobius:session-skills-changed/, '注入后应广播变更事件')
assert.match(chat, /mobius:session-skills-changed/, '入口计数应监听变更事件')
assert.match(editor, /mobius:session-skills-changed/, '完整面板应监听变更事件')

// ── 5. Esc 层级 ──
assert.match(palette, /if \(previewOpenRef\.current\) \{ setPreview\(null\); return \}/, '预览开着时 Esc 只关预览')
assert.match(palette, /previewOpenRef/, '应有预览开合的 ref')

// ── 6. 无障碍 ──
assert.match(palette, /easy-popover-in/, '应有进场动效')
assert.match(palette, /focus-visible:ring-2 focus-visible:ring-\[var\(--accent-primary\)\]/, '应有可见焦点环')
assert.match(palette, /opener\?\.focus\?\.\(\)/, '关闭后应归还焦点给触发按钮')
assert.match(palette, /focus-within:outline/, '搜索框应有聚焦指示')

console.log('skill-quick-palette: ok')
