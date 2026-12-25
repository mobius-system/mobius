/*
 * extension-rsi-progress.ts — read the RSI progress YAML named by extension.json `rsi.rsi_progress_yaml`.
 *
 * The admin agent session keeps that file (default {{extensionDataRoot}}/Guests/{{extensionName}}/Progress.yaml)
 * updated; /api/ext/get_self_improve_agent_progress serves it parsed into the Research Graph
 * { nodes, edges } shape so the extension RSI panel renders it with the Research Graph component.
 *
 * Path rules: the template may use {{extensionDataRoot}} / {{extensionName}}, be absolute, or be
 * relative to the extension data dir. The resolved file must live inside the extension data dir or
 * the extension source dir (lexical + realpath check) so a misconfigured path cannot read arbitrary files.
 */
import fs from 'fs';
import path from 'path';
import {
  extensionDataDirFor,
  extensionDirFor,
  expandGuestTemplatePlaceholders,
} from './extension-manifest';
import { isWithin } from './file-access';
import { parseGraphYaml } from './research-graph-format';

const PROGRESS_LABEL = 'Progress.yaml';
const MAX_PROGRESS_YAML_BYTES = 2 * 1024 * 1024;

export interface RsiProgressSnapshot {
  exists: boolean;
  nodes: any[];
  edges: any[];
  updated_at: string | null;
}

function progressError(message: string, status = 400): any {
  const err = new Error(message) as any;
  err.status = status;
  return err;
}

/* Allowed roots for the progress file: the extension data dir and the extension source dir. */
function allowedRoots(extName: string): string[] {
  return [extensionDataDirFor(extName), extensionDirFor(extName)];
}

/* Expand the configured template into an absolute path (relative paths resolve against the data dir). */
export function resolveRsiProgressPath(extName: string, template: string): string {
  const expanded = expandGuestTemplatePlaceholders(extName, String(template || '')).trim();
  if (!expanded) return '';
  if (path.isAbsolute(expanded)) return path.resolve(expanded);
  return path.resolve(extensionDataDirFor(extName), expanded);
}

/*
 * Read and parse the progress file. Returns { exists: false } while the admin agent has not
 * written it yet; throws (status 400 / 422) on a misconfigured path or invalid YAML.
 */
export function readRsiProgress(extName: string, template: string): RsiProgressSnapshot {
  const roots = allowedRoots(extName);
  const file = resolveRsiProgressPath(extName, template);
  if (!file) throw progressError('rsi.rsi_progress_yaml 未配置');
  if (!roots.some((root) => isWithin(root, file))) {
    throw progressError('rsi.rsi_progress_yaml 必须位于拓展数据目录或拓展目录内');
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return { exists: false, nodes: [], edges: [], updated_at: null };
  }
  if (!stat.isFile()) throw progressError(`rsi.rsi_progress_yaml 不是文件: ${PROGRESS_LABEL}`);
  // ✨ 核心：realpath 复核, 符号链接指向目录外一律拒绝
  // ✨ Core: realpath re-check; a symlink escaping the allowed roots is rejected
  const realFile = fs.realpathSync(file);
  const realRoots = roots.map((root) => {
    try { return fs.realpathSync(root); } catch { return root; }
  });
  if (!realRoots.some((root) => isWithin(root, realFile))) {
    throw progressError('rsi.rsi_progress_yaml 路径越界 (符号链接指向目录外)');
  }
  if (stat.size > MAX_PROGRESS_YAML_BYTES) {
    throw progressError(`${PROGRESS_LABEL} 超过 ${MAX_PROGRESS_YAML_BYTES / 1024 / 1024}MB 限制`);
  }
  const parsed = parseGraphYaml(fs.readFileSync(realFile, 'utf8'), PROGRESS_LABEL);
  if ('error' in parsed) throw progressError(parsed.error, 422);
  return {
    exists: true,
    nodes: parsed.nodes,
    edges: parsed.edges,
    updated_at: new Date(stat.mtimeMs).toISOString(),
  };
}
