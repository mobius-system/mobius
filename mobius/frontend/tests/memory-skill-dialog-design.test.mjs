/**
 * 「记忆与技能」弹窗设计修复回归锁 (2026-11-27 P1/P2/P3)。
 *
 * 锁住:
 *   1. 未选/未注入的条目不再用 opacity 压正文 (文字保持满对比度);
 *   2. 套件头不再是 button 套 button (嵌套交互控件);
 *   3. 欢迎页提供技能正文预览入口 + 预览弹层;
 *   4. 两个弹窗都有模式条, 明确"何时生效";
 *   5. 两个弹窗都有 scope / 已选(已注入) 筛选;
 *   6. 选择列表不再显示「未发布」(投稿状态对选择无意义);
 *   7. 移动端触控目标 ≥24px, 主按钮 ≥44px;
 *   8. 批量操作标注作用域; 键盘快捷键 (Esc 清空 / Cmd+A 全选 / ↓ 进列表);
 *   9. 底部摘要拆成技能/记忆两项。
 *
 * 运行: node frontend/tests/memory-skill-dialog-design.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = rel => fs.readFileSync(path.join(here, '..', rel), 'utf8')

const picker = read('src/components/global-create.tsx')
const editor = read('src/components/session-welcome.tsx')
const preview = read('src/components/skill-preview-modal.tsx')

// ── 1. 不再用 opacity 压正文 ──
assert.doesNotMatch(picker, /opacity: mutex \? 0\.4 : checked \? 1 : 0\.5/, '欢迎页不应降透明度压正文')
assert.doesNotMatch(editor, /min-w-0 flex-1 \$\{enabled \? '' : 'opacity-60'\}/, '执行页不应降透明度压正文')
assert.match(picker, /borderLeft: '2px solid var\(--accent-primary\)'/, '欢迎页选中行应用状态条表达')
assert.match(editor, /var\(--text-success\) 5%, transparent/, '执行页已注入行应用状态条表达')

// ── 2. 套件头无嵌套按钮 ──
assert.doesNotMatch(editor, /session-suite-group-\$\{group\.suite\.slug\}[\s\S]{0,900}?\/>\s*\{?\(\(\) => \{[\s\S]{0,600}?<button/, '套件头不应再是 button 套 button')
assert.match(editor, /套件头: 外层用 div/, '套件头应改为 div 包裹')
// 回归锁: JSX 子节点位置的裸 /* */ 不是注释, 会被当文本渲染出来.
// 必须写成 {/* ... */}. (2026-11-27 曾把「套件头: 外层用 div…」显示在弹窗里)
assert.doesNotMatch(editor, /^\s+\/\* 套件头/m, 'JSX 子节点位置的裸注释会被渲染成文本')
assert.match(editor, /\{\/\* 套件头: 外层用 div/, '注释应写成 JSX 注释 {/* */}')

// ── 3. 欢迎页正文预览 ──
assert.match(picker, /data-testid=\{`skill-preview-entry-\$\{it\.id\}`\}/, '欢迎页行内应有正文预览入口')
assert.match(picker, /<SkillPreviewModal item=\{previewItem\}/, '欢迎页应挂载预览弹层')
assert.match(preview, /data-testid="skill-preview-modal"/, '预览弹层应有测试标识')
assert.match(preview, /\/api\/skills\/catalog/, '预览应支持项目级/内置技能 (catalog 接口)')

// ── 4. 模式条 ──
assert.match(picker, /创建会话前选择 · 创建时生效/, '欢迎页应有模式条')
assert.match(editor, /data-testid="session-context-mode-bar"/, '执行页应有模式条')
assert.match(editor, /当前会话 · 操作即时注入/, '执行页模式条文案应说明即时注入')

// ── 5. 筛选 ──
// 执行页(会话内 Skill/Memory 面板)的 scope / 只看已注入 筛选栏已按用户要求整体删除 (2026-12-22).
assert.match(picker, /只看已选/, '欢迎页应有"只看已选"筛选')
assert.match(picker, /scopeFilter/, '欢迎页应有 scope 筛选')
assert.doesNotMatch(editor, /session-context-filters/, '执行页不应再有筛选栏')

// ── 6. 不显示「未发布」 ──
assert.doesNotMatch(picker, />未发布</, '欢迎页选择列表不应显示"未发布"')
assert.doesNotMatch(editor, />未发布</, '执行页选择列表不应显示"未发布"')

// ── 7. 移动端触控 ──
assert.match(picker, /h-11 px-4 rounded-lg text-\[length:var\(--fs-md\)\] btn-primary sm:h-8/, '欢迎页主按钮移动端应 ≥44px')
assert.match(editor, /h-11 rounded-lg px-4 text-\[length:var\(--fs-md\)\] font-medium btn-primary sm:h-8/, '执行页主按钮移动端应 ≥44px')
assert.match(editor, /h-8 w-8 flex-shrink-0 items-center justify-center rounded-md[\s\S]{0,200}?sm:h-6 sm:w-6/, '执行页预览按钮移动端应 ≥32px')

// ── 8. 批量作用域 + 键盘 ──
assert.match(picker, /全选 \{filtered\.length\}/, '批量按钮应标注作用域 (当前结果条数)')
assert.match(picker, /if \(\(e\.metaKey \|\| e\.ctrlKey\) && e\.key\.toLowerCase\(\) === 'a'/, '应支持 Cmd/Ctrl+A 全选')
assert.match(picker, /e\.key === 'ArrowDown'/, '应支持 ↓ 进入列表')
assert.match(picker, /e\.key === 'Escape' && q/, '搜索框 Esc 应清空')

// ── 9. 底部摘要拆分 ──
assert.match(picker, /将启用 \{enabledSkillCount\} 技能 · \{enabledMemoryCount\} 记忆/, '欢迎页摘要应拆成技能/记忆')
assert.match(picker, /完成选择/, '欢迎页按钮应表达暂存语义')
assert.match(editor, /注入即时生效，无需保存/, '执行页应说明即时生效')

console.log('memory-skill-dialog-design: ok')
