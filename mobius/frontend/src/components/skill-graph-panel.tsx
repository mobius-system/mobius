/**
 * 技能关系图谱视图 (设计案 G1-G3, docs/blueprints/skill-relationship-graph-design.md).
 *
 * 数据: GET /api/skills/graph 现算返回 {nodes, edges} —
 *   scope(我的技能/项目/内置) ──contains──> skill ──origin──> market(市场来源)
 *   suite(已安装套件) ──member──> skill
 * 三种模式: 结构(默认) / 来源 / 聚焦(选中节点双向 1-2 跳)。
 *
 * G4 增强 (本轮):
 *   1. 节点卡片直接显示技能"作用"——description 摘要 + research_role 徽标 + 正文体量,
 *      不必点开就能判断这个技能干什么用的。
 *   2. 节点卡片显示"当前会话是否启用该技能"——传 sessionId 时后端按真实注入清单回标
 *      session_enabled / session_state, 启用=绿色实心点+边框高亮, 未启用=灰色空心点。
 *   3. 详情抽屉可查看技能正文 (SKILL.md) —— 复用 GET /api/skills/:id 的 body。
 *
 * 渲染复用 research-graph 的 @xyflow/react + dagre 组合 (设计案 §4.1: 不自绘 Canvas,
 * 几百节点是该组合的舒适区), 样式走主题变量, 移动端走统一底部弹层规范。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  Controls,
  Handle,
  Position,
  BaseEdge,
  type EdgeProps,
  useNodesState,
  useEdgesState,
  useReactFlow,
  useUpdateNodeInternals,
  useStore as useFlowStore,
  type Node,
  type Edge,
  type NodeProps,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import dagre from 'dagre'
import {
  Box,
  Boxes,
  CheckCircle2,
  Circle,
  FileText,
  Loader2,
  RefreshCw,
  Search,
  Store,
  X,
} from 'lucide-react'
import { api, useStore } from '../store'
import { closeMobileSheet } from '../services/mobile-sheet'
import { useIsMobile } from './resizable-panel'

type GraphMode = 'structure' | 'sources' | 'focused' | 'session'

type GNode = {
  id: string
  kind: 'scope' | 'skill' | 'suite' | 'market'
  name: string
  scope?: string
  dir?: string
  version?: string
  members?: number
  market?: string
  suites?: string[]
  related?: string[]
  /** skill: 前端补出的来源名称 (来源模式直接标在卡片/详情里, 不再画连线) */
  sources?: Array<{ kind: 'suite' | 'market'; id: string; name: string; version?: string }>
  /** SKILL.md frontmatter 的 description —— 技能作用的一句话说明 */
  description?: string
  /** SKILL.md frontmatter 的 research_role —— 角色标签 (如 reviewer / writer) */
  research_role?: string
  /** SKILL.md 正文字节数 —— 内容体量 */
  body_size?: number
  /** SKILL.md 最后修改时间 */
  updated_at?: string
  /** 当前会话是否实际注入该技能 */
  session_enabled?: boolean
  /** 会话启用态: enabled / disabled / unknown(与该会话无关) */
  session_state?: 'enabled' | 'disabled' | 'unknown'
}
type GEdge = { from: string; to: string; kind: 'contains' | 'member' | 'origin' | 'references' }
type GraphData = { version: number; nodes: GNode[]; edges: GEdge[] }

const MODE_LABELS: Array<{ key: GraphMode; label: string; hint: string }> = [
  { key: 'structure', label: '结构', hint: '目录归属: 我的技能/项目/内置 → 技能' },
  { key: 'sources', label: '来源', hint: '技能 → 市场来源 / 所属套件' },
  { key: 'focused', label: '聚焦', hint: '选中技能的双向关联 (1-2 跳)' },
  { key: 'session', label: '本次会话', hint: '只显示本次会话实际启用的技能及其来源' },
]

const EDGE_COLOR: Record<GEdge['kind'], string> = {
  contains: 'var(--border-color-strong)',
  member: 'var(--accent-suite)',
  origin: 'var(--text-muted)',
  references: 'var(--accent-primary)',
}

// 常态边: 低饱和、偏细, 让几十条线成为"背景结构"而不是互相抢眼.
// 选中某个节点后再用 EDGE_COLOR 的实色高亮它的直接关系.
const EDGE_BASE_COLOR: Record<GEdge['kind'], string> = {
  contains: 'color-mix(in srgb, var(--text-muted) 52%, transparent)',
  member: 'color-mix(in srgb, var(--accent-suite) 58%, transparent)',
  origin: 'color-mix(in srgb, var(--text-muted) 42%, transparent)',
  references: 'color-mix(in srgb, var(--accent-primary) 58%, transparent)',
}

// 线型冗余编码 (可访问性): 审计 (WCAG + 灰度 ΔL*) 显示 蓝/紫 两色在灰度下 ΔL* 仅 6.7,
// 去掉颜色就分不出边类型 —— 所以每种关系再加一种线型, 颜色不再是唯一线索.
const EDGE_DASH: Record<GEdge['kind'], string | undefined> = {
  contains: undefined,      // 目录归属: 实线
  member: '6 4',            // 套件成员: 虚线
  origin: '2 4',             // 市场来源: 点线
  references: '8 3 2 3',     // 技能引用: 点划线
}

/** 会话启用态配色: 绿色=本次会话已注入, 灰色=未注入, 无点=与该会话无关 */
const SESSION_ENABLED_COLOR = 'var(--text-success)'
const SESSION_DISABLED_COLOR = 'var(--text-dimmed)'

/** 技能数超过这个值就切紧凑卡片 (省掉角色/体量行), 让整图一屏放得下 */
const COMPACT_SKILL_THRESHOLD = 24

/** 人类可读的作用说明 (无 description 时给一句兜底, 避免节点只有光秃秃一个名字) */
function skillSummary(node: GNode): string {
  if (node.description) return node.description
  if (node.kind !== 'skill') return ''
  return '（该技能未填写描述，打开详情查看正文）'
}

/** 正文体量的可读化 (B / KB) */
function formatSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

// ── dagre 布局 (聚焦模式用: 锚点居左, 1-2 跳邻居按 rank 展开) ──
function dagreLayout(nodes: Node[], edges: Edge[]): Node[] {
  const g = new dagre.graphlib.Graph()
  g.setGraph({ rankdir: 'LR', nodesep: 20, ranksep: 70, marginx: 40, marginy: 40 })
  g.setDefaultEdgeLabel(() => ({}))
  for (const n of nodes) g.setNode(n.id, { width: n.width ?? 200, height: n.height ?? 48 })
  for (const e of edges) g.setEdge(e.source, e.target)
  dagre.layout(g)
  return nodes.map(n => {
    const pos = g.node(n.id)
    return { ...n, position: { x: pos.x - (n.width ?? 200) / 2, y: pos.y - (n.height ?? 48) / 2 } }
  })
}

/**
 * 分层横向布局 (结构 / 来源 / 本次会话 三种模式用).
 *
 * 目标只有一个: **整张图从左到右读**。
 *
 * 做法 —— 按关系深度分层 (层号越大越靠右):
 *   L0 = scope (目录) + suite (套件, 是技能的前置)
 *   L1 = 技能
 *   L2 = market (市场来源, 是技能的后继)
 * 同层节点**不再严格按行列对齐**, 而是在本层里自由排布 (紧凑填充),
 * 只保证 "层" 越靠右 = 关系越远。所以线条总体一路向右, 不会来回折返。
 *
 * 与前两版的区别:
 *   - ① 竖排网格: 同 scope 的技能被拆到不同列 → 边斜着穿, 乱
 *   - ② 横向网格: 强制同行同列 → 整齐但死板, 且同一层的技能挤在一行
 *   - ③ 分层横向 (本版): 层内自由排, 只管"层"从左到右 → 又横又顺
 */
function layeredLayout(
  nodes: Node[],
  edges: Edge[],
  viewport: { width: number; height: number },
): Node[] {
  const GAP_X = 56      // 层与层之间
  const GAP_Y = 18      // 同层节点之间 (层内自由排, 间距可以小)
  const OUTER = 24

  const kindOf = (n: Node) => ((n.data as any)?.gnode?.kind as string) || 'skill'
  const scopeNodes = nodes.filter(n => kindOf(n) === 'scope')
  const otherNodes = nodes.filter(n => kindOf(n) !== 'scope')
  if (otherNodes.length === 0) {
    return nodes.map(n => ({ ...n, position: { x: 0, y: 0 } }))
  }

  // ── 分层: 从 scope 出发做 BFS, 深度 = 层号 ──
  // 注意边的方向:
  //   scope ──contains──> skill   (向右, 正常)
  //   skill ──origin────> market  (向右, 正常)
  //   suite ──member────> skill   (套件在左, 指向右边的技能 —— 也向右!)
  // 三种边的箭头都是"从左指向右", 所以分层时按"箭头起点更靠左"来定层:
  // suite 是 skill 的前置节点 → suite 层号 = skill 层号 - 1。
  const children = new Map<string, string[]>()
  const hasParent = new Set<string>()
  // references (技能↔技能引用) 只做跨层连线, 不参与分层:
  // 引用网会把 BFS 深度拉成几十层 → 每层一列 → 整图几千 px, fitView 缩到 0.2.
  const structural = (e: Edge) => ((e.data as any)?.kind) !== 'references'
  for (const e of edges) {
    if (!structural(e)) continue
    // React Flow 的边用 source/target (原始图数据是 from/to, 建边时已转换)
    const from = e.source
    const to = e.target
    if (!children.has(from)) children.set(from, [])
    children.get(from)!.push(to)
    hasParent.add(to)
  }
  // 反向关系 (套件 → 技能): 套件是技能的前置, 层号要比技能小
  const parentsOf = new Map<string, string[]>()
  for (const e of edges) {
    if (!structural(e)) continue
    if (!parentsOf.has(e.target)) parentsOf.set(e.target, [])
    parentsOf.get(e.target)!.push(e.source)
  }

  // 从 scope 出发 BFS 定"技能层", 再把 suite/market 挂到它们该在的层:
  //   suite (member 指向 skill)  → 层 = skill 层 - 1 (在技能左边, 箭头向右)
  //   market (origin 来自 skill) → 层 = skill 层 + 1 (在技能右边, 箭头向右)
  const depth = new Map<string, number>()
  const roots = [...scopeNodes.map(n => n.id), ...otherNodes.filter(n => !hasParent.has(n.id)).map(n => n.id)]
  for (const r of roots) depth.set(r, 0)
  let frontier = roots
  let guard = 0
  while (frontier.length && guard++ < 64) {
    const next: string[] = []
    for (const id of frontier) {
      for (const c of children.get(id) || []) {
        if (depth.has(c)) continue
        depth.set(c, (depth.get(id) ?? 0) + 1)
        next.push(c)
      }
    }
    frontier = next
  }
  // 兜底: 没被 BFS 到的 (成环等) 放到最后一层
  const maxDepth = Math.max(0, ...Array.from(depth.values()))
  for (const n of nodes) if (!depth.has(n.id)) depth.set(n.id, maxDepth + 1)

  // 修正 suite/market 的层号, 让所有箭头都从左指向右
  for (const n of nodes) {
    const kind = kindOf(n)
    if (kind === 'suite') {
      // suite → member → skill: 取它所有成员技能的层, 放在它们左边一层
      const members = (children.get(n.id) || [])
        .map(m => depth.get(m))
        .filter((d): d is number => typeof d === 'number')
      if (members.length) depth.set(n.id, Math.min(...members) - 1)
    } else if (kind === 'market') {
      // skill → origin → market: 取来源技能的层, 放在它们右边一层
      const srcs = (parentsOf.get(n.id) || [])
        .map(m => depth.get(m))
        .filter((d): d is number => typeof d === 'number')
      if (srcs.length) depth.set(n.id, Math.max(...srcs) + 1)
    }
  }

  // 层内顺序: 保持传入顺序 (scope 组优先), 让同一层的同类挨着
  const layers = new Map<number, Node[]>()
  for (const n of nodes) {
    const d = depth.get(n.id) ?? 0
    if (!layers.has(d)) layers.set(d, [])
    layers.get(d)!.push(n)
  }
  const layerKeys = Array.from(layers.keys()).sort((a, b) => a - b)

  // ── 每层排布 ──
  // 层内节点如果全部竖着排, 一层就很高 (16 技能 = 1500px)。所以层内再分列:
  // 每列最多 perCol 个, 超出就往右并排 → 这一层本身也是"扁的",
  // 整张图于是既横向舒展、又保持从左到右的层序。
  // 初值必须是 0, 否则紧凑卡 (58px 高) 永远被 78 兜底盖住 → 每列少放 2 个 → 图更宽.
  const nodeH = otherNodes.reduce((max, n) => Math.max(max, n.height ?? 0), 0) || 78
  const nodeW = otherNodes.reduce((max, n) => Math.max(max, n.width ?? 0), 0) || 196
  const rowStep = nodeH + GAP_Y
  const maxRows = Math.max(1, Math.floor((viewport.height - OUTER * 2) / rowStep))
  const layerMetrics = layerKeys.map(key => {
    const list = layers.get(key)!
    return {
      list,
      count: list.length,
      layerW: list.reduce((max, n) => Math.max(max, n.width ?? 196), 196),
    }
  })

  // 每列最多放几个 —— 搜索「整图缩放比最大」的行数.
  // 旧算法用 min(按高能放, 按宽能放): 技能一多 (34 个) 就切出十几列,
  // 整图宽到 5000px, fitView 只剩 0.2, 节点 35×9px 完全不可读.
  // 正确方向是尽量往竖向装 (行数越多列越少 → 整图越窄), 只要不超视口高即可;
  // 逐个候选行数估算整图宽高, 取 min(视口宽/图宽, 视口高/图高) 最大的那个.
  let perCol = 1
  let bestFit = -1
  for (let candidate = 1; candidate <= maxRows; candidate++) {
    let width = 0
    let height = 0
    for (const layer of layerMetrics) {
      const cols = Math.max(1, Math.ceil(layer.count / candidate))
      width += cols * layer.layerW + (cols - 1) * GAP_X * 0.6
      height = Math.max(height, Math.min(candidate, layer.count) * rowStep)
    }
    width += GAP_X * Math.max(0, layerMetrics.length - 1) + OUTER * 2
    height += OUTER * 2
    const fit = Math.min(viewport.width / Math.max(1, width), viewport.height / Math.max(1, height))
    if (fit > bestFit) { bestFit = fit; perCol = candidate }
  }

  const out = new Map<string, { x: number; y: number }>()
  let x = 0
  for (const key of layerKeys) {
    const list = layers.get(key)!
    const layerW = list.reduce((max, n) => Math.max(max, n.width ?? 196), 196)
    let y = 0
    let colX = x
    let colCount = 0
    for (const n of list) {
      if (colCount >= perCol) {
        colX += layerW + GAP_X * 0.6
        y = 0
        colCount = 0
      }
      out.set(n.id, { x: colX, y })
      y += (n.height ?? 78) + GAP_Y
      colCount++
    }
    x = colX + layerW + GAP_X
  }

  // 垂直居中: 各层高度不同, 居中后连线更平直
  const layerHeights = new Map<number, number>()
  for (const key of layerKeys) {
    const list = layers.get(key)!
    // 层高 = 最高的那一列, 不是整层所有节点高度之和.
    // (旧算法把 34 个技能的高度全加起来当层高 → 垂直居中偏移上千 px, 整图被撑高.)
    let maxColHeight = 0
    for (let i = 0; i < list.length; i += perCol) {
      const col = list.slice(i, i + perCol)
      maxColHeight = Math.max(maxColHeight, col.reduce((sum, n) => sum + (n.height ?? 0) + GAP_Y, 0))
    }
    layerHeights.set(key, maxColHeight)
  }
  const tallest = Math.max(...Array.from(layerHeights.values()))
  for (const key of layerKeys) {
    const list = layers.get(key)!
    const offset = (tallest - (layerHeights.get(key) ?? 0)) / 2
    for (const n of list) {
      const p = out.get(n.id)
      if (p) out.set(n.id, { x: p.x, y: p.y + offset })
    }
  }

  return nodes.map(n => ({ ...n, position: out.get(n.id) || { x: 0, y: 0 } }))
}

/**
 * 目录分簇布局 (结构模式专用).
 *
 * 结构模式只有「目录 → 技能」一种关系. 旧做法把所有技能排成一张大网格,
 * 目录在左, 结果每条目录都横穿整张网格 → 线条凌乱.
 *
 * 这里按目录分块: 每块 = [目录] + 该目录下的技能小网格, 块内连线很短;
 * 块与块之间没有任何连线. 块按面积从大到小做货架式打包, 尽量少占宽高.
 */
function clusterLayout(
  nodes: Node[],
  edges: Edge[],
  viewport: { width: number; height: number },
): Node[] {
  const kindOf = (n: Node) => ((n.data as any)?.gnode?.kind as string) || 'skill'
  const scopeNodes = nodes.filter(n => kindOf(n) === 'scope')
  const skillNodes = nodes.filter(n => kindOf(n) === 'skill')
  if (skillNodes.length === 0) return nodes.map(n => ({ ...n, position: { x: 0, y: 0 } }))

  const GAP = 30          // 技能列之间
  const VGAP = 22         // 技能行之间
  const GROUP_GAP = 52    // 块与块之间
  const BUS_GAP = 36      // 目录卡片底部 → 第一行技能 (给水平总线/拐弯留空间)
  const LEFT_PAD = 24     // 第一列左侧留出竖直主干的空间
  const scopeOfSkill = new Map<string, string>()
  for (const e of edges) {
    if (((e.data as any)?.kind) === 'contains') scopeOfSkill.set(e.target, e.source)
  }
  const scopeMap = new Map(scopeNodes.map(n => [n.id, n]))
  const groups = new Map<string, Node[]>()
  for (const skill of skillNodes) {
    const key = scopeOfSkill.get(skill.id) || '__root__'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(skill)
  }

  const blocks = Array.from(groups.entries()).map(([key, skills]) => {
    const scope = scopeMap.get(key) || null
    const count = skills.length
    // 接近正方形的网格: 16→4x4, 9→3x3, 3→2x2, 1→1x1
    const cols = Math.min(4, Math.max(1, Math.ceil(Math.sqrt(count))))
    const rows = Math.ceil(count / cols)
    const skillW = skills.reduce((max, s) => Math.max(max, s.width ?? 196), 0) || 196
    const skillH = skills.reduce((max, s) => Math.max(max, s.height ?? 78), 0) || 78
    const rowStep = skillH + VGAP
    const scopeH = scope ? (scope.height ?? 44) : 0
    const gridW = cols * skillW + (cols - 1) * GAP
    // 目录在上、技能网格在下: 树形连线从目录底部出发, 分列下行, 不会交叉.
    return {
      scope,
      skills,
      cols,
      skillW,
      rowStep,
      scopeH,
      blockW: LEFT_PAD + gridW,
      blockH: (scope ? scopeH + BUS_GAP : 0) + rows * rowStep,
    }
  })

  // 面积大的块先放, 小块的缝隙更容易被填满.
  blocks.sort((a, b) => (b.blockW * b.blockH) - (a.blockW * a.blockH))
  const maxWidth = Math.max(viewport.width * 1.2, 1200)
  const positions = new Map<string, { x: number; y: number }>()
  let cursorX = 0
  let rowY = 0
  let rowH = 0
  for (const block of blocks) {
    if (cursorX > 0 && cursorX + block.blockW > maxWidth) {
      cursorX = 0
      rowY += rowH + GROUP_GAP
      rowH = 0
    }
    const x = cursorX
    const y = rowY
    // 目录卡片放在块顶部 (树根), 技能网格在它下方.
    if (block.scope) positions.set(block.scope.id, { x, y })
    const gridX = x + LEFT_PAD
    const gridY = y + (block.scope ? block.scopeH + BUS_GAP : 0)
    block.skills.forEach((skill, index) => {
      const col = index % block.cols
      const row = Math.floor(index / block.cols)
      positions.set(skill.id, {
        x: gridX + col * (block.skillW + GAP),
        y: gridY + row * block.rowStep,
      })
    })
    cursorX += block.blockW + GROUP_GAP
    rowH = Math.max(rowH, block.blockH)
  }

  return nodes.map(n => ({ ...n, position: positions.get(n.id) || { x: 0, y: 0 } }))
}

/**
 * 节点尺寸. compact = 紧凑模式 (技能多时启用):
 * 只留名字 + 作用一行, 去掉角色徽标/体量行, 卡片明显更矮更窄, 一屏能塞更多。
 */
/**
 * 节点尺寸.
 *
 * 横向布局下一行能放几个 = (视口宽 - scope 列) / (卡宽 + 间距), 所以卡宽直接决定
 * 图有多扁。默认 260px 只能放 2-3 个 → 图又变高。故横向模式统一用窄卡
 * (180px), 一行能放 5-6 个, 整图才是"横向的一条"。
 *
 * compact = 紧凑卡片 (技能极多时): 再窄一点, 描述压成一行。
 */
function nodeSize(kind: GNode['kind'], compact = false, narrow = false, showSources = false): { width: number; height: number } {
  if (kind === 'scope') return { width: 176, height: 48 }
  if (kind === 'suite') return compact ? { width: 168, height: 54 } : narrow ? { width: 190, height: 68 } : { width: 220, height: 80 }
  if (kind === 'market') return compact ? { width: 160, height: 48 } : narrow ? { width: 180, height: 60 } : { width: 210, height: 64 }
  // 与欢迎页统一后的字号: 名称 12 / 描述 11 / 徽标 10, 卡片高度相应增加.
  const base = compact ? { width: 176, height: 74 } : narrow ? { width: 196, height: 96 } : { width: 260, height: 116 }
  // 来源模式卡片底部多一行「来源: …」, 布局高度也要跟着加, 否则会压到下一张卡片.
  return showSources ? { ...base, height: base.height + 20 } : base
}

function kindColor(kind: GNode['kind']): string {
  if (kind === 'scope') return 'var(--accent-primary)'
  if (kind === 'suite') return 'var(--accent-suite)'
  if (kind === 'market') return 'var(--text-muted)'
  return 'var(--text-primary)'
}

// ── 会话启用指示灯 ──
// enabled = 绿实心 (本次会话已注入) / disabled = 灰空心 (未注入) / unknown = 不显示
function SessionStateDot({ state }: { state?: GNode['session_state'] }) {
  if (!state || state === 'unknown') return null
  const enabled = state === 'enabled'
  return (
    <span
      title={enabled ? '当前会话已启用该技能' : '当前会话未启用该技能'}
      aria-label={enabled ? '当前会话已启用' : '当前会话未启用'}
      className="flex flex-shrink-0 items-center"
      style={{ color: enabled ? SESSION_ENABLED_COLOR : SESSION_DISABLED_COLOR }}
    >
      {enabled
        ? <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={2.2} />
        : <Circle className="h-3 w-3" strokeWidth={2} />}
    </span>
  )
}

// ── 节点卡片 ──
// G4: 技能卡片直接展示「作用」(description) 与「会话启用态」, 免点开即可判断。
function SkillGraphNodeCard({ data, selected }: NodeProps) {
  const node = data.gnode as GNode
  const Icon = node.kind === 'scope' ? Box : node.kind === 'suite' ? Boxes : node.kind === 'market' ? Store : FileText
  const compact = !!(data as any)?.compact
  const narrow = !!(data as any)?.narrow
  const mobile = !!(data as any)?.mobile
  const showSources = !!(data as any)?.showSources
  const { width, height } = nodeSize(node.kind, compact, narrow, showSources)
  const isSkill = node.kind === 'skill'
  const isScope = node.kind === 'scope'
  const sessionEnabled = node.session_state === 'enabled'
  const sessionKnown = node.session_state === 'enabled' || node.session_state === 'disabled'
  return (
    <div
      style={{
        width,
        minHeight: height,
        background: 'var(--modal-bg)',
        // 会话已启用的技能: 绿色边框 + 微光, 一眼从图里挑出来
        borderColor: selected
          ? 'var(--accent-primary)'
          : sessionEnabled
            ? `color-mix(in srgb, ${SESSION_ENABLED_COLOR} 55%, var(--border-color))`
            : 'var(--border-color)',
        boxShadow: selected
          ? '0 0 0 2px color-mix(in srgb, var(--accent-primary) 32%, transparent)'
          : sessionEnabled
            ? `0 0 0 1px color-mix(in srgb, ${SESSION_ENABLED_COLOR} 22%, transparent)`
            : undefined,
        borderWidth: 1,
        borderRadius: 10,
        borderStyle: node.kind === 'scope' ? 'dashed' : 'solid',
        padding: mobile ? '7px 10px' : '6px 10px',
        color: 'var(--text-primary)',
        // 与欢迎页统一: 桌面正文 12px, 手机 13px; 描述/徽标 11/10px.
        fontSize: mobile ? 'var(--fs-lg)' : 'var(--fs-md)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'stretch',
        gap: 2,
        // 非技能卡片 (目录/套件/市场) 内容通常只有 1-2 行, 在卡片内上下+水平居中;
        // 技能卡片内容多, 保持顶部左对齐.
        justifyContent: isSkill ? 'flex-start' : 'center',
        textAlign: isScope ? 'center' : 'left',
      }}
      data-testid={`skill-graph-node-${node.kind}`}
      data-session-state={sessionKnown ? node.session_state : undefined}
      data-source-count={isSkill && showSources ? (node.sources?.length || 0) : undefined}
    >
      {/* left/right 给分层布局用; bottom 给结构模式的「目录在上 → 技能在下」树形连线用 */}
      <Handle type="target" position={Position.Left} id="left" style={{ opacity: 0 }} />
      <div className={`relative flex items-center ${isScope ? '' : 'gap-2'}`}>
        <Icon
          className={`h-3.5 w-3.5 flex-shrink-0 ${isScope ? 'absolute left-0' : ''}`}
          style={{ color: kindColor(node.kind) }}
          strokeWidth={1.9}
        />
        {/* 目录/项目卡片: 图标绝对定位在左侧, 标题占满整行并居中 → 文字中心=卡片中心 */}
        <div
          className={`min-w-0 truncate font-medium ${isScope ? 'w-full px-[22px] text-center' : 'flex-1'}`}
          title={node.name}
        >{node.name}</div>
        {isSkill && <SessionStateDot state={node.session_state} />}
      </div>

      {isSkill ? (
        <>
          <div
            className={`text-[length:var(--fs-sm)] ${narrow ? 'line-clamp-2' : 'truncate'}`}
            style={{ color: 'var(--text-secondary)' }}
            title={node.description || '该技能未填写描述'}
          >
            {skillSummary(node)}
          </div>
          {/* 来源模式: 来源直接标在卡片上 (不再画来源节点/连线) */}
          {showSources && (
            <div
              className="truncate text-[length:var(--fs-xs)]"
              style={{ color: 'var(--text-secondary)' }}
              title={node.sources?.length
                ? node.sources.map(s => `${s.kind === 'suite' ? '套件' : '市场'}: ${s.name}${s.version ? ` v${s.version}` : ''}`).join('\n')
                : '本地技能，无套件 / 市场来源'}
            >
              {node.sources?.length
                ? `来源: ${node.sources.map(s => `${s.kind === 'suite' ? '套件' : '市场'} ${s.name}`).join(' · ')}`
                : '来源: 本地 / 无外部来源'}
            </div>
          )}
          {!compact && (node.research_role || node.body_size) && (
            <div className="flex items-center gap-1.5 pt-0.5">
              {node.research_role && (
                <span
                  className="max-w-[55%] truncate rounded px-1 py-px text-[length:var(--fs-xs)]"
                  style={{ background: 'var(--bg-card-hover)', color: 'var(--text-secondary)' }}
                  title={`角色: ${node.research_role}`}
                >
                  {node.research_role}
                </span>
              )}
              {node.body_size ? (
                <span className="text-[length:var(--fs-xs)]" style={{ color: 'var(--text-secondary)' }}>
                  {formatSize(node.body_size)}
                </span>
              ) : null}
            </div>
          )}
        </>
      ) : null}

      {node.kind === 'suite' && (
        <div className="truncate text-[length:var(--fs-xs)]" style={{ color: 'var(--text-secondary)' }}>
          v{node.version} · {node.members ?? 0} 个技能
        </div>
      )}
      {node.kind === 'market' && (
        <div className="truncate text-[length:var(--fs-xs)]" style={{ color: 'var(--text-secondary)' }}>v{node.version}</div>
      )}
      <Handle type="source" position={Position.Right} id="right" style={{ opacity: 0 }} />
      <Handle type="source" position={Position.Bottom} id="bottom" style={{ opacity: 0 }} />
    </div>
  )
}

const nodeTypes = { skillGraph: SkillGraphNodeCard }

/**
 * 防重叠边.
 *
 * 同一节点发出的多条边如果都从 handle 中心出发, 会在节点旁边叠成一条粗线
 * (目录连 16 个技能时尤其明显). 这里按该节点的出边序号把起点在节点右缘上
 * 均匀摊开, 再用一条 S 曲线连到目标 —— 线从不同起点出发, 视觉上是一把
 * 扇子而不是一根粗干.
 */
function SpreadEdge({ id, sourceX, sourceY, targetX, targetY, style, data }: EdgeProps) {
  const slot = Number((data as any)?.slot ?? 0)
  const slotCount = Math.max(1, Number((data as any)?.slotCount ?? 1))
  const maxSpread = 18            // 起点在节点竖边上的最大偏移
  const step = slotCount > 1 ? Math.min(5, (maxSpread * 2) / (slotCount - 1)) : 0
  const startY = sourceY + (slot - (slotCount - 1) / 2) * step
  const dir = targetX >= sourceX ? 1 : -1
  const dx = Math.max(36, Math.abs(targetX - sourceX) * 0.42)
  const path = `M ${sourceX},${startY} C ${sourceX + dir * dx},${startY} ${targetX - dir * dx},${targetY} ${targetX},${targetY}`
  return <BaseEdge id={id} path={path} style={style} />
}

/**
 * 结构模式的树形边 (目录在上, 技能在下).
 *
 * 路径: 目录底部 → 水平总线 → 目标列左侧的竖直主干 → 技能左缘.
 * 同一列的所有技能共用一条竖直主干 (同色不透明描边, 视觉上是一条线),
 * 不同列主干与分支互不相交, 因此整块内不会出现交叉线.
 */
function TreeEdge({ id, sourceX, sourceY, targetX, targetY, style }: EdgeProps) {
  const trunkX = targetX - 14
  const path = `M ${sourceX},${sourceY} L ${trunkX},${sourceY} L ${trunkX},${targetY} L ${targetX},${targetY}`
  return <BaseEdge id={id} path={path} style={style} />
}

const edgeTypes = { spread: SpreadEdge, tree: TreeEdge }

// ── 技能正文查看 (SKILL.md) ──
// 图谱详情里直接读正文, 不用跳去技能管理页。
// 权限与 GET /api/skills/:id 一致; 项目级/内置技能走 /api/skills/catalog/:id。
function GraphSkillBody({ skillId, scope }: { skillId: string; scope?: string }) {
  const [body, setBody] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState('')
  const [open, setOpen] = useState(false)

  const load = useCallback(() => {
    setLoading(true); setErr('')
    const base = scope === 'user' ? '/api/skills' : '/api/skills/catalog'
    api(`${base}/${encodeURIComponent(skillId)}`)
      .then((d: any) => setBody(d?.body || '(这个技能没有正文内容)'))
      .catch((e: any) => { setBody(null); setErr(e?.message || '加载正文失败') })
      .finally(() => setLoading(false))
  }, [skillId, scope])

  // 点开时才拉正文 (正文可能很大, 不预加载)
  useEffect(() => { if (open && body === null && !loading && !err) load() }, [open, body, loading, err, load])

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg border py-1.5 text-[length:var(--fs-md)] transition-colors hover:bg-[var(--bg-card-hover)]"
        style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}
        data-testid="skill-graph-view-body"
      >
        <FileText className="h-3.5 w-3.5" /> 查看技能正文 (SKILL.md)
      </button>
    )
  }

  return (
    <div className="mt-2" data-testid="skill-graph-body">
      <div className="mb-1 flex items-center justify-between">
        <span className="text-[length:var(--fs-xs)]" style={{ color: 'var(--text-secondary)' }}>SKILL.md</span>
        <button
          type="button"
          onClick={() => { setOpen(false); setBody(null); setErr('') }}
          className="text-[length:var(--fs-xs)]"
          style={{ color: 'var(--text-secondary)' }}
        >
          收起
        </button>
      </div>
      {loading ? (
        <div className="flex items-center gap-1.5 rounded-lg border p-2 text-[length:var(--fs-sm)]" style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}>
          <Loader2 className="h-3 w-3 animate-spin" /> 正在读取正文…
        </div>
      ) : err ? (
        <div className="rounded-lg border p-2 text-[length:var(--fs-sm)]" style={{ borderColor: 'var(--border-color)', color: 'var(--text-danger)' }}>
          {err}
        </div>
      ) : (
        <pre
          className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border p-2 font-mono text-[length:var(--fs-sm)] leading-relaxed"
          style={{ background: 'var(--input-bg)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
        >{body}</pre>
      )}
    </div>
  )
}

// ── 详情抽屉 ──
// 右侧滑出: 作用说明 / 会话启用态 / 关联技能 / 技能正文
function GraphDetailDrawer({ node, onClose, onFocusRelated, onFocusNode }: {
  node: GNode
  onClose: () => void
  onFocusRelated: (id: string) => void
  onFocusNode: () => void
}) {
  const isSkill = node.kind === 'skill'
  const sessionEnabled = node.session_state === 'enabled'
  const sessionKnown = node.session_state === 'enabled' || node.session_state === 'disabled'
  const kindLabel = { scope: '目录', skill: '技能', suite: '套件', market: '市场来源' }[node.kind]

  return (
    <aside
      className="absolute bottom-3 right-3 top-3 z-10 flex w-[min(360px,calc(100%-24px))] flex-col overflow-hidden rounded-xl border shadow-xl"
      style={{ background: 'var(--modal-bg)', borderColor: 'var(--border-color)' }}
      data-testid="skill-graph-detail"
    >
      <div className="flex items-start gap-2 border-b px-3 py-2.5" style={{ borderColor: 'var(--border-color)' }}>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>{node.name}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-secondary)' }}>
            <span>{kindLabel}</span>
            {node.scope ? <span>· {{ user: '用户级', project: '项目级', builtin: '内置' }[node.scope] || node.scope}</span> : null}
            {node.version ? <span>· v{node.version}</span> : null}
            {node.kind === 'suite' ? <span>· {node.members ?? 0} 个技能</span> : null}
          </div>
        </div>
        <button type="button" onClick={onClose} aria-label="关闭详情" className="flex-shrink-0" style={{ color: 'var(--text-muted)' }}>
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto px-3 py-2.5">
        {/* 会话启用态 (G4) */}
        {isSkill && sessionKnown && (
          <div
            className="mb-2 flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[length:var(--fs-xs)]"
            style={{
              background: sessionEnabled
                ? `color-mix(in srgb, ${SESSION_ENABLED_COLOR} 12%, transparent)`
                : 'var(--bg-card-hover)',
              color: sessionEnabled ? SESSION_ENABLED_COLOR : 'var(--text-secondary)',
            }}
            data-testid="skill-graph-session-state"
          >
            {sessionEnabled
              ? <CheckCircle2 className="h-3.5 w-3.5 flex-shrink-0" strokeWidth={2.2} />
              : <Circle className="h-3 w-3 flex-shrink-0" strokeWidth={2} />}
            <span>{sessionEnabled ? '当前会话已启用该技能（实际注入上下文）' : '当前会话未启用该技能'}</span>
          </div>
        )}

        {/* 作用说明 (G4) */}
        {isSkill && (
          <div className="mb-2">
            <div className="mb-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-secondary)' }}>作用</div>
            <div className="whitespace-pre-wrap text-[length:var(--fs-md)] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
              {node.description || '该技能未填写描述 — 打开下方正文查看它的完整说明。'}
            </div>
            {node.research_role ? (
              <div className="mt-1.5 flex items-center gap-1.5">
                <span className="rounded px-1.5 py-px text-[length:var(--fs-xs)]" style={{ background: 'var(--bg-card-hover)', color: 'var(--text-secondary)' }}>
                  角色: {node.research_role}
                </span>
                {node.body_size ? (
                  <span className="text-[length:var(--fs-xs)]" style={{ color: 'var(--text-secondary)' }}>正文 {formatSize(node.body_size)}</span>
                ) : null}
              </div>
            ) : null}
          </div>
        )}

        {/* 来源 (2026-11-19): 来源模式不再画来源节点/连线, 详情里完整列出套件/市场 */}
        {isSkill && (
          <div className="mb-2" data-testid="skill-graph-sources">
            <div className="mb-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-secondary)' }}>来源</div>
            {node.sources?.length ? (
              <div className="space-y-1">
                {node.sources.map(source => (
                  <div key={`${source.kind}:${source.id}`} className="flex items-center gap-1.5">
                    <span
                      className="shrink-0 rounded px-1 py-px text-[length:var(--fs-xs)]"
                      style={source.kind === 'suite'
                        ? { color: 'var(--accent-suite)', background: 'color-mix(in srgb, var(--accent-suite) 16%, transparent)' }
                        : { color: 'var(--accent-market)', background: 'color-mix(in srgb, var(--accent-market) 14%, transparent)' }}
                    >
                      {source.kind === 'suite' ? '套件' : '市场'}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }} title={source.name}>{source.name}</span>
                    {source.version ? <span className="shrink-0 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-secondary)' }}>v{source.version}</span> : null}
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>本地技能，无套件 / 市场来源</div>
            )}
          </div>
        )}

        {/* 聚焦此节点: 显式动作 —— 聚焦会收窄到 1-2 跳子图, 所以不自动触发 */}
        {isSkill && (
          <button
            type="button"
            onClick={onFocusNode}
            className="mt-1 flex w-full items-center justify-center gap-1.5 rounded-lg border py-1.5 text-[length:var(--fs-md)] transition-colors hover:bg-[var(--bg-card-hover)]"
            style={{ borderColor: 'var(--input-border)', color: 'var(--text-secondary)' }}
            data-testid="skill-graph-focus-node"
            title="只看该技能的双向关联 (1-2 跳)"
          >
            <Boxes className="h-3.5 w-3.5" /> 聚焦此技能
          </button>
        )}

        {/* 正文查看 (G4) */}
        {isSkill && <GraphSkillBody skillId={node.id} scope={node.scope} />}

        {/* 关联技能 (跨 scope 同名) */}
        {node.related && node.related.length > 0 && (
          <div className="mt-2">
            <div className="mb-1 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-secondary)' }}>
              同名技能存在于其它范围 ({node.related.length} 处)
            </div>
            <div className="flex flex-wrap gap-1">
              {node.related.map(id => (
                <button
                  key={id}
                  type="button"
                  onClick={() => onFocusRelated(id)}
                  className="max-w-full truncate rounded px-1.5 py-0.5 font-mono text-[length:var(--fs-xs)]"
                  style={{ background: 'var(--bg-card-hover)', color: 'var(--text-secondary)' }}
                  title={id}
                >
                  {id}
                </button>
              ))}
            </div>
          </div>
        )}

        {node.id && (
          <div className="mt-2 truncate font-mono text-[length:var(--fs-xs)]" style={{ color: 'var(--text-secondary)' }} title={node.id}>{node.id}</div>
        )}
      </div>
    </aside>
  )
}

// ── 主面板 ──
function GraphCanvas({ data, mode, focusId, onSelect, onFocus, selectedId, sessionScopeIds, mobile, dark }: {
  data: GraphData
  mode: GraphMode
  focusId: string | null
  onSelect: (id: string | null) => void
  onFocus: (id: string) => void
  selectedId: string | null
  sessionScopeIds: Set<string>
  mobile: boolean
  dark: boolean
}) {
  const { fitView, setViewport: setFlowViewport } = useReactFlow()
  const updateNodeInternals = useUpdateNodeInternals()
  // 容器尺寸: 分列网格按视口算每列行数, 窗口缩放时要跟着变.
  // 用 React Flow 自己的 store 拿 DOM 节点尺寸 (组件在 Provider 内, 拿得到)。
  const domNode = useFlowStore((state: any) => state.domNode)
  const [viewport, setViewport] = useState({ width: 1100, height: 700 })
  useEffect(() => {
    const el = domNode
    if (!el) return
    const read = () => setViewport({ width: el.clientWidth || 1100, height: el.clientHeight || 700 })
    read()
    const ro = new ResizeObserver(read)
    ro.observe(el)
    return () => ro.disconnect()
  }, [domNode])

  // 模式过滤: sources 隐藏 contains (只看来源链); focused 取锚点双向 1-2 跳
  const visible = useMemo(() => {
    // 后端会为每个可读项目都建一个 scope 节点, 即使该项目没有任何技能.
    // 几十个空目录节点会把分层布局撑到几千 px (fitView 缩到 0.2), 所以这里只保留
    // 真正连着东西的 scope; 无成员套件/市场节点仍保留 (它们描述"装过但没了"的事实).
    const connectedIds = new Set<string>()
    for (const e of data.edges) {
      connectedIds.add(e.from)
      connectedIds.add(e.to)
    }
    const dropEmptyScopes = (nodes: GNode[]) => nodes.filter(n => n.kind !== 'scope' || connectedIds.has(n.id))
    if (mode === 'focused' && focusId) {
      const adj = new Map<string, string[]>()
      for (const e of data.edges) {
        if (!adj.has(e.from)) adj.set(e.from, [])
        if (!adj.has(e.to)) adj.set(e.to, [])
        adj.get(e.from)!.push(e.to)
        adj.get(e.to)!.push(e.from)
      }
      const keep = new Set([focusId])
      let frontier = [focusId]
      for (let hop = 0; hop < 2; hop++) {
        const next: string[] = []
        for (const id of frontier) for (const n of adj.get(id) || []) if (!keep.has(n)) { keep.add(n); next.push(n) }
        frontier = next
      }
      return {
        nodes: data.nodes.filter(n => keep.has(n.id)),
        edges: data.edges.filter(e => keep.has(e.from) && keep.has(e.to)),
      }
    }
    if (mode === 'sources') {
      // 来源模式: 套件在左 → 技能居中 → 市场在右, 用连线标出来源.
      // 只保留有来源的技能与其来源节点; 市场按「来源技能在该列中的次序」排序,
      // 保证市场与技能同一行, 连线水平且不交叉.
      const sourceEdges = data.edges.filter(e => e.kind === 'member' || e.kind === 'origin')
      const linked = new Set<string>()
      for (const e of sourceEdges) { linked.add(e.from); linked.add(e.to) }
      if (linked.size === 0) return { nodes: [], edges: [] }
      const skills = data.nodes.filter(n => n.kind === 'skill' && linked.has(n.id))
      const skillOrder = new Map(skills.map((s, i) => [s.id, i]))
      const marketOrder = new Map<string, number>()
      for (const e of sourceEdges) {
        if (e.kind === 'origin' && !marketOrder.has(e.to)) {
          marketOrder.set(e.to, skillOrder.get(e.from) ?? 999)
        }
      }
      const suites = data.nodes.filter(n => n.kind === 'suite' && linked.has(n.id))
      const markets = data.nodes
        .filter(n => n.kind === 'market' && linked.has(n.id))
        .sort((a, b) => (marketOrder.get(a.id) ?? 999) - (marketOrder.get(b.id) ?? 999))
      return { nodes: [...suites, ...skills, ...markets], edges: sourceEdges }
    }
    // 「本次会话」: 只保留本次会话启用的技能 + 它们所属的目录, 画成和结构模式
    // 一样的「目录在上 → 技能在下」树; 套件/市场不再作为节点连线, 改为标在卡片上.
    if (mode === 'session') {
      const enabledIds = sessionScopeIds
      if (enabledIds.size === 0) return { nodes: [], edges: [] }
      const enabledSkills = data.nodes.filter(n => n.kind === 'skill' && enabledIds.has(n.id))
      const contains = data.edges.filter(e => e.kind === 'contains' && enabledIds.has(e.to))
      const scopeIds = new Set(contains.map(e => e.from))
      const scopes = data.nodes.filter(n => n.kind === 'scope' && scopeIds.has(n.id))
      const scopeIndex = new Map(scopes.map((n, i) => [n.id, i]))
      const skillScope = new Map<string, string>()
      for (const e of contains) if (!skillScope.has(e.to)) skillScope.set(e.to, e.from)
      const sortedSkills = [...enabledSkills].sort((a, b) => {
        const sa = scopeIndex.get(skillScope.get(a.id) || '') ?? 999
        const sb = scopeIndex.get(skillScope.get(b.id) || '') ?? 999
        return sa !== sb ? sa - sb : (a.name || '').localeCompare(b.name || '')
      })
      return { nodes: [...scopes, ...sortedSkills], edges: contains }
    }
    // 结构模式只画「目录 → 技能」这一层归属关系. 套件/市场节点和它们的边属于
    // 来源模式; 混在一起画会让几十条跨层连线互相穿插, 正是"线条凌乱"的来源.
    const contains = data.edges.filter(e => e.kind === 'contains')
    const scopeNodes = dropEmptyScopes(data.nodes).filter(n => n.kind === 'scope')
    const scopeIndex = new Map(scopeNodes.map((n, i) => [n.id, i]))
    const skillScope = new Map<string, string>()
    for (const e of contains) if (!skillScope.has(e.to)) skillScope.set(e.to, e.from)
    const containedSkillIds = new Set(contains.map(e => e.to))
    const skillNodes = data.nodes
      .filter(n => n.kind === 'skill' && containedSkillIds.has(n.id))
      // 同一目录的技能连续排列, 目录→技能的线扇出范围更小, 跨目录交叉明显减少.
      .sort((a, b) => {
        const sa = scopeIndex.get(skillScope.get(a.id) || '') ?? 999
        const sb = scopeIndex.get(skillScope.get(b.id) || '') ?? 999
        return sa !== sb ? sa - sb : (a.name || '').localeCompare(b.name || '')
      })
    return { nodes: [...scopeNodes, ...skillNodes], edges: contains }
  }, [data, mode, focusId, sessionScopeIds])

  // 构造 React Flow 节点/边 (选中态高亮直接邻居)
  const [rfNodes, setRfNodes, onNodesChange] = useNodesState<Node>([])
  const [rfEdges, setRfEdges, onEdgesChange] = useEdgesState<Edge>([])

  const neighborIds = useMemo(() => {
    if (!selectedId) return null
    const set = new Set([selectedId])
    for (const e of data.edges) {
      if (e.from === selectedId) set.add(e.to)
      if (e.to === selectedId) set.add(e.from)
    }
    return set
  }, [data, selectedId])

  // 技能多时切紧凑卡片 (省掉角色/体量行), 让整图在一屏内放得下
  const skillCount = useMemo(
    () => visible.nodes.filter(n => n.kind === 'skill').length,
    [visible.nodes],
  )
  // 手机端强制紧凑卡片: 卡片更矮, 同一屏能多看到几项, 减少拖拽距离.
  const compact = skillCount > COMPACT_SKILL_THRESHOLD || mobile

  // 横向模式用窄卡 (一行能放更多 → 整图是横向的一条); 聚焦模式用常规卡
  const narrow = mode !== 'focused'

  useEffect(() => {
    // 来源/本次会话都把来源标在卡片上 (本次会话已不再画来源节点/连线).
    // 来源模式用连线标来源, 卡片不再挂来源文字; 本次会话没有来源节点, 才在卡片上标.
    const showSources = mode === 'session'
    const built: Node[] = visible.nodes.map(n => {
      const sourceLine = n.kind === 'skill' && showSources && (n.sources?.length || 0) > 0
      const { width, height } = nodeSize(n.kind, compact, narrow, sourceLine)
      const dimmed = !!neighborIds && !neighborIds.has(n.id)
      return {
        id: n.id,
        type: 'skillGraph',
        position: { x: 0, y: 0 },
        width,
        height,
        data: { gnode: n, compact, narrow, mobile, showSources: sourceLine },
        style: { opacity: dimmed ? 0.35 : 1, width },
        selected: n.id === selectedId,
      } as Node
    })
    // 按源节点分组并排序, 给同一节点的每条出边分配一个 slot;
    // SpreadEdge 用它把起点在节点边上摊开, 避免多条边从同一点出发叠成一条.
    const orderOf = new Map(visible.nodes.map((n, i) => [n.id, i]))
    const bySource = new Map<string, typeof visible.edges>()
    for (const e of visible.edges) {
      if (!bySource.has(e.from)) bySource.set(e.from, [])
      bySource.get(e.from)!.push(e)
    }
    const orderedEdges = Array.from(bySource.values()).flatMap(list =>
      [...list].sort((a, b) => (orderOf.get(a.to) ?? 0) - (orderOf.get(b.to) ?? 0))
    )
    const slotTotals = new Map<string, number>()
    for (const e of orderedEdges) slotTotals.set(e.from, (slotTotals.get(e.from) || 0) + 1)
    const slotSeen = new Map<string, number>()
    const builtEdges: Edge[] = orderedEdges.map((e, i) => {
      const active = !!selectedId && (e.from === selectedId || e.to === selectedId)
      const slot = slotSeen.get(e.from) || 0
      slotSeen.set(e.from, slot + 1)
      // 结构 / 本次会话: 目录在上 → 技能在下, 用树形正交路由 (同列共享主干, 不同列不相交).
      const isTree = (mode === 'structure' || mode === 'session') && e.kind === 'contains'
      return {
        id: `e${i}:${e.from}->${e.to}`,
        source: e.from,
        target: e.to,
        type: isTree ? 'tree' : 'spread',
        sourceHandle: isTree ? 'bottom' : 'right',
        targetHandle: 'left',
        // 边类型要带到布局里: references 不参与分层, 否则引用网会把图拉成几十层.
        data: { kind: e.kind, active, slot, slotCount: slotTotals.get(e.from) || 1 },
        animated: false,
        style: {
          // 树形边同列共用主干, 必须用不透明描边, 否则多次叠加会变粗变深.
          stroke: active ? EDGE_COLOR[e.kind] : (isTree ? 'var(--text-muted)' : EDGE_BASE_COLOR[e.kind]),
          strokeWidth: active ? 2 : (isTree ? 1.5 : 1.3),
          // 线型冗余: 去色也能区分关系类型 (WCAG 灰度审计结论)
          strokeDasharray: isTree ? undefined : EDGE_DASH[e.kind],
          opacity: neighborIds && !active ? 0.18 : 1,
        },
      } as Edge
    })
    // 高亮边最后渲染, 压在普通边上面.
    builtEdges.sort((a, b) => Number(!!(a.data as any)?.active) - Number(!!(b.data as any)?.active))
    // 聚焦模式用 dagre; 结构模式按目录分簇 (块内连线短, 块间无连线);
    // 来源/本次会话用分层横向布局.
    const laidOut = mode === 'focused'
      ? dagreLayout(built, builtEdges)
      : (mode === 'structure' || mode === 'session')
        ? clusterLayout(built, builtEdges, viewport)
        : layeredLayout(built, builtEdges, viewport)
    setRfNodes(laidOut)
    // 先让节点提交到 React Flow 的 store, 再设置边:
    // 两者同批提交时, React Flow 偶尔会在节点入库前处理边并整批丢弃
    // (实测欢迎页弹层里 8 次有 1 次 nodes=50 / edges=0, 边对象其实已传入).
    const edgeTimer = window.setTimeout(() => setRfEdges(builtEdges), 0)
    // 节点 handle 偶尔没被测量到 (欢迎页弹层里挂载时序特殊): 此时 store 里有 46 条边,
    // 渲染器却一条都不画. 显式要求 React Flow 重新测量这些节点.
    const measureTimer = window.setTimeout(() => {
      updateNodeInternals(laidOut.map(n => n.id))
    }, 150)
    // 手机端不要把整张图压进 390px 宽: fitView 会缩到 0.2, 节点变成 35×9px 完全不可读.
    // 改为 ~1:1 初始视图 (看不到全貌, 但能读), 用户可拖拽平移; 控制条的「适应视图」
    // 仍可一键看全图, 双指缩放也可用.
    // 注意: 不要用 fitView({ minZoom: 1 }) —— 这个版本会把视口平移到极远位置 (实测 -12306px),
    // 画布全空; 手动算中心点更可靠.
    const t = window.setTimeout(() => {
      if (!mobile) {
        fitView({ padding: 0.12, duration: 300 })
        return
      }
      const zoom = 0.9
      const centerOf = (n: Node) => ({
        x: n.position.x + (n.width ?? 0) / 2,
        y: n.position.y + (n.height ?? 0) / 2,
      })
      // 锚点优先选本次会话已启用的技能: 一打开就落在"有内容的技能"上,
      // 而不是只看到目录节点、还要往右拖才找到技能.
      const kindOfNode = (n: Node) => ((n.data as any)?.gnode?.kind) as string | undefined
      const isEnabled = (n: Node) => ((n.data as any)?.gnode?.session_state === 'enabled')
      const anchor = laidOut.find(n => kindOfNode(n) === 'skill' && isEnabled(n))
        || laidOut.find(n => kindOfNode(n) === 'skill')
        || laidOut.find(n => kindOfNode(n) === 'scope')
        || null
      let cx: number
      let cy: number
      if (anchor) {
        const c = centerOf(anchor)
        cx = c.x
        cy = c.y
      } else if (laidOut.length > 0) {
        const centers = laidOut.map(centerOf)
        cx = (Math.min(...centers.map(c => c.x)) + Math.max(...centers.map(c => c.x))) / 2
        cy = (Math.min(...centers.map(c => c.y)) + Math.max(...centers.map(c => c.y))) / 2
      } else {
        return
      }
      setFlowViewport({
        x: viewport.width / 2 - cx * zoom,
        y: viewport.height / 2 - cy * zoom,
        zoom,
      }, { duration: 300 })
    }, 60)
    return () => {
      window.clearTimeout(edgeTimer)
      window.clearTimeout(measureTimer)
      window.clearTimeout(t)
    }
  }, [visible, neighborIds, selectedId, mode, viewport, compact, narrow, mobile, setRfNodes, setRfEdges, fitView, setFlowViewport, updateNodeInternals])

  return (
    <div className="h-full w-full" data-testid="skill-graph-canvas">
      <ReactFlow
        nodes={rfNodes}
        edges={rfEdges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodeClick={(_, node) => onSelect(node.id)}
        onPaneClick={() => onSelect(null)}
        // 双击 = 明确进入聚焦 (单击只选中, 避免一点就把视图锁进子图)
        onNodeDoubleClick={(_, node) => onFocus(node.id)}
        // React Flow 默认给画布加 .light 类, 会把节点卡片继承到的主题变量
        // (--modal-bg/--text-primary) 改成浅色 → 深色主题下白底深字. 显式跟随应用主题.
        colorMode={dark ? 'dark' : 'light'}
        fitView
        minZoom={0.2}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
        // 仅在超大图 (>200 节点) 开启视口剔除: 该优化在欢迎页弹层的挂载时序下会偶发
        // 把全部边裁掉 (节点 50 个、边 46 条, DOM 里 0 条), 小图不值得冒这个险.
        onlyRenderVisibleElements={visible.nodes.length > 200}
      >
        {/* 点阵用 border-color 的 45% 透明度: 实线边(text-muted)与点阵拉开两个层级, 选中边彩色再高一层 */}
        <Background gap={26} color="color-mix(in srgb, var(--border-color) 45%, transparent)" />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  )
}

export function SkillGraphPanel({ onClose, focusSkillIds, sessionId }: {
  onClose: () => void
  /** 会话/面板里已知的技能 id 清单; 没有 sessionId 时用作「本次会话」作用域的兜底 */
  focusSkillIds?: string[]
  /** 传入后图谱按该会话的真实注入清单标注每个技能的「会话启用态」 */
  sessionId?: string | null
}) {
  const { theme } = useStore()
  const dark = theme !== 'light'
  const isMobile = useIsMobile()
  // 遮罩根节点: closeMobileSheet 默认取全局首个 .mobius-sheet-panel, 页面同时有别的弹层时
  // 退出动画会挂错元素 —— 自己这层不淡出, 遮罩就留在屏幕上挡住底部页面. 传 root 精确关自己.
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const close = () => closeMobileSheet(onClose, overlayRef.current)
  const [data, setData] = useState<GraphData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  // 默认「结构」模式: 一进来就能看到全部技能 / 套件 / 市场来源, 不被自动聚焦困住。
  const [mode, setMode] = useState<GraphMode>('structure')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // 聚焦锚点: 切走聚焦时不清掉, 方便再切回来 (否则「聚焦」按钮永远禁用)
  const [focusAnchorId, setFocusAnchorId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  // 手机端画布本来就窄, 图例默认收起, 点「图例」再展开.
  const [legendOpen, setLegendOpen] = useState(false)

  const load = useCallback(() => {
    setLoading(true); setError('')
    // 带 session_id 时后端会回标 session_enabled / session_state
    const url = sessionId ? `/api/skills/graph?session_id=${encodeURIComponent(sessionId)}` : '/api/skills/graph'
    api(url)
      .then((g: any) => setData(g))
      .catch((e: any) => { setData(null); setError(e?.message || '构建技能图谱失败') })
      .finally(() => setLoading(false))
  }, [sessionId])
  useEffect(() => { load() }, [load])

  // 不再"打开即聚焦": 之前用 focusSkillIds 的第一个 id 当锚点, 而内置技能总是排在
  // 会话注入清单前面 → 每次打开都锁死在一个内置技能上, 套件/市场来源根本看不到。
  // 现在: 默认停在「结构」模式 (全量可见), 聚焦只在用户主动双击/点「聚焦此技能」时发生。
  // 会话子图通过「本次会话」模式按钮显式进入。

  // 欢迎页没有 sessionId, 后台不会回标 session_state; 但它手里有「本次将启用」的
  // focusSkillIds. 在本地合成同样的 enabled/disabled, 让两个入口的绿色启用态、
  // 「本次会话」子图和计数看起来一致 —— 区别只在于一个是「将启用」, 一个是「已注入」.
  const graphData = useMemo(() => {
    if (!data) return null
    // 把套件/市场名称补到技能节点上: 来源模式不再画来源节点和连线, 直接标在卡片/详情里.
    const suiteById = new Map<string, GNode>()
    const marketById = new Map<string, GNode>()
    for (const n of data.nodes) {
      if (n.kind === 'suite') suiteById.set(n.id, n)
      else if (n.kind === 'market') marketById.set(n.id, n)
    }
    const withSources = data.nodes.map(n => {
      if (n.kind !== 'skill') return n
      const sources: NonNullable<GNode['sources']> = []
      for (const id of n.suites || []) {
        const suite = suiteById.get(id)
        if (suite) sources.push({ kind: 'suite', id, name: suite.name, version: suite.version })
      }
      if (n.market) {
        const market = marketById.get(n.market)
        if (market) sources.push({ kind: 'market', id: n.market, name: market.name, version: market.version })
      }
      return sources.length > 0 ? { ...n, sources } : n
    })
    if (sessionId || !focusSkillIds?.length) return { ...data, nodes: withSources }
    const wanted = new Set(focusSkillIds.filter(Boolean))
    return {
      ...data,
      nodes: withSources.map(n => {
        if (n.kind !== 'skill') return n
        const enabled = wanted.has(n.id)
        return { ...n, session_enabled: enabled, session_state: enabled ? ('enabled' as const) : ('disabled' as const) }
      }),
    }
  }, [data, sessionId, focusSkillIds])

  const selected = useMemo(() => graphData?.nodes.find(n => n.id === selectedId) || null, [graphData, selectedId])
  // 聚焦锚点的显示名 (按钮上标出"聚焦的是哪个")
  const anchorName = useMemo(() => {
    const id = selectedId || focusAnchorId
    const node = graphData?.nodes.find(n => n.id === id)
    return node ? node.name : ''
  }, [graphData, selectedId, focusAnchorId])

  // 本次会话实际启用的技能数 (后端回标优先, 否则用调用方给的清单)
  const sessionEnabledCount = useMemo(() => {
    const fromBackend = graphData ? graphData.nodes.filter(n => n.session_state === 'enabled').length : 0
    if (fromBackend > 0) return fromBackend
    return !sessionId ? (focusSkillIds || []).filter(Boolean).length : 0
  }, [graphData, sessionId, focusSkillIds])
  // 是否有可用的会话作用域:
  //   有 sessionId → 后端回标的 enabled/disabled 为准 (真相源);
  //   没有 sessionId → 用调用方给的 focusSkillIds 兜底 (欢迎页「将启用」预览)。
  const hasSessionScope = useMemo(() => {
    if (!graphData) return false
    if (graphData.nodes.some(n => n.session_state === 'enabled' || n.session_state === 'disabled')) return true
    return !sessionId && !!focusSkillIds?.length
  }, [graphData, sessionId, focusSkillIds])

  // 只显示当前场景有意义的模式:
  //   「本次会话」需要有会话作用域 (或调用方给出的待启用清单), 否则是永远点不动的死按钮 → 直接不显示。
  //   「聚焦」始终显示 (没有锚点时暂不可点, 选中节点后即可用)。
  const visibleModes = useMemo(
    () => MODE_LABELS.filter(m => m.key !== 'session' || hasSessionScope),
    [hasSessionScope],
  )

  // 图例只列当前模式真正会出现的节点类型, 避免结构模式里还挂着套件/市场.
  const legendKinds = useMemo(() => (
    mode === 'structure' || mode === 'session'
      ? new Set(['scope', 'skill'])
      : mode === 'sources'
        ? new Set(['skill', 'suite', 'market'])
        : new Set(['scope', 'skill', 'suite', 'market'])
  ), [mode])

  // 来源模式没有任何 member/origin 关系时给空态, 而不是一块空画布.
  const sourcesEmpty = useMemo(
    () => mode === 'sources' && !!graphData && !graphData.edges.some(e => e.kind === 'member' || e.kind === 'origin'),
    [mode, graphData],
  )

  // 「本次会话」不可用时 (没有会话作用域), 若正处于该模式则回落到「结构」,
  // 否则画布会按空集合过滤 → 整张图空白。
  useEffect(() => {
    if (mode === 'session' && !hasSessionScope) setMode('structure')
  }, [mode, hasSessionScope])

  // 「本次会话」模式实际生效的技能 id 集合 (两种来源合并)
  const sessionScopeIds = useMemo(() => {
    const fromBackend = graphData
      ? graphData.nodes.filter(n => n.session_state === 'enabled').map(n => n.id)
      : []
    if (fromBackend.length > 0) return new Set(fromBackend)
    return new Set((focusSkillIds || []).filter(Boolean))
  }, [graphData, focusSkillIds])

  // 搜索: 包含匹配, 精确 name 优先; 命中后切结构模式并选中 (聚焦由用户双击进入)
  const hits = useMemo(() => {
    if (!graphData || !query.trim()) return []
    const q = query.trim().toLowerCase()
    return graphData.nodes
      .filter(n =>
        n.name.toLowerCase().includes(q)
        || (n.dir || '').toLowerCase().includes(q)
        || n.id.toLowerCase().includes(q)
        // 作用描述也参与搜索: 用户往往按"这个技能干什么用的"来找
        || (n.description || '').toLowerCase().includes(q))
      .sort((a, b) => (a.name.toLowerCase() === q ? -1 : 0) - (b.name.toLowerCase() === q ? -1 : 0))
      .slice(0, 8)
  }, [graphData, query])

  return createPortal(
    <div ref={overlayRef} className="mobius-sheet-overlay easy-modal-overlay-in fixed inset-0 z-[100] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="技能图谱">
      <button type="button" className="absolute inset-0 bg-black/60 backdrop-blur-sm" aria-label="关闭技能图谱" onClick={close} />
      <div className="skill-graph-panel mobius-sheet-panel easy-modal-panel-in relative flex h-[min(760px,calc(100vh-32px))] w-[min(1100px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl shadow-2xl" style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)' }}>
        <header className="flex flex-shrink-0 flex-wrap items-center gap-2 border-b px-5 py-3" style={{ borderColor: 'var(--border-color)' }}>
          <Boxes className="h-4 w-4 flex-shrink-0" style={{ color: 'var(--accent-primary)' }} />
          <h3 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>技能图谱</h3>
          <span className="hidden text-[length:var(--fs-sm)] sm:inline" style={{ color: 'var(--text-secondary)' }}>
            {graphData ? `${graphData.nodes.filter(n => n.kind === 'skill').length} 技能 · ${graphData.nodes.filter(n => n.kind === 'suite').length} 套件 · ${graphData.nodes.filter(n => n.kind === 'market').length} 市场来源` : ''}
          </span>
          {sessionEnabledCount > 0 && (
            <span
              className="flex items-center gap-1 rounded-full px-2 py-0.5 text-[length:var(--fs-xs)]"
              style={{
                background: `color-mix(in srgb, ${SESSION_ENABLED_COLOR} 14%, transparent)`,
                color: SESSION_ENABLED_COLOR,
              }}
              title="本次会话实际注入上下文的技能数量"
              data-testid="skill-graph-session-count"
            >
              <CheckCircle2 className="h-3 w-3" strokeWidth={2.4} />
              {sessionId ? (isMobile ? '已启用' : '本次会话启用') : '将启用'} {sessionEnabledCount}
            </span>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            <div className="flex overflow-hidden rounded-lg border" style={{ borderColor: 'var(--border-color)' }}>
              {visibleModes.map(m => {
                // 「聚焦」需要锚点: 优先用当前选中节点, 没有就用记住的上次锚点。
                //   (之前切走聚焦就清掉 selectedId → 再也点不回来, 按钮永远灰着)
                const modeDisabled = (m.key === 'focused' && !selectedId && !focusAnchorId)
                const label = m.key === 'focused' && !selectedId && focusAnchorId
                  ? `聚焦 · ${anchorName}`
                  : m.key === 'session' && !sessionId
                    ? '将启用'
                    : m.label
                const hint = m.key === 'session' && !sessionId
                  ? '只显示本次将启用的技能及其来源'
                  : m.hint
                return (
                  <button
                    key={m.key}
                    type="button"
                    onClick={() => {
                      setMode(m.key)
                      // 聚焦模式用锚点 (当前选中 > 上次锚点); 其余模式不清选中,
                      // 这样来回切模式不会把锚点弄丢。
                      if (m.key === 'focused') {
                        const anchor = selectedId || focusAnchorId
                        if (anchor) { setFocusAnchorId(anchor); setSelectedId(anchor) }
                      }
                    }}
                    disabled={modeDisabled}
                    title={modeDisabled ? '先点一个节点, 就能聚焦看它的关联' : hint}
                    className="max-w-[13rem] truncate px-3 py-1.5 text-[length:var(--fs-sm)] transition-colors disabled:opacity-40"
                    style={mode === m.key
                      ? { background: 'color-mix(in srgb, var(--accent-primary) 16%, transparent)', color: 'var(--accent-primary)' }
                      : { color: 'var(--text-secondary)' }}
                  >{label}</button>
                )
              })}
            </div>
            <button type="button" onClick={load} disabled={loading} title="刷新" className="flex h-7 w-7 items-center justify-center rounded-lg border" style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}>
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button type="button" onClick={close} aria-label="关闭" className="flex h-7 w-7 items-center justify-center rounded-lg border" style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}>
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </header>

        {/* 搜索行 */}
        <div className="flex-shrink-0 border-b px-5 py-2" style={{ borderColor: 'var(--border-color)' }}>
          <div className="relative max-w-sm">
            <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2" style={{ color: 'var(--text-muted)' }} />
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => { if (e.nativeEvent.isComposing) return; if (e.key === 'Enter' && hits[0]) { setSelectedId(hits[0].id); if (mode === 'focused') setMode('focused') } }}
              placeholder="搜索技能 / 套件 / 市场来源…"
              className="h-9 w-full rounded-lg border pl-8 pr-3 text-[length:var(--fs-md)] outline-none focus:border-[var(--accent-primary)]"
              style={{ background: 'var(--input-bg)', borderColor: 'var(--input-border)', color: 'var(--text-primary)' }}
            />
          </div>
          {hits.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {hits.map(h => (
                <button key={h.id} type="button" onClick={() => setSelectedId(h.id)}
                  className="rounded px-1.5 py-0.5 text-[length:var(--fs-xs)]"
                  style={{ background: 'var(--bg-card-hover)', color: selectedId === h.id ? 'var(--accent-primary)' : 'var(--text-secondary)' }}>
                  {h.name}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* 画布 */}
        <div className="relative min-h-0 flex-1" style={{ background: 'var(--bg-secondary)' }}>
          {loading ? (
            <div className="flex h-full items-center justify-center gap-2 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
              <Loader2 className="h-4 w-4 animate-spin" /> 正在构建图谱…
            </div>
          ) : error ? (
            <div className="flex h-full flex-col items-center justify-center gap-2">
              <span className="text-[length:var(--fs-md)]" style={{ color: 'var(--text-danger)' }}>{error}</span>
              <button type="button" onClick={load} className="text-[length:var(--fs-md)] underline" style={{ color: 'var(--accent-primary)' }}>重试</button>
            </div>
          ) : !graphData || graphData.nodes.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
              <Boxes className="h-8 w-8 opacity-40" />
              <span>还没有技能 — 从技能市场导入或手动添加后, 这里会展示它们的关系</span>
            </div>
          ) : mode === 'session' && sessionEnabledCount === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
              <Boxes className="h-8 w-8 opacity-40" />
              <span>{sessionId ? '本次会话没有启用任何技能' : '本次没有选择任何技能'}</span>
              <button type="button" onClick={() => setMode('structure')} className="text-[length:var(--fs-md)] underline" style={{ color: 'var(--accent-primary)' }}>
                查看全部技能
              </button>
            </div>
          ) : sourcesEmpty ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-[length:var(--fs-md)]" style={{ color: 'var(--text-secondary)' }}>
              <Store className="h-8 w-8 opacity-40" />
              <span>当前范围没有套件或市场来源</span>
              <button type="button" onClick={() => setMode('structure')} className="text-[length:var(--fs-md)] underline" style={{ color: 'var(--accent-primary)' }}>
                查看目录结构
              </button>
            </div>
          ) : (
            <ReactFlowProvider>
              {/* 单击只选中并打开详情 (不切模式) —— 否则点一下节点就被锁进 1-2 跳子图,
                  套件/市场来源就再也回不来了。聚焦模式用顶部模式按钮或双击进入。 */}
              <GraphCanvas
                data={graphData}
                mode={mode}
                focusId={mode === 'focused' ? (focusAnchorId || selectedId) : selectedId}
                onSelect={setSelectedId}
                onFocus={id => { setSelectedId(id); setFocusAnchorId(id); setMode('focused') }}
                selectedId={selectedId}
                sessionScopeIds={sessionScopeIds}
                mobile={isMobile}
                dark={dark}
              />
            </ReactFlowProvider>
          )}

          {/* 图例: 说明节点卡片上的颜色/徽标含义 (G4). 手机端默认收起, 避免遮住画布. */}
          {isMobile && (
            <button
              type="button"
              onClick={() => setLegendOpen(value => !value)}
              aria-expanded={legendOpen}
              className="absolute left-3 top-3 z-20 flex h-7 items-center gap-1 rounded-md border px-2 text-[length:var(--fs-xs)]"
              style={{
                background: 'color-mix(in srgb, var(--modal-bg) 92%, transparent)',
                borderColor: 'var(--border-color)',
                color: legendOpen ? 'var(--accent-primary)' : 'var(--text-muted)',
              }}
              data-testid="skill-graph-legend-toggle"
            >
              <Circle className="h-2.5 w-2.5" strokeWidth={2} /> 图例
            </button>
          )}
          {(!isMobile || legendOpen) && (
          <div
            className="pointer-events-none absolute left-3 z-10 flex flex-col gap-1 rounded-lg border px-2 py-1.5 text-[length:var(--fs-xs)]"
            style={{ top: isMobile ? 44 : 12, background: 'color-mix(in srgb, var(--modal-bg) 88%, transparent)', borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}
            data-testid="skill-graph-legend"
          >
            {legendKinds.has('scope') && (
              <div className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 flex-shrink-0 rounded-full border" style={{ borderColor: 'var(--accent-primary)' }} />
                <span>目录 / 项目分组</span>
              </div>
            )}
            <div className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 flex-shrink-0 rounded-sm" style={{ background: 'var(--text-primary)' }} />
              <span>{mode === 'session' ? '技能（卡片内标来源）' : '技能（副标题=作用）'}</span>
            </div>
            {legendKinds.has('suite') && (
              <div className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 flex-shrink-0 rounded-sm" style={{ background: 'var(--accent-suite)' }} />
                <span>套件</span>
              </div>
            )}
            {legendKinds.has('market') && (
              <div className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 flex-shrink-0 rounded-sm" style={{ background: 'var(--text-muted)' }} />
                <span>市场来源</span>
              </div>
            )}
            {/* 关系线型: 颜色不是唯一线索, 去色(灰度/色觉障碍)也能分辨关系类型 */}
            {mode === 'sources' || mode === 'focused' ? (
              <div className="mt-0.5 flex flex-col gap-1 border-t pt-1" style={{ borderColor: 'var(--border-color)' }}>
                <span className="text-[length:var(--fs-2xs)]" style={{ color: 'var(--text-muted)' }}>关系</span>
                <div className="flex items-center gap-1.5">
                  <svg width="18" height="4" aria-hidden="true"><line x1="0" y1="2" x2="18" y2="2" stroke="var(--text-secondary)" strokeWidth="1.5" /></svg>
                  <span>目录归属</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <svg width="18" height="4" aria-hidden="true"><line x1="0" y1="2" x2="18" y2="2" stroke="var(--accent-suite)" strokeWidth="1.5" strokeDasharray="6 4" /></svg>
                  <span>套件成员</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <svg width="18" height="4" aria-hidden="true"><line x1="0" y1="2" x2="18" y2="2" stroke="var(--text-muted)" strokeWidth="1.5" strokeDasharray="2 4" /></svg>
                  <span>市场来源</span>
                </div>
              </div>
            ) : null}
            {sessionEnabledCount > 0 && (
              <div className="mt-0.5 flex items-center gap-1.5 border-t pt-1" style={{ borderColor: 'var(--border-color)' }}>
                <CheckCircle2 className="h-3 w-3 flex-shrink-0" style={{ color: SESSION_ENABLED_COLOR }} strokeWidth={2.2} />
                <span style={{ color: SESSION_ENABLED_COLOR }}>{sessionId ? '本次会话已启用' : '将启用的技能'}</span>
              </div>
            )}
          </div>
          )}

          {/* 手机端操作提示: 画布是 1:1 的, 可拖拽平移/双指缩放, 控制条还能一键看全图. */}
          {isMobile && !selected && (
            <div
              className="pointer-events-none absolute bottom-3 left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded-full border px-2.5 py-1 text-[length:var(--fs-xs)]"
              style={{ background: 'color-mix(in srgb, var(--modal-bg) 88%, transparent)', borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}
            >
              拖拽平移 · 双指缩放
            </div>
          )}

          {/* 选中详情抽屉: 作用说明 + 会话启用态 + 技能正文查看 (G4) */}
          {selected && (
            <GraphDetailDrawer
              node={selected}
              onClose={() => setSelectedId(null)}
              onFocusRelated={(id) => setSelectedId(id)}
              onFocusNode={() => { setFocusAnchorId(selected.id); setMode('focused') }}
            />
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}
