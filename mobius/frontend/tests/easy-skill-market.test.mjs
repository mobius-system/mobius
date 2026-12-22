/**
 * 极简模式「技能市场」接入的契约测试 (issue 2026-11-12).
 *
 * 锁住:
 *   1. 后端市场路由存在: 配置 / 目录 / 详情 / 导入 / 已导入映射;
 *   2. 下载必须走 SHA-256 + Ed25519 验签后才解包;
 *   3. 极简模式上下文面板有「技能市场」Tab, 且支持 ?panel=context&tab=market 深链;
 *   4. 欢迎页 Skill / Memory 是两个独立入口, 不再合并成「记忆和技能」单按钮;
 *   5. 执行页输入区有常驻 Skill / Memory 入口;
 *   6. 市场入口同时覆盖 SkillManager 的「添加」与新建 Skill 弹窗.
 *
 * 运行: node tests/easy-skill-market.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(here, '..', '..')
const read = relativePath => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8')
const readFrontend = relativePath => fs.readFileSync(path.join(here, '..', relativePath), 'utf8')

const route = read('backend/routes/skill-market.ts')
const download = read('backend/services/skill-market/download.ts')
const verify = read('backend/services/skill-market/verify.ts')
const install = read('backend/services/skill-market/install.ts')
const publish = read('backend/services/skill-market/publish.ts')
const installSuite = read('backend/services/skill-market/install-suite.ts')
const suitesStore = read('backend/services/skill-market/suites.ts')
const publishDialog = readFrontend('src/components/skill-publish-dialog.tsx')
const skillsFs = read('backend/services/skills-fs.ts')
const server = read('server.js')
const page = readFrontend('src/pages/EasyModePage.tsx')
const configBar = readFrontend('src/components/easy-session-config-bar.tsx')
const picker = readFrontend('src/components/global-create.tsx')
const chatInput = readFrontend('src/components/easy-session-chat-input.tsx')
const skillsManager = readFrontend('src/components/skills.tsx')
const sessionWelcome = readFrontend('src/components/session-welcome.tsx')
const entryCard = readFrontend('src/components/viewer/EntryCard.tsx')
const panels = readFrontend('src/components/panels.tsx')
const panel = readFrontend('src/components/skill-market-panel.tsx')
const service = readFrontend('src/services/skill-market.ts')

// ---- 后端 ----
assert.match(server, /app\.use\('\/api\/skill-market', skillMarketRoutes\)/, '后端必须挂载 /api/skill-market')
for (const routePath of ['/config', '/items', '/import', '/import-suite', '/installed', '/suites/installed', '/suites/:slug', '/suites/:slug/copy', '/suites/:slug/access', '/suites/:slug/export', '/publish', '/submissions/:id', '/publish/status']) {
  assert.ok(route.includes(`'${routePath}'`), `缺少市场路由 ${routePath}`)
}
assert.match(route, /listCatalog/, '目录路由要接市场目录服务')
assert.match(route, /importMarketSkill/, '导入路由要接安装服务')
assert.match(route, /canContributeProjectContext/, '项目级导入必须校验项目写权限')

assert.match(download, /x-content-sha256/, '下载后必须比对市场 SHA-256 响应头')
assert.match(download, /x-nutshell-signature/, '下载后必须校验市场签名')
assert.match(download, /assertSignature/, '必须调用签名校验')
assert.match(verify, /ed25519/i, '签名算法必须是 Ed25519')
assert.match(verify, /nutshell\.skill-signature\.v1/, '技能签名 schema 固定')
assert.match(verify, /nutshell\.skill-collection-signature\.v1/, '套件签名 schema 固定')
assert.match(install, /extractZipSecure/, '验签后必须安全解包')
assert.match(install, /assertSafeTree/, '解包后必须校验符号链接/大小')
assert.match(install, /Skills\.installFromMarket/, '必须复用 skills-fs 的安装入口')
assert.match(skillsFs, /\.mobius-market\.json/, '导入技能必须写来源旁路文件')
assert.match(publish, /nutshell\.skill-manifest\.v2/, '发布必须生成市场 manifest')
assert.match(publish, /skills\/submissions/, '发布必须调用市场投稿接口')
assert.match(publish, /Idempotency-Key/, '发布必须带幂等键')
assert.match(publish, /sha256Hex/, '发布必须计算最终 ZIP 摘要')
assert.match(publish, /capabilities/, '发布 manifest 必须补 capabilities (1-32)')
assert.match(read('backend/services/skill-memory-migration.ts'), /market: sk\.market/, '管理中心库存要返回 market 来源')

// ---- 套件安装 ----
assert.match(installSuite, /downloadVerifiedArtifact/, '套件安装必须先下载并验签套件 ZIP')
assert.match(installSuite, /suite_member_unavailable/, '成员不可用时必须中止安装')
assert.match(installSuite, /Skills\.installFromMarket/, '成员技能必须复用 skills-fs 安装入口')
assert.match(installSuite, /createdSkillIds[\s\S]*Skills\.delete/, '安装失败必须回滚已创建成员')
assert.match(installSuite, /saveSuiteRecord/, '安装成功必须保存套件记录')
assert.match(suitesStore, /listSuiteRecords/, '要有已安装套件列表')

// ---- 前端 ----
for (const endpoint of ['/api/skill-market/config', '/api/skill-market/items', '/api/skill-market/import', '/api/skill-market/import-suite', '/api/skill-market/suites/installed', '/api/skill-market/installed']) {
  assert.ok(service.includes(endpoint), `前端服务缺少 ${endpoint}`)
}
assert.match(page, /tab=market|'market'/, '极简模式要支持技能市场 Tab')
assert.match(page, /SkillMarketPanel/, '上下文面板要渲染技能市场')
assert.match(page, /easy-context-market-tab/, '技能市场 Tab 要有稳定测试入口')
assert.match(page, /SkillMarketModal/, '欢迎页打开市场要用弹窗, 不能卸载欢迎页')

assert.match(panel, /skill-market-import/, '详情弹窗要有导入按钮')
assert.match(panel, /skill-market-conflict/, '导入要能选择同名处理策略')
assert.match(panel, /下载 → 验签|验签|正在验签/, '导入过程要提示下载/验签')
assert.match(panel, /skill-suite-import/, '套件详情要有安装按钮')
assert.match(panel, /installed-suites/, '要有已安装套件列表')
assert.match(panel, /installedSuiteSameVersion/, '已安装套件同版本要禁用安装并显示已安装')
assert.match(panel, /installedSameVersion/, '已导入技能同版本要禁用导入并显示已导入')
assert.match(panel, /importSkillMarketSuite/, '套件安装要接后端接口')
assert.match(panel, /HighlightText/, '搜索结果要标出关键词')
assert.match(panel, /<mark/, '关键词高亮要用 mark 元素')
assert.match(panel, /import-suite-member-/, '套件成员要能单独导入')
assert.match(panel, /SuiteUninstallDialog/, '已安装套件要有卸载确认弹窗')
assert.match(panel, /suite-uninstall-confirm/, '卸载确认按钮要有稳定测试入口')
assert.match(panel, /detail-uninstall-suite/, '套件详情也要能直接卸载')
assert.match(panels, /SkillSuiteDeleteDialog/, '管理中心删除套件成员也要二选一')
assert.match(panels, /suitesOfItem/, '管理中心要识别套件成员')
assert.match(picker, /skillMarketBadge/, '欢迎页记忆与技能弹窗要显示来源徽标')
assert.match(picker, /groupSkillsBySuite/, '欢迎页弹窗要按套件分组')
assert.match(picker, /picker-suite-group-/, '欢迎页弹窗套件分组要有入口')
assert.match(picker, /picker-suite-select-/, '欢迎页套件要能一键选中/取消全部成员')
assert.match(sessionWelcome, /groupSkillsBySuite/, '执行页 Skill 面板要按套件分组')
assert.match(sessionWelcome, /session-suite-group-/, '执行页套件分组要有入口')
assert.match(sessionWelcome, /modalStyle/, '执行页弹窗要复用欢迎页的弹窗形态')
assert.match(sessionWelcome, /session-context-tab-skill/, '执行页弹窗要有 Skill/Memory 文字 Tab')
assert.match(sessionWelcome, /session-context-search/, '执行页弹窗要有搜索框')
assert.match(panels, /groupSkillsBySuite/, '管理中心要按套件分组')
assert.match(panels, /admin-suite-group-/, '管理中心套件分组要有入口')
assert.match(panels, /admin-suite-select-/, '管理中心套件要能一键选中/取消全部成员')

assert.match(configBar, /singleTrigger/, '欢迎页保留「记忆和技能」单入口')
assert.match(configBar, /onOpenMarket=\{onOpenMarket\}/, '欢迎页 Skill 弹窗要能进入技能市场')
assert.match(picker, /技能市场/, 'Skill 弹窗要有技能市场入口')
const toolMenu = readFrontend('src/components/easy-session-tool-menu.tsx')
assert.doesNotMatch(toolMenu, /注入 Skill|注入 Memory/, '工具菜单不应重复 Skill/Memory 注入项')
assert.match(chatInput, /easy-session-skill-memory-entry/, '执行页输入区要有「记忆和技能」单入口')
assert.match(chatInput, /记忆和技能/, '执行页单入口文案应为「记忆和技能」')
assert.doesNotMatch(chatInput, /easy-session-skill-entry|easy-session-memory-entry/, '执行页不应再拆成两个入口')
assert.match(skillsManager, /skill-market|SkillMarketModal/, '技能管理要能打开市场')
assert.match(skillsManager, /从技能市场导入/, '新建 Skill 要支持从技能市场导入')
assert.match(skillsManager, /SkillPublishDialog/, '技能管理要能打开发布弹窗')
assert.match(publishDialog, /skill-publish-submit/, '发布弹窗要有提交按钮')
assert.match(publishDialog, /pending_review/, '发布弹窗要展示审核状态')
assert.match(publishDialog, /MARKET_CATEGORIES/, '发布弹窗要能选择市场分类 (必填 1-16)')
assert.match(publishDialog, /skill-publish-category-/, '分类要有稳定测试入口')
assert.match(publishDialog, /slug_conflict/, 'slug 冲突要给出可读提示')
assert.match(service, /skillMarketBadge/, '来源徽标逻辑要统一')
assert.match(skillsManager, /skillMarketBadge/, '技能列表要用统一来源徽标')
assert.match(skillsManager, /skillGroups/, '套件成员要按套件分组展示')
assert.match(skillsManager, /suite-group-/, '套件分组头要有折叠入口')
assert.match(skillsManager, /skill-row--suite-member/, '套件成员要缩进到套件分组下')
assert.match(skillsManager, /suite-actions-/, '套件分组要有整体操作菜单')
assert.match(skillsManager, /SuiteCopyDialog/, '套件要支持整体复制')
assert.match(skillsManager, /SuiteAccessDialog/, '套件要支持批量权限/访客管理')
assert.match(skillsManager, /exportInstalledSuite/, '套件要支持整体导出')
assert.match(skillsManager, /suite-delete-confirm/, '套件要支持整体删除确认')
assert.match(sessionWelcome, /skillMarketBadge/, '会话 Skill 面板要显示来源徽标')
// 用户消息悬停不能被时间替换 (会导致闪烁且无法复制).
assert.doesNotMatch(entryCard, /group-hover\/preview:hidden/, '悬停不得隐藏用户消息正文')
assert.doesNotMatch(entryCard, /hoverTs && <span[^>]*group-hover\/preview:inline/, '悬停不得用时间替换摘要文字')
assert.match(panels, /从技能市场导入/, '新建 Skill 弹窗要支持从技能市场导入')

console.log('技能市场接入契约测试通过')
