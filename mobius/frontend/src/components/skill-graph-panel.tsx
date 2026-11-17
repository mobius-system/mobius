/**
 * 技能关系图谱视图 (设计案 G1-G3, docs/blueprints/skill-relationship-graph-design.md).
 *
 * 数据: GET /api/skills/graph 现算返回 {nodes, edges} —
 *   scope(我的技能/项目/内置) ──contains──> skill ──origin──> market(市场来源)
 *   suite(已安装套件) ──member──> skill
 * 三种模式: 结构(默认) / 来源 / 聚焦(选中节点双向 1-2 跳)。
 *
 * 渲染复用 research-graph 的 @xyflow/react + dagre 组合 (设计案 §4.1: 不自绘 Canvas,
 * 几百节点是该组合的舒适区), 样式走主题变量, 移动端走统一底部弹层规范。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  Controls,
  Handle,
  Position,
  useNodesState,
  useEdgesState,
  useReactFlow,
  type Node,
  type Edge,
  type NodeProps,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import dagre from 'dagre'
import { Box, Boxes, Loader2, RefreshCw, Search, Store, X } from 'lucide-react'
import { api, useStore } from '../store'
import { closeMobileSheet } from '../services/mobile-sheet'

type GraphMode = 'structure' | 'sources' | 'focused'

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
}
type GEdge = { from: string; to: string; kind: 'contains' | 'member' | 'origin' | 'references' }
type GraphData = { version: number; nodes: GNode[]; edges: GEdge[] }

const MODE_LABELS: Array<{ key: GraphMode; label: string; hint: string }> = [
  { key: 'structure', label: '结构', hint: '目录归属: 我的技能/项目/内置 → 技能' },
  { key: 'sources', label: '来源', hint: '技能 → 市场来源 / 所属套件' },
  { key: 'focused', label: '聚焦', hint: '选中技能的双向关联 (1-2 跳)' },
]

const EDGE_COLOR: Record<GEdge['kind'], string> = {
  contains: 'var(--border-color-strong)',
  member: '#a855f7',
  origin: 'var(--text-muted)',
  references: '#60a5fa',
}

// ── dagre 布局 (LR: scope → skill → suite/market; 聚焦模式锚点居左) ──
function layout(nodes: Node[], edges: Edge[]): Node[] {
  const g = new dagre.graphlib.Graph()
  g.setGraph({ rankdir: 'LR', nodesep: 28, ranksep: 90, marginx: 40, marginy: 40 })
  g.setDefaultEdgeLabel(() => ({}))
  for (const n of nodes) g.setNode(n.id, { width: n.width ?? 200, height: n.height ?? 48 })
  for (const e of edges) g.setEdge(e.source, e.target)
  dagre.layout(g)
  return nodes.map(n => {
    const pos = g.node(n.id)
    return { ...n, position: { x: pos.x - (n.width ?? 200) / 2, y: pos.y - (n.height ?? 48) / 2 } }
  })
}

function nodeSize(kind: GNode['kind']): { width: number; height: number } {
  if (kind === 'scope') return { width: 176, height: 44 }
  if (kind === 'suite') return { width: 220, height: 72 }
  if (kind === 'market') return { width: 210, height: 56 }
  return { width: 224, height: 56 }
}

function kindColor(kind: GNode['kind']): string {
  if (kind === 'scope') return 'var(--accent-primary)'
  if (kind === 'suite') return '#a855f7'
  if (kind === 'market') return 'var(--text-muted)'
  return 'var(--text-primary)'
}

// ── 节点卡片 ──
function SkillGraphNodeCard({ data, selected }: NodeProps) {
  const node = data.gnode as GNode
  const Icon = node.kind === 'scope' ? Box : node.kind === 'suite' ? Boxes : node.kind === 'market' ? Store : Boxes
  const { width, height } = nodeSize(node.kind)
  return (
    <div
      style={{
        width,
        minHeight: height,
        background: 'var(--modal-bg)',
        borderColor: selected ? 'var(--accent-primary)' : 'var(--border-color)',
        boxShadow: selected ? '0 0 0 2px color-mix(in srgb, var(--accent-primary) 32%, transparent)' : undefined,
        borderWidth: 1,
        borderRadius: 10,
        borderStyle: node.kind === 'scope' ? 'dashed' : 'solid',
        padding: '6px 10px',
        color: 'var(--text-primary)',
        fontSize: 'var(--fs-sm)',
        display: 'flex',
        alignItems: 'center',
        gap: 8,
      }}
    >
      <Handle type="target" position={Position.Left} style={{ opacity: 0 }} />
      <Icon className="h-3.5 w-3.5 flex-shrink-0" style={{ color: kindColor(node.kind) }} strokeWidth={1.9} />
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium" title={node.name}>{node.name}</div>
        {node.kind === 'suite' && (
          <div className="truncate text-[length:var(--fs-2xs)]" style={{ color: 'var(--text-muted)' }}>
            v{node.version} · {node.members ?? 0} 个技能
          </div>
        )}
        {node.kind === 'market' && (
          <div className="truncate text-[length:var(--fs-2xs)]" style={{ color: 'var(--text-muted)' }}>v{node.version}</div>
        )}
      </div>
      <Handle type="source" position={Position.Right} style={{ opacity: 0 }} />
    </div>
  )
}

const nodeTypes = { skillGraph: SkillGraphNodeCard }

// ── 主面板 ──
function GraphCanvas({ data, mode, focusId, onSelect, selectedId }: {
  data: GraphData
  mode: GraphMode
  focusId: string | null
  onSelect: (id: string | null) => void
  selectedId: string | null
}) {
  const { fitView } = useReactFlow()

  // 模式过滤: sources 隐藏 contains (只看来源链); focused 取锚点双向 1-2 跳
  const visible = useMemo(() => {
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
      return {
        nodes: data.nodes.filter(n => n.kind !== 'scope' || data.edges.some(e => e.kind !== 'contains' && (e.from === n.id || e.to === n.id))).length === 0
          ? data.nodes.filter(n => n.kind !== 'scope')
          : data.nodes.filter(n => n.kind !== 'scope'),
        edges: data.edges.filter(e => e.kind !== 'contains'),
      }
    }
    return data
  }, [data, mode, focusId])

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

  useEffect(() => {
    const built: Node[] = visible.nodes.map(n => {
      const { width, height } = nodeSize(n.kind)
      const dimmed = !!neighborIds && !neighborIds.has(n.id)
      return {
        id: n.id,
        type: 'skillGraph',
        position: { x: 0, y: 0 },
        width,
        height,
        data: { gnode: n },
        style: { opacity: dimmed ? 0.35 : 1, width },
        selected: n.id === selectedId,
      } as Node
    })
    const builtEdges: Edge[] = visible.edges.map((e, i) => ({
      id: `e${i}:${e.from}->${e.to}`,
      source: e.from,
      target: e.to,
      animated: false,
      style: {
        // 底色必须比背景点阵深一档 (点阵 border-color, 底边 text-muted), 否则普通边融进背景
        stroke: neighborIds && (neighborIds.has(e.from) && neighborIds.has(e.to)) && (e.from === selectedId || e.to === selectedId) ? EDGE_COLOR[e.kind] : 'var(--text-muted)',
        strokeWidth: neighborIds && (e.from === selectedId || e.to === selectedId) ? 2 : 1.2,
        opacity: neighborIds && !(e.from === selectedId || e.to === selectedId) ? 0.3 : 1,
      },
    }))
    setRfNodes(layout(built, builtEdges))
    setRfEdges(builtEdges)
    const t = window.setTimeout(() => fitView({ padding: 0.15, duration: 300 }), 60)
    return () => window.clearTimeout(t)
  }, [visible, neighborIds, selectedId, setRfNodes, setRfEdges, fitView])

  return (
    <div className="h-full w-full">
      <ReactFlow
        nodes={rfNodes}
        edges={rfEdges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        nodeTypes={nodeTypes}
        onNodeClick={(_, node) => onSelect(node.id)}
        onPaneClick={() => onSelect(null)}
        onNodeDoubleClick={(_, node) => onSelect(node.id)}
        fitView
        minZoom={0.2}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
        onlyRenderVisibleElements
      >
        {/* 点阵用 border-color 的 45% 透明度: 实线边(text-muted)与点阵拉开两个层级, 选中边彩色再高一层 */}
        <Background gap={26} color="color-mix(in srgb, var(--border-color) 45%, transparent)" />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  )
}

export function SkillGraphPanel({ onClose, focusSkillIds }: { onClose: () => void; focusSkillIds?: string[] }) {
  const { theme } = useStore()
  const dark = theme !== 'light'
  const close = () => closeMobileSheet(onClose)
  const [data, setData] = useState<GraphData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [mode, setMode] = useState<GraphMode>(focusSkillIds?.length ? 'focused' : 'structure')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [query, setQuery] = useState('')

  const load = useCallback(() => {
    setLoading(true); setError('')
    api('/api/skills/graph')
      .then((g: any) => setData(g))
      .catch((e: any) => { setData(null); setError(e?.message || '构建技能图谱失败') })
      .finally(() => setLoading(false))
  }, [])
  useEffect(() => { load() }, [load])

  // 会话子图: 以第一个注入技能为聚焦锚点 (设计案 §4.4 最有价值的入口形态)
  useEffect(() => {
    if (!data || !focusSkillIds?.length) return
    const anchor = focusSkillIds.find(id => data.nodes.some(n => n.id === id))
    if (anchor) { setMode('focused'); setSelectedId(anchor) }
  }, [data, focusSkillIds])

  const selected = useMemo(() => data?.nodes.find(n => n.id === selectedId) || null, [data, selectedId])

  // 搜索: 包含匹配, 精确 name 优先; 命中后切结构模式并选中 (聚焦由用户双击进入)
  const hits = useMemo(() => {
    if (!data || !query.trim()) return []
    const q = query.trim().toLowerCase()
    return data.nodes
      .filter(n => n.name.toLowerCase().includes(q) || (n.dir || '').toLowerCase().includes(q) || n.id.toLowerCase().includes(q))
      .sort((a, b) => (a.name.toLowerCase() === q ? -1 : 0) - (b.name.toLowerCase() === q ? -1 : 0))
      .slice(0, 8)
  }, [data, query])

  return createPortal(
    <div className="mobius-sheet-overlay easy-modal-overlay-in fixed inset-0 z-[100] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="技能图谱">
      <button type="button" className="absolute inset-0 bg-black/60 backdrop-blur-sm" aria-label="关闭技能图谱" onClick={close} />
      <div className="mobius-sheet-panel easy-modal-panel-in relative flex h-[min(760px,calc(100vh-32px))] w-[min(1100px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl shadow-2xl" style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)' }}>
        <header className="flex flex-shrink-0 flex-wrap items-center gap-2 border-b px-5 py-3" style={{ borderColor: 'var(--border-color)' }}>
          <Boxes className="h-4 w-4 flex-shrink-0" style={{ color: '#a855f7' }} />
          <h3 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>技能图谱</h3>
          <span className="hidden text-[length:var(--fs-xs)] sm:inline" style={{ color: 'var(--text-muted)' }}>
            {data ? `${data.nodes.filter(n => n.kind === 'skill').length} 技能 · ${data.nodes.filter(n => n.kind === 'suite').length} 套件 · ${data.nodes.filter(n => n.kind === 'market').length} 市场来源` : ''}
          </span>
          <div className="ml-auto flex items-center gap-1.5">
            <div className="flex overflow-hidden rounded-lg border" style={{ borderColor: 'var(--border-color)' }}>
              {MODE_LABELS.map(m => (
                <button
                  key={m.key}
                  type="button"
                  onClick={() => { setMode(m.key); if (m.key !== 'focused') setSelectedId(null) }}
                  disabled={m.key === 'focused' && !selectedId}
                  title={m.hint}
                  className="px-2.5 py-1 text-[length:var(--fs-xs)] transition-colors disabled:opacity-40"
                  style={mode === m.key
                    ? { background: 'color-mix(in srgb, var(--accent-primary) 16%, transparent)', color: 'var(--accent-primary)' }
                    : { color: 'var(--text-muted)' }}
                >{m.label}</button>
              ))}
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
              className="h-8 w-full rounded-lg border pl-8 pr-3 text-[length:var(--fs-sm)] outline-none focus:border-[var(--accent-primary)]"
              style={{ background: 'var(--input-bg)', borderColor: 'var(--input-border)', color: 'var(--text-primary)' }}
            />
          </div>
          {hits.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {hits.map(h => (
                <button key={h.id} type="button" onClick={() => setSelectedId(h.id)}
                  className="rounded px-1.5 py-0.5 text-[length:var(--fs-2xs)]"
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
            <div className="flex h-full items-center justify-center gap-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              <Loader2 className="h-4 w-4 animate-spin" /> 正在构建图谱…
            </div>
          ) : error ? (
            <div className="flex h-full flex-col items-center justify-center gap-2">
              <span className="text-[length:var(--fs-sm)]" style={{ color: '#ef4444' }}>{error}</span>
              <button type="button" onClick={load} className="text-[length:var(--fs-sm)] underline" style={{ color: 'var(--accent-primary)' }}>重试</button>
            </div>
          ) : !data || data.nodes.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              <Boxes className="h-8 w-8 opacity-40" />
              <span>还没有技能 — 从技能市场导入或手动添加后, 这里会展示它们的关系</span>
            </div>
          ) : (
            <ReactFlowProvider>
              <GraphCanvas data={data} mode={mode} focusId={selectedId} onSelect={id => { setSelectedId(id); if (id) setMode('focused') }} selectedId={selectedId} />
            </ReactFlowProvider>
          )}

          {/* 选中详情浮层 */}
          {selected && (
            <aside
              className="absolute bottom-3 left-3 z-10 w-[min(320px,calc(100%-24px))] rounded-xl border p-3 shadow-xl"
              style={{ background: 'var(--modal-bg)', borderColor: 'var(--border-color)' }}
              data-testid="skill-graph-detail"
            >
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[length:var(--fs-md)] font-semibold" style={{ color: 'var(--text-primary)' }}>{selected.name}</div>
                  <div className="mt-0.5 text-[length:var(--fs-2xs)]" style={{ color: 'var(--text-muted)' }}>
                    {{ scope: '目录', skill: '技能', suite: '套件', market: '市场来源' }[selected.kind]}
                    {selected.version ? ` · v${selected.version}` : ''}
                    {selected.kind === 'suite' ? ` · ${selected.members ?? 0} 个技能` : ''}
                  </div>
                </div>
                <button type="button" onClick={() => setSelectedId(null)} aria-label="关闭详情" className="flex-shrink-0" style={{ color: 'var(--text-muted)' }}>
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              {selected.id && (
                <div className="mt-1.5 truncate font-mono text-[length:var(--fs-2xs)]" style={{ color: 'var(--text-muted)' }} title={selected.id}>{selected.id}</div>
              )}
              {selected.related && selected.related.length > 0 && (
                <div className="mt-1.5 text-[length:var(--fs-2xs)]" style={{ color: 'var(--text-muted)' }}>
                  同名技能存在于其它范围 ({selected.related.length} 处)
                </div>
              )}
            </aside>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}
