/*
 * extension-guest-billing.ts — resource consume gate for guest agents.
 *
 * Gate config lives on the extension project:
 *   resource_consume_gate: { type: 'remote'|'none', get_fn, report_consume_fn, allowed_to_use }
 * `get_fn` returns the current permission/quota; `report_consume_fn` reports token usage.
 * Both are pluggable identifiers: `dummy` uses local accounting and an http(s)
 * URL delegates to the configured billing provider.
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
type Resource = 'guest_agent_tokens' | 'custom_resource_1';
type ResourceContext = { projectId: string; guestUuid: string | null; userId?: string | null };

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
async function getGateDecision(config: any, ctx: ResourceContext): Promise<GateDecision> {
  const gate = config?.resource_consume_gate || {};
  if (gate.type !== 'remote') return { allowed_to_use: true };
  try {
    const data = await getResourceUsage(config, ctx, 'guest_agent_tokens');
    return {
      allowed_to_use: data.allowed_to_use,
      reason: data.reason,
      remaining: data.remaining,
    };
  } catch (e) {
    // 远程 gate 配置后若不可达则默认拒绝
    // Fail closed when a configured remote gate cannot answer
    return { allowed_to_use: false, reason: `gate unavailable: ${(e as Error).message}` };
  }
}

export async function getResourceUsage(config: any, ctx: ResourceContext, resource: Resource) {
  const tokens = resource === 'guest_agent_tokens';
  const gate = tokens ? config.resource_consume_gate : config.custom_resource_gate;
  if (gate?.type !== 'remote' || gate.get_fn === 'dummy') {
    const consumed = tokens && ctx.guestUuid ? ExtensionGuestRepo.tokenUsage(ctx.projectId, ctx.guestUuid) : 0;
    const limit = (tokens ? config.mock_token_balance : config.mock_custom_balance) ?? (tokens ? 1000000 : 1000);
    const remaining = Math.max(0, limit - consumed);
    return { mock: true, consumed, remaining, allowed_to_use: remaining > 0, reason: undefined };
  }
  const data = await callRemote(String(gate.get_fn), {
    action: 'get', resource, project_id: ctx.projectId, guest_uuid: ctx.guestUuid, user_id: ctx.userId ?? null,
  });
  const quantity = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  return {
    mock: false,
    consumed: quantity(data?.consumed),
    remaining: quantity(data?.remaining),
    allowed_to_use: data?.allowed_to_use === true,
    reason: typeof data?.reason === 'string' ? data.reason : undefined,
  };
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
    resource: 'guest_agent_tokens',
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
  reportToGate?: boolean;
}): Promise<void> {
  const agent = ExtensionGuestRepo.findAgentBySessionId(input.sessionId);
  if (!agent) return;
  // ✨ 核心：累计 guest agent token 用量并上报 gate
  // ✨ Core: accumulate guest agent token usage and report to the gate
  ExtensionGuestRepo.addTokenUsage(agent.id, input.inputTokens, input.outputTokens);
  if (input.reportToGate === false) return;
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
