/*
 * extension-guest-billing.ts — resource consume gate for guest agents.
 *
 * Gate config lives on the extension project:
 *   resource_consume_gate: { type: 'remote'|'none', get_fn, report_consume_fn, allowed_to_use }
 * `get_fn` returns the current permission/quota; `report_consume_fn` reports token usage.
 * Both are pluggable identifiers — `dummy` is the built-in no-op implementation and
 * an http(s) URL can be used for a remote gate later.
 */
import fs from 'fs';
import path from 'path';
import { ExtensionGuestRepo } from '../repositories/extension-guest';
import { getExtensionProject, getGuestConfig, guestsRootFor } from './extension-guest-config';

export interface GateDecision {
  allowed_to_use: boolean;
  reason?: string;
  remaining?: number | null;
}

const remoteCallTimeoutMs = 8000;

/* POST JSON to a remote gate function URL with a short timeout. */
async function callRemote(fn: string, body: any): Promise<any> {
  if (!/^https?:\/\//i.test(fn)) throw new Error(`unsupported remote function: ${fn}`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remoteCallTimeoutMs);
  try {
    const res = await fetch(fn, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`remote gate HTTP ${res.status}`);
    return await res.json().catch(() => ({}));
  } finally {
    clearTimeout(timer);
  }
}

/* Ask the configured gate (or dummy) whether the guest may create/run an agent. */
async function getGateDecision(config: any, ctx: { projectId: string; guestUuid: string; userId?: string | null }): Promise<GateDecision> {
  const gate = config?.resource_consume_gate || {};
  if (!gate || gate.type === 'none' || !gate.get_fn) return { allowed_to_use: true };
  if (gate.get_fn === 'dummy') {
    const { remaining } = getMockResource(config, ctx.projectId, ctx.guestUuid, 'guest_agent_tokens');
    return { allowed_to_use: remaining > 0, remaining };
  }
  try {
    const data = await callRemote(String(gate.get_fn), {
      action: 'get',
      project_id: ctx.projectId,
      guest_uuid: ctx.guestUuid,
      user_id: ctx.userId || null,
    });
    const allowed = data?.allowed_to_use === true;
    return {
      allowed_to_use: allowed,
      reason: typeof data?.reason === 'string' ? data.reason : undefined,
      remaining: Number.isFinite(Number(data?.remaining)) ? Number(data.remaining) : null,
    };
  } catch (e) {
    // 远程 gate 配置后若不可达则默认拒绝
    // Fail closed when a configured remote gate cannot answer
    return { allowed_to_use: false, reason: `gate unavailable: ${(e as Error).message}` };
  }
}

export function getMockResource(config: any, projectId: string, guestUuid: string | null, resource: 'guest_agent_tokens' | 'custom_resource_1') {
  const tokens = resource === 'guest_agent_tokens';
  const consumed = tokens && guestUuid ? ExtensionGuestRepo.tokenUsage(projectId, guestUuid) : 0;
  const limit = tokens ? config.mock_token_balance : config.mock_custom_balance;
  return { resource, mock: true, consumed, remaining: Math.max(0, limit - consumed) };
}

/* Append one usage record to guests/_billing.log (owner-only permissions). */
function appendBillingLog(extName: string, record: any): void {
  try {
    const dir = guestsRootFor(extName);
    fs.mkdirSync(dir, { recursive: true });
    const logFile = path.join(dir, '_billing.log');
    fs.appendFileSync(logFile, JSON.stringify(record) + '\n');
    try { fs.chmodSync(logFile, 0o600); } catch { /* best-effort */ }
  } catch { /* best-effort */ }
}

/* Forward a usage report to the configured report_consume_fn (or dummy log). */
async function reportConsume(config: any, extName: string, payload: {
  projectId: string;
  guestUuid: string;
  agentId: string;
  sessionId: string;
  model?: string | null;
  inputTokens: number;
  outputTokens: number;
}): Promise<void> {
  const gate = config?.resource_consume_gate || {};
  const record = {
    ts: new Date().toISOString(),
    project_id: payload.projectId,
    guest_uuid: payload.guestUuid,
    agent_id: payload.agentId,
    session_id: payload.sessionId,
    model: payload.model || null,
    input_tokens: Number(payload.inputTokens) || 0,
    output_tokens: Number(payload.outputTokens) || 0,
    total_tokens: (Number(payload.inputTokens) || 0) + (Number(payload.outputTokens) || 0),
  };
  appendBillingLog(extName, record);
  if (gate.type !== 'remote' || gate.report_consume_fn === 'dummy') return;
  try {
    if (/^https?:\/\//i.test(String(gate.report_consume_fn))) {
      await callRemote(String(gate.report_consume_fn), { action: 'report', ...record });
    }
  } catch (e) {
    console.warn('[extension-guest-billing] report failed:', (e as Error).message);
  }
}

/* Persist cumulative token usage for a guest agent and report it to the gate. */
async function recordAgentTokenUsage(input: {
  sessionId: string;
  inputTokens: number;
  outputTokens: number;
}): Promise<void> {
  const agent = ExtensionGuestRepo.findAgentBySessionId(input.sessionId);
  if (!agent) return;
  // ✨ 核心：累计 guest agent token 用量并上报 gate
  // ✨ Core: accumulate guest agent token usage and report to the gate
  ExtensionGuestRepo.addTokenUsage(agent.id, input.inputTokens, input.outputTokens);
  const project = getExtensionProject(agent.project_id);
  if (!project?.extension_name) return;
  await reportConsume(getGuestConfig(project), project.extension_name, {
    projectId: agent.project_id,
    guestUuid: agent.guest_uuid,
    agentId: agent.id,
    sessionId: agent.session_id,
    model: agent.model,
    inputTokens: input.inputTokens,
    outputTokens: input.outputTokens,
  });
}

export { getGateDecision, reportConsume, recordAgentTokenUsage };
