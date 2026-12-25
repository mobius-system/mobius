import * as fs from 'fs';
import * as path from 'path';

import { Researches } from '../repositories/researches';
import { HIDDEN_FOLDER_NAME } from '../config';
import { isWithin } from './file-access';
import { parseGraphYaml } from './research-graph-format';

const GRAPH_FILENAME = 'research-graph.yml';
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.bmp', '.ico']);

function resolveGraphFile(researchId: any): any {
  const research = Researches.findByIdWithProject(researchId);
  if (!research) return { error: 'Research 未找到' };
  const bindPath = (research.bind_path || '').trim();
  if (!bindPath) return { error: `Research 所属项目「${research.project_name || research.project_id}」尚未配置绑定路径` };
  const root = path.resolve(bindPath);
  const dir = path.join(root, HIDDEN_FOLDER_NAME, 'blackboard', researchId);
  return {
    research,
    root,
    dir,
    file: path.join(dir, GRAPH_FILENAME),
  };
}

function readGraph(researchId: any): any {
  const resolved = resolveGraphFile(researchId);
  if (resolved.error) return resolved;
  try {
    if (!fs.existsSync(resolved.file)) {
      return { exists: false, nodes: [], edges: [], file: resolved.file, research: resolved.research };
    }
    const content = fs.readFileSync(resolved.file, 'utf8');
    // 解析与规范化统一走 research-graph-format, 与拓展 RSI 进度图 (Progress.yaml) 共用同一套规则
    // Parsing/normalization goes through research-graph-format, shared with the extension RSI progress graph
    const parsed = parseGraphYaml(content, GRAPH_FILENAME);
    if ('error' in parsed) return { error: parsed.error, file: resolved.file };
    return {
      exists: true,
      nodes: parsed.nodes,
      edges: parsed.edges,
      file: resolved.file,
      research: resolved.research,
    };
  } catch (e) {
    return { error: `读取 research-graph.yml 失败: ${e.message}` };
  }
}

// 仅允许读取 research 绑定根目录内、且为图片扩展名的文件, 防止任意文件读取
function resolveGraphImage(researchId: any, requestedPath: any): any {
  const resolved = resolveGraphFile(researchId);
  if (resolved.error) return resolved;
  if (!requestedPath || typeof requestedPath !== 'string') return { error: 'path 不能为空' };
  const absPath = path.resolve(requestedPath);
  const root = resolved.root;
  // 越界判断统一走 file-access.isWithin (下同)
  if (!isWithin(root, absPath)) {
    return { error: '图片路径越界 (必须位于 research 绑定目录内)' };
  }
  let realPath;
  try {
    realPath = fs.realpathSync(absPath);
  } catch {
    return { error: '图片不存在' };
  }
  const realRoot = fs.realpathSync(root);
  if (!isWithin(realRoot, realPath)) {
    return { error: '图片路径越界 (符号链接指向目录外)' };
  }
  if (!IMAGE_EXTS.has(path.extname(realPath).toLowerCase())) {
    return { error: '仅支持图片文件' };
  }
  if (!fs.statSync(realPath).isFile()) return { error: '不是文件' };
  return { absPath: realPath };
}

export {
  GRAPH_FILENAME,
  resolveGraphFile,
  readGraph,
  resolveGraphImage,
};
