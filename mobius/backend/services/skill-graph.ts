/**
 * skill-graph.ts — 技能关系图谱构建器 (设计案 G1, docs/blueprints/skill-relationship-graph-design.md).
 *
 * 纯函数: 输入 = 现有三个列表 (用户技能 / 各可读项目技能 / 内置) + 套件安装记录,
 * 输出 = { nodes, edges }。不扫新路径、不缓存 id 映射 — 每次请求现算,
 * 技能改名/移动后图自然更新 (Mobius 技能 id 不含稳定 UUID, 见设计案 §1)。
 *
 * v1 只产出三种边 (结构 + 来源):
 *   scope   ──contains──> skill   (目录归属)
 *   suite   ──member────> skill   (套件安装)
 *   skill   ──origin────> market  (市场导入/投稿)
 * references 边类型在设计案中明确 v1 不产出 (Mobius 无 FOLDER.md 协调段约定)。
 */
import { Skills } from '../repositories/skills';
import { Projects } from '../repositories/projects';
import { canReadProject } from './access-control';
import { listSuiteRecords } from './skill-market/suites';

type GraphNode = {
  id: string;
  kind: 'scope' | 'skill' | 'suite' | 'market';
  name: string;
  scope?: string;          // skill: user | project | builtin
  dir?: string;            // skill: 目录名 (改名即变, 与 id 同源)
  enabled?: boolean;       // skill: 该作用域下默认启用 (会话创建时的静态快照口径)
  version?: string;        // suite / market
  members?: number;        // suite
  market?: string;         // skill: 指向 market 节点 id
  suites?: string[];       // skill: 所属 suite 节点 id
  related?: string[];      // skill: 同目录名跨 scope 的弱提示 (不合并节点)
  // ── 技能可读信息 (G4: 让图谱一眼看出"这个技能干什么的") ──
  description?: string;    // skill: SKILL.md frontmatter 的 description
  research_role?: string;  // skill: SKILL.md frontmatter 的 research_role
  body_size?: number;      // skill: SKILL.md 正文字节数 (估算内容体量)
  updated_at?: string;     // skill: SKILL.md 最后修改时间
  // ── 会话启用态 (G4: 图谱上直接看出当前会话启用了哪些技能) ──
  session_enabled?: boolean;   // skill: 当前会话实际注入 (true) / 未注入 (false)
  session_state?: 'enabled' | 'disabled' | 'unknown'; // unknown = 与该会话无关
};

type GraphEdge = { from: string; to: string; kind: 'contains' | 'member' | 'origin' | 'references' };

export type SkillGraph = {
  version: number;
  generated_at: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
};

type AnyUser = { id: string; role?: string; [k: string]: any };

/**
 * 构建当前用户可见的技能图谱 (user + 可读 project + builtin + 已装套件)。
 * 权限口径与 GET /api/skills 一致; 管理端 all=1 走 visibleSkillList 同源数据面。
 */
export type SkillGraphOptions = {
  /**
   * 当前会话实际生效的技能 id 集合。传入后 skill 节点会带上 session_enabled /
   * session_state, 图谱上直接标出"本次会话启用了哪些技能"。
   * 不传 = 与会话无关 (session_state = 'unknown')。
   */
  sessionSkillIds?: string[] | null;
};

export function buildSkillGraph(user: AnyUser, options: SkillGraphOptions = {}): SkillGraph {
  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const sessionSkillSet = Array.isArray(options.sessionSkillIds)
    ? new Set(options.sessionSkillIds.map((id) => String(id)))
    : null;

  const addNode = (node: GraphNode) => {
    if (!nodes.has(node.id)) nodes.set(node.id, node);
  };
  const addEdge = (from: string, to: string, kind: GraphEdge['kind']) => {
    // 端点不存在 (如套件成员已被删) 的边不输出, 前端不用判悬挂边
    if (nodes.has(from) && nodes.has(to)) edges.push({ from, to, kind });
  };

  // ── 收集技能 (先全部入表, 再补 scope 节点保证边端点存在) ──
  type Row = {
    id: string;
    scope: string;
    name: string;
    owner_id: string;
    market?: any;
    hidden?: boolean;
    description?: string;
    research_role?: string;
    body?: string;
    updated_at?: string;
  };
  const rows: Row[] = [];

  // 用户级
  for (const sk of Skills.listForUser(user.username) as any[]) rows.push(sk);
  // 可读项目级 (项目名同时入 scope 节点)
  const projectNames = new Map<string, string>();
  for (const project of (Projects.listAll(user.id) as any[]).filter(p => p && canReadProject(user, p))) {
    projectNames.set(String(project.id), String(project.name || project.id));
    for (const sk of Skills.listForProject(project.id) as any[]) rows.push(sk);
  }
  // 内置
  for (const sk of Skills.listBuiltin() as any[]) rows.push(sk);

  // ── scope 节点 ──
  addNode({ id: 'scope:user', kind: 'scope', name: '我的技能' });
  for (const [pid, pname] of projectNames) addNode({ id: `scope:project:${pid}`, kind: 'scope', name: pname });
  const hasBuiltin = rows.some(r => r.scope === 'builtin');
  if (hasBuiltin) addNode({ id: 'scope:builtin', kind: 'scope', name: '内置' });

  // ── 套件与市场节点登记表 (sidecar 驱动, 去重) ──
  const suiteIds = new Set<string>();
  for (const record of listSuiteRecords(String(user.id))) {
    const id = `suite:${record.slug}`;
    addNode({
      id,
      kind: 'suite',
      name: record.name || record.slug,
      version: record.version,
      members: Array.isArray(record.members) ? record.members.length : 0,
    });
    suiteIds.add(id);
  }

  // ── skill 节点 + contains/origin 边 ──
  const marketRefs = new Map<string, GraphNode>();
  const byDir = new Map<string, string[]>(); // dir → [nodeId] 跨 scope 同名提示
  for (const sk of rows) {
    if (!sk?.id) continue;
    const market = sk.market && sk.market.slug ? sk.market : null;
    const suites: string[] = Array.isArray(market?.suites)
      ? market.suites.map((s: any) => `suite:${String(s?.slug || '')}`).filter(Boolean)
      : [];
    const description = String(sk.description || '').trim();
    const researchRole = String(sk.research_role || '').trim();
    const bodySize = typeof sk.body === 'string' ? Buffer.byteLength(sk.body, 'utf8') : 0;
    const node: GraphNode = {
      id: String(sk.id),
      kind: 'skill',
      name: String(sk.name || sk.id),
      scope: sk.scope,
      dir: String(sk.id).split(':').pop() || '',
      enabled: true,
      ...(description ? { description } : {}),
      ...(researchRole ? { research_role: researchRole } : {}),
      ...(bodySize > 0 ? { body_size: bodySize } : {}),
      ...(sk.updated_at ? { updated_at: String(sk.updated_at) } : {}),
      ...(suites.length > 0 ? { suites } : {}),
    };
    // 会话启用态: 只有 skill 节点带这个字段, scope/suite/market 不带。
    if (sessionSkillSet) {
      node.session_enabled = sessionSkillSet.has(node.id);
      node.session_state = sessionSkillSet.has(node.id) ? 'enabled' : 'disabled';
    } else {
      node.session_state = 'unknown';
    }
    // 市场来源 (sidecar slug+version; 投稿通过与市场导入同口径, 见设计案 §2)
    if (market?.slug && market?.version) {
      const marketId = `market:${market.slug}`;
      if (!marketRefs.has(marketId)) {
        const mNode: GraphNode = {
          id: marketId,
          kind: 'market',
          name: String(market.name || market.slug),
          version: String(market.version),
        };
        marketRefs.set(marketId, mNode);
        addNode(mNode);
      }
      node.market = marketId;
    }
    addNode(node);
    const dirKey = node.dir || '';
    if (dirKey) {
      const list = byDir.get(dirKey) || [];
      list.push(node.id);
      byDir.set(dirKey, list);
    }
  }

  // contains 边 (scope → skill)
  for (const sk of rows) {
    if (!sk?.id) continue;
    if (sk.scope === 'user') addEdge('scope:user', String(sk.id), 'contains');
    else if (sk.scope === 'project') addEdge(`scope:project:${String(sk.owner_id)}`, String(sk.id), 'contains');
    else if (sk.scope === 'builtin') addEdge('scope:builtin', String(sk.id), 'contains');
  }
  // origin / member 边 (skill → market / suite → skill)
  for (const node of nodes.values()) {
    if (node.kind === 'skill') {
      if (node.market) addEdge(node.id, node.market, 'origin');
      for (const suiteId of node.suites || []) addEdge(suiteId, node.id, 'member');
    }
  }
  // 跨 scope 同目录名弱提示 (不合并, 只互指)
  for (const [, ids] of byDir) {
    if (ids.length < 2) continue;
    for (const id of ids) {
      const node = nodes.get(id);
      if (node) node.related = ids.filter(other => other !== id);
    }
  }

  // 无成员的 suite 节点保留 (members=0) — 它仍然描述"装过但成员都没了"的事实
  return {
    version: 1,
    generated_at: new Date().toISOString(),
    nodes: Array.from(nodes.values()),
    edges,
  };
}
