/**
 * 技能图谱「作用 / 会话启用态 / 正文查看」增强的契约测试.
 *
 * 锁住:
 *   1. 后端 skill 节点带 description / research_role / body_size (图上直接看得到作用);
 *   2. GET /api/skills/graph 支持 ?session_id, 节点带 session_enabled / session_state;
 *   3. 前端节点卡片渲染 description + 会话启用指示灯 + 图例;
 *   4. 前端详情抽屉能查看技能正文 (SKILL.md);
 *   5. 会话入口把 sessionId 传给图谱面板.
 *
 * 运行: node tests/skill-graph-panel-insights.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(here, '..', '..')
const read = relativePath => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8')
const readFrontend = relativePath => fs.readFileSync(path.join(here, '..', relativePath), 'utf8')

const graphService = read('backend/services/skill-graph.ts')
const skillsRoute = read('backend/routes/skills.ts')
const panel = readFrontend('src/components/skill-graph-panel.tsx')
const chat = readFrontend('src/components/chat.tsx')
const sessionWelcome = readFrontend('src/components/session-welcome.tsx')

// ── 1. 后端: 技能元数据透出 ──
assert.match(graphService, /description\?: string/, 'GraphNode 应声明 description')
assert.match(graphService, /research_role\?: string/, 'GraphNode 应声明 research_role')
assert.match(graphService, /body_size\?: number/, 'GraphNode 应声明 body_size')
assert.match(graphService, /description \}/, 'skill 节点应写入 description')
assert.match(graphService, /body_size: bodySize/, 'skill 节点应写入 body_size')

// ── 2. 后端: 会话启用态 ──
assert.match(graphService, /session_enabled\?: boolean/, 'GraphNode 应声明 session_enabled')
assert.match(graphService, /session_state\?: 'enabled' \| 'disabled' \| 'unknown'/, 'GraphNode 应声明 session_state')
assert.match(graphService, /sessionSkillIds\?: string\[\] \| null/, 'buildSkillGraph 应支持 sessionSkillIds 选项')
assert.match(graphService, /node\.session_enabled = sessionSkillSet\.has\(node\.id\)/, '应按清单标注 session_enabled')
assert.match(graphService, /node\.session_state = 'unknown'/, '无会话上下文时应为 unknown')

assert.match(skillsRoute, /req\.query as any\)\?\.session_id/, '/graph 应读取 session_id 查询参数')
assert.match(skillsRoute, /buildLiveSessionSelectionSnapshot/, '会话启用态应走 selection snapshot 真相源')

// ── 3. 前端: 节点卡片 ──
assert.match(panel, /function SessionStateDot/, '应有会话启用指示灯组件')
assert.match(panel, /session_state === 'enabled'/, '节点卡片应按 session_state 区分启用/未启用')
assert.match(panel, /skillSummary\(node\)/, '节点卡片应渲染技能作用摘要')
assert.match(panel, /node\.research_role/, '节点卡片应渲染 research_role 徽标')
assert.match(panel, /skill-graph-legend/, '应有图例说明颜色/徽标含义')
assert.match(panel, /skill-graph-session-count/, '标题栏应显示本次会话启用的技能数')

// ── 4. 前端: 详情抽屉 + 正文查看 ──
assert.match(panel, /function GraphDetailDrawer/, '应有详情抽屉')
assert.match(panel, /function GraphSkillBody/, '应有技能正文查看组件')
assert.match(panel, /skill-graph-view-body/, '应有「查看技能正文」按钮')
assert.match(panel, /skill-graph-session-state/, '详情抽屉应显示会话启用态')
assert.match(panel, /作用/, '详情抽屉应展示技能作用说明')

// ── 5. 前端: 不得"打开即聚焦内置技能" ──
// 回归锁: 内置技能总是排在会话注入清单前面, 曾经用 focusSkillIds[0] 当锚点,
// 导致每次打开都锁死在一个内置技能上, 套件/市场来源完全看不到。
assert.doesNotMatch(panel, /setMode\('focused'\); setSelectedId\(anchor\)/, '不得用清单首项自动聚焦')
assert.doesNotMatch(panel, /useState<GraphMode>\(focusSkillIds\?\.length \? 'focused'/, '初始模式必须是 structure')
assert.match(panel, /useState<GraphMode>\('structure'\)/, '打开图谱应默认结构模式 (全量可见)')

// 单击节点只选中, 不切聚焦模式 (否则点一下就被锁进 1-2 跳子图)
assert.match(panel, /onSelect=\{setSelectedId\}/, '单击节点只应选中, 不应自动切聚焦模式')
assert.match(panel, /onFocus=\{id => \{ setSelectedId\(id\); setFocusAnchorId\(id\); setMode\('focused'\) \}\}/,
  '聚焦应走显式的 onFocus (双击), 并记住锚点')
assert.match(panel, /onNodeDoubleClick=\{\(_, node\) => onFocus\(node\.id\)\}/, '双击应进入聚焦模式')
assert.match(panel, /skill-graph-focus-node/, '详情抽屉应提供显式的「聚焦此技能」入口')

// 「本次会话」模式: 显式入口, 无会话时禁用
assert.match(panel, /key: 'session', label: '本次会话'/, '应有「本次会话」模式')
assert.match(panel, /hasSessionScope/, '应有会话作用域判定')
assert.match(panel, /m\.key !== 'session' \|\| hasSessionScope/, '无会话作用域时该模式不应显示')
assert.match(panel, /sessionScopeIds/, '会话模式应按作用域 id 过滤节点')
assert.match(panel, /本次会话没有启用任何技能/, '会话模式空态应给出返回全部的入口')

// ── 6. 前端: 会话入口传 sessionId ──
assert.match(panel, /sessionId\?: string \| null/, '面板应接受 sessionId')
assert.match(chat, /sessionId=\{sessionId\}/, '执行页应把 sessionId 传给图谱面板')
assert.match(sessionWelcome, /sessionId=\{sessionId\}/, '会话面板应把 sessionId 传给图谱面板')

// ── 7. 布局: 不能再是"一根长柱" ──
// 回归锁: dagre rankdir=LR 会把所有技能堆成一列 (16 个技能 = 2000px 高),
// 视口里只看得到三四个节点, 套件/市场来源全在屏幕外。
assert.match(panel, /function layeredLayout/, '应有分层横向布局')
assert.match(panel, /function dagreLayout/, 'dagre 布局应保留给聚焦模式')
assert.match(panel, /mode === 'focused'\s*\?\s*dagreLayout/, '聚焦模式才用 dagre')
assert.match(panel, /function clusterLayout/, '结构/本次会话应按目录分簇')
assert.match(panel, /\(mode === 'structure' \|\| mode === 'session'\)\s*\?\s*clusterLayout/, '结构/本次会话应使用分簇布局')
assert.match(panel, /: layeredLayout\(built, builtEdges, viewport\)/, '来源/本次会话走分层横向布局')
// 结构/来源拆分关系, 避免三种边混在一起互相穿插.
assert.match(panel, /const contains = data\.edges\.filter\(e => e\.kind === 'contains'\)/, '结构模式只画目录归属边')
// 来源模式用连线标记来源 (用户 2026-11-19 指定): 套件→技能→市场, 市场按技能次序排列.
assert.match(panel, /e\.kind === 'member' \|\| e\.kind === 'origin'/, '来源模式应连线套件/市场')
assert.match(panel, /const marketOrder = new Map<string, number>\(\)/, '市场应按来源技能次序排列')
assert.match(panel, /data-testid="skill-graph-sources"/, '详情仍应展示来源区块')
assert.match(panel, /function SpreadEdge/, '应有防重叠边组件')
assert.match(panel, /function TreeEdge/, '结构模式应有树形正交边')
assert.match(panel, /type: isTree \? 'tree' : 'spread'/, '结构/本次会话用树形边, 其余用防重叠曲线')
assert.match(panel, /const isTree = \(mode === 'structure' \|\| mode === 'session'\) && e\.kind === 'contains'/, '树形边用于结构/本次会话的目录归属')
assert.match(panel, /const step = slotCount > 1 \? Math\.min\(5, \(maxSpread \* 2\) \/ \(slotCount - 1\)\) : 0/,
  '同一源节点的边起点应均匀摊开')
// 目录/项目卡片标题应水平居中 (图标绝对定位, 标题占满整行)
assert.match(panel, /textAlign: isScope \? 'center' : 'left'/, '目录卡片标题应居中')
assert.match(panel, /isScope \? 'w-full px-\[22px\] text-center' : 'flex-1'/, '目录标题应占满整行并居中')
assert.match(panel, /justifyContent: isSkill \? 'flex-start' : 'center'/, '非技能卡片内容应上下居中')
assert.match(panel, /COMPACT_SKILL_THRESHOLD/, '技能多时应切紧凑卡片')
assert.match(panel, /nodeSize\(n\.kind, compact, narrow, sourceLine\)/, '节点尺寸应支持紧凑/窄卡/来源行三种形态')
assert.match(panel, /narrow = mode !== 'focused'/, '横向模式应使用窄卡 (一行能放更多)')

// 分层: 深度由 BFS 定, 层号越大越靠右
assert.match(panel, /const depth = new Map<string, number>\(\)/, '应按关系深度分层')
assert.match(panel, /depth\.set\(c, \(depth\.get\(id\) \?\? 0\) \+ 1\)/, '子节点层号 = 父层号 + 1')
// 回归锁: references 边参与 BFS 会拉出几十层 → 整图几千 px → fitView 0.2.
assert.match(panel, /const structural = \(e: Edge\) => \(\(e\.data as any\)\?\.kind\) !== 'references'/, 'references 不应参与分层')
assert.match(panel, /data: \{ kind: e\.kind, active, slot, slotCount/, '边类型与防重叠槽位应传入布局')

// 关键: suite→skill 是逆向边, 必须把 suite 放到技能**左边**, 箭头才始终向右
assert.match(panel, /kind === 'suite'/, '应按节点类型修正套件层号')
assert.match(panel, /Math\.min\(\.\.\.members\) - 1/, '套件层号应比其成员技能小一层 (放左边)')
assert.match(panel, /Math\.max\(\.\.\.srcs\) \+ 1/, '市场来源层号应比来源技能大一层 (放右边)')

// 层内分列: 搜索「整图缩放比最大」的每列行数
// 回归锁: 旧算法 min(按高, 按宽) 在技能多时会切出十几列 → 整图 5000px, fitView 0.2.
assert.match(panel, /const maxRows = Math\.max\(1, Math\.floor\(\(viewport\.height - OUTER \* 2\) \/ rowStep\)\)/,
  '每列行数应受视口高度约束')
assert.match(panel, /let perCol = 1/, '应搜索每列行数')
assert.match(panel, /const fit = Math\.min\(viewport\.width \/ Math\.max\(1, width\), viewport\.height \/ Math\.max\(1, height\)\)/,
  '应按整图宽高估算缩放比')
assert.doesNotMatch(panel, /perColByWidth/, '不应再用按宽反推每列行数 (会导致列数爆炸)')

// ── 8. 模式按钮不能是"永远点不动"的死按钮 ──
// 回归锁: 「聚焦」之前切走就清掉 selectedId → 再也点不回来; 「本次会话」在没有
// 会话上下文的入口 (技能管理页) 永远灰着。两个按钮等于废了。
assert.match(panel, /const \[focusAnchorId, setFocusAnchorId\] = useState<string \| null>\(null\)/,
  '应记住聚焦锚点 (切走再切回来还能用)')
assert.doesNotMatch(panel, /if \(m\.key !== 'focused'\) setSelectedId\(null\)/,
  '切模式时不应清掉选中 (否则「聚焦」再也点不回来)')
assert.match(panel, /const visibleModes = useMemo\([\s\S]*?m\.key !== 'session' \|\| hasSessionScope/,
  '没有会话作用域时应隐藏「本次会话」按钮, 而不是留个点不动的灰按钮')
assert.match(panel, /if \(mode === 'session' && !hasSessionScope\) setMode\('structure'\)/,
  '会话模式不可用时应回落到结构模式 (否则画布空白)')
assert.match(panel, /先点一个节点, 就能聚焦看它的关联/, '聚焦不可用时应给出怎么用的提示')
assert.match(panel, /focusAnchorId \|\| selectedId/, '聚焦模式下锚点应保持稳定')

// 新建会话流程: 把"本次将启用的技能"传给图谱, 「本次会话」才有意义
const globalCreate = readFrontend('src/components/global-create.tsx')
assert.match(globalCreate, /SkillGraphPanel[\s\S]*?focusSkillIds=/,
  '新建会话流程应把待启用技能传给图谱')

// ── 9. 移动端可显示性 (2026-11-19) ──
// 回归锁: 移动端底部弹层 height:auto 把画布压成 0 高; fitView 把整图缩到 0.2;
// React Flow 默认 .light 类让深色主题节点变成白底深字; 空目录节点撑爆布局.
const css = readFrontend('src/index.css')
assert.match(panel, /className="skill-graph-panel mobius-sheet-panel/, '图谱面板应有专属 class')
assert.match(css, /\.mobius-sheet-panel\.skill-graph-panel \{\s*height: 86dvh !important;/,
  '移动端图谱面板必须有确定高度 (否则 flex-1 画布塌成 0)')
assert.match(panel, /colorMode=\{dark \? 'dark' : 'light'\}/, 'React Flow 应跟随应用主题, 不能默认 .light')
assert.match(panel, /const isMobile = useIsMobile\(\)/, '图谱应识别移动端')
assert.match(panel, /setFlowViewport\(\{/, '移动端应手动设置初始视口')
assert.match(panel, /const zoom = 0\.9/, '移动端初始缩放应可读 (~0.9), 不是 fitView 的 0.2')
assert.match(panel, /const dropEmptyScopes = /, '应过滤没有任何技能的目录节点')
assert.match(panel, /const \[legendOpen, setLegendOpen\] = useState\(false\)/, '移动端图例默认收起')
assert.match(panel, /const nodeH = otherNodes\.reduce\(\(max, n\) => Math\.max\(max, n\.height \?\? 0\), 0\) \|\| 78/,
  'nodeH 初值不能是 78, 否则紧凑卡失效')
assert.match(panel, /let maxColHeight = 0/, '层高应按最高列计算, 不能累加整层节点')

// ── 10. 欢迎页/执行页一致性 + 边偶发丢失 (2026-11-19) ──
// 回归锁: 欢迎页没有 sessionId, 后台不回标 session_state; 本地用 focusSkillIds 合成,
// 否则节点没有绿色启用态, 看起来像另一张图.
assert.match(panel, /const graphData = useMemo\(/, '欢迎页应本地合成 session_state')
assert.match(panel, /enabled \? \('enabled' as const\) : \('disabled' as const\)/, '应按 focusSkillIds 标注启用态')
assert.match(panel, /sessionId \? \(isMobile \? '已启用' : '本次会话启用'\) : '将启用'/, '欢迎页计数应写「将启用」')
assert.match(panel, /m\.key === 'session' && !sessionId\s*\?\s*'将启用'/, '欢迎页模式按钮应写「将启用」')
// 回归锁: 欢迎页弹层挂载时序下, React Flow 偶发 (实测 1/8) store 有 46 条边、
// DOM 却渲染 0 条. 强制 updateNodeInternals 后 16/16 稳定.
assert.match(panel, /useUpdateNodeInternals\(\)/, '应强制重新测量节点 handle')
assert.match(panel, /updateNodeInternals\(laidOut\.map\(n => n\.id\)\)/, '布局后应重测所有节点')
assert.match(panel, /onlyRenderVisibleElements=\{visible\.nodes\.length > 200\}/,
  '小图不应开启视口剔除 (会偶发裁掉全部边)')
assert.match(panel, /const edgeTimer = window\.setTimeout\(\(\) => setRfEdges\(builtEdges\), 0\)/,
  '边应在节点提交后再设置')

// ── 11. 线型冗余编码 (2026-11-28, scientific-visualization 审计结论) ──
// palette_audit 实测: 蓝(#38bdf8) vs 紫(#c084fc) 灰度 ΔL* 仅 6.7, 去掉颜色分不出边类型.
// 所以每种关系再加一种线型, 颜色不再是唯一线索 (WCAG: color cannot be the only cue).
assert.match(panel, /const EDGE_DASH: Record<GEdge\['kind'\], string \| undefined>/, '应按边类型定义线型')
assert.match(panel, /member: '6 4'/, '套件成员应为虚线')
assert.match(panel, /origin: '2 4'/, '市场来源应为点线')
assert.match(panel, /references: '8 3 2 3'/, '技能引用应为点划线')
assert.match(panel, /strokeDasharray: isTree \? undefined : EDGE_DASH\[e\.kind\]/, '边应带上线型')
assert.match(panel, /目录归属[\s\S]{0,600}套件成员[\s\S]{0,600}市场来源/, '图例应说明关系线型')

console.log('skill-graph-panel-insights: ok')
