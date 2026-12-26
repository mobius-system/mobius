/**
 * extension-bridge.ts — extension-scoped aliases for main-system capabilities.
 *
 * Extension frontends are only allowed to call /api/ext/*, /extension/<name>/* and
 * the extension SDK. These aliases expose the minimum main-system routes they need
 * (auth config/login, voice transcription, session read APIs, token stream) under
 * /api/ext/* with an allowlist and extension-access checks.
 */
import express from 'express';
import { authOrQuery, clearAuthCookie } from '../middleware/auth';
import { getGuestAgentForRequester, requireExtensionAccess } from '../services/extension-guest-agent';
import { Sessions } from '../repositories/sessions';
import { Projects } from '../repositories/projects';
import { Users } from '../repositories/users';
import { ExtensionGuestRepo } from '../repositories/extension-guest';

// Route modules use `export = router` / named router exports; require keeps the
// CommonJS instance shared with server.js (same pattern as server.js mounts).
const authRouter = require('./auth');
const sessionsRouter = require('./sessions').router;
const tokenStreamRouterModule = require('./token-stream-proxy');
const tokenStreamRouter = tokenStreamRouterModule.router;
const assistantRouter = require('./assistant');
const modelRegistry = require('../services/model-registry');
const nonAdminProvider = require('../services/non-admin-model-provider');
import {
  postConsumeForClaims,
  preConsumeForClaims,
  verifyExtensionBillingToken,
} from '../services/business-billing';

/* Resolve an extension-owned session and verify the caller's extension access. */
function checkExtensionSessionAccess(req: any, sessionId: string): { status: number; error: string } | null {
  const session = Sessions.findById(sessionId);
  if (!session) return { status: 404, error: '未找到' };
  const project = session.project_id ? Projects.findById(session.project_id) : null;
  if (!project || project.kind !== 'extension' || !project.extension_name) {
    return { status: 403, error: '仅允许访问拓展会话' };
  }
  let access: any;
  try {
    access = requireExtensionAccess(req, project.extension_name);
  } catch (error: any) {
    return { status: error?.status || 500, error: error?.message || '拓展访问校验失败' };
  }
  const user = access?.user;
  if (!user) return { status: 401, error: '需要登录' };
  if (session.user_id !== user.id) return { status: 403, error: '无权访问该会话' };
  return null;
}

/* /api/ext/auth/{config,branding,me,external/start,external/callback} and login/exchange (same behavior as /api/auth), plus logout. */
export const extensionAuthRouter = express.Router();
extensionAuthRouter.use((req, res, next) => {
  const allowed = (req.method === 'GET' && (
    req.path === '/config' || req.path === '/branding' || req.path === '/me'
    || req.path === '/external/start' || req.path === '/external/callback'
  ))
    || (req.method === 'POST' && (req.path === '/login' || req.path === '/external/exchange' || req.path === '/logout'));
  if (!allowed) {
    res.status(404).json({ error: '未找到拓展接口' });
    return;
  }
  next();
});
extensionAuthRouter.get('/me', authOrQuery, (req: express.Request, res: express.Response) => {
  res.set('Cache-Control', 'private, no-store');
  res.json((req as any).user);
});
/* POST /api/ext/auth/logout — expire the httpOnly cc-token cookie. Extension access falls back to that cookie,
 * so an extension page needs the server to clear it before dropping its local token; no auth required (idempotent). */
extensionAuthRouter.post('/logout', (req: express.Request, res: express.Response) => {
  clearAuthCookie(res);
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true });
});
extensionAuthRouter.use(authRouter);

/* /api/ext/assistant/transcribe (same behavior as /api/assistant/transcribe). */
export const extensionAssistantRouter = express.Router();
extensionAssistantRouter.use((req, res, next) => {
  if (req.method !== 'POST' || req.path !== '/transcribe') {
    res.status(404).json({ error: '未找到拓展接口' });
    return;
  }
  next();
});
extensionAssistantRouter.use(assistantRouter);

/* /api/ext/sessions/:id/{events,status,groups,groups/:gid/entries} read APIs. */
const SESSION_READ_PATH_RE = /^\/([^/]+)\/(?:events|status|groups(?:\/[^/]+\/entries)?)$/;
export const extensionSessionsRouter = express.Router();
extensionSessionsRouter.use((req, res, next) => {
  const matched = req.method === 'GET' ? SESSION_READ_PATH_RE.exec(req.path || '') : null;
  if (!matched) {
    res.status(404).json({ error: '未找到拓展接口' });
    return;
  }
  let sessionId = matched[1];
  try { sessionId = decodeURIComponent(sessionId); } catch { /* keep raw */ }
  const guest = ExtensionGuestRepo.findAgentBySessionId(sessionId);
  if (guest) {
    try {
      getGuestAgentForRequester(guest.id, req);
      const executor = Users.findById(guest.virtual_user_id);
      if (!executor) { res.status(404).json({ error: '未找到访客会话' }); return; }
      Object.assign(req, { user: executor });
      res.locals.extensionGuestRead = { sessionId, executorId: executor.id };
      next();
    } catch (error: any) { res.status(error.status || 500).json({ error: error.message }); }
    return;
  }
  authOrQuery(req, res, () => {
    const denied = checkExtensionSessionAccess(req, sessionId);
    if (denied) { res.status(denied.status).json({ error: denied.error }); return; }
    next();
  });
});
extensionSessionsRouter.use(sessionsRouter);

/* /api/ext/token_stream?session=<id> (same behavior as /api/token_stream, extension sessions only). */
export const extensionTokenStreamRouter = express.Router();
extensionTokenStreamRouter.use((req, res, next) => {
  const sessionId = typeof req.query.session === 'string' ? req.query.session.trim() : '';
  if (!sessionId) {
    res.status(400).json({ error: 'session 必填' });
    return;
  }
  const guest = ExtensionGuestRepo.findAgentBySessionId(sessionId);
  if (guest) {
    try {
      getGuestAgentForRequester(guest.id, req);
      const params = new URLSearchParams({ session: sessionId });
      if (req.query.only_latest === '1') params.set('only_latest', '1');
      tokenStreamRouterModule.proxyTokenStream(req, res, `?${params}`, sessionId);
    } catch (error: any) { res.status(error.status || 500).json({ error: error.message }); }
    return;
  }
  authOrQuery(req, res, () => {
    const denied = checkExtensionSessionAccess(req, sessionId);
    if (denied) { res.status(denied.status).json({ error: denied.error }); return; }
    next();
  });
});
extensionTokenStreamRouter.use(tokenStreamRouter);

/* /api/ext/models?extension_name=<name> — model options for extension frontends. */
export const extensionModelsRouter = express.Router();
extensionModelsRouter.get('/', authOrQuery, async (req, res) => {
  try {
    requireExtensionAccess(req, String(req.query.extension_name || '').trim());
    res.set('Cache-Control', 'private, no-store');
    const user = (req as any).user;
    const registry = modelRegistry.default || modelRegistry;
    if (nonAdminProvider.verifiedNutshellAISubject(user)) {
      const models = await nonAdminProvider.configuredNutshellAIAgentConfig().getModels();
      res.json(models.map(nonAdminProvider.nutshellAIModelOption));
      return;
    }
    res.json(registry.listSessionModelOptions());
  } catch (error: any) {
    if (error?.code === 'NUTSHELLAI_LOGIN_REQUIRED') {
      res.status(401).json({ error: error.message, code: error.code });
      return;
    }
    res.status(error?.status || 500).json({ error: error?.message || '模型目录暂不可用' });
  }
});

/* /api/ext/business-billing/{pre,post}: internal bridge invoked by extension backends with a signed token. */
export const extensionBusinessBillingRouter = express.Router();
function billingBridgeRoute(kind: 'pre' | 'post'): express.RequestHandler {
  return async (req: express.Request, res: express.Response) => {
    try {
      const claims = verifyExtensionBillingToken(req.headers.authorization);
      const business = String((req.body && req.body.business) || '').trim();
      if (!business) {
        res.status(400).json({ ok: false, error: { type: 'business_billing_error', code: 'business_required', message: 'business 必填' } });
        return;
      }
      if (kind === 'pre') {
        const result = await preConsumeForClaims(claims, business);
        res.status(result.status).json(result.body);
        return;
      }
      const requestId = String((req.body && req.body.request_id) || '').trim();
      if (!requestId) {
        res.status(400).json({ ok: false, error: { type: 'business_billing_error', code: 'request_id_required', message: 'request_id 必填' } });
        return;
      }
      const result = await postConsumeForClaims(claims, business, requestId);
      res.status(result.status).json(result.body);
    } catch (error: any) {
      res.status(Number(error?.status) || 500).json({
        ok: false,
        error: {
          type: 'business_billing_bridge_error',
          code: error?.code || 'billing_bridge_error',
          message: error?.message || '计费服务失败',
        },
      });
    }
  };
}
extensionBusinessBillingRouter.post('/pre', billingBridgeRoute('pre'));
extensionBusinessBillingRouter.post('/post', billingBridgeRoute('post'));
