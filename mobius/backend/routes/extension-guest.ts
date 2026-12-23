/*
 * routes/extension-guest.ts — guest agent API mounted under /api/ext.
 *
 *   POST /api/ext/create_mobius_ext_guest_agent   create a guest agent session (docker mode only)
 *   GET  /api/ext/guest_agent_config              public-safe config / open-mode capability probe
 *   POST /api/ext/guest_bootstrap                 issue a guest token/profile (open=everyone)
 *   GET  /api/ext/guest_agent/:id                 status + output files + html/text
 *   GET  /api/ext/guest_agent/list                recent agents of the requesting guest
 *   POST /api/ext/guest_agent/:id/stop            stop a guest agent session
 */
import express from 'express';
import {
  bootstrapGuestIdentity, createGuestAgent, getGuestAgentForRequester, getPublicGuestConfig,
  listGuestAgentsForRequester, shapeGuestAgent, stopGuestAgent, assertGuestAgentAvailable,
  requireExtensionAccess,
} from '../services/extension-guest-agent';
import { getGuestConfig } from '../services/extension-guest-config';
import { getResourceUsage } from '../services/extension-guest-billing';
import { proxyTokenStream } from './token-stream-proxy';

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

router.post(['/guest_session/create', '/create_mobius_ext_guest_agent'], async (req: express.Request, res: express.Response) => {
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

bootstrapRouter.post('/login', (req: express.Request, res: express.Response) => {
  try {
    const extensionName = String((req.body || {}).extension_name || req.query.extension_name || '').trim();
    if (!extensionName) { res.status(400).json({ ok: false, error: 'extension_name 必填' }); return; }
    res.json(bootstrapGuestIdentity(extensionName, req, req.body));
  } catch (e) {
    sendError(res, e);
  }
});

router.get(['/guest_session/list', '/guest_agent/list'], async (req: express.Request, res: express.Response) => {
  try {
    const extensionName = String(req.query.extension_name || '').trim();
    if (!extensionName) { res.status(400).json({ ok: false, error: 'extension_name 必填' }); return; }
    const agents = await listGuestAgentsForRequester(extensionName, req, { guest_token: req.query.guest_token });
    res.json({ ok: true, agents });
  } catch (e) {
    sendError(res, e);
  }
});

router.get(['/guest_session/status', '/guest_agent/:id'], (req: express.Request, res: express.Response) => {
  try {
    const { agent, project, config, profile } = getGuestAgentForRequester(String(req.params.id || req.query.id || ''), req);
    res.json({ ok: true, agent: shapeGuestAgent(agent, String(project.extension_name), config, profile, true) });
  } catch (e) {
    sendError(res, e);
  }
});

router.post(['/guest_session/:id/stop', '/guest_agent/:id/stop'], async (req: express.Request, res: express.Response) => {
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

router.post('/report_to_mobius_ext_self_improve_agent', reserved);
router.get('/goto_paypage', reserved);

export default router;
export { assertGuestAgentAvailable, getGuestConfig, bootstrapRouter };
