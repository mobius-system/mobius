/**
 * 欢迎页两个下拉菜单的「创建入口置顶」契约 (issue 综合11月 · 设计师之眼).
 *
 * 背景: 任务下拉 / 项目菜单里只能挑已有的, 想新建得先关掉下拉、去顶栏点 + 再点「新建任务 / 新建项目」,
 * 创建完回来还得重新选. 用户要求:
 *   ① 任务下拉第一项 = 「创建新任务」, 弹窗复用顶栏 + 菜单那一个 (GlobalCreateRoot → CreateIssueForm);
 *   ② 项目菜单第一项 = 「新建项目」, 弹窗复用顶栏 + 菜单那一个 (GlobalCreateRoot → NewProjectModal).
 *
 * 锁住:
 *   - 两个入口都在列表第一项 (源码顺序上先于可滚动列表), 不随列表滚动;
 *   - 弹窗走同一个 GlobalCreateRoot, 不另起一套表单;
 *   - 从欢迎页打开「创建新任务」时默认项目 = 输入框里选中的项目 (不是 URL 参数);
 *   - 建完任务直接回到欢迎页并选中它 (列表重拉 + issueId 落位), 空项目不再把任务下拉置灰.
 *
 * 运行: node tests/easy-create-entry.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const readSource = relativePath => fs.readFileSync(path.join(here, '..', relativePath), 'utf8')

const barSource = readSource('src/components/easy-session-config-bar.tsx')
const projectSelectorSource = readSource('src/components/easy-session-project-selector.tsx')
const pageSource = readSource('src/pages/EasyModePage.tsx')
const createSource = readSource('src/components/global-create.tsx')
const shellSource = readSource('src/components/shell.tsx')

/** 源码里第一次出现的位置, 用来判断「谁在前」 */
const indexOf = (source, needle, what) => {
  const at = source.indexOf(needle)
  assert.notEqual(at, -1, `源码里找不到 ${what}: ${needle}`)
  return at
}

// ===== 1. 顶栏 + 菜单是「复用」的基准: 两个弹窗都从 GlobalCreateRoot 走 =====
assert.match(
  createSource,
  /\{ kind: 'project', label: '新建项目', icon: FolderPlus \}/,
  '顶栏菜单要有「新建项目」',
)
assert.match(
  createSource,
  /\{ kind: 'issue', label: '新建任务', icon: CircleDot \}/,
  '顶栏菜单要有「新建任务」',
)
assert.match(
  createSource,
  /if \(kind === 'project'\) return \([\s\S]*?<NewProjectModal/,
  'GlobalCreateRoot: project → NewProjectModal',
)
assert.match(
  createSource,
  /if \(kind === 'issue'\) return <CreateIssueForm onClose=\{onClose\} onDone=\{handleDone\} defaultProjectId=\{ctx\.projectId\} \/>/,
  'GlobalCreateRoot: issue → CreateIssueForm, 默认项目来自 ctx.projectId',
)
assert.match(
  shellSource,
  /<GlobalCreateMenu[\s\S]*?onPick=\{setCreateKind\}[\s\S]*?<GlobalCreateRoot[\s\S]*?kind=\{createKind\}/,
  '顶栏: 菜单选中 → setCreateKind → GlobalCreateRoot',
)

// ===== 2. 任务下拉第一项 = 「创建新任务」 (panelAction 固定在列表上方) =====
assert.match(
  barSource,
  /onCreateIssue\?: \(\) => void/,
  '配置条要接收 onCreateIssue',
)
assert.match(
  barSource,
  /panelAction=\{projectId && onCreateIssue \? \{ label: '创建新任务', onClick: onCreateIssue, icon: <CircleDot[\s\S]*?\} : undefined\}/,
  '任务下拉的 panelAction 要是「创建新任务」, 且用顶栏同款 CircleDot 图标',
)
assert.match(
  barSource,
  /disabled=\{!projectId\}/,
  '选了项目任务下拉就可点 (空项目也要能从这里建第一个任务)',
)
assert.match(
  createSource,
  /\{panelAction && \([\s\S]*?\{panelAction\.icon \|\| <FolderPlus[\s\S]*?<span className="truncate">\{panelAction\.label\}<\/span>/,
  'DropdownSelect: panelAction 渲染在列表之前, 图标可定制 (默认 FolderPlus)',
)
assert.ok(
  indexOf(createSource, '{panelAction && (', 'panelAction 区块') < indexOf(createSource, '<div className="flex-1 min-h-0 overflow-y-auto py-1">', '可滚动列表'),
  'DropdownSelect: panelAction 必须在可滚动列表之前 (第一项, 且不随列表滚动)',
)
assert.match(
  createSource,
  /\(panelAction \? 44 : 0\)/,
  'DropdownSelect: 面板高度估算要把 panelAction 行算进去 (向上展开不压触发器)',
)

// ===== 3. 项目菜单第一项 = 「新建项目」 (紧贴搜索框, 列表之前, 不在底部) =====
assert.match(
  projectSelectorSource,
  /data-testid="easy-project-create"[\s\S]*?onClick=\{\(\) => \{ closeMobileSheet\(\(\) => setOpen\(false\)\); onCreateProject\(\) \}\}[\s\S]*?<FolderPlus[\s\S]*?<span>新建项目<\/span>/,
  '项目菜单要有「新建项目」入口, 点击关菜单并调 onCreateProject, 图标与顶栏同款 FolderPlus',
)
const createBtnAt = indexOf(projectSelectorSource, 'data-testid="easy-project-create"', '新建项目按钮')
const listAt = indexOf(projectSelectorSource, 'className="max-h-[320px] overflow-y-auto"', '项目可滚动列表')
assert.ok(createBtnAt < listAt, '「新建项目」必须排在项目列表之前 (第一项)')
assert.ok(
  createBtnAt < indexOf(projectSelectorSource, 'filtered.map(p => (', '项目行渲染'),
  '「新建项目」必须在所有项目行之前',
)
assert.doesNotMatch(
  projectSelectorSource,
  /新建项目: 固定在弹窗底部/,
  '「新建项目」不能再固定在弹窗底部',
)
assert.match(
  projectSelectorSource,
  /onCreateProject: \(\) => void/,
  '项目选择器仍要把 onCreateProject 作为必填入口',
)

// ===== 4. 页面接线: 两个入口都打开同一个 GlobalCreateRoot; 任务弹窗默认项目 = 输入框选中的项目 =====
assert.match(
  barSource,
  /onCreateProject=\{onCreateProject\}/,
  '配置条把 onCreateProject 透传给项目选择器',
)
assert.match(
  pageSource,
  /onCreateProject=\{\(\) => setCreateKind\('project'\)\}/,
  '欢迎页: 「新建项目」→ setCreateKind(project) → GlobalCreateRoot → NewProjectModal',
)
assert.match(
  pageSource,
  /onCreateIssue=\{\(\) => openCreateIssue\(welcomeSelection\.projectId\)\}/,
  '欢迎页: 「创建新任务」用输入框里选中的项目打开',
)
assert.match(
  pageSource,
  /const openCreateIssue = \(projectId = ''\) => \{\s*setCreateProjectOverride\(projectId\)\s*setCreateKind\('issue'\)\s*\}/,
  'openCreateIssue: 记下默认项目 + setCreateKind(issue)',
)
assert.match(
  pageSource,
  /const createDefaultProjectId = createProjectOverride \|\| effectiveProject \|\|/,
  'GlobalCreateRoot 的 ctx.projectId 优先取欢迎页传入的项目 (它不同步到 URL)',
)
assert.match(
  pageSource,
  /\{createKind && \([\s\S]*?<GlobalCreateRoot\s+kind=\{createKind\}\s+ctx=\{\{ projectId: createDefaultProjectId, issueId: createDefaultIssueId \}\}/,
  '欢迎页: createKind → 同一个 GlobalCreateRoot (与顶栏同一套弹窗)',
)
assert.match(
  pageSource,
  /onClose=\{\(\) => \{\s*setCreateKind\(null\)\s*setCreateIssueOverride\(''\)\s*setCreateProjectOverride\(''\)\s*\}\}/,
  '关闭弹窗要清掉项目覆盖值',
)

// ===== 5. 建完任务直接回到欢迎页并选中它 =====
assert.match(
  pageSource,
  /issuesRefreshKey=\{issuesRefreshKey\}/,
  '欢迎页要把 issuesRefreshKey 传给配置条',
)
assert.match(
  pageSource,
  /if \(kind === 'issue' && entity\?\.id\) \{[\s\S]*?setIssuesRefreshKey\(key => key \+ 1\)[\s\S]*?issueId: String\(entity\.id\),\s*issueTitle: String\(entity\.title \|\| ''\),/,
  '新建任务成功后: 重拉任务列表 + 把新任务设为当前任务',
)
assert.match(
  pageSource,
  /projectId: entity\.project_id \? String\(entity\.project_id\) : current\.projectId,/,
  '新任务所在项目要跟着落位 (用户可能在表单里换过项目)',
)
assert.match(
  barSource,
  /issuesRefreshKey\?: number/,
  '配置条要接收 issuesRefreshKey',
)
assert.match(
  barSource,
  /\}, \[projectId, issuesRefreshKey\]\)/,
  '配置条: 项目或 issuesRefreshKey 变化都要重拉任务列表',
)

console.log('欢迎页创建入口置顶契约测试通过')
