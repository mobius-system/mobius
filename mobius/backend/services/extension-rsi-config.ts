/*
 * extension-rsi-config.ts — read/write the top-level `rsi` section in extension.json.
 *
 * Fields:
 *   - rsi.enable: boolean
 *   - rsi.rsi_issue: issue id under the same extension project (or empty)
 *   - rsi.rsi_session: session id under the selected issue / project (or empty)
 *   - rsi.rsi_progress_yaml: Research Graph YAML the admin agent keeps updated (template path, see extension-rsi-progress.ts)
 *   - rsi.leading_prompt: string prompt (defaults to DEFAULT_RSI_LEADING_PROMPT)
 *   - rsi.max_feedback_a_guest_per_day: nonnegative integer per-guest daily feedback cap (default 5)
 */
import { Issues } from '../repositories/issues';
import { Sessions } from '../repositories/sessions';
import {
  DEFAULT_RSI_PROGRESS_YAML,
  defaultRsiConfig,
  fillManifestDefaults,
  readManifestRaw,
  writeManifestFile,
} from './extension-manifest';

export interface RsiConfig {
  enable: boolean;
  rsi_issue: string;
  rsi_session: string;
  rsi_progress_yaml: string;
  leading_prompt: string;
  max_feedback_a_guest_per_day: number;
}

function rsiError(message: string, status = 400): any {
  const err = new Error(message) as any;
  err.status = status;
  return err;
}

/* Normalize the raw rsi object and reject invalid field types. */
export function normalizeRsiConfig(raw: any): RsiConfig {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (src.enable !== undefined && src.enable !== null && typeof src.enable !== 'boolean') {
    throw rsiError('rsi.enable 必须是布尔值');
  }
  const readString = (value: unknown, field: string, trim = true): string => {
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string') throw rsiError(`rsi.${field} 必须是字符串`);
    return trim ? value.trim() : value;
  };
  let maxFeedback = 5;
  if (src.max_feedback_a_guest_per_day !== undefined && src.max_feedback_a_guest_per_day !== null) {
    if (typeof src.max_feedback_a_guest_per_day !== 'number'
      || !Number.isSafeInteger(src.max_feedback_a_guest_per_day)
      || src.max_feedback_a_guest_per_day < 0) {
      throw rsiError('rsi.max_feedback_a_guest_per_day 必须是非负整数');
    }
    maxFeedback = src.max_feedback_a_guest_per_day;
  }
  return {
    enable: src.enable === true,
    rsi_issue: readString(src.rsi_issue, 'rsi_issue'),
    rsi_session: readString(src.rsi_session, 'rsi_session'),
    // 留空等同于缺失, 回落到默认模板 (与 guest 路径模板口径一致, 旧版前端 PATCH 漏字段也不会清掉它)
    // Blank counts as missing and falls back to the default template (same rule as guest path templates),
    // so a PATCH from an older frontend that omits the field cannot blank it
    rsi_progress_yaml: readString(src.rsi_progress_yaml, 'rsi_progress_yaml') || DEFAULT_RSI_PROGRESS_YAML,
    leading_prompt: readString(src.leading_prompt, 'leading_prompt', false),
    max_feedback_a_guest_per_day: maxFeedback,
  };
}

/* Validate rsi_issue/rsi_session references against the extension project. */
export function validateRsiConfig(project: any, config: { rsi_issue: string; rsi_session: string }): void {
  const projectId = String(project?.id || '');
  if (config.rsi_issue) {
    const issue = Issues.findById(config.rsi_issue) as any;
    if (!issue || issue.project_id !== projectId) {
      throw rsiError('rsi.rsi_issue 不存在或不属于当前拓展项目');
    }
  }
  if (config.rsi_session) {
    const session = Sessions.findById(config.rsi_session) as any;
    if (!session || session.project_id !== projectId) {
      throw rsiError('rsi.rsi_session 不存在或不属于当前拓展项目');
    }
    if (config.rsi_issue && session.issue_id !== config.rsi_issue) {
      throw rsiError('rsi.rsi_session 不属于 rsi.rsi_issue 指定的 Issue');
    }
  }
}

/* Read the current rsi config from extension.json with defaults filled. */
export function getRsiConfig(project: any): RsiConfig {
  const extName = String(project?.extension_name || '').trim();
  if (!extName) throw rsiError('不是拓展项目');
  const { raw, error } = readManifestRaw(extName);
  if (error) throw rsiError(`读取 extension.json 失败: ${error}`, 500);
  const manifest = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return normalizeRsiConfig({ ...defaultRsiConfig(), ...(manifest.rsi || {}) });
}

/* Validate and persist the rsi section into extension.json. */
export function saveRsiConfig(project: any, raw: any, actorId?: string): RsiConfig {
  const extName = String(project?.extension_name || '').trim();
  if (!extName) throw rsiError('不是拓展项目');
  const normalized = normalizeRsiConfig(raw);
  validateRsiConfig(project, normalized);
  const { raw: current, error } = readManifestRaw(extName);
  if (error) throw rsiError(`读取 extension.json 失败: ${error}`, 500);
  const base = current && typeof current === 'object' && !Array.isArray(current) ? current : { name: extName };
  const { manifest } = fillManifestDefaults(extName, { ...base, rsi: normalized });
  manifest.rsi = normalized;
  writeManifestFile(extName, manifest);
  if (actorId) console.log(`[extension-rsi-config] saved rsi config for ${extName} by ${actorId}`);
  return normalized;
}

export { DEFAULT_RSI_PROGRESS_YAML };
