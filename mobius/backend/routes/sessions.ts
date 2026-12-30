import express from 'express';
import { v4 as uuid } from 'uuid';
import path from 'path';
import fs from 'fs';
import { auth, authOrQuery, downloadAuth } from '../middleware/auth';
import { Sessions } from '../repositories/sessions';
import { Conversations } from '../repositories/conversations';
import { isAssistantSession } from '../services/assistant-session';
import { Issues } from '../repositories/issues';
import { Researches } from '../repositories/researches';
import { Messages } from '../repositories/messages';
import { SessionPendingMentions } from '../repositories/session-pending-mentions';
// @ts-ignore — bridge instance 仍是 .js
import { bridge } from '../bridge/instance';
// @ts-ignore — service 仍是 .js
import { buildSessionContext, buildSessionSelectionSnapshot, buildResearchSessionSelectionSnapshot, buildLiveSessionSelectionSnapshot, markSessionSelectionEnabled, resolveSessionContextItem } from '../services/session-context';
// @ts-ignore — service 仍是 .js
import { parsePcClientMetadata, pcClientMetadataForContinuation } from '../services/pc-client-context';
// @ts-ignore — repository 仍是 .js
import { audit } from '../repositories/audit';
// @ts-ignore — service 仍是 .js
import * as modelRegistry from '../services/model-registry';
import { configuredNutshellAIAgentConfig, nonAdminModelProvider, nutshellAIModelOption, resolveNutshellAIModelSelection, verifiedNutshellAISubject } from '../services/non-admin-model-provider';
// @ts-ignore — service 仍是 .js
import { useProxyForSession, withSessionProxyState } from '../services/session-proxy-state';
// @ts-ignore — service 仍是 .js
import * as agents from '../agents';
import { agentJsonlPathOf } from '../services/agent-jsonl-path';import { computeSessionRuntimeStatus, syncAgentStatusIfChanged } from '../utils/session-runtime-status';
import { projectHistoryEntryImages } from '../services/history-image-payload';
// @ts-ignore — repository 仍是 .js
import { Projects } from '../repositories/projects';
// @ts-ignore — repository 仍是 .js (通过 skills-fs / memories-fs 兼容层)
import { Skills } from '../repositories/skills';
// @ts-ignore — repository 仍是 .js
import { Memories } from '../repositories/memories';
// @ts-ignore — service 仍是 .js
import { syncSkillsToWorkspace } from '../services/session-skills-sync';
// @ts-ignore — service 仍是 .js (合成记忆「本任务知识」的同一解析入口)
import { readIssueKnowledgeShape, ISSUE_KNOWLEDGE_ID_PREFIX } from '../services/project-knowledge';
// @ts-ignore — service 仍是 .js
import { recordAdminAuditIfCrossUser } from '../services/admin-audit';
// @ts-ignore — service 仍是 .js
import { gitTopLevel, isGitRepoRoot, resolveSessionWorkspace } from '../services/workspace';
// @ts-ignore — service 仍是 .js
import {
  syncSession as syncHistoryStore,
  getGroups as getHistoryGroups,
  getGroupEntries as getHistoryGroupEntries,
  getPendingOpeners as getHistoryPendingOpeners,
  writeMobiusErrorEntry,
  deleteSessionData as deleteHistoryData,
  subscribeSessionEvents,
  sessionIdOfJsonlPath,
} from '../services/mobius-agent-history';
// @ts-ignore — service 仍是 .js
import { readSessionInputs } from '../services/session-inputs';
// @ts-ignore — service 仍是 .js
import {
  clearTimeConsumeWaterfallForBackend,
  timeConsumeWaterfallFromBackend,
} from '../services/time-consume-waterfall';
// @ts-ignore — service 仍是 .js
import * as sessionFeatures from '../services/session-features';
// @ts-ignore — service 仍是 .js
import { runSessionMessage } from '../services/session-message-runner';
import {
  afterAssistantHumanInputQueued,
  clearAssistantAutoCompactCount,
} from '../services/assistant-auto-compact';
// 消息推送钩子: 1v1 assistant 回复 settle 后, 若用户离线(无 SSE)则远程推送
import * as presence from '../services/user-presence';
import { pushToUser as pushToUserExt, isEnabled as isExtPushEnabled } from '../services/extension-push';
// @ts-ignore — service 仍是 .js
import { writeSessionTransferBundle } from '../services/session-transfer';
import { beginSessionModelSwitch, isSessionModelSwitchInProgress } from '../services/session-model-switch';
import { ExtensionGuestRepo } from '../repositories/extension-guest';
// @ts-ignore — service 仍是 .js
import { predictNextQuestionsForSession } from '../services/session-next-question-predictor';
// @ts-ignore — service 仍是 .js
import { appendBlackboardRecord } from '../services/research-blackboard';
// @ts-ignore — db 仍是 .js (顶层 tsconfig 已 allowJs, 但 import 路径走 require 兼容)
import { db } from '../../db';
// @ts-ignore — service 仍是 .js
import {
  canCreateSessionForIssue,
  canCreateSessionForResearch,
  canOperateSession,
  canReadIssue,
  canReadResearch,
  canReadSession,
  canReadContextItem,
} from '../services/access-control';
// flag 路径约定单一来源 (与 backend / scanner 一致): <仓库根>/.imac/flags/<sid>/{running,failed}.flag
// readJobFlagState / safeRemoveRunningFlag 均来自 utils/session-flags (已 TS 化).
import {
  readJobFlagState,
  safeRemoveRunningFlag,
  safeWriteRunningFlag,
} from '../utils/session-flags';
// @ts-ignore — service 仍是 .js
import { DEFAULT_WINDOW_HOURS, statsSince, statsSinceMinutes } from '../services/agent-prompt-events';
// @ts-ignore — service 仍是 .js
import * as modelPromptLimits from '../services/model-prompt-limits';

const router = express.Router();

// ── 类型别名 ────────────────────────────────────────────────────────────────
// Express 4 的 Request 默认不带 user, 用 cast 兜底, 与其他 route 保持一致.
type AnyUser = { id: string; role?: string; [k: string]: any };
export type AnySession = { [k: string]: any };
type AnyBackend = { [k: string]: any };

function userOf(req: express.Request): AnyUser {
  return (req as any).user as AnyUser;
}

function extensionSessionReadAuth(fallback: express.RequestHandler): express.RequestHandler {
  return (req, res, next) => {
    const grant = res.locals.extensionGuestRead;
    if (grant?.sessionId === req.params.id && grant.executorId === userOf(req)?.id) { next(); return; }
    fallback(req, res, next);
  };
}

async function resolveModelSelection(user: AnyUser, model: unknown, res: express.Response) {
  try {
    const remote = verifiedNutshellAISubject(user);
    const resolved = remote ? await resolveNutshellAIModelSelection(model) : modelRegistry.resolveSessionModelForCreate(model);
    if (!resolved) res.status(remote ? 400 : 503).json({ error: '目标模型不可用，请重新选择' });
    return resolved;
  } catch (error: any) {
    if (error?.code === 'NUTSHELLAI_LOGIN_REQUIRED') res.status(401).json({ error: error.message, code: error.code });
    else res.status(503).json({ error: '模型目录暂不可用' });
    return null;
  }
}

const PROMPT_STATS_BACKENDS = [
  { key: 'codex', backendName: 'tmux-codex' },
  { key: 'claude_code', backendName: 'tmux-claude-code' },
  { key: 'deepseek_harness', backendName: 'deepseek-harness' },
];

function pidExists(pid: unknown): boolean {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function activeWindowCountForBackend(backendName: string): number {
  let backend: AnyBackend;
  try {
    backend = agents.get(backendName);
  } catch {
    return 0;
  }
  let windows: any[] = [];
  try {
    windows = backend.listSessions();
  } catch {
    return 0;
  }
  return windows.filter((w: any) => {
    if (!w?.sessionId || w.sessionId === '_root') return false;
    if (w.paneDead) return false;
    if (!pidExists(w.pid)) return false;
    try { return !!backend.isAlive(w.sessionId); }
    catch { return false; }
  }).length;
}

function activeWindowsByPromptBackend(): Record<string, number> {
  return Object.fromEntries(
    PROMPT_STATS_BACKENDS.map((def) => [def.key, activeWindowCountForBackend(def.backendName)]),
  );
}

// 全站 codex / claude-code 最近提问聚合 — 给 NewSessionModal 用.
// 真正阻止创建的限制由 modelPromptLimits.checkCreateAllowed 统一判定.
router.get('/prompt-stats', auth, (req: express.Request, res: express.Response) => {
  const s = statsSince(DEFAULT_WINDOW_HOURS);
  const s5 = statsSinceMinutes(modelPromptLimits.WINDOW_MINUTES);
  const activeWindows = activeWindowsByPromptBackend();
  const byBackend: Record<string, any> = s.by_backend;
  const byBackend5: Record<string, any> = s5.by_backend;
  res.json({
    window_hours: s.window_hours,
    window_minutes: modelPromptLimits.WINDOW_MINUTES,
    since: s.since,
    codex: byBackend['tmux-codex'] || 0,
    claude_code: byBackend['tmux-claude-code'] || 0,
    deepseek_harness: byBackend['deepseek-harness'] || 0,
    codex_5min: byBackend5['tmux-codex'] || 0,
    claude_code_5min: byBackend5['tmux-claude-code'] || 0,
    deepseek_harness_5min: byBackend5['deepseek-harness'] || 0,
    // Backward-compatible aliases for older frontends.
    codex_2min: byBackend5['tmux-codex'] || 0,
    claude_code_2min: byBackend5['tmux-claude-code'] || 0,
    deepseek_harness_2min: byBackend5['deepseek-harness'] || 0,
    total: s.total,
    active_tmux_window_count: Object.values(activeWindows).reduce((sum, count) => sum + count, 0),
    active_windows_by_backend: activeWindows,
    model_usage_limits: modelPromptLimits.usageForUser(userOf(req).id),
  });
});

router.get('/model-options', auth, async (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  res.set('Cache-Control', 'private, no-store');
  try {
    if (verifiedNutshellAISubject(user)) {
      const models = await configuredNutshellAIAgentConfig().getModels();
      return res.json(models.map(nutshellAIModelOption));
    }
    return res.json(modelRegistry.listSessionModelOptions());
  } catch (error: any) {
    if (error?.code === 'NUTSHELLAI_LOGIN_REQUIRED') {
      return res.status(401).json({ error: error.message, code: error.code });
    }
    return res.status(503).json({ error: '模型目录暂不可用' });
  }
});

// 全局默认模型偏好 (系统级默认): 任意登录用户可读, 用于前端新建表单预填 (项目无默认时回落).
// 未设置时 model 为 null, 前端再回落到内置 'codex'.
router.get('/default-model', auth, (req: express.Request, res: express.Response) => {
  if (userOf(req).role !== 'admin' && nonAdminModelProvider() === 'nutshellai') return res.json({ model: null });
  res.json({ model: modelRegistry.globalDefaultModelKey() });
});

// 轻量 @ Session 选择器: 先给同 Issue/Research，再同项目，最后其他可读项目。
// q 同时匹配 session_id、名称、描述和父级名称；直接输入 session=<id> 时前端可用同一接口精确解析。
router.get('/mention-targets', auth, (req: express.Request, res: express.Response) => {
  const { allowsAgentMentions } = require('../services/mention-context') as typeof import('../services/mention-context');
  const user = userOf(req);
  const currentId = String(req.query.session_id || '').trim();
  const issueId = String(req.query.issue_id || '').trim();
  const researchId = String(req.query.research_id || '').trim();
  const query = String(req.query.q || '').trim().slice(0, 200);
  const normalizedSearch = query.replace(/^@?session=/i, '').trim().toLowerCase();
  let current = currentId ? Sessions.findById(currentId) as any : null;
  if (currentId) {
    if (!current || !canOperateSession(user, current)) {
      res.status(404).json({ error: '当前 Session 不存在或无权访问' });
      return;
    }
  } else if (issueId) {
    const issue = Issues.findById(issueId) as any;
    if (!issue || !canReadIssue(user, issue)) {
      res.status(404).json({ error: '当前 Issue 不存在或无权访问' });
      return;
    }
    current = { scope_type: 'issue', issue_id: issueId, project_id: issue.project_id };
  } else if (researchId) {
    const research = Researches.findById(researchId) as any;
    if (!research || !canReadResearch(user, research)) {
      res.status(404).json({ error: '当前 Research 不存在或无权访问' });
      return;
    }
    current = { scope_type: 'research', research_id: researchId, project_id: research.project_id };
  } else {
    res.status(400).json({ error: '请提供当前 Session、Issue 或 Research' });
    return;
  }
  const rows = Sessions.listMentionCandidates(normalizedSearch, normalizedSearch ? 600 : 300)
    .filter((row: any) => row.session_id !== currentId && canReadSession(user, row));
  const targets = (currentId && !allowsAgentMentions(currentId) ? [] : rows.filter((row: any) => allowsAgentMentions(row.session_id))).map((row: any) => {
    const sameIssue = current.scope_type === row.scope_type
      && current.scope_type === 'issue'
      && current.issue_id && row.issue_id === current.issue_id;
    const sameResearch = current.scope_type === row.scope_type
      && current.scope_type === 'research'
      && current.research_id && row.research_id === current.research_id;
    const sameProject = !!current.project_id && current.project_id === row.project_id;
    const group = sameIssue || sameResearch ? 'same_scope' : sameProject ? 'same_project' : 'other_project';
    return {
      session_id: row.session_id,
      name: row.name || row.session_id,
      description: row.description || '',
      model: row.model || null,
      model_label: modelRegistry.labelForSessionModel(row.model) || row.model || '',
      backend: modelRegistry.backendNameForSessionModel(row.model) || null,
      project_id: row.project_id || null,
      project_name: row.project_name || '',
      issue_id: row.issue_id || null,
      issue_title: row.issue_title || '',
      research_id: row.research_id || null,
      research_title: row.research_title || '',
      scope_type: row.scope_type,
      research_role: row.research_role || null,
      status: row.status,
      agent_status: row.agent_status,
      last_active: row.last_active,
      message_count: Number(row.message_count || 0),
      group,
      can_communicate: canOperateSession(user, row),
    };
  }).sort((a: any, b: any) => {
    if (normalizedSearch) {
      const rank = (item: any) => {
        const sid = String(item.session_id || '').toLowerCase();
        const name = String(item.name || '').toLowerCase();
        if (sid === normalizedSearch) return 0;
        if (name === normalizedSearch) return 1;
        if (sid.startsWith(normalizedSearch)) return 2;
        if (name.startsWith(normalizedSearch)) return 3;
        return 4;
      };
      const ar = rank(a);
      const br = rank(b);
      if (ar !== br) return ar - br;
    }
    const groupRank: Record<string, number> = { same_scope: 0, same_project: 1, other_project: 2 };
    const ga = groupRank[a.group] ?? 9;
    const gb = groupRank[b.group] ?? 9;
    if (ga !== gb) return ga - gb;
    const ar = a.agent_status === 'running' ? 0 : 1;
    const br = b.agent_status === 'running' ? 0 : 1;
    if (ar !== br) return ar - br;
    return new Date(b.last_active || 0).getTime() - new Date(a.last_active || 0).getTime();
  }).slice(0, 120);
  res.json({ query, current_session_id: currentId || null, targets, total: targets.length });
});

function findSessionReadable(id: string, user: AnyUser): AnySession | null {
  const session = Sessions.findById(id) as AnySession | undefined;
  return session && canReadSession(user, session) ? session : null;
}

export function findSessionOperable(id: string, user: AnyUser): AnySession | null {
  const session = Sessions.findById(id) as AnySession | undefined;
  return session && canOperateSession(user, session) ? session : null;
}

function auditSessionAccess(user: AnyUser, action: string, session: AnySession | null | undefined): void {
  if (!session) return;
  recordAdminAuditIfCrossUser(user, action, 'session', session.session_id, session.user_id);
}

export function backendForSession(session: AnySession | null | undefined): AnyBackend {
  return agents.get(modelRegistry.backendNameForSessionModel(session?.model));
}

// 出队事件检测器 (透传给 history-store 的 sync): 按 backend 取 containDequeueEvent,
// 拿不到则恒 true (立即出队, 与基类占位一致).
function containDequeueEventOf(backend: AnyBackend, sessionId?: string): (entry: any, pendingInputs?: string[]) => boolean {
  return typeof backend?.containDequeueEvent === 'function'
    ? (entry: any, pendingInputs: string[] = []) => {
      const inputs = pendingInputs.length || !sessionId
        ? pendingInputs
        : (backend.getPendingRequests?.(sessionId) || [])
            .map((item: any) => typeof item === 'string' ? item : item?.content)
            .filter((item: any): item is string => typeof item === 'string')
      return backend.containDequeueEvent(entry, inputs)
    }
    : () => true;
}

function isTurnCompleteEntry(entry: any): boolean {
  const sr = entry?.message?.stop_reason;
  if (entry?.type === 'assistant' && sr && sr !== 'tool_use') return true;
  if (entry?.type === 'event_msg' && entry?.payload?.type === 'task_complete') return true;
  return false;
}

// 从 turn-complete entry 里抽 assistant 文本作为推送摘要.
function extractAssistantTextFromEntry(entry: any): string {
  const content = entry?.message?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c: any) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c: any) => c.text)
    .join('')
    .trim();
}

// 1v1 推送钩子: 用户发消息触发 agent 后, 订阅其 thought stream; 回复 settle 时若用户已离线
// (无 SSE 在听, 消息送不到前端), 则走扩展 notify_user 远程推送. 在线则跳过(SSE 已实时送达).
// fire-and-forget, 全程 try/catch, 5 分钟兜底退订防泄漏, 绝不影响消息主流程.
function watch1v1ReplyForPush(opts: { backend: any; sessionId: string; user: any; sessionName?: string }): void {
  if (!isExtPushEnabled()) return;
  const { backend, sessionId, user, sessionName } = opts;
  if (!user?.id) return;
  if (typeof backend?.getAgentRawThoughtStream !== 'function') return;

  // 取当前 sentinel: 只订阅本次投递"之后"的新 entry, 避免回放历史 turn-complete 误推.
  let sentinel: any = null;
  try {
    const hist = backend.getHistory?.(sessionId, {});
    sentinel = hist?.sentinel ?? null;
  } catch {}

  let done = false;
  let unsub: (() => void) = () => {};
  let timer: NodeJS.Timeout | null = null;
  const finish = () => {
    if (done) return;
    done = true;
    if (timer) { clearTimeout(timer); timer = null; }
    try { unsub(); } catch {}
  };

  try {
    unsub = backend.getAgentRawThoughtStream(
      sessionId,
      (entry: any) => {
        if (done) return;
        if (!isTurnCompleteEntry(entry)) return;
        finish();
        // turn 完成 → 稍等文本落地, 再判定在线 & 推送.
        setTimeout(() => {
          try {
            if (presence.isOnline(user.id)) return; // 在线, SSE 已送达, 不重复推
            const text = extractAssistantTextFromEntry(entry);
            if (!text) return;
            void pushToUserExt({
              username: user.id,
              title: sessionName || 'Mobius',
              body: text,
              deepLink: `momo://chat/${sessionId}`,
            });
          } catch {}
        }, 1200);
      },
      { fromSentinel: sentinel },
    );
  } catch {
    return;
  }
  // 兜底: 最长挂 5 分钟自动退订, 防 worker 泄漏.
  timer = setTimeout(finish, 5 * 60 * 1000);
}

function shapeSessionForStream(s: AnySession): Record<string, any> {
  const backend = backendForSession(s);
  return {
    session_id: s.session_id,
    name: s.name,
    description: s.description,
    status: s.status,
    agent_status: s.agent_status,
    issue_id: s.issue_id,
    project_id: s.project_id,
    scope_type: s.scope_type,
    research_id: s.research_id,
    research_role: s.research_role,
    message_count: s.message_count,
    turn_count: s.turn_count,
    last_active: s.last_active,
    created_at: s.created_at,
    model: s.model,
    total_cost_usd: s.total_cost_usd,
    use_proxy: useProxyForSession(s, backend as any),
    model_label: modelRegistry.labelForSessionModel(s.model),
    agent_session_id: s.agent_session_id,
    agent_backend: modelRegistry.backendNameForSessionModel(s.model),
  };
}

function sseDataLine(payload: any): string {
  return JSON.stringify(payload).replace(/\r?\n/g, '\ndata: ');
}

async function writeSse(res: express.Response | null, event: string, payload: any): Promise<boolean> {
  if (!res || res.writableEnded || res.destroyed) return false;
  const frame = `event: ${event}\ndata: ${sseDataLine(payload)}\n\n`;
  if (res.write(frame)) return true;
  await new Promise<void>((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
  });
  return !(res.writableEnded || res.destroyed);
}

function writeSseComment(res: express.Response | null, text: string): boolean {
  if (!res || res.writableEnded || res.destroyed) return false;
  return res.write(`: ${text}\n\n`);
}


router.get('/:id/research-agent-state', auth, (req: express.Request, res: express.Response) => {
  const session = findSessionOperable(String(req.params.id), userOf(req));
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  res.json({ research_agent_disabled: session.scope_type === 'research' && !!session.research_agent_disabled });
});

// Only this explicit, authorized action can re-enable a disabled research agent.
router.post('/:id/research-agent/enable', auth, (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionOperable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  if (session.scope_type !== 'research') { res.status(400).json({ error: '仅 Research Agent 支持解禁' }); return; }
  auditSessionAccess(user, 'enable_research_agent', session);
  Sessions.setResearchAgentDisabled(id, false);
  res.json(Sessions.findById(id));
});

router.patch('/:id', auth, async (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionOperable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'write_session', session);
  const { name, status, research_agent_disabled } = (req.body || {}) as { name?: string; status?: string; research_agent_disabled?: boolean };
  if (research_agent_disabled !== undefined
    && (research_agent_disabled !== true || session.scope_type !== 'research')) {
    res.status(400).json({ error: '仅 Research Agent 支持禁用；解禁请使用专用解禁 API' });
    return;
  }
  if (status !== undefined && !['active', 'completed', 'archived'].includes(status)) {
    res.status(400).json({ error: '状态无效' });
    return;
  }
  if (name) Sessions.updateNameByUser(id, name);
  if (status !== undefined) {
    Sessions.updateStatus(id, status as any);
  }
  if (research_agent_disabled === true) {
    Sessions.setResearchAgentDisabled(id, true);
    try {
      const workspace = resolveSessionWorkspace(user, id);
      await backendForSession(session).pauseCurrentAndTerminateSession({
        sessionId: id,
        cwd: workspace.workDir,
        flagRoot: workspace.projectRoot || workspace.workDir,
      });
      Sessions.setIdle(id, session.user_id || user.id);
    } catch (e) {
      res.status(500).json({ error: `已禁用，但终止后台执行失败，请重试终止：${(e as Error).message}` });
      return;
    }
  }
  res.json(Sessions.findById(id));
});

function modelSwitchSourceBackend(session: AnySession) {
  return session.agent_backend || modelRegistry.knownBackendNameForSessionModel(session.model);
}

router.patch('/:id/model', auth, async (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionOperable(id, user);
  if (!session) { res.status(404).json({ error: '未找到或无权修改' }); return; }
  const newModel = String(req.body?.model || '').trim();
  if (!newModel) { res.status(400).json({ error: 'model 不能为空' }); return; }
  const resolved = await resolveModelSelection(user, newModel, res);
  if (!resolved) return;
  const needsContinuation = (current: AnySession): boolean => {
    const sourceBackend = modelSwitchSourceBackend(current);
    if (sourceBackend && sourceBackend === resolved.backend) return false;
    res.status(409).json({
      error: '不能原地切换 Harness，请新建继承会话', code: 'MODEL_SWITCH_REQUIRES_CONTINUATION',
      from_backend: sourceBackend, to_backend: resolved.backend, from_model: current.model,
      model: resolved.sessionModelValue, label: resolved.label || resolved.sessionModelValue,
    });
    return true;
  };
  const current = findSessionOperable(id, user);
  if (!current) { res.status(404).json({ error: '未找到或无权修改' }); return; }
  if (needsContinuation(current)) return;
  const result = { ok: true, model: resolved.sessionModelValue, label: resolved.label || resolved.sessionModelValue };
  if (current.model === result.model) { res.json(result); return; }
  const release = beginSessionModelSwitch(id);
  if (!release) { res.status(409).json({ error: '会话正在发送消息或切换模型，请稍后重试', code: 'MODEL_SWITCH_BUSY' }); return; }
  try {
    const sourceBackend = modelSwitchSourceBackend(current);
    const backend = agents.get(sourceBackend!);
    const isAlive = () => typeof backend.isAliveNow === 'function' ? backend.isAliveNow(id) : backend.isAlive(id);
    if (backend.isWorking(id)) {
      res.status(409).json({ error: '会话正在执行，请等当前任务结束后再换模型', code: 'MODEL_SWITCH_BUSY' }); return;
    }
    if (isAlive()) {
      const workspace = resolveSessionWorkspace(user, id);
      if (workspace.error) throw new Error(workspace.error);
      await backend.pauseCurrentAndTerminateSession({ sessionId: id, cwd: workspace.workDir, flagRoot: workspace.projectRoot || workspace.workDir });
      if (isAlive()) throw new Error('old backend is still alive');
    }
    Sessions.updateModel(id, result.model, resolved.backend);
    auditSessionAccess(user, 'change_session_model', Sessions.findById(id) as any);
    res.json(result);
  } catch (e) {
    console.warn(`[sessions/change-model] sid=${id}: ${(e as Error).message}`);
    res.status(500).json({ error: '无法完成原地切换，请稍后重试' });
  } finally {
    release();
  }
});

router.post('/:id/model/continue', auth, async (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const { model, request_id: requestId, from_model: fromModel, from_backend: fromBackend, to_backend: toBackend } = req.body || {};
  if (typeof model !== 'string' || !model.trim() || typeof requestId !== 'string' || !/^[\w-]{8,128}$/.test(requestId)) {
    res.status(400).json({ error: '需要目标模型和有效的 request_id' }); return;
  }
  if (!findSessionOperable(id, user)) { res.status(404).json({ error: '未找到或无权操作旧会话' }); return; }
  const replyExisting = (): boolean => {
    const existing = db.prepare(`SELECT target_model, target_session_id FROM session_model_continuations
      WHERE source_session_id = ? AND user_id = ? AND request_id = ?`).get(id, user.id, requestId) as any;
    if (!existing) return false;
    const target = findSessionOperable(existing.target_session_id, user);
    if (existing.target_model !== model || !target) {
      res.status(409).json({ error: '该请求已使用，请重新选择模型' });
    } else {
      const marker = db.prepare(`SELECT content FROM messages_v2 WHERE task_id = ? AND role = 'system' AND turn_summary = 'session_transfer' ORDER BY id DESC LIMIT 1`).get(target.session_id) as { content: string } | undefined;
      res.json({ ...withSessionProxyState(target as any), continue_from_session_id: id, history_incomplete: marker ? JSON.parse(marker.content).history_incomplete === true : false });
    }
    return true;
  };
  if (replyExisting()) return;
  const resolved = await resolveModelSelection(user, model, res);
  if (!resolved) return;
  if (replyExisting()) return;
  const source = findSessionOperable(id, user);
  if (!source) { res.status(404).json({ error: '未找到或无权操作旧会话' }); return; }
  if (isSessionModelSwitchInProgress(id)) { res.status(409).json({ error: '旧会话正在切换模型，请稍后重试', code: 'MODEL_SWITCH_BUSY' }); return; }
  const sourceBackend = modelSwitchSourceBackend(source);
  if (source.model !== fromModel || sourceBackend !== fromBackend || resolved.backend !== toBackend || resolved.sessionModelValue !== model || sourceBackend === resolved.backend) {
    res.status(409).json({ error: '会话或模型目录已变化，请重新选择模型', code: 'MODEL_SWITCH_STATE_CHANGED' }); return;
  }
  const research = source.scope_type === 'research' && source.research_id ? Researches.findByIdWithProject(source.research_id) : null;
  const issue = source.scope_type === 'issue' && source.issue_id ? Issues.findById(source.issue_id) : null;
  const parent = research || issue;
  if (!parent || parent.project_id !== source.project_id || !(research ? canCreateSessionForResearch(user, research) : canCreateSessionForIssue(user, issue)) || ExtensionGuestRepo.findAgentBySessionId(id)) {
    res.status(403).json({ error: '无权在此作用域创建继承会话' }); return;
  }
  const limit = modelPromptLimits.checkCreateAllowed(user.id, resolved.key);
  if (!limit.allowed) { res.status(limit.status as number).json({ error: limit.error, code: limit.code, usage: limit.usage }); return; }
  const workspace = resolveSessionWorkspace(user, id);
  const bindPath = String((Projects.findById(source.project_id) as any)?.bind_path || '').trim();
  if (!bindPath || workspace.error || !workspace.projectRoot || path.resolve(workspace.projectRoot) !== path.resolve(bindPath)) {
    res.status(400).json({ error: '当前工作区无法读取项目转接文件，不能继续切换模型' }); return;
  }
  const targetId = uuid().slice(0, 8);
  let transfer: ReturnType<typeof writeSessionTransferBundle> | undefined;
  try {
    const jsonlPath = sourceBackend ? agentJsonlPathOf(agents.get(sourceBackend), id) : null;
    transfer = writeSessionTransferBundle({ bindPath, sourceSession: source, targetSessionId: targetId, jsonlPath });
    const payload = {
      type: 'session_transfer', format_version: 2, delivery_mode: 'file_references', from_session_id: id,
      path: transfer.paths.full, paths: transfer.paths, history_incomplete: transfer.historyIncomplete,
      section_count: transfer.sectionCount, entry_count: transfer.entryCount, user_message_count: transfer.userMessageCount,
    };
    const pcMetadata = pcClientMetadataForContinuation(source.pc_client_metadata);
    const readIds = (raw: unknown): string[] => {
      try { const list = JSON.parse(String(raw || '[]')); return Array.isArray(list) ? list.filter(value => typeof value === 'string') : []; }
      catch { return []; }
    };
    const skills = readIds(source.session_excluded_skills);
    const memories = readIds(source.session_excluded_memories);
    const selectionSnapshot = (research ? buildResearchSessionSelectionSnapshot : buildSessionSelectionSnapshot)(
      user, parent.id, skills, memories, { pc_client_metadata: pcMetadata },
    );
    db.transaction(() => {
      Sessions.insert({
        session_id: targetId, project_id: source.project_id, issue_id: issue?.id ?? null,
        scope_type: source.scope_type, research_id: research?.id ?? null, research_role: research ? 'research_assistant' : null,
        user_id: user.id, session_key: `web:${user.id}:${targetId}`, name: source.name, description: source.description,
        model, language: source.language, pc_client_metadata: pcMetadata as any,
        excluded_skill_ids: skills, excluded_memory_ids: memories, selection_snapshot: selectionSnapshot,
      });
      Sessions.updateModel(targetId, model, resolved.backend);
      Messages.insertSystem(targetId, JSON.stringify(payload), null as any, 'session_transfer');
      db.prepare(`INSERT INTO session_model_continuations (source_session_id, user_id, request_id, target_model, target_session_id)
        VALUES (?, ?, ?, ?, ?)`).run(id, user.id, requestId, model, targetId);
      if (issue) Issues.touchActiveAndIncrement(issue.id);
    })();
  } catch (e) {
    if (transfer) {
      for (const filename of Object.values(transfer.paths) as string[]) try { fs.unlinkSync(filename); } catch {}
      try { fs.rmdirSync(path.dirname(transfer.paths.full)); } catch {}
    }
    if (replyExisting()) return;
    console.warn(`[sessions/model/continue] sid=${id}: ${(e as Error).message}`);
    res.status(409).json({ error: '无法创建转接会话，请确认旧会话已有可读取的历史后重试' }); return;
  }
  try { audit(user.id, 'session.continue_with_model', 'session', targetId, JSON.stringify({ from_session_id: id, from_backend: sourceBackend, to_backend: toBackend })); }
  catch (e) { console.warn(`[sessions/model/continue] audit failed: ${(e as Error).message}`); }
  replyExisting();
});

// 切换会话的运行设备 (aimux 协作设备).
//   aimux_id 非空 = 绑到那台设备上跑; aimux_id 为空 = 解绑, 回到中枢跑.
//
// 绑定时必须同时置 add_remote_aimux_mcp: aimuxRemoteNameFromMeta 靠它决定要不要给
// agent 注入 remote_* 工具. 只写 aimux_id 的话, 会话显示"跑在设备上"但 agent 手里
// 没有工具, 绑定等于空转. work_mode 沿用网页端新建会话时的口径 (显式选了设备 → 双侧).
// 解绑时反过来: 收回旗标, 工作模式回中枢, 于是 remote-file-sources 也不再把它
// 当远程文件源, 右侧文件树跟着回到中枢.
//
// 首次切换时把"切换前"的设备惰性记为 initial_aimux_id, 之后保持不变 (可撤回的锚点).
// 权限同 PATCH /:id (findSessionOperable = owner/admin/project-owner); 前端只从 /aimux_bridge/api/remotes
// 的 live 列表里挑可选项, 故这里不再重复查 bridge.
router.patch('/:id/aimux-device', auth, (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionOperable(id, user);
  if (!session) { res.status(404).json({ error: '未找到或无权修改' }); return; }
  const newAimuxId = String(req.body?.aimux_id || '').trim();
  const meta = parsePcClientMetadata(session.pc_client_metadata) ?? {};
  const previousAimuxId = typeof meta.aimux_id === 'string' ? meta.aimux_id.trim() : '';
  // 已有 initial 锚点则保持不变; 否则用"切换前"的设备做锚点 (第一次切换).
  const initialAimuxId = (typeof meta.initial_aimux_id === 'string' && meta.initial_aimux_id.trim())
    ? meta.initial_aimux_id.trim()
    : previousAimuxId;
  let updated: Record<string, unknown>;
  if (newAimuxId) {
    updated = { ...meta, aimux_id: newAimuxId, initial_aimux_id: initialAimuxId, add_remote_aimux_mcp: true };
    // GUI 能力跟着设备走: 只有用 --enable-gui 连上来的客户端才会注册成 gui- 前缀.
    // 换设备是绑定关系唯一的变化点, 所以授权标记必须在这里重算, 否则会话一旦
    // 以"未授权"创建, 之后切到任何图形设备都拿不到 remote_gui_*.
    // Capability follows the device: only a client connected with --enable-gui
    // registers under the gui- prefix, and switching the device is the only
    // point where the binding changes — recompute the flag here or a session
    // created without it can never gain the remote_gui_* tools.
    if (newAimuxId.startsWith('gui-')) updated.gui_authorized = true;
    else delete updated.gui_authorized;
    // 网页端新建会话时显式选设备走的是双侧 (work_mode), 这里保持同一口径.
    if (updated.work_mode !== 'pc' && updated.work_mode !== 'dual') updated.work_mode = 'dual';
  } else {
    updated = { ...meta, aimux_id: '', initial_aimux_id: initialAimuxId, add_remote_aimux_mcp: false, work_mode: 'hub' };
    // 回到中枢后没有远端图形界面可驱动.
    // No remote desktop to drive once the session returns to the hub.
    delete updated.gui_authorized;
  }
  Sessions.updatePcClientMetadata(id, updated);
  auditSessionAccess(user, 'switch_session_aimux_device', session);
  res.json({ ok: true, pc_client_metadata: updated, previous_aimux_id: previousAimuxId, initial_aimux_id: initialAimuxId });
});

interface BackgroundCloseResult {
  wasAlive: boolean;
  wasWorking: boolean;
  terminated: boolean;
  message: string | null;
}

async function closeBackgroundForDelete(
  session: AnySession,
  sid: string,
  label: string,
): Promise<BackgroundCloseResult> {
  const backend = backendForSession(session);
  const wasAlive = backend.isAlive(sid);
  const wasWorking = wasAlive && backend.isWorking(sid);

  // 删除前先关掉后台 agent (tmux window + TUI). closeSessionAsync 内部归一
  // session_key -> 裸 sessionId, 故传 session_key 或 sid 都能命中.
  let terminated = false;
  try {
    const r = await bridge.closeSessionAsync(session.session_key || sid, session.model);
    terminated = !!r?.killed;
  } catch (e) {
    console.warn(`[sessions] ${label}时关闭后台 agent 失败 (${sid}): ${(e as Error).message}`);
  }

  const message = wasAlive
    ? (wasWorking
      ? `会话已永久删除; 检测到后台 agent 仍在执行任务, 已强制终止该进程 (window=${sid})。`
      : `会话已永久删除; 已清理其后台 agent 进程 (window=${sid})。`)
    : null;

  return { wasAlive, wasWorking, terminated, message };
}

export async function terminateBackgroundSession(session: AnySession, sid: string): Promise<BackgroundCloseResult> {
  const backend = backendForSession(session);
  let wasAlive = false;
  let wasWorking = false;
  try {
    wasAlive = backend.isAlive(sid);
    wasWorking = wasAlive && backend.isWorking(sid);
  } catch {}

  let terminated = false;
  try {
    const r = await bridge.closeSessionAsync(session.session_key || sid, session.model);
    terminated = !!r?.killed;
  } catch (e) {
    console.warn(`[sessions] 终止后台 agent 失败 (${sid}): ${(e as Error).message}`);
  }

  const message = wasAlive
    ? (wasWorking
      ? `已终止旧 Session 的后台执行 (window=${sid})。`
      : `已关闭旧 Session 的后台 agent (window=${sid})。`)
    : '旧 Session 没有正在运行的后台 agent。';

  return { wasAlive, wasWorking, terminated, message };
}

// "修改模型并继续"的探测版: 只报告旧 agent 状态, 永不终止它.
// 需求是触发该功能时原 agent 继续跑; 仅当其本来就不在时做 flag/idle 清理.
export function inspectBackgroundSession(session: AnySession, sid: string): BackgroundCloseResult {
  const backend = backendForSession(session);
  let wasAlive = false;
  let wasWorking = false;
  try {
    wasAlive = backend.isAlive(sid);
    wasWorking = wasAlive && backend.isWorking(sid);
  } catch {}

  const message = wasAlive
    ? (wasWorking
      ? `检测到旧 Session 的后台 agent 仍在执行任务, 已保留其继续运行 (window=${sid})。`
      : `旧 Session 的后台 agent 仍在线, 已保留其继续运行 (window=${sid})。`)
    : '旧 Session 没有正在运行的后台 agent。';

  return { wasAlive, wasWorking, terminated: false, message };
}

function shouldNotifyResearchPeers(req: express.Request): boolean {
  return req.body?.notify_others === true || req.body?.notifyOthers === true;
}

function researchSessionLeftContent(session: AnySession): string {
  const role = session.research_role === 'chief_researcher' ? 'chief_researcher' : 'research_assistant';
  return `Research Agent「${session.name || session.session_id}」已离开团队。session_id=${session.session_id}, role=${role}`;
}

function appendResearchSessionLeftNotice(session: AnySession, userId: string): any {
  if (session.scope_type !== 'research' || !session.research_id) return null;
  const role = session.research_role === 'chief_researcher' ? 'chief_researcher' : 'research_assistant';
  return appendBlackboardRecord({
    researchId: session.research_id,
    author: 'HR',
    content: researchSessionLeftContent(session),
    metadata: {
      event: 'session_left',
      session_id: session.session_id,
      role,
      name: session.name || '',
      deleted_by: userId || null,
    },
  });
}

// 删除 Session = 直接永久删除, 不再进入项目回收站.
router.delete('/:id', auth, async (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionOperable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'delete_session', session);

  const sid = id;
  let noticeResult: any = null;
  if (session.scope_type === 'research' && shouldNotifyResearchPeers(req)) {
    noticeResult = appendResearchSessionLeftNotice(session, user.id);
    if (noticeResult?.error) { res.status(500).json({ error: noticeResult.error }); return; }
  }

  const closed = await closeBackgroundForDelete(session, sid, '删除');
  audit(user.id, 'session.delete', 'session', sid,
    JSON.stringify({
      scope_type: session.scope_type || 'issue',
      research_id: session.research_id || null,
      notify_others: !!noticeResult,
      was_alive: closed.wasAlive,
      was_working: closed.wasWorking,
      terminated: closed.terminated,
    }));

  Sessions.permanentDelete(sid);
  try { deleteHistoryData(sid); } catch {}
  // 仅分身(web: 前缀)清理群成员; 主小莫(assistant-question: 前缀)不清理——交给方案A(@ 时回退到当前主小莫)。
  if (!isAssistantSession(session)) {
    try { Conversations.removeAgentMembers(sid); } catch {}
  }
  const noticeMessage = noticeResult ? '已由 HR 在 Blackboard 写入该 Research Agent 已离开团队。' : null;
  res.json({
    ok: true,
    notified_others: !!noticeResult,
    blackboard_record_id: noticeResult?.record?.id || null,
    background_was_alive: closed.wasAlive,
    background_was_working: closed.wasWorking,
    background_terminated: closed.terminated,
    message: [noticeMessage, closed.message].filter(Boolean).join('\n') || null,
  });
});

// 兼容旧调用: /permanent 仍然执行同一套硬删除逻辑.
router.delete('/:id/permanent', auth, async (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionOperable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'delete_session_permanent', session);
  let noticeResult: any = null;
  if (session.scope_type === 'research' && shouldNotifyResearchPeers(req)) {
    noticeResult = appendResearchSessionLeftNotice(session, user.id);
    if (noticeResult?.error) { res.status(500).json({ error: noticeResult.error }); return; }
  }
  const closed = await closeBackgroundForDelete(session, id, '永久删除');
  audit(user.id, 'session.permanent_delete', 'session', id,
    JSON.stringify({
      scope_type: session.scope_type || 'issue',
      research_id: session.research_id || null,
      notify_others: !!noticeResult,
      terminated: closed.terminated,
    }));
  Sessions.permanentDelete(id);
  try { deleteHistoryData(id); } catch {}
  if (!isAssistantSession(session)) {
    try { Conversations.removeAgentMembers(id); } catch {}
  }
  const noticeMessage = noticeResult ? '已由 HR 在 Blackboard 写入该 Research Agent 已离开团队。' : null;
  res.json({
    ok: true,
    notified_others: !!noticeResult,
    blackboard_record_id: noticeResult?.record?.id || null,
    background_was_alive: closed.wasAlive,
    background_was_working: closed.wasWorking,
    background_terminated: closed.terminated,
    message: [noticeMessage, closed.message].filter(Boolean).join('\n') || null,
  });
});

router.post('/:id/terminate', auth, async (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionOperable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'terminate_session', session);

  const sid = id;
  const closed = await terminateBackgroundSession(session, sid);
  try { Sessions.setIdle(sid, session.user_id || user.id); } catch {}
  try {
    Messages.insertSystem(
      sid,
      closed.message as any,
      null as any,
      '终止执行',
    );
  } catch {}
  audit(user.id, 'session.terminate', 'session', sid,
    JSON.stringify({
      was_alive: closed.wasAlive,
      was_working: closed.wasWorking,
      terminated: closed.terminated,
    }));

  res.json({
    ok: true,
    background_was_alive: closed.wasAlive,
    background_was_working: closed.wasWorking,
    background_terminated: closed.terminated,
    message: closed.message,
  });
});

router.post('/:id/stop', auth, async (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionOperable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'stop_session', session);

  const sessionId = id;
  const backend = backendForSession(session);
  let workDir: string | undefined;
  let flagRoot: string | undefined;
  try {
    const workspace = resolveSessionWorkspace(user, sessionId);
    if (!workspace.error) {
      workDir = workspace.workDir;
      flagRoot = workspace.projectRoot || workspace.workDir;
    }
  } catch {}

  let ok = true;
  try {
    await backend.pauseCurrentAndTerminateSession({
      sessionId,
      cwd: workDir || undefined,
      flagRoot: flagRoot || workDir || undefined,
    });
  } catch (e) {
    ok = false;
    console.warn('[sessions/stop] stop failed:', (e as Error).message);
  }

  try { Sessions.setIdle(sessionId, session.user_id || user.id); } catch {}
  try {
    Messages.insertSystem(
      sessionId,
      ok ? '已终止后台智能体当前执行。' : '终止执行失败。',
      null as any,
      '终止执行',
    );
  } catch {}

  const latest = Sessions.findById(sessionId);
  res.json({
    ok, task_id: sessionId,
    research_agent_disabled: latest?.scope_type === 'research' ? !!latest.research_agent_disabled : null,
  });
});

// 打断当前 turn 并让 agent 出队下一条排队指令 (排队卡片闪电按钮). 不追加新 prompt.
router.post('/:id/pause-to-dequeue', auth, async (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionOperable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'pause_to_dequeue', session);

  const backend = backendForSession(session);
  try {
    await backend.pauseCurrentToDequeueQuery(id);
  } catch (e) {
    console.warn('[sessions/pause-to-dequeue] failed:', (e as Error).message);
    res.status(500).json({ error: '打断出队失败' });
    return;
  }
  res.json({ ok: true, task_id: id });
});

router.get('/:id/events', extensionSessionReadAuth(authOrQuery), async (req: express.Request, res: express.Response) => {
  const sessionId = String(req.params.id);
  const user = userOf(req);
  const session = findSessionReadable(sessionId, user);
  if (!session) { res.status(404).json({ error: `session ${sessionId} 不存在或不属于你` }); return; }
  auditSessionAccess(user, 'read_session_events', session);

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // 告诉 nginx 不要缓冲本响应, 否则 SSE 实时性会被毁

  // 注意: SSE (text/event-stream) 绝不能套 Content-Encoding: gzip. 浏览器对 EventSource 的
  // gzip 解压是按块缓冲的——即便后端每帧 Z_SYNC_FLUSH, 浏览器仍会攒到连接关闭才把解压后的事件
  // 交给 onmessage, 导致实时 jsonl_entry 永远到不了前端 (只有手动刷新网页, 重开连接拿到初始
  // jsonl_history 才看得到更新). 这是浏览器层的行为, 后端 flush 无解. REST JSON 的 gzip
  // (见 middleware/api-gzip.ts, 已显式跳过 text/event-stream) 不受影响, 继续保留.
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  if (req.socket) req.socket.setTimeout(0);

  let closed = false;
  let unsub: (() => void) | null = null;
  // 在线追踪: 该 SSE 连着期间用户算"在线", assistant 回复不走远程推送.
  const releasePresence = presence.track(user.id);
  const keepalive = setInterval(() => writeSseComment(res, 'keepalive'), 25000);
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(keepalive);
    if (unsub) { try { unsub(); } catch {} }
    unsub = null;
    try { releasePresence(); } catch {}
  };
  const endStream = () => {
    cleanup();
    if (!res.writableEnded && !res.destroyed) {
      try { res.end(); } catch {}
    }
  };

  res.on('close', cleanup);

  try {
    const backend = backendForSession(session);
    const workspace = resolveSessionWorkspace(user, sessionId);

    if (!writeSseComment(res, 'connected')) { endStream(); return; }

    const subscribed = await writeSse(res, 'subscribed', {
      event: 'subscribed',
      session: shapeSessionForStream(session),
    });
    if (!subscribed || closed) { endStream(); return; }

    const history = Messages.listForTask(sessionId, 200);
    const historySent = await writeSse(res, 'history', {
      event: 'history',
      messages: history,
      total: history.length,
    });
    if (!historySent || closed) { endStream(); return; }

    if (workspace.error) {
      await writeSse(res, 'server_error', {
        event: 'error',
        message: workspace.error,
        category: 'workspace',
      });
      endStream();
      return;
    }

    // ── 历史存储 (agent-history-store): 订阅即补齐, 事件 = 落库结果的投影 ──
    // 协议 ③: 前端另行 GET ① 拿组元数据、按需 GET ② 拿组条目; SSE 只推增量事件
    // (group_created / entries). agent 原生 raw 流仅当低延迟触发器: 一条新行 →
    // 触发一次 store 增量 sync (首条立即, 后续 300ms 合批), sync 提交后由 store 广播.
    //
    // 新会话陷阱: jsonl 路径要等首条消息 dispatch 绑定 runtime 后才查得到 (codex 的
    // rollout 绑定就在 dispatch 里; claude-code 是竞态), 而 SSE 打开常更早. 若只在
    // 连接时解析一次, 开局的 null 会把整段订阅块跳过, 这条连接就永远收不到事件.
    // 对策: 订阅无条件挂; 路径每次要用时现问, 晚绑定也能自然追上.
    // resolvePrimary = 现问一次"这个会话的 jsonl 在哪". 适配器内部三级查表:
    // 内存 runtime Map → 运行时登记 (hub-runtime) → 历史存档 (hub-archive);
    // 新会话三者皆空 → null; typeof 防御个别后端未实现该方法.
    const resolvePrimary = () => agentJsonlPathOf(backend, sessionId);
    {
      // 开门补齐: 连接建立时把库读到文件末尾; 新会话路径未绑定 → 跳过不报错, 后续 runSync 追上.
      const initialPath = resolvePrimary();
      let storeSyncError = '';
      if (initialPath) {
        try {
          const synced = syncHistoryStore(sessionId, initialPath, containDequeueEventOf(backend, sessionId));
          // 结构化失败 (书签错乱等): 取返回里的 error 文案.
          if (!synced.ok) storeSyncError = synced.error || 'history store sync failed';
        } catch (e) {
          // 抛异常 (非结构化失败): 同样按失败处理.
          storeSyncError = (e as Error).message || String(e);
        }
      }
      // 开门补齐失败 → 告知前端并收线不订阅; error 标记粘性, 重连也一样.
      if (storeSyncError) {
        const sent = await writeSse(res, 'server_error', {
          event: 'error',
          message: storeSyncError,
          category: 'history_store',
        });
        // 帧没写出去 = 连接已断 → 收线终止.
        if (!sent || closed) { endStream(); return; }
      } else {
        // 事件源 1 — store 广播: 开组/新条目落库即发, 原样转发.
        const unsubStore = subscribeSessionEvents(sessionId, (ev) => {
          const payload = { ...ev.payload };
          if (ev.type === 'entries' && Array.isArray(payload.entries)) {
            payload.entries = payload.entries.map((entry: any) => projectHistoryEntryImages(sessionId, entry));
          } else if (ev.type === 'pending_opener' && payload.entry) {
            payload.entry = projectHistoryEntryImages(sessionId, payload.entry);
          }
          writeSse(res, ev.type, { event: ev.type, session_id: sessionId, ...payload })
            .catch(() => cleanup());
        });
        let syncTimer: ReturnType<typeof setTimeout> | null = null;
        let lastSyncAt = 0;
        const runSync = () => {
          lastSyncAt = Date.now();
          // 每次现问路径: 未绑定 → 安静跳过等下一趟; 绑定后开始真正同步.
          const primaryPath = resolvePrimary();
          if (!primaryPath) return;
          // 异常吞掉: 结构化 error 机制兜底.
          try { syncHistoryStore(sessionId, primaryPath, containDequeueEventOf(backend, sessionId)); } catch {}
        };
        // 300ms 合批: agent 高频写文件时, 一条 raw 行最多引起一次 sync.
        const scheduleSync = () => {
          const since = Date.now() - lastSyncAt;
          // 距上次 sync 已 ≥300ms → 立即跑.
          if (since >= 300) { runSync(); return; }
          // 否则定时到 300ms 点跑; 已挂定时器不重复挂 (后续行蹭这班车).
          if (!syncTimer) {
            syncTimer = setTimeout(() => { syncTimer = null; runSync(); }, 300 - since);
          }
        };
        // 事件源 2 — agent 原生 raw 流: 只当低延迟触发器, 不转发内容本身.
        const unsubRaw = backend.getAgentRawThoughtStream(
          sessionId,
          (entry: any) => {
            scheduleSync();
            // 本轮结束标记: 补发 typing=false 撤"工作中"提示, 并给会话留痕.
            if (isTurnCompleteEntry(entry)) {
              writeSse(res, 'typing', { event: 'typing', active: false }).catch(() => cleanup());
              try {
                // agent_status 现由 agent-status-syncer 统一管; turn 完成只刷新 last_agent_event 留痕.
                db.prepare('UPDATE sessions_v2 SET last_agent_event=strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') WHERE session_id=?')
                  .run(sessionId);
              } catch {}
            }
          },
        );
        // 连接收线: 摘两个订阅 + 清未触发的定时器.
        unsub = () => {
          try { unsubStore(); } catch {}
          if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
          try { unsubRaw(); } catch {}
        };
      }
    }
  } catch (e) {
    console.warn(`[sessions/events] stream failed (${sessionId}): ${(e as Error).message}`);
    try { await writeSse(res, 'server_error', { event: 'error', message: (e as Error).message || String(e) }); } catch {}
    endStream();
  }
});

// ── 历史存储协议 ① ② (agent-history-store.db) ────────────────────────────
// ① 全部轮元数据一次给全; If-None-Match == session_version 时 304 零载荷.
router.get('/:id/groups', extensionSessionReadAuth(auth), (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionReadable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'read_session_groups', session);

  const backend = backendForSession(session);
  const primaryPath = agentJsonlPathOf(backend, id);
  try {
    const synced = syncHistoryStore(id, primaryPath, containDequeueEventOf(backend, id));
    if (!synced.ok) {
      res.status(502).json({ error: synced.error || 'history store sync failed' });
      return;
    }
    const withEssential = req.query.with_essential === '1' || req.query.with_essential === 'true';
    const { session_version, groups } = getHistoryGroups(id, withEssential);
    const etag = String(session_version);
    const inm = String(req.headers['if-none-match'] || '').replace(/^W\//, '').replace(/^"|"$/g, '');
    if (inm && inm === etag) {
      res.set('ETag', etag);
      res.status(304).end();
      return;
    }
    res.set('ETag', etag);
    // 首轮被抽进系统提示词的上下文 (无则 null): 前端初始卡片借此补齐拆分前的内容,
    // 搭 ① 协商的既有请求下发, 不另开接口。
    // First-message context hoisted into the system prompt (null when none);
    // rides the existing negotiation response so the initial card stays whole.
    const appendPromptRow = Messages.findAppendSystemPrompt(id);
    res.json({
      session_id: id,
      session_version,
      jsonl_path: primaryPath || null,
      groups,
      pending: getHistoryPendingOpeners(id),
      append_system_prompt: appendPromptRow ? appendPromptRow.content : null,
    });
  } catch (e) {
    console.warn(`[sessions/groups] failed (${id}): ${(e as Error).message}`);
    res.status(500).json({ error: (e as Error).message || String(e) });
  }
});

// ② 某轮全部条目: 全量、无分页、不可变. :gid = 组序号 (0 = pre 组).
router.get('/:id/groups/:gid/entries', extensionSessionReadAuth(auth), (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionReadable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'read_session_group_entries', session);

  const gid = Number(req.params.gid);
  if (!Number.isInteger(gid) || gid < 0) {
    res.status(400).json({ error: '无效的组序号' });
    return;
  }
  const backend = backendForSession(session);
  const primaryPath = agentJsonlPathOf(backend, id);
  try {
    const synced = syncHistoryStore(id, primaryPath, containDequeueEventOf(backend, id));
    if (!synced.ok) {
      res.status(502).json({ error: synced.error || 'history store sync failed' });
      return;
    }
    const result = getHistoryGroupEntries(id, gid);
    if (!result) { res.status(404).json({ error: `组 ${gid} 不存在` }); return; }
    res.json({ session_id: id, ...result });
  } catch (e) {
    console.warn(`[sessions/group-entries] failed (${id}/${gid}): ${(e as Error).message}`);
    res.status(500).json({ error: (e as Error).message || String(e) });
  }
});

// ── <persisted-output> 落盘 tool result 的图片取回 ────────────────────────
// CC 把超大 tool result 落盘成 <jsonl目录>/tool-results/<call_id>.json, jsonl 里只剩
// 2KB 预览存根. MCP 图像工具 (如 analyze_image) 的返回整张是大图时, 前端图像卡片来此
// 按需取图: ?meta=1 只回图片元信息 (张数/mime/体积), 默认回第 index 张的字节流
// (<img> 直连, token 走 query 与 /api/download 同款).
// 权限三重校验: 文件名必须 = <call_id>.json、父目录必须叫 tool-results、其上级
// <session>/<session>.jsonl 必须已登记为某会话主 jsonl 且该会话当前用户可读.

// 从落盘 JSON 里抽出全部图片. 形态与前端 claudeToolResultImageOutput 对齐:
// [{type:'text', text:'{"detail":…,"image_url":"data:image/…;base64,…"}'}] (字符串化信封)
// 或原生 [{type:'image', source:{type:'base64', media_type, data}}].
function persistedToolResultImages(parsed: any): Array<{ mime: string; b64: string }> {
  const out: Array<{ mime: string; b64: string }> = [];
  const blocks = Array.isArray(parsed) ? parsed : [parsed];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const source = block?.source;
    if (block?.type === 'image' && source?.type === 'base64' && typeof source?.data === 'string' && source.data) {
      out.push({
        mime: typeof source?.media_type === 'string' && source.media_type ? source.media_type : 'image/png',
        b64: source.data,
      });
      continue;
    }
    if (typeof block?.text !== 'string') continue;
    let inner: any;
    try { inner = JSON.parse(block.text); } catch { continue; }
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) continue;
    const ref = inner.image_url;
    const url = typeof ref === 'string' ? ref : typeof ref?.url === 'string' ? ref.url : '';
    const m = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)\s*$/.exec(url);
    if (m) out.push({ mime: m[1], b64: m[2] });
  }
  return out;
}

const TOOL_RESULT_CALL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TOOL_RESULT_MEDIA_LIMIT_BYTES = 32 * 1024 * 1024;

router.get('/tool-result-media', downloadAuth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const callId = String(req.query.call_id || '');
  if (!TOOL_RESULT_CALL_ID_RE.test(callId)) { res.status(400).json({ error: '无效 call_id' }); return; }
  const absPath = path.resolve(String(req.query.path || ''));
  // ✨ 三重校验: 文件名=call_id.json → 父目录=tool-results → jsonl 归属可读会话
  // Triple check: filename = call_id.json, parent dir named tool-results, jsonl maps to a readable session
  if (path.basename(absPath) !== `${callId}.json` || path.basename(path.dirname(absPath)) !== 'tool-results') {
    res.status(400).json({ error: '路径与 call_id 不匹配' });
    return;
  }
  // jsonl 是 session 目录的兄弟文件: <projects>/<cc-session-id>/<cc-session-id>.jsonl
  const sessionDir = path.dirname(path.dirname(absPath));
  const sid = sessionIdOfJsonlPath(path.join(path.dirname(sessionDir), `${path.basename(sessionDir)}.jsonl`));
  if (!sid) { res.status(404).json({ error: '落盘文件未归属任何会话' }); return; }
  const session = findSessionReadable(sid, user);
  if (!session) { res.status(403).json({ error: '无权访问该会话' }); return; }

  let stat: fs.Stats;
  try { stat = fs.statSync(absPath); } catch { res.status(404).json({ error: '文件不存在' }); return; }
  if (stat.size > TOOL_RESULT_MEDIA_LIMIT_BYTES) { res.status(413).json({ error: '文件过大' }); return; }
  let parsed: any;
  try { parsed = JSON.parse(fs.readFileSync(absPath, 'utf8')); } catch { res.status(422).json({ error: '文件不是有效 JSON' }); return; }
  const images = persistedToolResultImages(parsed);
  if (images.length === 0) { res.status(404).json({ error: '文件里没有图片' }); return; }
  if (req.query.meta !== undefined) {
    res.json({ count: images.length, images: images.map(im => ({ mime: im.mime, bytes: Math.floor(im.b64.length * 0.75) })) });
    return;
  }
  const index = Number(req.query.index ?? 0) || 0;
  const image = images[index];
  if (!image) { res.status(400).json({ error: `图片序号越界 (0..${images.length - 1})` }); return; }
  const buf = Buffer.from(image.b64, 'base64');
  res.setHeader('Content-Type', image.mime);
  res.setHeader('Content-Length', String(buf.length));
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.end(buf);
});

router.get('/:id/time-consume-waterfall', auth, (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionReadable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'read_session_time_consume_waterfall', session);

  const backend = backendForSession(session);
  try {
    const result = typeof backend?.get_time_consume_waterfall === 'function'
      ? backend.get_time_consume_waterfall(id, {})
      : timeConsumeWaterfallFromBackend(backend, id, {});
    res.json(result);
    return;
  } catch (e) {
    console.warn(`[sessions/time-consume-waterfall] failed (${id}): ${(e as Error).message}`);
    res.status(500).json({ error: (e as Error).message || String(e) });
    return;
  }
});

router.post('/:id/time-consume-waterfall/clear', auth, (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionOperable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'clear_session_time_consume_waterfall', session);

  const backend = backendForSession(session);
  try {
    const result = typeof backend?.clear_time_consume_waterfall === 'function'
      ? backend.clear_time_consume_waterfall(id, {})
      : clearTimeConsumeWaterfallForBackend(backend, id, {});
    res.json(result);
    return;
  } catch (e) {
    console.warn(`[sessions/time-consume-waterfall/clear] failed (${id}): ${(e as Error).message}`);
    res.status(500).json({ error: (e as Error).message || String(e) });
    return;
  }
});

export function sessionJsonlPath(session: AnySession, sessionId: string): string | null {
  const backend = backendForSession(session);
  return agentJsonlPathOf(backend, sessionId);
}

router.post('/:id/predicted-next-questions', auth, async (req: express.Request, res: express.Response) => {
  const sessionId = String(req.params.id);
  const user = userOf(req);
  const session = findSessionOperable(sessionId, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'predict_next_questions', session);

  const jsonlPath = sessionJsonlPath(session, sessionId);
  try {
    const result = await predictNextQuestionsForSession({ session, jsonlPath });
    res.json({
      session_id: sessionId,
      questions: result.questions,
      meta: result.meta,
    });
    return;
  } catch (e) {
    const err = e as any;
    const status = Number(err?.status) || 500;
    res.status(status).json({ error: err?.message || String(e) });
    return;
  }
});

function featureWorkspaceForSession(user: AnyUser, sessionId: string): {
  workspace: any;
  workDir: string | null;
  gitRoot: string | null;
  error: string | null;
} {
  const workspace = resolveSessionWorkspace(user, sessionId);
  if (workspace.error) return { workspace, workDir: null, gitRoot: null, error: workspace.error };
  let gitRoot: string | null = null;
  try { gitRoot = gitTopLevel(workspace.workDir) as any; } catch {}
  return { workspace, workDir: workspace.workDir as any, gitRoot, error: null };
}

function queryFiles(value: any): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v || '')).filter(Boolean);
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return [];
}

// 从当前 session 的 codex / claude-code JSONL 中抽取文件修改特征.
// 特征缓存写入同目录同名 .feature.jsonl; diff 内容不写缓存, 由 /features/git-diff 实时问 git.
router.get('/:id/features/files', auth, (req: express.Request, res: express.Response) => {
  const sessionId = String(req.params.id);
  const user = userOf(req);
  const session = findSessionReadable(sessionId, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'read_session_file_features', session);

  const jsonlPath = sessionJsonlPath(session, sessionId);
  if (!jsonlPath) {
    res.json({
      session_id: sessionId,
      files: [],
      total: 0,
      appended: 0,
      source_jsonl: null,
      feature_jsonl: null,
      workspace_error: null,
    });
    return;
  }

  try {
    const scanned = sessionFeatures.scanSessionFeatures(jsonlPath);
    const workspace = featureWorkspaceForSession(user, sessionId);
    const files = sessionFeatures.summarizeFileChanges(scanned.entries, {
      workDir: workspace.workDir,
      gitRoot: workspace.gitRoot,
    });
    res.json({
      session_id: sessionId,
      files,
      total: files.length,
      appended: scanned.appended,
      scanned_from_offset: scanned.scanned_from_offset,
      source_jsonl: scanned.source_jsonl,
      feature_jsonl: scanned.feature_jsonl,
      git_root: workspace.gitRoot,
      workspace_error: workspace.error,
    });
    return;
  } catch (e) {
    console.warn(`[sessions/features/files] failed (${sessionId}): ${(e as Error).message}`);
    res.status(500).json({ error: (e as Error).message || String(e) });
    return;
  }
});

// 从当前 session JSONL 中抽取 Bash / shell 命令特征, 按时间顺序返回.
router.get('/:id/features/bash', auth, (req: express.Request, res: express.Response) => {
  const sessionId = String(req.params.id);
  const user = userOf(req);
  const session = findSessionReadable(sessionId, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'read_session_bash_features', session);

  const jsonlPath = sessionJsonlPath(session, sessionId);
  if (!jsonlPath) {
    res.json({
      session_id: sessionId,
      commands: [],
      total: 0,
      appended: 0,
      source_jsonl: null,
      feature_jsonl: null,
    });
    return;
  }

  try {
    const scanned = sessionFeatures.scanSessionFeatures(jsonlPath);
    const commands = sessionFeatures.listBashCommands(scanned.entries);
    res.json({
      session_id: sessionId,
      commands,
      total: commands.length,
      appended: scanned.appended,
      scanned_from_offset: scanned.scanned_from_offset,
      source_jsonl: scanned.source_jsonl,
      feature_jsonl: scanned.feature_jsonl,
    });
    return;
  } catch (e) {
    console.warn(`[sessions/features/bash] failed (${sessionId}): ${(e as Error).message}`);
    res.status(500).json({ error: (e as Error).message || String(e) });
    return;
  }
});

// 按文件修改特征清单限定路径, 自动依次读取 git diff; 无 diff 时回退为文件内容.
router.get('/:id/features/git-diff', auth, (req: express.Request, res: express.Response) => {
  const sessionId = String(req.params.id);
  const user = userOf(req);
  const session = findSessionReadable(sessionId, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'read_session_feature_git_diff', session);

  const jsonlPath = sessionJsonlPath(session, sessionId);
  if (!jsonlPath) {
    res.json({ session_id: sessionId, mode: null, diff: null, fallback_content: null, diffs: [], files: [] });
    return;
  }

  try {
    const scanned = sessionFeatures.scanSessionFeatures(jsonlPath);
    const workspace = featureWorkspaceForSession(user, sessionId);
    if (workspace.error) { res.status(400).json({ error: workspace.error }); return; }

    const files = sessionFeatures.summarizeFileChanges(scanned.entries, {
      workDir: workspace.workDir,
      gitRoot: workspace.gitRoot,
    });
    const allowed = new Map<string, string>();
    for (const file of files) {
      allowed.set(file.path, file.path);
      allowed.set(file.display_path, file.path);
      for (const original of file.original_paths || []) allowed.set(original, file.path);
    }

    const requested = queryFiles(req.query.file);
    const targetFiles = requested.length
      ? requested.map((file) => allowed.get(file)).filter(Boolean)
      : files.map((file: any) => file.path);
    if (requested.length && targetFiles.length === 0) {
      res.status(400).json({ error: '请求的文件不在当前 Session 文件修改清单中' });
      return;
    }

    const result = sessionFeatures.gitDiffForFiles(
      workspace.workDir,
      [...new Set(targetFiles)],
      null,
    );
    res.json({
      session_id: sessionId,
      files,
      ...result,
    });
    return;
  } catch (e) {
    console.warn(`[sessions/features/git-diff] failed (${sessionId}): ${(e as Error).message}`);
    res.status(500).json({ error: (e as Error).message || String(e) });
    return;
  }
});

/*
 * Reconstruct session-only CronCreate/CronDelete tasks by streaming the transcript in 256 KB chunks
 * so multi-hundred-MB jsonl files never blow V8 string limits or heap.
 */
function scanSessionCronTasksFromTranscript(jsonlPath: string): Array<{ id: string; cron: string; prompt: string; recurring: boolean; durable: boolean }> {
  const createdInfo = new Map<string, { cron: string; prompt: string; recurring: boolean; durable: boolean }>();
  const jobIdByToolUse = new Map<string, string>();
  const deletedIds = new Set<string>();

  const consumeLine = (lineBuf: Buffer) => {
    if (lineBuf.length === 0) return;
    const line = lineBuf.toString('utf8');
    // 廉价预过滤: 只解析可能相关的行, 避免对大转录逐行 JSON.parse.
    // 注意回报措辞 job/task 两种格式混杂存在 (不同 CC 版本/路径), 必须都兼容.
    if (!line.includes('CronCreate') && !line.includes('CronDelete')
      && !line.includes('Scheduled recurring') && !line.includes('Scheduled one-shot')) return;
    let obj: any;
    try { obj = JSON.parse(line); } catch { return; }
    const blocks = obj?.message?.content;
    if (!Array.isArray(blocks)) return;
    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'tool_use' && b.name === 'CronCreate') {
        const inp = b.input || {};
        createdInfo.set(String(b.id), {
          cron: typeof inp.cron === 'string' ? inp.cron : '',
          prompt: typeof inp.prompt === 'string' ? inp.prompt : '',
          recurring: inp.recurring === true,
          durable: inp.durable !== false, // 缺省默认 durable (与 Claude Code 行为一致)
        });
      } else if (b.type === 'tool_use' && b.name === 'CronDelete') {
        if (b.input && b.input.id) deletedIds.add(String(b.input.id));
      } else if (b.type === 'tool_result' && typeof b.content === 'string' && b.tool_use_id) {
        const m = b.content.match(/(?:job|task) ([0-9a-fA-F]{4,16})/);
        if (m) jobIdByToolUse.set(String(b.tool_use_id), m[1]);
      }
    }
  };

  let fd: number | null = null;
  try {
    fd = fs.openSync(jsonlPath, 'r');
    const size = fs.fstatSync(fd).size;
    const CHUNK = 256 * 1024;
    let pos = 0;
    let carryChunks: Buffer[] = [];
    while (pos < size) {
      const want = Math.min(CHUNK, size - pos);
      const buf = Buffer.alloc(want);
      const n = fs.readSync(fd, buf, 0, want, pos);
      if (n <= 0) break;
      const sub = n === want ? buf : buf.subarray(0, n);
      let from = 0;
      let nl = sub.indexOf(10, from);
      if (nl < 0) {
        carryChunks.push(sub);
        pos += n;
        continue;
      }
      while (nl >= 0) {
        if (carryChunks.length > 0) {
          if (nl > from) carryChunks.push(sub.subarray(from, nl));
          consumeLine(Buffer.concat(carryChunks));
          carryChunks = [];
        } else {
          consumeLine(sub.subarray(from, nl));
        }
        from = nl + 1;
        nl = sub.indexOf(10, from);
      }
      if (from < sub.length) carryChunks = [sub.subarray(from)];
      pos += n;
    }
    if (carryChunks.length > 0) consumeLine(Buffer.concat(carryChunks));
  } catch {
    return [];
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch {} }
  }

  const out: Array<{ id: string; cron: string; prompt: string; recurring: boolean; durable: boolean }> = [];
  for (const [tuId, info] of createdInfo) {
    const jobId = jobIdByToolUse.get(tuId);
    if (!jobId || deletedIds.has(jobId)) continue;
    out.push({ id: jobId, ...info });
  }
  return out;
}

// 读取当前会话的活跃定时任务: ① durable 任务来自 <bind_path>/.claude/scheduled_tasks.json
// (跨会话共享, 由持锁 session 触发); ② session-only(非 durable)任务不落盘, 从会话 JSONL
// 转录里重建 (本会话创建且未删除的). <bind_path>/.claude/scheduled_tasks.lock 标识持锁进程.
// 详见研究文档 faf9cf72_scheduled_tasks.md.
router.get('/:id/features/scheduled-tasks', auth, (req: express.Request, res: express.Response) => {
  const sessionId = String(req.params.id);
  const user = userOf(req);
  const session = findSessionReadable(sessionId, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'read_session_scheduled_tasks', session);

  // 解析会话真实工作目录: worktree 会话 = bind_path/<branch> (TUI cwd 与 .claude/scheduled_tasks.json
  // 都落在那里), 普通会话 = bind_path. 与 /features/files 同源走 resolveSessionWorkspace, 失败回退裸 bind_path.
  const workspace = featureWorkspaceForSession(user, sessionId);
  const proj = session.project_id ? (Projects.findById(session.project_id) as any) : null;
  const root = workspace.workDir
    || ((proj && proj.bind_path) ? path.resolve(proj.bind_path) : null);
  if (!root) {
    res.json({ session_id: sessionId, available: false, reason: 'no_bind_path', tasks: [], session_tasks: [], total: 0, lock: null, scheduler_alive: false });
    return;
  }
  try {
    const tasksPath = path.join(root, '.claude', 'scheduled_tasks.json');
    const lockPath = path.join(root, '.claude', 'scheduled_tasks.lock');
    let tasks: any[] = [];
    if (fs.existsSync(tasksPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
        tasks = Array.isArray(parsed?.tasks) ? parsed.tasks.filter((t: any) => t && typeof t === 'object') : [];
      } catch { /* 文件损坏 → 返回空清单 */ }
    }
    let lock: any = null;
    if (fs.existsSync(lockPath)) {
      try { lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { lock = null; }
    }
    const schedulerAlive = !!(lock && typeof lock.pid === 'number' && pidExists(lock.pid));
    // session-only 任务仅 Claude Code 会写 CronCreate; 非 CC 后端 (如 GB 级 Codex rollout) 直接跳过扫描
    // Only Claude Code writes CronCreate tool calls; skip scanning non-CC backends (e.g. multi-GB Codex rollouts)
    const sessionBackend = backendForSession(session);
    const jsonlPath = sessionBackend?.name === 'tmux-claude-code' ? sessionJsonlPath(session, sessionId) : null;
    let sessionTasks: any[] = [];
    if (jsonlPath) {
      const fileIds = new Set(tasks.map((t: any) => String(t.id)));
      sessionTasks = scanSessionCronTasksFromTranscript(jsonlPath).filter((t: any) => !fileIds.has(String(t.id)));
    }
    res.json({
      session_id: sessionId,
      available: true,
      root,
      worktree: workspace.workspace?.worktree === true,
      tasks,
      session_tasks: sessionTasks,
      total: tasks.length + sessionTasks.length,
      lock,
      scheduler_alive: schedulerAlive,
    });
  } catch (e) {
    console.warn(`[sessions/features/scheduled-tasks] failed (${sessionId}): ${(e as Error).message}`);
    res.status(500).json({ error: (e as Error).message || String(e) });
  }
});

// 会话所属项目 — 轻量只读接口, 供会话内 CLI (add_project_memory) 定位"当前项目".
// Permission follows the session read rule; no runtime probing, so it is cheap.
router.get('/:id/project', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const session = findSessionReadable(String(req.params.id), user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  if (!session.project_id) { res.status(400).json({ error: '当前 Session 未关联项目' }); return; }
  const project = Projects.findById(String(session.project_id)) as any;
  if (!project) { res.status(404).json({ error: '项目未找到' }); return; }
  res.json({
    session_id: session.session_id,
    project_id: project.id,
    project_name: project.name,
    bind_path: project.bind_path || '',
  });
});

// 进程存活 + PID — 前端轮询此接口作为"是否执行中"的唯一真相源.
// 不读 sessions_v2.agent_status (那个不可靠), 直接问 agent backend.
// (agents/backend 已在文件顶部 require, 删除路由也用到.)
router.get('/:id/status', extensionSessionReadAuth(auth), (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionReadable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'read_session_status', session);
  const proj = session.project_id ? (Projects.findById(session.project_id) as any) : null;
  const root = (proj && proj.bind_path) ? path.resolve(proj.bind_path) : null;
  // 真相源: 与 agent-status-syncer 共用 computeSessionRuntimeStatus, 保证 sessions_v2
  // .agent_status 字段与本接口返回一致. 详情见 backend/utils/session-runtime-status.ts.
  // 显式取 session_id / model 构造入参, 与 agent-status-syncer 一致: AnySession 是索引
  // 签名类型, 直接整体传入会被 TS 拒绝 (不保证 session_id 存在, TS2345).
  const st = computeSessionRuntimeStatus({ session_id: session.session_id, model: session.model }, root);
  // 顺便写回 agent_status: 前端打开会话时每 ~2s 调本接口, 借此让被查看 session 的
  // agent_status 近乎实时更新 (列表小圆点读 DB, 不再只靠 syncer 60s 兜底). 仅变化时写.
  syncAgentStatusIfChanged(id, session.agent_status, st);
  const backend = backendForSession(session);
  const alive = st.alive;
  const working = st.working;
  const jobAccomplished = st.jobAccomplished;
  const jobFailed = st.failed;
  const failedReason = st.failedReason;
  const failedAt = st.failedAt;
  let pid: number | null = null;
  if (alive) {
    const found = backend.listSessions().find((s: any) => s.sessionId === id);
    pid = found?.pid ?? null;
  }
  const issue = session.issue_id ? (Issues.findById(session.issue_id) as any) : null;
  const worktreeIgnored = !!(issue?.use_worktree && root && !isGitRepoRoot(root));

  // 实时状态行 (LIVE 卡片用): 仅 alive && working 时取, 否则直接 "". backend 内部还有
  // 5s TTL 缓存, 把 tmux capture 频次压到 ≤1/5s. 非 claude-code backend 无此方法 → "".
  const realTimeInfo = (alive && working && typeof (backend as any).realTimeInfo === 'function')
    ? String((backend as any).realTimeInfo(id) || '')
    : '';

  // 错误扫描: agent 进程在, 且历史存储末条不是 error (去重) 时, 调
  // backend.getRecentError 扫 TUI 屏幕. 命中则往 agent-history-store 落一条 type:'error',
  // 前端经 SSE 自然收到并以红色卡片渲染. tmux-claude-code 的 getRecentError 恒 null, 整段自动跳过.
  //
  // 不再 gate on !working: codex 撞致命上游错误 (403 余额不足 / image generation is banned /
  // 预扣费额度失败 等) 时往往不会干净 emit task_complete (turn 卡住, 或 emit turn_aborted), 于是
  // isWorking 据 rollout 尾部的 task_started/message 一直判 working=true — 旧逻辑下 "!working" 门
  // 永不打开, 错误永远扫不到, 前端看不到红色卡片. getRecentError 的 ■(U+25A0)+红色 ANSI 双匹配仅
  // 命中 codex 的 ErrorEvent (警告用黄/系统消息用灰, 不会误中), 故 working 中扫也安全; 去重
  // (库内末条非 error) 保证同一屏错误不会因 2s 轮询反复落条刷屏.
  // 注意: 只放宽本处 error_scan 的门, 不动 isWorking 本身 — cleaner/forgotten-flag-scanner 等仍依赖
  // 它原语义判断 "是否在干活", 改 isWorking 会误杀卡在错误上的 session.
  if (alive) {
    try {
      const jsonlPath = backend._lookupPersistedJsonlPath(id);
      if (jsonlPath) {
        const err = backend.getRecentError(id);
        if (err) {
          const p = backend._lookupPersistedEntry(id) || {};
          writeMobiusErrorEntry({
            sessionId: id,
            agentSessionId: p.agentSessionId || null,
            cwd: p.cwd || null,
            backendName: backend.name,
            primaryPath: jsonlPath,
            containDequeueEvent: containDequeueEventOf(backend, id),
            error: err,
          });
          console.log(`[sessions/status] error_scan hit sid=${id} backend=${backend.name} msg="${String(err.message).slice(0, 120)}"`);
        }
      }
    } catch (e) {
      console.warn(`[sessions/status] error_scan failed sid=${id}: ${(e as Error).message}`);
    }
  }

  // aimux 设备绑定 (TUI 客户端据此判断"智能体是否已离开本设备"): 从 pc_client_metadata
  // 解析出当前 aimux_id 与初始 initial_aimux_id, 供 /status 轮询消费.
  const pcMeta = parsePcClientMetadata(session.pc_client_metadata);
  const aimuxId = typeof pcMeta?.aimux_id === 'string' ? pcMeta.aimux_id.trim() : null;
  const initialAimuxId = typeof pcMeta?.initial_aimux_id === 'string' ? pcMeta.initial_aimux_id.trim() : null;

  res.json({
    session_id: id,
    alive,
    working,
    job_accomplished: jobAccomplished,
    failed: jobFailed,
    failed_reason: failedReason || null,
    failed_at: failedAt || null,
    pid,
    agent_backend: backend.name,
    // 会话实际运行的 harness (DB 记的 agent_backend); 老会话为空, 前端回落按会话模型解析
    // Harness the session actually runs on; null on legacy rows, clients fall back to the model
    session_backend: session.agent_backend || null,
    use_proxy: useProxyForSession(session, backend as any),
    agent_session_id: session.agent_session_id || null,
    worktree_ignored: worktreeIgnored,
    real_time_info: realTimeInfo,
    aimux_id: aimuxId,
    initial_aimux_id: initialAimuxId,
    // 会话当前 model 是否仍可用 (管理员可能已删除该模型配置).
    // false 时前端进入只读状态, 显示"更换模型并继续"入口, 禁止发送.
    model_available: !!modelRegistry.resolveSessionModel(session.model),
  });
});

router.get('/:id/turns', auth, (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionReadable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'read_session_turns', session);
  res.json(Messages.turnsForSession(id));
});

router.get('/:id/inputs', auth, (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionReadable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'read_session_inputs', session);
  if (!session.project_id) { res.status(400).json({ error: '当前 Session 未关联项目, 无法读取输入回放' }); return; }

  const project = Projects.findById(session.project_id) as any;
  const bindPath = (project?.bind_path || '').trim();
  if (!bindPath) { res.status(400).json({ error: '当前 Session 所属项目未配置 bind_path, 无法读取输入回放' }); return; }

  try {
    const { entries, filePath } = readSessionInputs(bindPath, id);
    const fileTurns = new Set<number>(
      entries
        .map((entry: any) => Number(entry?.turn_number))
        .filter((turn: number) => Number.isFinite(turn) && turn > 0),
    );
    const fileTextKeys = new Set<string>(
      entries
        .map((entry: any) => String(entry?.input_text || entry?.content || '').trim())
        .filter(Boolean),
    );
    const dbEntries = Messages.userInputsForTask(id)
      .filter((row: any) => {
        const turn = Number(row?.turn_number);
        if (Number.isFinite(turn) && turn > 0 && fileTurns.has(turn)) return false;
        const text = String(row?.content || '').trim();
        return text && !fileTextKeys.has(text);
      })
      .map((row: any) => ({
        id: `message-${row.id}`,
        session_id: id,
        input_text: '',
        content: row.content || '',
        created_at: row.created_at || '',
        request_id: null,
        turn_number: Number.isFinite(Number(row.turn_number)) ? Number(row.turn_number) : null,
      }));
    const newestFirst = entries.concat(dbEntries).sort((a: any, b: any) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    res.json({ entries: newestFirst, file_path: filePath });
  } catch (e) {
    const err = e as any;
    res.status(500).json({ error: err.message || '读取输入回放失败', file_path: err.filePath || null });
  }
});

// 注入预览/快照:
//   - 已写过快照 (首轮发过消息): 返回快照本体, applied=true
//   - 未写过快照 (从未发消息): 按 Session 创建时保存的选择快照构建, applied=false
router.get('/:id/context-preview', auth, (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionReadable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'read_session_context_preview', session);

  const userMsgCount = Messages.countUserMessagesFor(id);
  const snap = Sessions.getContextSnapshot(id) as any;
  if (snap && snap.context_snapshot_at) {
    let sources: any = null;
    try { sources = snap.context_snapshot_sources ? JSON.parse(snap.context_snapshot_sources) : null; } catch {}
    res.json({
      body: snap.context_snapshot_body || '',
      sources,
      applied: true,
      pending: false,
      snapshot_at: snap.context_snapshot_at,
      user_message_count: userMsgCount,
    });
    return;
  }

  const ctx = buildSessionContext(user, id);
  res.json({
    body: ctx.body,
    sources: ctx.sources,
    applied: false,
    pending: userMsgCount === 0,
    snapshot_at: null,
    user_message_count: userMsgCount,
  });
});

// Session 右栏 Skill / Memory 只读快照:
// 新 Session 直接读创建时写入的 session_selection_snapshot.
// 老 Session 没有该字段时, 优先回退到首轮 context 快照; 再没有才实时构建一次作为兼容展示.
// 把 snapshot 里的 skill/memory 正文 (body) 抹掉, 只留列表展示所需的轻量字段.
// GET /:id/selection-snapshot 与 POST /:id/refresh-selection-snapshot 共用.
function stripBodies(snapshot: any) {
  const src = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const skills = Array.isArray(src.skills) ? src.skills : [];
  const memories = Array.isArray(src.memories) ? src.memories : [];
  const allSkills = Array.isArray(src.all_skills) ? src.all_skills : skills.map((s: any) => ({ ...s, enabled: true }));
  const allMemories = Array.isArray(src.all_memories) ? src.all_memories : memories.map((m: any) => ({ ...m, enabled: true }));
  const totals = src.totals && typeof src.totals === 'object' ? src.totals : {};
  const mapSkill = (s: any) => ({
    id: s.id,
    scope: s.scope,
    name: s.name,
    description: s.description || '',
    dirName: s.dirName || null,
    // 列表不带正文: 正文由 GET /:id/context-item 按需读取.
    body: '',
    enabled: s.enabled !== false,
    // 技能来源/投稿状态, 供会话 Skill 面板显示徽标.
    market: s.market || null,
  });
  const mapMemory = (m: any) => ({
    id: m.id,
    scope: m.scope,
    name: m.name,
    description: m.description || '',
    body: '',
    enabled: m.enabled !== false,
  });
  return {
    version: src.version || 1,
    skills: skills.map((s: any) => mapSkill({ ...s, enabled: true })).filter((s: any) => s.id && s.name),
    memories: memories.map((m: any) => mapMemory({ ...m, enabled: true })).filter((m: any) => m.id && m.name),
    all_skills: allSkills.map(mapSkill).filter((s: any) => s.id && s.name),
    all_memories: allMemories.map(mapMemory).filter((m: any) => m.id && m.name),
    totals: {
      skills: Number.isFinite(Number(totals.skills)) ? Number(totals.skills) : allSkills.length,
      memories: Number.isFinite(Number(totals.memories)) ? Number(totals.memories) : allMemories.length,
    },
  };
}

// 面板可点击列表 (all_skills / all_memories) 的可用性过滤:
//   这两个列表是会话创建时冻结的快照, 而「强调 / 追加」按 id 实时重解析 — skill/memory 被
//   改名或删除后, 快照里的旧 id 就成了"点了必报错"的死行 (用户报的 "skill 不存在或无权访问"
//   正是它: 内置 skill 目录改名后, 老会话快照仍指向旧 dirName). 这里用与 emphasize 完全同源的
//   解析口径把不可解析的行剔掉, 让列表与点击行为一致. 已注入清单 (skills / memories) 保持快照
//   原样, 那是历史展示, 不可点击.
function pruneUnresolvableContextItems(snapshot: any, user: AnyUser, session: AnySession) {
  const src = snapshot && typeof snapshot === 'object' ? { ...snapshot } : {};
  const issue = session?.issue_id ? (Issues.findById(session.issue_id) as any) : null;
  const project = issue?.project_id ? (Projects.findById(issue.project_id) as any) : null;
  const issueKnowledgeLive = !!(issue && project && readIssueKnowledgeShape(project, issue));
  const skillAlive = (s: any) => {
    try {
      const live = s?.id ? (Skills.findById(s.id) as any) : null;
      return !!live && canReadContextItem(user, 'skill', live);
    } catch { return false; }
  };
  const memoryAlive = (m: any) => {
    const id = String(m?.id || '');
    if (!id) return false;
    // 合成记忆「本任务知识」不入记忆库, 按文件在不在判.
    if (id.startsWith(ISSUE_KNOWLEDGE_ID_PREFIX)) return issueKnowledgeLive && !!issue && canReadIssue(user, issue);
    try {
      // 旧目录 id (项目知识随创建者 id 迁移过目录) 回落到同项目同 slug 的现存那条, 不误判成已删除
      // Fall back to the live sibling so a pre-migration id is not mistaken for a deleted memory
      const live = (Memories.findById(id) || Memories.findProjectMemorySibling(id)) as any;
      return !!live && canReadContextItem(user, 'memory', live);
    } catch { return false; }
  };
  if (Array.isArray(src.all_skills)) src.all_skills = src.all_skills.filter(skillAlive);
  if (Array.isArray(src.all_memories)) src.all_memories = src.all_memories.filter(memoryAlive);
  // 无 all_* 的老快照, 前端回落把 skills / memories 当可点击列表用 → 同样过滤.
  if (!Array.isArray(src.all_skills) && Array.isArray(src.skills)) src.skills = src.skills.filter(skillAlive);
  if (!Array.isArray(src.all_memories) && Array.isArray(src.memories)) src.memories = src.memories.filter(memoryAlive);
  return src;
}

// 在已存在的会话内新装/新加 skill|memory 后, 用当前 live 数据 + 该会话现存的勾选状态
// 用实时库重建并持久化 selection snapshot. 会话只记录「用了哪些」id, 目录与正文不再冻结;
// 这里持久化的是一份展示用副本, 主要作用是保留勾选状态并让老会话也能刷新.
router.post('/:id/refresh-selection-snapshot', auth, (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionReadable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'refresh_session_selection_snapshot', session);
  const snapshot = buildLiveSessionSelectionSnapshot(user, session);
  if (!snapshot) {
    res.status(400).json({ error: '该会话类型不支持刷新快照' });
    return;
  }
  Sessions.updateSelectionSnapshot(id, JSON.stringify(snapshot));
  const reread = Sessions.getSelectionSnapshot(id) as any;
  res.json({
    snapshot: stripBodies(pruneUnresolvableContextItems(snapshot, user, session)),
    snapshot_at: reread?.session_selection_snapshot_at || null,
    source: 'refreshed',
    legacy: false,
  });
});

// 单条 Skill / Memory 正文: 面板点「浏览」时按需读取, 不在快照里搬运正文.
router.get('/:id/context-item', auth, (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionReadable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  const kind = String(req.query.kind || '');
  const itemId = String(req.query.item_id || '');
  if ((kind !== 'skill' && kind !== 'memory') || !itemId) {
    res.status(400).json({ error: 'kind 与 item_id 必填' });
    return;
  }
  const item = resolveSessionContextItem(user, session, kind, itemId);
  if (!item) { res.status(404).json({ error: '不存在或无权访问' }); return; }
  res.json(item);
});

router.get('/:id/selection-snapshot', auth, (req: express.Request, res: express.Response) => {
  const id = String(req.params.id);
  const user = userOf(req);
  const session = findSessionReadable(id, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'read_session_selection_snapshot', session);

  // 目录实时读: 会话记录只提供「用过」的 id, 新建 / 改名的条目每次都会重新出现.
  const stored = Sessions.getSelectionSnapshot(id) as any;
  const liveSnapshot = buildLiveSessionSelectionSnapshot(user, session);
  if (liveSnapshot) {
    res.json({
      snapshot: stripBodies(pruneUnresolvableContextItems(liveSnapshot, user, session)),
      snapshot_at: stored?.session_selection_snapshot_at || null,
      source: 'live',
      legacy: false,
    });
    return;
  }

  const snap = Sessions.getContextSnapshot(id) as any;
  if (snap?.context_snapshot_sources) {
    try {
      const sources = JSON.parse(snap.context_snapshot_sources);
      res.json({
        snapshot: stripBodies(pruneUnresolvableContextItems({
          skills: sources?.skills || [],
          memories: sources?.memories || [],
          totals: { skills: (sources?.skills || []).length, memories: (sources?.memories || []).length },
        }, user, session)),
        snapshot_at: snap.context_snapshot_at || null,
        source: 'context',
        legacy: true,
      });
      return;
    } catch (e) {
      console.warn(`[sessions] context snapshot sources parse failed (${id}): ${(e as Error).message}`);
    }
  }

  const ctx = buildSessionContext(user, id);
  res.json({
    snapshot: stripBodies({
      skills: ctx.sources?.skills || [],
      memories: ctx.sources?.memories || [],
      totals: {
        skills: (ctx.sources as any)?.selection_totals?.skills ?? (ctx.sources?.skills || []).length,
        memories: (ctx.sources as any)?.selection_totals?.memories ?? (ctx.sources?.memories || []).length,
      },
    }),
    snapshot_at: null,
    source: 'live',
    legacy: true,
  });
});

// 向 Session 提交一条用户消息.
// 行为与旧 chat socket handleSend 保持一致:
//   1) 鉴权 + 解析 workspace
//   2) Messages.insertUser + 分配 turn_number
//   3) appendSessionInput (input_text 落盘, 可选)
//   4) 首轮注入 context (skill + memory) → wrapUserMessage
//   5) backend.noPauseCurrentAndQueueQueryAtSession 推到 TUI
//   6) 同步 backend 内部 agent session id 回 DB
// 不做流式响应 — 请求成功即表示后端已接收; 后续 jsonl 由 /api/sessions/:id/events SSE 推送.
// Body: { content: string, input_text?: string, request_id?: string, attachments?: Array, mentions?: Array }
router.post('/:id/messages', auth, async (req: express.Request, res: express.Response) => {
  const sessionId = String(req.params.id);
  const user = userOf(req);
  const content = typeof req.body?.content === 'string' ? req.body.content : '';
  const requestId = typeof req.body?.request_id === 'string' ? req.body.request_id : null;
  const hasInputText = Object.prototype.hasOwnProperty.call(req.body || {}, 'input_text');
  const inputText = hasInputText ? String(req.body.input_text || '') : '';
  const pendingMentions = SessionPendingMentions.find(sessionId);
  const directMentions = Array.isArray(req.body?.mentions) ? req.body.mentions : [];
  const effectiveMentions = pendingMentions.length > 0
    ? [...pendingMentions, ...directMentions]
    : directMentions;

  try {
    const result = await runSessionMessage({
      user,
      sessionId,
      content,
      inputText,
      hasInputText,
      requestId,
      attachments: req.body?.attachments,
      mentions: effectiveMentions,
      source: 'http.session.messages',
      logger: console,
      urgent: req.body?.urgent === true,
    } as any);
    if (req.body?.assistant_human_input === true) {
      const isCompactCommand = String(inputText || content).trim().startsWith('/compact');
      if (isCompactCommand) {
        clearAssistantAutoCompactCount(sessionId);
      } else {
        await afterAssistantHumanInputQueued(sessionId, async () => {
          await runSessionMessage({
            user,
            sessionId,
            content: '/compact',
            inputText: '/compact',
            hasInputText: true,
            requestId: `assistant-auto-compact-${sessionId}-${Date.now()}`,
            source: 'assistant.auto-compact',
            logger: console,
          } as any);
        });
      }
    }
    if (pendingMentions.length > 0) SessionPendingMentions.clear(sessionId);
    auditSessionAccess(user, 'send_session_message', Sessions.findById(sessionId) as any);
    // 1v1 推送钩子: agent 回复 settle 后, 若用户此时离线(无 SSE) → 远程推送.
    try {
      const sess = Sessions.findById(sessionId) as any;
      watch1v1ReplyForPush({ backend: backendForSession(sess), sessionId, user, sessionName: sess?.name });
    } catch {}
    res.json(result);
    return;
  } catch (e) {
    const err = e as any;
    res.status(err.status || 500).json({ error: err.message || '启动失败', category: err.category || undefined, code: err.code || undefined });
    return;
  }
});

// Session 进行中临时把某个 skill / memory "再喂一遍" 给 agent.
// 已启用 = "强调", 未启用 = "追加", 两者后端行为一致:
//   - skill: 复制源目录到 <workDir>/.imac/skills/<dirName>/, 消息正文带相对路径
//   - memory: 不写文件, 消息正文直接含 memory body
// 消息发送交给 runSessionMessage 复用同一套 (turn 分配 / context wrap / backend dispatch).
router.post('/:id/emphasize', auth, async (req: express.Request, res: express.Response) => {
  const sessionId = String(req.params.id);
  const user = userOf(req);
  const session = findSessionOperable(sessionId, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'emphasize_session_skill_memory', session);

  const kind = String(req.body?.kind || '').trim();
  const id = String(req.body?.id || '').trim();
  if (!kind || !id) { res.status(400).json({ error: 'kind 与 id 必填' }); return; }
  if (kind !== 'skill' && kind !== 'memory') {
    res.status(400).json({ error: 'kind 只能是 skill / memory' });
    return;
  }

  let workDir: string | null = null;
  try {
    const workspace = resolveSessionWorkspace(user, sessionId);
    if (!workspace.error) workDir = workspace.workDir || null;
  } catch {}
  if (kind === 'skill' && !workDir) {
    res.status(500).json({ error: '工作目录不可用, 无法复制 skill' });
    return;
  }

  let messageContent: string;
  let relPath: string | null = null;
  if (kind === 'skill') {
    const skill = Skills.findById(id) as any;
    if (!skill) { res.status(404).json({ error: 'skill 已被删除或重命名，请刷新会话面板' }); return; }
    if (!canReadContextItem(user, 'skill', skill)) { res.status(403).json({ error: 'skill 不存在或无权访问' }); return; }
    const syncResults = syncSkillsToWorkspace(workDir as string, [{ id: skill.id }]);
    const hit = syncResults.find((r: any) => r.id === skill.id && r.ok);
    if (!hit) { res.status(500).json({ error: '复制 skill 到 session 工作目录失败' }); return; }
    relPath = hit.relPath;
    messageContent = `用户要求你重视 ${relPath} 文件中的 skill`;
  } else {
    // 记忆库条目 (user: / project: 前缀) 走库解析.
    // 旧目录 id (项目知识随创建者 id 迁移过目录) 回落到同项目同 slug 的现存那条
    // A pre-migration directory id falls back to the live sibling with the same project + slug
    const memory = (Memories.findById(id) || Memories.findProjectMemorySibling(id)) as any;
    let memoryBody: string | null = memory && canReadContextItem(user, 'memory', memory)
      ? (typeof memory.body === 'string' ? memory.body : '')
      : null;
    if (memory && memoryBody === null) { res.status(403).json({ error: 'memory 不存在或无权访问' }); return; }
    if (memoryBody === null) {
      // 合成记忆「本任务知识」(scope='issue', id=issue-knowledge:<issueId>): 它不入记忆库,
      // 由 gatherIssueSources 按 session 的 project+issue 即时读文件拼装, 因此
      // Memories.findById 永远找不到 — 这里必须用同一条路径重读, 否则面板上每一项点
      // 「强调」都会 404.
      if (!id.startsWith(ISSUE_KNOWLEDGE_ID_PREFIX)) {
        res.status(404).json({ error: 'memory 已被删除或重命名，请刷新会话面板' });
        return;
      }
      const issue = session.issue_id ? (Issues.findById(session.issue_id) as any) : null;
      if (!issue) { res.status(404).json({ error: 'memory 已被删除或重命名，请刷新会话面板' }); return; }
      if (!canReadIssue(user, issue)) { res.status(403).json({ error: 'memory 不存在或无权访问' }); return; }
      const project = issue.project_id ? (Projects.findById(issue.project_id) as any) : null;
      const shape = project ? readIssueKnowledgeShape(project, issue) : null;
      if (!shape) { res.status(404).json({ error: '本任务知识文件不存在，请刷新会话面板' }); return; }
      memoryBody = typeof shape.body === 'string' ? shape.body : '';
    }
    messageContent = `用户要求你重视一下记忆：\n\n${memoryBody}`;
  }

  try {
    const result = await runSessionMessage({
      user,
      sessionId,
      content: messageContent,
      hasInputText: false,
      requestId: `emphasize-${kind}-${id}-${Date.now()}` as any,
      source: 'http.session.emphasize',
      logger: console,
    } as any);
    // 注入成功 → 落库标记已启用, 面板关闭再打开仍显示「强调」.
    try {
      markSessionSelectionEnabled(user, session, kind as 'skill' | 'memory', [id]);
    } catch (snapshotError) {
      console.warn(`[sessions] mark selection enabled failed (${sessionId}): ${(snapshotError as Error).message}`);
    }
    res.json({
      ok: true,
      kind,
      id,
      rel_path: relPath,
      turn_number: result?.turn_number ?? null,
      request_id: result?.request_id ?? null,
      backend: result?.backend ?? null,
    });
    return;
  } catch (e) {
    const err = e as any;
    res.status(err.status || 500).json({
      error: err.message || '启动失败',
      category: err.category || undefined,
    });
    return;
  }
});

// 套件整体「强调/追加」(2026-11-15): 对套件全部成员技能逐个走与单条 emphasize 相同的链路,
// 但只发一条汇总消息 (逐成员发 N 条会话消息会把对话区刷屏). 成员解析由调用方传入 id 列表,
// 后端逐个校验 + 同步到工作目录, 任何一个失败即 400 报出成员名.
router.post('/:id/emphasize-batch', auth, async (req: express.Request, res: express.Response) => {
  const sessionId = String(req.params.id);
  const user = userOf(req);
  const session = findSessionOperable(sessionId, user);
  if (!session) { res.status(404).json({ error: '未找到' }); return; }
  auditSessionAccess(user, 'emphasize_session_suite', session);

  const kind = String(req.body?.kind || '').trim();
  const ids: unknown = req.body?.ids;
  if (kind !== 'skill' || !Array.isArray(ids) || ids.length === 0) {
    res.status(400).json({ error: '仅支持 kind=skill 且 ids 为非空数组' });
    return;
  }

  let workDir: string | null = null;
  try {
    const workspace = resolveSessionWorkspace(user, sessionId);
    if (!workspace.error) workDir = workspace.workDir || null;
  } catch {}
  if (!workDir) { res.status(500).json({ error: '工作目录不可用, 无法复制 skill' }); return; }

  const relPaths: string[] = [];
  const injectedIds: string[] = [];
  const missing: string[] = [];
  for (const rawId of ids) {
    const id = String(rawId || '').trim();
    if (!id) continue;
    const skill = Skills.findById(id) as any;
    if (!skill || !canReadContextItem(user, 'skill', skill)) { missing.push(id); continue; }
    const syncResults = syncSkillsToWorkspace(workDir as string, [{ id: skill.id }]);
    const hit = syncResults.find((r: any) => r.id === skill.id && r.ok);
    if (!hit) { missing.push(skill.name || id); continue; }
    relPaths.push(hit.relPath);
    injectedIds.push(skill.id);
  }
  if (relPaths.length === 0) {
    res.status(400).json({ error: `套件成员均不可用: ${missing.join(', ')}` });
    return;
  }

  const list = relPaths.map(p => `- ${p}`).join('\n');
  const messageContent = `用户要求你重视以下套件中的全部 skill 文件:\n${list}`;
  try {
    const result = await runSessionMessage({
      user,
      sessionId,
      content: messageContent,
      hasInputText: false,
      requestId: `emphasize-batch-${Date.now()}` as any,
      source: 'http.session.emphasize',
      logger: console,
    } as any);
    // 注入成功 → 落库标记已启用, 面板关闭再打开仍显示「强调」.
    try {
      markSessionSelectionEnabled(user, session, 'skill', injectedIds);
    } catch (snapshotError) {
      console.warn(`[sessions] mark suite selection enabled failed (${sessionId}): ${(snapshotError as Error).message}`);
    }
    res.json({
      ok: true,
      kind,
      count: relPaths.length,
      skipped: missing,
      injected_ids: injectedIds,
      rel_paths: relPaths,
      turn_number: result?.turn_number ?? null,
      request_id: result?.request_id ?? null,
    });
  } catch (e) {
    const err = e as any;
    res.status(err.status || 500).json({ error: err.message || '启动失败' });
  }
});

// 嵌在 /api/issues/:issueId/sessions 下
const issueScoped = express.Router({ mergeParams: true });

issueScoped.get('/', auth, (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const issueId = String(req.params.issueId);
  const issue = Issues.findById(issueId) as any;
  if (!issue) { res.status(404).json({ error: '未找到' }); return; }
  if (!canReadIssue(user, issue)) { res.status(404).json({ error: '未找到' }); return; }
  const list = (Sessions.listForIssue(issueId) as any[]).filter((session) => canReadSession(user, session));
  // 列表里的 session 多数已不在后端 runtime (历史会话), 故不走 backend.isXxx
  // (那依赖 runtime map), 直接按项目 bind_path 仓库根看 flag 文件 — 运行时无关,
  // 历史会话也能正确反映最终态. running.flag 在=未结束; 不在=已结束; failed.flag 在=失败.
  // 无 bind_path → 两字段给 null, 前端回退到原 agent_status 显示 (不破坏现状).
  const proj = issue.project_id ? (Projects.findById(issue.project_id) as any) : null;
  const root = (proj && proj.bind_path) ? path.resolve(proj.bind_path) : null;
  const enriched = list.map((s) => {
    let job_accomplished: boolean | null = null;
    let job_failed: boolean | null = null;
    if (root) {
      try {
        job_accomplished = readJobFlagState(root, s.session_id).accomplished;
      } catch {}
      try {
        job_failed = readJobFlagState(root, s.session_id).failed;
      } catch {}
    }
    return { ...withSessionProxyState(s), job_accomplished, job_failed };
  });
  // agent_status 走 session-status-refresher 每 2s 刷新的快查字段, 本路径只读不算 —
  // 探测是 spawnSync, 放在读路径上会把请求排到探测后面.
  // agent_status comes from the fast field refreshed every 2s by session-status-refresher;
  // this path only reads it — probing is spawnSync and would queue the request behind it.
  res.json(enriched);
});

issueScoped.post('/', auth, async (req: express.Request, res: express.Response) => {
  const user = userOf(req);
  const issueId = String(req.params.issueId);
  const issue = Issues.findById(issueId) as any;
  if (!issue) { res.status(404).json({ error: '未找到' }); return; }
  if (!canCreateSessionForIssue(user, issue)) { res.status(403).json({ error: '无权在此 Issue 创建 Session' }); return; }

  const { name, description, excluded_skill_ids, excluded_memory_ids, model, language } = (req.body || {}) as {
    name?: string;
    description?: string;
    excluded_skill_ids?: any;
    excluded_memory_ids?: any;
    model?: any;
    language?: string;
  };
  // 用户在创建表单手填过名称 → 标记 name_human_edited=1, AI 标题生成器不再覆盖此名 (仅 global-create 顶栏快捷菜单传入).
  const nameHumanEdited = req.body?.name_touched === true ? 1 : 0;
  if (!name) { res.status(400).json({ error: '请填写会话名称' }); return; }

  // 前端传内置短键或管理员导入模型 key; 非法/缺省回退默认模型.
  // 导入模型仍来自管理员白名单, 不直接把用户串塞进 --model.
  const resolvedModel = await resolveModelSelection(user, model, res);
  if (!resolvedModel) return;
  const limitCheck = modelPromptLimits.checkCreateAllowed(user.id, resolvedModel.key);
  if (!limitCheck.allowed) {
    res.status(limitCheck.status as any).json({
      error: limitCheck.error,
      code: limitCheck.code,
      usage: limitCheck.usage,
    });
    return;
  }
  // 注入上下文语言: 仅 zh/en, 缺省中文.
  const sessionLanguage = language === 'en' ? 'en' : 'zh';

  const sessionId = uuid().slice(0, 8);
  const sessionKey = `web:${user.id}:${sessionId}`;

  // Wizard 勾选状态: 用户在 Issue 默认集合上取消勾选的 skill/memory id 列表.
  // 留空 = 全部启用 (兼容现有调用方).
  const sanitizeIds = (arr: any): string[] => Array.isArray(arr) ? arr.filter((x: any) => typeof x === 'string' && x.length > 0) : [];
  const excludedSkillIds = sanitizeIds(excluded_skill_ids);
  const excludedMemoryIds = sanitizeIds(excluded_memory_ids);
  let pcClientMetadata = req.body?.pc_client_metadata;
  const continueFromSessionId = typeof req.body?.continue_from_session_id === 'string'
    ? req.body.continue_from_session_id.trim()
    : '';
  let sourceSession: AnySession | null = null;
  let transferResult: any = null;
  if (continueFromSessionId) {
    sourceSession = findSessionOperable(continueFromSessionId, user);
    if (!sourceSession) { res.status(404).json({ error: '旧 Session 不存在或无权操作' }); return; }
    if (sourceSession.issue_id !== issueId || sourceSession.scope_type !== 'issue') {
      res.status(400).json({ error: '只能从当前 Issue 下的旧 Session 继续' });
      return;
    }
    const project = Projects.findById(issue.project_id) as any;
    const bindPath = (project?.bind_path || '').trim();
    if (!bindPath) { res.status(400).json({ error: '当前项目未绑定路径, 无法创建 Session 转接文档' }); return; }
    // 转接文档从会话历史库构建, jsonlPath 仅用于同步喂库 — 拿不到也照常出文档
    // The digest is built from the history store; jsonlPath only feeds the sync
    const jsonlPath = sessionJsonlPath(sourceSession, continueFromSessionId);
    try {
      transferResult = writeSessionTransferBundle({
        bindPath,
        sourceSession,
        targetSessionId: sessionId,
        jsonlPath,
      });
    } catch (e) {
      console.warn(`[sessions] create transfer document failed (${continueFromSessionId}): ${(e as Error).message}`);
      res.status(500).json({ error: (e as Error).message || '创建 Session 转接文档失败' });
      return;
    }
    // 继承旧会话当前的 AIMUX 连接，但不继承它的设备切换历史。
    pcClientMetadata = pcClientMetadataForContinuation(sourceSession.pc_client_metadata);
  }

  const selectionSnapshot = buildSessionSelectionSnapshot(user, issueId, excludedSkillIds, excludedMemoryIds, {
    pc_client_metadata: pcClientMetadata,
  });

  Sessions.insert({
    session_id: sessionId,
    issue_id: issueId,
    project_id: issue.project_id,
    user_id: user.id,
    name,
    description,
    session_key: sessionKey,
    excluded_skill_ids: excludedSkillIds,
    excluded_memory_ids: excludedMemoryIds,
    selection_snapshot: selectionSnapshot,
    model: resolvedModel.sessionModelValue,
    language: sessionLanguage,
    pc_client_metadata: pcClientMetadata,
    name_human_edited: nameHumanEdited,
  } as any);
  const pendingMentions = SessionPendingMentions.save(sessionId, req.body?.mentions);
  if (sourceSession && transferResult?.paths?.full) {
    try {
      Messages.insertSystem(
        sessionId,
        JSON.stringify({
          type: 'session_transfer',
          format_version: 2,
          delivery_mode: 'file_references',
          from_session_id: sourceSession.session_id,
          path: transferResult.paths.full,
          paths: {
            full: transferResult.paths.full,
            user_messages: transferResult.paths.user_messages,
            metadata: transferResult.paths.metadata,
          },
          section_count: transferResult.sectionCount,
          entry_count: transferResult.entryCount,
          user_message_count: transferResult.userMessageCount,
          cards_omitted: transferResult.cardsOmitted,
          individual_cards_truncated: transferResult.individualCardsTruncated,
          truncated: transferResult.truncated,
        }),
        null as any,
        'session_transfer',
      );
    } catch (e) {
      console.warn(`[sessions] save transfer marker failed (${sessionId}): ${(e as Error).message}`);
    }
    // 不终止原 agent: 探测其状态供审计/提示, 活着就让它继续跑.
    const closed = inspectBackgroundSession(sourceSession, sourceSession.session_id);
    if (!closed.wasAlive) {
      // 原 agent 本来就不在: 才清理 flag 并落 idle 痕迹 (与旧行为一致).
      try {
        const project = Projects.findById(issue.project_id) as any;
        if (project?.bind_path) safeRemoveRunningFlag(path.resolve(project.bind_path), sourceSession.session_id, 'session-transfer');
      } catch {}
      try { Sessions.setIdle(sourceSession.session_id, sourceSession.user_id || user.id); } catch {}
    }
    try {
      Messages.insertSystem(
        sourceSession.session_id,
        [
          closed.message,
          '已创建更换模型继续的转接文件:',
          `- 完整记录: ${transferResult.paths.full}`,
          `- 仅用户消息: ${transferResult.paths.user_messages}`,
          `- Session 元数据: ${transferResult.paths.metadata}`,
        ].join('\n'),
        null as any,
        '修改模型并继续',
      );
    } catch {}
    audit(user.id, 'session.continue_with_model', 'session', sessionId,
      JSON.stringify({
        from_session_id: sourceSession.session_id,
        transfer_path: transferResult.paths.full,
        transfer_paths: transferResult.paths,
        background_was_alive: closed.wasAlive,
        background_was_working: closed.wasWorking,
        background_terminated: closed.terminated,
      }));
    const startContent = [name, description].map((part) => String(part || '').trim()).filter(Boolean).join('\n\n');
    if (startContent) {
      // 预写 running.flag: agent spawn 完成前, /status 读 flag(路径 = path.resolve(project.bind_path),
      // 与本处一致) 判定 job_accomplished —— flag 缺失会被误判"已完成". 这里先占位让新会话维持
      // 非完成态; runSessionMessage 内部 dispatch 后会再写一次(幂等), 早期失败由下方 catch 补清.
      let startFlagRoot: string | null = null;
      try {
        const startProject = Projects.findById(issue.project_id) as any;
        startFlagRoot = startProject?.bind_path ? path.resolve(startProject.bind_path) : null;
      } catch {}
      if (startFlagRoot) {
        try { safeWriteRunningFlag(startFlagRoot, sessionId, { backend: 'continue-with-model' }, 'sessions/continue'); } catch {}
      }
      // fire-and-forget: 不阻塞 HTTP 响应. session 已写库 + transfer bundle 已生成 + 旧会话已关闭,
      // 立即返回让前端跳转进新会话; agent 在后台 spawn 启动并自动发首条消息(name+description),
      // 前端通过 SSE 看 agent 实时输出即"进度". 启动失败不再阻塞用户几十秒, 改由 runSessionMessage
      // 内部写 failed.flag + system 消息反馈到会话页(dispatch 失败自清 flag; 早期失败由 catch 补清).
      runSessionMessage({
        user,
        sessionId,
        content: startContent,
        inputText: startContent,
        hasInputText: true,
        requestId: `continue-${sourceSession.session_id}-${Date.now()}` as any,
        mentions: pendingMentions,
        source: 'http.session.continue_with_model',
        logger: console,
      } as any).then(() => {
        if (pendingMentions.length > 0) SessionPendingMentions.clear(sessionId);
      }).catch((e) => {
        console.warn(`[sessions] auto start continued session failed (${sessionId}): ${(e as Error).message}`);
        // 早期失败(workspace 不可用 / model 被移除) runSessionMessage 内部未清 flag, 补清预写的 running.flag.
        if (startFlagRoot) {
          try { safeRemoveRunningFlag(startFlagRoot, sessionId, 'sessions/continue-cleanup'); } catch {}
        }
      });
    }
  }
  recordAdminAuditIfCrossUser(user, 'create_session', 'issue', issue.id, issue.created_by);
  Issues.touchActiveAndIncrement(issueId);
  res.json({
    ...(withSessionProxyState(Sessions.findById(sessionId)) as any),
    continue_from_session_id: sourceSession?.session_id || null,
    transfer_path: transferResult?.paths?.full || null,
    transfer_paths: transferResult?.paths || null,
  });
});

export { router, issueScoped };
