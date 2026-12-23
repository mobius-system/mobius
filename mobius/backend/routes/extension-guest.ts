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
} from '../services/extension-guest-agent';
import { getGuestConfig } from '../services/extension-guest-config';

const router = express.Router();
router.use(express.json({ limit: '1mb' }));

/* Send a JSON error response preserving status/code/payment_url fields. */
function sendError(res: express.Response, e: any): void {
  const status = Number(e?.status) || 500;
  const body: any = { ok: false, error: e?.message || '请求失败' };
  if (e?.code) body.code = e.code;
  if (e?.payment_url) body.payment_url = e.payment_url;
  res.status(status).json(body);
}

router.post('/create_mobius_ext_guest_agent', async (req: express.Request, res: express.Response) => {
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

router.get('/guest_agent_config', (req: express.Request, res: express.Response) => {
  try {
    const extensionName = String(req.query.extension_name || '').trim();
    if (!extensionName) { res.status(400).json({ ok: false, error: 'extension_name 必填' }); return; }
    res.json({ ok: true, ...getPublicGuestConfig(extensionName, req) });
  } catch (e) {
    sendError(res, e);
  }
});

router.post('/guest_bootstrap', (req: express.Request, res: express.Response) => {
  try {
    const extensionName = String((req.body || {}).extension_name || req.query.extension_name || '').trim();
    if (!extensionName) { res.status(400).json({ ok: false, error: 'extension_name 必填' }); return; }
    res.json(bootstrapGuestIdentity(extensionName, req, req.body));
  } catch (e) {
    sendError(res, e);
  }
});

router.get('/guest_agent/list', async (req: express.Request, res: express.Response) => {
  try {
    const extensionName = String(req.query.extension_name || '').trim();
    if (!extensionName) { res.status(400).json({ ok: false, error: 'extension_name 必填' }); return; }
    const agents = await listGuestAgentsForRequester(extensionName, req, { guest_token: req.query.guest_token });
    res.json({ ok: true, agents });
  } catch (e) {
    sendError(res, e);
  }
});

router.get('/guest_agent/:id', (req: express.Request, res: express.Response) => {
  try {
    const { agent, project, config, profile } = getGuestAgentForRequester(String(req.params.id), req, { guest_token: req.query.guest_token });
    res.json({ ok: true, agent: shapeGuestAgent(agent, String(project.extension_name), config, profile, true) });
  } catch (e) {
    sendError(res, e);
  }
});

router.post('/guest_agent/:id/stop', async (req: express.Request, res: express.Response) => {
  try {
    const result = await stopGuestAgent(String(req.params.id), req, req.body);
    res.json(result);
  } catch (e) {
    sendError(res, e);
  }
});

export default router;
export { assertGuestAgentAvailable, getGuestConfig };
