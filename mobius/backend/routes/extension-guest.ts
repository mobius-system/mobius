/*
 * routes/extension-guest.ts — guest agent API mounted under /api/ext.
 *
 * Authenticated guest session operations live under /api/ext/guest_session.
 * Initial configuration and guest sign-in live under /extension-guest.
 */
import express from 'express';
import {
  bootstrapGuestIdentity, createGuestAgent, getGuestAgentForRequester, getPublicGuestConfig,
  listGuestAgentsForRequester, shapeGuestAgent, stopGuestAgent, assertGuestAgentAvailable,
  requireExtensionAccess,
} from '../services/extension-guest-agent';
import { getGuestConfig } from '../services/extension-guest-config';
import { getResourceUsage } from '../services/extension-guest-billing';
import { getRsiConfig, validateRsiConfig } from '../services/extension-rsi-config';
import { readRsiProgress } from '../services/extension-rsi-progress';
import { runSessionMessage } from '../services/session-message-runner';
import { MOBIUS_KIND } from '../services/mobius-kinds';
import { bindNutshellAIConfigGrant } from '../services/non-admin-model-provider';
import { loadLatestNutshellAILoginGrant } from '../repositories/nutshellai-login-grants';
import { Sessions } from '../repositories/sessions';
import { Users } from '../repositories/users';
import { proxyTokenStream } from './token-stream-proxy';
import {
  releaseRsiFeedbackSlot, reserveRsiFeedbackSlot, rsiFeedbackDayKey,
} from '../repositories/extension-rsi-feedback-usage';

const router = express.Router();
const bootstrapRouter = express.Router();
router.use(express.json({ limit: '1mb' }));
bootstrapRouter.use(express.json({ limit: '1mb' }));

/* Send a JSON error response preserving status/code/payment_url fields. */
function sendError(res: express.Response, e: any): void {
  const status = Number(e?.status) || 500;
  const body: any = { ok: false, error: e?.message || '请求失败' };
  if (e?.code) body.code = e.code;
  if (e?.payment_url) body.payment_url = e.payment_url;
  res.status(status).json(body);
}

router.post('/guest_session/create', async (req: express.Request, res: express.Response) => {
  try {
    const { extension_name, input, question } = (req.body || {}) as any;
    if (typeof extension_name !== 'string' || !extension_name.trim()) {
      res.status(400).json({ ok: false, error: 'extension_name 必填' });
      return;
    }
    const result = await createGuestAgent({
      extensionName: extension_name.trim(),
      input: typeof input === 'string' ? input : (typeof question === 'string' ? question : ''),
      req,
      body: req.body,
    });
    res.json(result);
  } catch (e) {
    sendError(res, e);
  }
});

bootstrapRouter.get('/config', (req: express.Request, res: express.Response) => {
  try {
    const extensionName = String(req.query.extension_name || '').trim();
    if (!extensionName) { res.status(400).json({ ok: false, error: 'extension_name 必填' }); return; }
    res.json({ ok: true, ...getPublicGuestConfig(extensionName, req) });
  } catch (e) {
    sendError(res, e);
  }
});

router.get('/guest_session/config', (req, res) => {
  try {
    const { project } = requireExtensionAccess(req, req.query.extension_name);
    res.json({ ok: true, ...getPublicGuestConfig(project.extension_name, req) });
  } catch (error) { sendError(res, error); }
});

/*
 * 匿名访客身份铸造的每 IP 限流。
 *
 * open='everyone' 的拓展允许无凭证调用 /extension-guest/login，每次都新建一条 guest profile
 * 并签发 30 天 token。额度、并发上限与 /api/ext 的速率桶都按 guest_uuid 计，换一个 uuid 就全部
 * 重置，所以无限铸造等于把访客配额变成无限。默认每 IP 每 10 分钟 20 次，可用
 * MOBIUS_EXT_GUEST_LOGIN_MAX_PER_WINDOW / MOBIUS_EXT_GUEST_LOGIN_WINDOW_MS 调整。
 *
 * Per-IP throttle on anonymous guest identity minting. Extensions with open='everyone' let anyone
 * call /extension-guest/login without credentials, and every call inserts a guest profile row plus
 * a 30-day token. Quota, the parallel-session cap and the /api/ext rate bucket are all keyed by
 * guest_uuid, so unbounded minting makes the guest quota unbounded. Defaults to 20 per 10 minutes
 * per IP, tunable via MOBIUS_EXT_GUEST_LOGIN_MAX_PER_WINDOW / MOBIUS_EXT_GUEST_LOGIN_WINDOW_MS.
 */
const GUEST_LOGIN_MAX_PER_WINDOW = Math.max(1, Number(process.env.MOBIUS_EXT_GUEST_LOGIN_MAX_PER_WINDOW) || 20);
const GUEST_LOGIN_WINDOW_MS = Math.max(1000, Number(process.env.MOBIUS_EXT_GUEST_LOGIN_WINDOW_MS) || 10 * 60 * 1000);
const guestLoginBuckets = new Map<string, { count: number; windowStartMs: number }>();

/* 该 IP 在当前窗口内是否还能再铸造一个访客身份。Whether this IP may mint one more guest identity. */
function guestLoginAllowed(ip: string): boolean {
  const now = Date.now();
  const key = ip || 'unknown';
  const bucket = guestLoginBuckets.get(key);
  if (!bucket || now - bucket.windowStartMs >= GUEST_LOGIN_WINDOW_MS) {
    guestLoginBuckets.set(key, { count: 1, windowStartMs: now });
    return true;
  }
  if (bucket.count >= GUEST_LOGIN_MAX_PER_WINDOW) return false;
  bucket.count += 1;
  return true;
}

bootstrapRouter.post('/login', (req: express.Request, res: express.Response) => {
  try {
    const extensionName = String((req.body || {}).extension_name || req.query.extension_name || '').trim();
    if (!extensionName) { res.status(400).json({ ok: false, error: 'extension_name 必填' }); return; }
    if (!guestLoginAllowed(String(req.ip || ''))) {
      res.status(429).json({ ok: false, code: 'GUEST_LOGIN_RATE_LIMITED', error: '访客身份创建过于频繁，请稍后重试' });
      return;
    }
    res.json(bootstrapGuestIdentity(extensionName, req, req.body));
  } catch (e) {
    sendError(res, e);
  }
});

router.get('/guest_session/list', async (req: express.Request, res: express.Response) => {
  try {
    const extensionName = String(req.query.extension_name || '').trim();
    if (!extensionName) { res.status(400).json({ ok: false, error: 'extension_name 必填' }); return; }
    const agents = await listGuestAgentsForRequester(extensionName, req, { guest_token: req.query.guest_token });
    res.json({ ok: true, agents });
  } catch (e) {
    sendError(res, e);
  }
});

router.get('/guest_session/status', (req: express.Request, res: express.Response) => {
  try {
    const { agent, project, config, profile } = getGuestAgentForRequester(String(req.query.id || ''), req);
    res.json({ ok: true, agent: shapeGuestAgent(agent, String(project.extension_name), config, profile, true) });
  } catch (e) {
    sendError(res, e);
  }
});

router.post('/guest_session/:id/stop', async (req: express.Request, res: express.Response) => {
  try {
    const result = await stopGuestAgent(String(req.params.id), req, req.body);
    res.json(result);
  } catch (e) {
    sendError(res, e);
  }
});

router.get('/guest_session/sse', (req, res) => {
  const sendStatus = () => {
    const { agent, project, config, profile } = getGuestAgentForRequester(String(req.query.id || ''), req);
    const snapshot = shapeGuestAgent(agent, project.extension_name, config, profile, true);
    if (!res.write(`event: status\ndata: ${JSON.stringify({ agent: snapshot })}\n\n`) ||
        ['completed', 'failed', 'stopped'].includes(snapshot.status)) res.end();
  };
  try {
    res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
    sendStatus();
    if (res.writableEnded) return;
    const interval = setInterval(() => {
      try { sendStatus(); } catch { res.end(); }
    }, 1500);
    res.once('close', () => clearInterval(interval));
  } catch (error) {
    res.removeHeader('Content-Type');
    sendError(res, error);
  }
});

router.get('/guest_session/token_stream', (req, res) => {
  try {
    const { agent } = getGuestAgentForRequester(String(req.query.id || ''), req);
    const query = new URLSearchParams({ session: agent.session_id });
    if (req.query.only_latest === '1') query.set('only_latest', '1');
    proxyTokenStream(req, res, `?${query}`, agent.session_id);
  } catch (error) { sendError(res, error); }
});

for (const operation of ['get_resource_consume', 'get_remain_balance'] as const) {
  router.get(`/resource_consume_gate/${operation}`, async (req, res) => {
    try {
      const { project, config, profile, user } = requireExtensionAccess(req, req.query.extension_name);
      const resource = req.query.resource ?? 'guest_agent_tokens';
      if (resource !== 'guest_agent_tokens' && resource !== 'custom_resource_1') {
        res.status(400).json({ ok: false, error: '未知资源' });
        return;
      }
      const field = operation === 'get_resource_consume' ? 'consumed' : 'remaining';
      try {
        const result = await getResourceUsage(config, { projectId: project.id, guestUuid: profile?.guest_uuid ?? null, userId: user?.id }, resource);
        if (result[field] === null) throw new Error('missing resource quantity');
        res.json({ ok: true, resource, mock: result.mock, [field]: result[field] });
      } catch {
        res.status(502).json({ ok: false, code: 'BILLING_UNAVAILABLE', error: '计费服务暂不可用' });
      }
    } catch (error) { sendError(res, error); }
  });
}

function reserved(req: express.Request, res: express.Response): void {
  try {
    requireExtensionAccess(req, req.body?.extension_name ?? req.query.extension_name);
    res.status(501).json({ ok: false, code: 'NOT_IMPLEMENTED', error: '接口已预留，暂未实现' });
  } catch (error) { sendError(res, error); }
}

/*
 * Resolve the account used to operate the configured RSI session.
 * Prefer the requesting user (keeps their NutshellAI billing grant); otherwise load the
 * session owner and re-attach their latest NutshellAI grant when available.
 */
function resolveRsiSessionActor(requestUser: any, session: any): any {
  if (String(session.user_id) === String(requestUser.id)) return requestUser;
  const owner = Users.findAuthById(String(session.user_id)) as any;
  if (!owner) {
    const err = new Error('RSI session 所属用户不存在') as any;
    err.status = 404;
    throw err;
  }
  if (owner.role === 'admin' || !owner.auth_subject || owner.auth_subject !== owner.id) return owner;
  const grant = loadLatestNutshellAILoginGrant(String(owner.id));
  const actor = { ...owner, login_provider: grant ? 'nutshellai' : null };
  if (grant) bindNutshellAIConfigGrant(actor, grant);
  return actor;
}

/*
 * Core of the RSI report path: an already-authenticated user, the extension project and the
 * text → post (leading_prompt + text) into the extension's RSI session. Shared by the HTTP
 * route below (used by the ∞ feedback widget) and by the handler capability ctx.rsiReport
 * (services/extension-invoker.ts), so server-side callers never need the user's token.
 * Expected failures resolve to { ok:false, status, code, error }; unexpected ones throw.
 */
export async function reportToRsi({ user, project, text }: { user: any; project: any; text: string }): Promise<any> {
  const config = getRsiConfig(project);
  if (!config.enable) {
    return { ok: false, status: 400, code: 'RSI_DISABLED', error: '当前拓展未启用 RSI' };
  }
  if (!config.rsi_issue || !config.rsi_session) {
    return { ok: false, status: 400, code: 'RSI_CONFIG_INCOMPLETE', error: 'RSI 未配置 rsi_issue 或 rsi_session' };
  }
  validateRsiConfig(project, config);
  const session = Sessions.findById(config.rsi_session) as any;
  if (!session) {
    return { ok: false, status: 400, code: 'RSI_SESSION_INVALID', error: 'RSI session 不存在或无效' };
  }
  const actor = resolveRsiSessionActor(user, session);
  const content = `${config.leading_prompt || ''}${text}`;
  const requestId = `rsi-report-${project.extension_name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  // ✨ 核心：按 guest + 自然日原子占用反馈次数，超限直接拒绝
  // ✨ Core: atomically reserve the daily per-guest feedback slot and reject when exceeded
  const guestKey = `user:${user.id}`;
  const day = rsiFeedbackDayKey();
  const reservation = reserveRsiFeedbackSlot({
    projectId: project.id,
    guestKey,
    day,
    limit: config.max_feedback_a_guest_per_day,
  });
  if (!reservation.allowed) {
    return {
      ok: false,
      status: 429,
      code: 'RSI_FEEDBACK_LIMIT_EXCEEDED',
      error: `每个访客每天最多提交 ${reservation.limit} 次反馈`,
      limit: reservation.limit,
      remaining: 0,
    };
  }
  let result: any;
  try {
    result = await runSessionMessage({
      user: actor,
      sessionId: config.rsi_session,
      content,
      requestId,
      source: `extension.${project.extension_name}.rsi_report`,
      kind: MOBIUS_KIND.extension,
      logger: console,
    } as any);
  } catch (error) {
    releaseRsiFeedbackSlot({ projectId: project.id, guestKey, day });
    throw error;
  }
  return {
    ok: true,
    session_id: result.session_id,
    turn_number: result.turn_number,
    request_id: requestId,
    backend: result.backend,
    limit: reservation.limit,
    remaining: reservation.remaining,
  };
}

async function reportToMobiusExtSelfImproveAgent(req: express.Request, res: express.Response): Promise<void> {
  try {
    const extensionName = String(req.body?.extension_name ?? req.query.extension_name ?? '').trim();
    const { user, project } = requireExtensionAccess(req, extensionName);
    if (!user) {
      res.status(401).json({ ok: false, code: 'LOGIN_REQUIRED', error: '请先登录后再提交反馈' });
      return;
    }
    const rawText = req.body?.content ?? req.body?.feedback ?? req.body?.text ?? req.body?.message ?? req.body?.input;
    if (typeof rawText !== 'string' || !rawText.trim()) {
      res.status(400).json({ ok: false, error: '反馈内容不能为空' });
      return;
    }
    const text = rawText.trim();
    if (text.length > 8000) {
      res.status(400).json({ ok: false, error: '反馈内容过长，请控制在 8000 字以内' });
      return;
    }
    // ✨ 与 handler 能力 ctx.rsiReport 共用同一个投递函数 (同额度池 / 同校验)
    // ✨ Share the delivery function with the handler capability ctx.rsiReport (same quota pool / same checks)
    const result = await reportToRsi({ user, project, text });
    if (!result.ok) {
      // status 只用于设 HTTP 状态码, 不进响应体 (与改造前的错误体保持一致)
      // status only sets the HTTP status code; keep it out of the body so the error shape stays as before
      const { status, ...body } = result;
      res.status(Number(status) || 500).json(body);
      return;
    }
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
}

router.post('/report_to_mobius_ext_self_improve_agent', reportToMobiusExtSelfImproveAgent);

/*
 * GET /get_self_improve_agent_progress — Research Graph payload of the admin agent's progress
 * on user feedback. The extension RSI panel polls this every 60s while open (logged-in users only)
 * and renders the result with the Research Graph component. The YAML path comes from
 * extension.json `rsi.rsi_progress_yaml` (see services/extension-rsi-progress.ts).
 */
function getSelfImproveAgentProgress(req: express.Request, res: express.Response): void {
  try {
    const extensionName = String(req.query.extension_name ?? req.body?.extension_name ?? '').trim();
    const { user, project } = requireExtensionAccess(req, extensionName);
    if (!user) {
      res.status(401).json({ ok: false, code: 'LOGIN_REQUIRED', error: '请先登录后查看处理进度' });
      return;
    }
    const config = getRsiConfig(project);
    if (!config.enable) {
      res.status(400).json({ ok: false, code: 'RSI_DISABLED', error: '当前拓展未启用 RSI' });
      return;
    }
    const progress = readRsiProgress(project.extension_name, config.rsi_progress_yaml);
    res.json({ ok: true, ...progress, rsi_progress_yaml: config.rsi_progress_yaml });
  } catch (error) {
    sendError(res, error);
  }
}
router.get('/get_self_improve_agent_progress', getSelfImproveAgentProgress);

router.get('/goto_paypage', reserved);

export default router;
export { assertGuestAgentAvailable, getGuestConfig, bootstrapRouter };
