/*
 * extension-rsi-config.ts — read/write the top-level `rsi` section in extension.json.
 *
 * Fields:
 *   - rsi.enable: boolean
 *   - rsi.rsi_issue: issue id under the same extension project (or empty)
 *   - rsi.rsi_session: session id under the selected issue / project (or empty)
 *   - rsi.rsi_progress_yaml: Research Graph YAML the admin agent keeps updated (template path, see extension-rsi-progress.ts)
 *   - rsi.leading_prompt: string prompt (blank falls back to DEFAULT_RSI_LEADING_PROMPT)
 *   - rsi.max_feedback_a_guest_per_day: nonnegative integer per-guest daily feedback cap (default 5)
 */
import { Issues } from '../repositories/issues';
import { Sessions } from '../repositories/sessions';
import {
  DEFAULT_RSI_LEADING_PROMPT,
  DEFAULT_RSI_PROGRESS_YAML,
  defaultRsiConfig,
  extensionDataDirFor,
  extensionDirFor,
  fillManifestDefaults,
  readManifestRaw,
  writeManifestFile,
} from './extension-manifest';
import { resolveRsiProgressPath } from './extension-rsi-progress';
import { isWithin } from './file-access';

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
  // leading_prompt 不做 trim: 默认提示词结尾的换行是它与反馈正文之间的分隔符, trim 掉会把两段粘在一起.
  // 只把"纯空白"当作留空处理.
  // leading_prompt is not trimmed: the default ends with a newline that separates it from the feedback
  // body, and trimming would glue the two together. Only an all-whitespace value counts as blank.
  const leadingPrompt = readString(src.leading_prompt, 'leading_prompt', false);
  return {
    enable: src.enable === true,
    rsi_issue: readString(src.rsi_issue, 'rsi_issue'),
    rsi_session: readString(src.rsi_session, 'rsi_session'),
    // 留空等同于缺失, 回落到默认模板 (与 guest 路径模板口径一致, 旧版前端 PATCH 漏字段也不会清掉它)
    // Blank counts as missing and falls back to the default template (same rule as guest path templates),
    // so a PATCH from an older frontend that omits the field cannot blank it
    rsi_progress_yaml: readString(src.rsi_progress_yaml, 'rsi_progress_yaml') || DEFAULT_RSI_PROGRESS_YAML,
    // 留空等同于缺失, 回落到默认引导提示词. 没有它, 访客反馈原文会直接作为指令喂给管理员 Agent
    // (见 extension-guest.ts 里 `${config.leading_prompt}${text}`), 等于把提示词注入的护栏整个拆掉.
    // Blank counts as missing and falls back to the default leading prompt: without it the raw guest
    // feedback becomes the admin agent's instruction, i.e. the prompt-injection guard is gone.
    leading_prompt: leadingPrompt.trim() ? leadingPrompt : DEFAULT_RSI_LEADING_PROMPT,
    max_feedback_a_guest_per_day: maxFeedback,
  };
}

/*
 * The progress file must resolve inside the extension data dir or the extension source dir — the same
 * confinement readRsiProgress enforces. Checked at write time too, so a misconfigured path is rejected
 * by the PATCH instead of 400-ing every guest poll later with no hint about which save caused it.
 */
function assertProgressPathConfined(extName: string, template: string): void {
  const file = resolveRsiProgressPath(extName, template);
  const roots = [extensionDataDirFor(extName), extensionDirFor(extName)];
  if (!file || !roots.some((root) => isWithin(root, file))) {
    throw rsiError('rsi.rsi_progress_yaml 必须位于拓展数据目录或拓展目录内');
  }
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
  // 数组/标量一律拒绝. 旧实现把数组当 {} 归一化, 于是 `{"config": []}` 会静默清空整段 rsi 配置.
  // Reject arrays/scalars: the old code normalized an array to {}, so `{"config": []}` silently wiped the whole rsi section.
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw rsiError('RSI 配置必须是对象');
  }
  const { raw: current, error } = readManifestRaw(extName);
  if (error) throw rsiError(`读取 extension.json 失败: ${error}`, 500);
  const base = current && typeof current === 'object' && !Array.isArray(current) ? current : { name: extName };
  const prevRsi = base.rsi && typeof base.rsi === 'object' && !Array.isArray(base.rsi) ? base.rsi : {};
  // PATCH 是部分更新: 只覆盖显式给出的字段, 其余沿用已保存的值. 旧实现只归一化请求体,
  // 漏一个字段就把 leading_prompt / rsi_issue / rsi_session / 配额全部重置掉.
  // A PATCH is a partial update: only explicitly supplied fields override, the rest keep their saved value.
  // The old code normalized the request body alone, so one omitted field reset leading_prompt / rsi_issue /
  // rsi_session / the quota.
  const patch: any = {};
  for (const [key, value] of Object.entries(raw || {})) if (value !== undefined) patch[key] = value;
  const normalized = normalizeRsiConfig({ ...defaultRsiConfig(), ...prevRsi, ...patch });
  validateRsiConfig(project, normalized);
  assertProgressPathConfined(extName, normalized.rsi_progress_yaml);
  // 保留 rsi 段下的未知字段 (manifest 规则 5: 旧代码不应剥掉新版本写入的字段).
  // Keep unknown keys under rsi (manifest rule 5: older code must not strip newer fields).
  const nextRsi = { ...prevRsi, ...normalized };
  const { manifest } = fillManifestDefaults(extName, { ...base, rsi: nextRsi });
  manifest.rsi = nextRsi;
  writeManifestFile(extName, manifest);
  if (actorId) console.log(`[extension-rsi-config] saved rsi config for ${extName} by ${actorId}`);
  return normalized;
}

export { DEFAULT_RSI_PROGRESS_YAML };
