/*
 * extension-guest-models.ts — model resolution for extension guest agents.
 *
 * Two explicit model fields live in extension.json (`guest` section):
 *   - guest_agent_model_for_admin: used when a non-NutshellAI requester (e.g. admin) creates the guest agent.
 *   - guest_agent_model_for_true_guest: used when a NutshellAI-authenticated user creates the guest agent.
 * Missing, undefined or invalid model values always throw; there is no fallback.
 */
import modelRegistry from './model-registry';
import {
  nonAdminModelProvider,
  parseNutshellAIModelKey,
  resolveNutshellAIModelSelection,
} from './non-admin-model-provider';
import { GUEST_MODEL_FIELD_ADMIN, GUEST_MODEL_FIELD_TRUE_GUEST } from './extension-guest-config';

export type GuestModelRole = 'admin' | 'true_guest';

export function guestModelFieldForRole(role: GuestModelRole): string {
  return role === 'admin' ? GUEST_MODEL_FIELD_ADMIN : GUEST_MODEL_FIELD_TRUE_GUEST;
}

function modelError(message: string, status = 400, code = 'GUEST_MODEL_INVALID'): any {
  const err = new Error(message) as any;
  err.status = status;
  err.code = code;
  return err;
}

/* Validate the claude-code backend requirement shared by both roles. */
function assertClaudeCodeBackend(resolved: any, modelKey: string): any {
  if (!resolved) throw modelError(`模型无效：${modelKey}`, 400, 'GUEST_MODEL_INVALID');
  if (resolved.backend !== 'tmux-claude-code') {
    throw modelError(`guest agent 当前仅支持 claude-code 后端模型 (${resolved.backend})`, 400, 'GUEST_BACKEND_UNSUPPORTED');
  }
  return resolved;
}

/*
 * Resolve and validate a configured guest model for the requester role.
 * Throws on missing/undefined/invalid values or unsupported backends; never falls back.
 */
export async function resolveGuestModelForRole(role: GuestModelRole, rawModelKey: unknown): Promise<any> {
  const field = guestModelFieldForRole(role);
  const modelKey = typeof rawModelKey === 'string' ? rawModelKey.trim() : '';
  if (!modelKey) {
    throw modelError(`该拓展项目未配置 ${field}`, 400, 'GUEST_MODEL_MISSING');
  }
  const remote = parseNutshellAIModelKey(modelKey);
  if (role === 'admin') {
    // admin 没有 NutshellAI 登录授权，必须使用本机已配置模型.
    // Admins have no NutshellAI login grant and must use a locally configured model.
    if (remote) throw modelError(`模型无效：${modelKey}（${field} 不能使用 NutshellAI 托管模型）`, 400, 'GUEST_MODEL_INVALID');
    // Use resolveSessionModel directly: resolveSessionModelForCreate has a default fallback.
    return assertClaudeCodeBackend(modelRegistry.resolveSessionModel(modelKey), modelKey);
  }
  if (nonAdminModelProvider() === 'nutshellai') {
    // 真实访客在 nutshellai 模式下只能使用托管模型，目录来自 NutshellAI.
    // True guests under nutshellai mode must use a managed model from the NutshellAI catalogue.
    if (!remote) throw modelError(`模型无效：${modelKey}（${field} 在 nutshellai 模式下必须是 nutshellai:claude-code:<id>）`, 400, 'GUEST_MODEL_INVALID');
    let resolved: any;
    try {
      resolved = await resolveNutshellAIModelSelection(modelKey);
    } catch {
      throw modelError('访客模型目录暂不可用', 503, 'GUEST_MODEL_CATALOG_UNAVAILABLE');
    }
    return assertClaudeCodeBackend(resolved, modelKey);
  }
  if (remote) throw modelError(`模型无效：${modelKey}（${field} 在当前模式下必须是本机已配置模型）`, 400, 'GUEST_MODEL_INVALID');
  return assertClaudeCodeBackend(modelRegistry.resolveSessionModel(modelKey), modelKey);
}
