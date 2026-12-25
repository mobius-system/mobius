/*
 * research-graph-format.ts — pure parser for the Research Graph node/edge YAML format.
 *
 * Shared by /api/research-graph/:id (research-graph.yml) and the extension RSI progress
 * endpoint (extension.json `rsi.rsi_progress_yaml`, e.g. Progress.yaml). No database or
 * filesystem access lives here so both callers turn identical YAML into an identical
 * { nodes, edges } shape that the frontend graph component can render as-is.
 */
import * as yaml from 'js-yaml';

const ALLOWED_VISUAL_EFFECTS = ['in_progress', 'completed', 'failed', 'successful'];

export interface GraphFormatNode {
  id: number;
  color: string | null;
  parent_nodes: number[];
  visual_effects: string[];
  main_content: string;
  owner: string;
  attached_images: string[];
}

export interface GraphFormatEdge {
  id: string;
  source: string;
  target: string;
}

export type GraphParseResult =
  | { nodes: GraphFormatNode[]; edges: GraphFormatEdge[] }
  | { error: string };

/* 正整数 id, 其它一律视为无效节点。Positive integer id; anything else makes the node invalid. */
function asIntId(value: any): number | null {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return null;
  return n;
}

function asStringList(value: any): string[] {
  if (Array.isArray(value)) {
    return value.map((v) => (typeof v === 'string' ? v : String(v == null ? '' : v))).map((s) => s.trim()).filter(Boolean);
  }
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return [];
}

function pickOwner(raw: any): string {
  const candidate = raw.owner ?? raw['责任人'] ?? raw.responsible ?? raw.assignee;
  if (candidate == null) return '';
  return typeof candidate === 'string' ? candidate.trim() : String(candidate).trim();
}

/* 把一个原始节点对象规范化; id 非法时返回 null。Normalize one raw node; null when its id is invalid. */
export function normalizeNode(raw: any): GraphFormatNode | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = asIntId(raw.id);
  if (id == null) return null;

  const parentNodes = (Array.isArray(raw.parent_nodes) ? raw.parent_nodes : [])
    .map(asIntId)
    .filter((v: any) => v != null);

  const visualEffects = asStringList(raw.visual_effects)
    .filter((v) => ALLOWED_VISUAL_EFFECTS.includes(v));

  const mainContentRaw = raw.main_content;
  const mainContent = typeof mainContentRaw === 'string'
    ? mainContentRaw
    : (mainContentRaw == null ? '' : String(mainContentRaw));

  const color = typeof raw.color === 'string' && raw.color.trim() ? raw.color.trim() : null;

  return {
    id,
    color,
    parent_nodes: Array.from(new Set(parentNodes)),
    visual_effects: visualEffects,
    main_content: mainContent,
    owner: pickOwner(raw),
    attached_images: asStringList(raw.attached_images),
  };
}

/* 根节点既可以是节点数组也可以是 { nodes: [...] }。Accept a bare array or { nodes: [...] }. */
export function extractRawNodes(parsed: any): any[] {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.nodes)) return parsed.nodes;
  return [];
}

/* parent_nodes → 边; 父节点不存在或重复的边跳过。Turn parent_nodes into deduplicated edges. */
export function buildEdges(nodes: GraphFormatNode[]): GraphFormatEdge[] {
  const idSet = new Set(nodes.map((n) => n.id));
  const edges: GraphFormatEdge[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    for (const parentId of node.parent_nodes) {
      if (!idSet.has(parentId)) continue;
      const key = `${parentId}->${node.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ id: `e${key}`, source: String(parentId), target: String(node.id) });
    }
  }
  return edges;
}

/* 规范化已解析的 YAML 对象: 同 id 后者覆盖前者, 按 id 升序。Normalize parsed YAML; later duplicates win, sorted by id. */
export function normalizeGraph(parsed: any): { nodes: GraphFormatNode[]; edges: GraphFormatEdge[] } {
  const rawNodes = extractRawNodes(parsed);
  const nodesById = new Map<number, GraphFormatNode>();
  for (const raw of rawNodes) {
    const node = normalizeNode(raw);
    if (node) nodesById.set(node.id, node); // 后出现的同 id 覆盖前者
  }
  const nodes = Array.from(nodesById.values()).sort((a, b) => a.id - b.id);
  return { nodes, edges: buildEdges(nodes) };
}

/*
 * 解析一份 Research Graph YAML 文本。YAML 语法错误返回 { error }, 其余一律规范化。
 * Parse Research Graph YAML text. YAML syntax errors return { error }; everything else is normalized.
 */
export function parseGraphYaml(content: string, label = 'research-graph.yml'): GraphParseResult {
  let parsed: any;
  try {
    parsed = yaml.load(content);
  } catch (e) {
    return { error: `解析 ${label} 失败: ${(e as Error).message}` };
  }
  return normalizeGraph(parsed);
}

export { ALLOWED_VISUAL_EFFECTS };
