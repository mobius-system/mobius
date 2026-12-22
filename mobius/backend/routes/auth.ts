import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { timingSafeEqual } from 'node:crypto';
import { JWT_SECRET, ENABLE_PASSWORD_LOGIN, BRANDING, HIDDEN_FOLDER_NAME, APP_DIR, AIMUX_VERSION, TUI_INSTALLER_VERSION } from '../config';
import { auth } from '../middleware/auth';
import { Users } from '../repositories/users';
import { assertUserIsolationAvailable } from '../services/user-isolation';
import { searchDirectory, resolveDirectoryIds } from '../services/user-directory';
import { isReservedAccount } from '../services/reserved-accounts';
import { checkUserLoginIpAllowed } from '../services/ip-whitelist';
import { getLoginProvider, shouldAuthenticateLocally } from '../auth';
import { cloudUsernameAvailable, cloudUsernamePattern, findOrProvisionFromIdentity, UsernameConflictError } from '../auth/identity-store';
import { AUTH } from '../config';
import { medBuddyEnabled, medBuddyOrigin, medBuddyPartnerKey, medBuddyUrl } from '../auth/medbuddy-config';
import { cloudSubjectPattern, requestCloudUserAccess } from '../repositories/cloud-user-access';

const router = express.Router();

router.get('/config', (_req: express.Request, res: express.Response) => {
  // external_login=true 时前端显示"注册"按钮 (普通用户在外部系统注册后自行登录).
  // The browser shows a "注册" button when external_login is true (ordinary users register on the
  // external side and then log in by themselves).
  const externalLogin = AUTH.provider !== 'local';
  res.json({ password_required: ENABLE_PASSWORD_LOGIN || medBuddyEnabled, external_login: externalLogin, external_login_mode: externalLogin ? AUTH.mode : null, register_enabled: externalLogin && !medBuddyEnabled, external_login_provider: medBuddyEnabled ? 'medbuddy' : null });
});

const statePattern = /^[A-Za-z0-9_-]{32,128}$/;
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;
const codePattern = /^[A-Za-z0-9_-]{43}$/;
const webCallback = `${medBuddyOrigin}/api/auth/external/callback`;

router.post('/external/username-check', (req, res) => {
  if (!medBuddyEnabled) return res.sendStatus(404);
  const key = Buffer.from(`Bearer ${medBuddyPartnerKey}`);
  const provided = Buffer.from(req.get('authorization') || '');
  if (provided.length !== key.length || !timingSafeEqual(provided, key)) return res.sendStatus(401);
  const { subject, phone, username } = req.body || {};
  if (typeof subject !== 'string' || !cloudSubjectPattern.test(subject) || typeof phone !== 'string' || !/^\+86\d{11}$/.test(phone) ||
      (username !== undefined && (typeof username !== 'string' || !cloudUsernamePattern.test(username)))) return res.sendStatus(400);
  const existing = Users.findAnyById(subject);
  if (isReservedAccount(subject) || Users.isBanned(subject) || existing?.role === 'admin' || existing?.deleted_at) return res.status(403).json({ code: 'ACCOUNT_BANNED' });
  if (!requestCloudUserAccess(subject, phone)) return notAllowed(res);
  if (username !== undefined && !cloudUsernameAvailable(subject, username)) return res.status(409).json({ code: 'USERNAME_CONFLICT' });
  return res.json({ ok: true });
});

router.get('/external/start', (req, res) => {
  if (!medBuddyEnabled) return res.sendStatus(404);
  const { client, state, code_challenge: challenge, redirect_uri: redirect, mode } = req.query;
  if (typeof state !== 'string' || !statePattern.test(state) || typeof challenge !== 'string' || !codePattern.test(challenge)) {
    return res.status(400).json({ error: '无效的登录请求' });
  }
  let callback: string;
  if (client === 'web' && !redirect && !mode) callback = webCallback;
  else if (client === 'tui' && mode === 'manual' && !redirect) callback = '';
  else if (client === 'tui' && !mode && typeof redirect === 'string' && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/callback$/.test(redirect) && Number(redirect.split(':')[2].split('/')[0]) <= 65535) callback = redirect;
  else return res.status(400).json({ error: '无效的回调地址' });
  const params = new URLSearchParams({ client_id: 'mobius', state, code_challenge: challenge });
  if (callback) params.set('redirect_uri', callback);
  else params.set('mode', 'manual');
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  return res.redirect(`${medBuddyUrl}/login?${params}`);
});

router.get('/external/callback', (req, res) => {
  if (!medBuddyEnabled) return res.sendStatus(404);
  const { code, state } = req.query;
  if (typeof code !== 'string' || !codePattern.test(code) || typeof state !== 'string' || !statePattern.test(state)) return res.sendStatus(400);
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  return res.redirect(`${medBuddyOrigin}/#${new URLSearchParams({ medbuddy_code: code, state })}`);
});

router.post('/external/exchange', async (req, res, next) => {
  if (!medBuddyEnabled) return res.sendStatus(404);
  res.set('Cache-Control', 'no-store');
  const { code, code_verifier: verifier, state, server_id: serverId } = req.body || {};
  if (typeof code !== 'string' || !codePattern.test(code) || typeof verifier !== 'string' || !verifierPattern.test(verifier) || typeof state !== 'string' || !statePattern.test(state)) return res.sendStatus(400);
  if (serverId !== undefined && (typeof serverId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(serverId))) return res.sendStatus(400);
  const clientId = serverId === undefined ? 'mobius' : `mobius-directory:${serverId}`;
  let identity: Record<string, unknown> | null;
  try {
    const upstream = await fetch(`${medBuddyUrl}/auth/v1/token`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${medBuddyPartnerKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ code, code_verifier: verifier, state, client_id: clientId }),
    });
    if (upstream.status === 400) return res.status(401).json({ error: '登录凭据已失效，请重新登录', code: 'EXTERNAL_CODE_INVALID' });
    if (!upstream.ok) throw new Error('Provider rejected the request');
    identity = await upstream.json() as Record<string, unknown> | null;
  } catch {
    return res.status(503).json({ error: 'MedBuddy 登录暂不可用' });
  }
  if (identity?.ok !== true || identity.client_id !== clientId || identity.state !== state ||
      (serverId !== undefined && identity.mobius_server_origin !== medBuddyOrigin) ||
      typeof identity.subject !== 'string' || !cloudSubjectPattern.test(identity.subject) ||
      typeof identity.phone !== 'string' || !/^\+86\d{11}$/.test(identity.phone)) return res.sendStatus(401);
  try {
    const existing = Users.findAnyById(identity.subject);
    if (existing?.role === 'admin' || isReservedAccount(identity.subject)) return res.sendStatus(403);
    const username = identity.mobius_username;
    if (typeof username !== 'string' || !cloudUsernamePattern.test(username)) {
      return res.status(409).json({ error: '请返回 MedBuddy 认证页设置用户名', code: 'USERNAME_REQUIRED' });
    }
    const outcome = findOrProvisionFromIdentity({
      subject: identity.subject, identifier: username, claimedUsername: username,
      displayName: typeof identity.display_name === 'string' ? identity.display_name.slice(0, 100) : undefined,
      verifiedPhone: identity.phone,
    });
    if (outcome.blocked === 'not_allowed') return notAllowed(res);
    if (!outcome.user || outcome.blocked || outcome.user.role !== 'user') {
      return res.status(403).json({ error: '此账号已封禁或删除，请联系 Mobius 管理员', code: 'ACCOUNT_BANNED' });
    }
    return finishLogin(req, res, outcome.user);
  } catch (error) {
    if (error instanceof UsernameConflictError) return res.status(409).json({ error: error.message, code: 'USERNAME_CONFLICT' });
    return next(error);
  }
});

function notAllowed(res: express.Response) {
  return res.status(403).json({ error: '此账号尚未放行，请联系 Mobius 管理员', code: 'EXTERNAL_NOT_ALLOWED' });
}

// 全站品牌显示配置 (顶部 Logo / 系统名称 / Tab 标题). 由 .env 注入, 任何客户端
// (含未登录的登录页) 都可读取, 用于首屏渲染前同步注入避免闪烁. 不接受 PUT.
router.get('/branding', (_req: express.Request, res: express.Response) => {
  res.json({
    hideLogo: BRANDING.hideLogo === true,
    systemNameZh: BRANDING.systemNameZh,
    systemNameEn: BRANDING.systemNameEn,
    // 隐藏工作缓存目录名 (.imac / .mobius), 前端拼 <bindPath>/<该目录>/... 路径时用, 必须与后端一致.
    hiddenFolderName: HIDDEN_FOLDER_NAME,
    // 仓库根绝对路径 (APP_DIR), 前端展示给 agent 的 skill 绝对路径等场景用, 避免硬编码部署路径.
    appDir: APP_DIR,
    // 目标 aimux 版本: 安装命令等用户可见文案从这里取, 不在前端硬编码.
    aimuxVersion: AIMUX_VERSION,
    // Windows 一键安装脚本序号: 前端安装弹窗据此拼 CDN 文件名, 不在前端硬编码.
    tuiInstallerVersion: TUI_INSTALLER_VERSION,
  });
});

router.post('/login', async (req: express.Request, res: express.Response) => {
  const { username, password } = (req.body || {}) as { username?: string; password?: string };
  if (typeof username !== 'string' || !username) {
    res.status(400).json({ error: 'Missing credentials' });
    return;
  }
  if (((ENABLE_PASSWORD_LOGIN || medBuddyEnabled) && !password) || (password !== undefined && typeof password !== 'string')) {
    res.status(400).json({ error: 'Missing credentials' });
    return;
  }

  // 登录分两路: 管理员永远本地鉴权 (本地 bcrypt, 不读外部); 普通用户交给登录层 (local 或 supabase).
  // Two paths: admins always authenticate locally (bcrypt, never external); ordinary users go
  // through the login layer (local or supabase).
  const localOnly = await shouldAuthenticateLocally(username);
  if (medBuddyEnabled && !localOnly) return res.status(401).json({ error: '请使用 MedBuddy 登录' });
  let user: any;
  if (localOnly) {
    // 用户名大小写不敏感: 前端会把用户名 toLowerCase(), 而账号 username 可能含大写 (如 Xiang).
    // Case-insensitive lookup; the row keeps the exact-case username and the uuid id for the JWT.
    const row = Users.findByLoginId(username);
    if (!row) {
      res.status(401).json({ error: 'User not found' });
      return;
    }
    if (isReservedAccount(row.id)) {
      console.warn(`[auth] rejected login for reserved account "${row.username}" (${row.id}) from ${req.ip || 'unknown'}`);
      res.status(401).json({ error: 'User not found' });
      return;
    }
    if ((ENABLE_PASSWORD_LOGIN || medBuddyEnabled) && !bcrypt.compareSync(password || '', row.password_hash)) {
      res.status(401).json({ error: 'Wrong password' });
      return;
    }
    user = row;
  } else {
    let outcome;
    try {
      outcome = await getLoginProvider().authenticate(username, password || '');
    } catch (e: any) {
      if (e instanceof UsernameConflictError) {
        console.warn(`[auth] login refused: ${e.message}`);
        return res.status(409).json({ error: e.message, code: 'USERNAME_CONFLICT' });
      }
      console.error('[auth] login provider threw:', e?.message || e);
      return res.status(503).json({ error: '登录服务暂不可用，请稍后重试', code: 'AUTH_PROVIDER_UNAVAILABLE' });
    }
    if (!outcome.ok) {
      if (outcome.reason === 'not_allowed') return notAllowed(res);
      if (outcome.reason === 'banned') return res.status(403).json({ error: '账号已停用', code: 'ACCOUNT_BANNED' });
      if (outcome.reason === 'unavailable') return res.status(503).json({ error: '登录服务暂不可用，请稍后重试', code: 'AUTH_PROVIDER_UNAVAILABLE' });
      res.status(401).json({ error: 'Wrong password' });
      return;
    }
    user = outcome.user;
  }
  return finishLogin(req, res, user);
});

function finishLogin(req: express.Request, res: express.Response, user: any) {
  // 保留账号 (如 system) 只是拓展项目 URL 的命名空间占位, 永远不能登录.
  if (isReservedAccount(user.id)) {
    console.warn(`[auth] rejected login for reserved account "${user.username}" (${user.id}) from ${req.ip || 'unknown'}`);
    res.status(401).json({ error: 'User not found' });
    return;
  }
  // 本地封禁表：封了就 403，不管走哪条路校验的。
  // Local ban table: a banned user gets 403 regardless of which path verified the password.
  if (Users.isBanned(user.id)) {
    console.warn(`[auth] rejected login for banned user "${user.username}" (${user.id}) from ${req.ip || 'unknown'}`);
    return res.status(403).json({ error: '账号已被封禁', code: 'ACCOUNT_BANNED' });
  }
  try { assertUserIsolationAvailable(user); } catch (e) {
    return res.status((e as any).status || 503).json({ error: (e as Error).message, code: 'AGENT_SANDBOX_UNAVAILABLE' });
  }
  // 该账号自己配置的登录 IP 白名单: 放在密码校验之后, 避免未认证请求借错误提示探测账号.
  // 未开启时不过问, 行为与以前完全一致.
  const ipGate = checkUserLoginIpAllowed(user.id, req);
  if (!ipGate.allowed) {
    console.warn(
      `[auth] rejected login for "${user.username}" (${user.id}) from ${ipGate.clientIp || 'unknown'}`
      + ` (peer ${ipGate.remoteAddress || 'unknown'}): IP not in user whitelist`,
    );
    res.status(403).json({
      error: `当前 IP (${ipGate.clientIp || '未知'}) 不在该账号的登录 IP 白名单内`,
      code: 'IP_NOT_ALLOWED',
    });
    return;
  }

  // JWT: id 是 uuid (鉴权 / 外键), username 是登录名 (前端拼 /u/<username>/ URL). work_dir 路径不变.
  // JWT carries the uuid id for auth and the username for URL building; work_dir paths are unchanged.
  const token = jwt.sign(
    { id: user.id, username: user.username, display_name: user.display_name, role: user.role, work_dir: user.work_dir, tv: Number((user as any).token_version ?? 0) },
    JWT_SECRET,
    { expiresIn: '7d' },
  );
  res.json({ token, user: { id: user.id, username: user.username, display_name: user.display_name, role: user.role, work_dir: user.work_dir } });
}

router.get('/me', auth, (req: express.Request, res: express.Response) => {
  res.json((req as any).user);
});

// 资源访问面板 (项目权限 / Skill 权限 / Memory 权限) 的 user picker 需要一个轻量
// 查询接口. **普通用户不得拿到系统用户清单**, 故按角色分档 (见 services/user-directory):
//   管理员 → 关键字包含匹配 (空关键字给首屏候选) + 系统角色;
//   普通用户 → 只认完整账号 id / 完整昵称的精确解析, 不回系统角色, 不回列表.
router.get('/user-search', auth, (req: express.Request, res: express.Response) => {
  const user = (req as any).user;
  if (!user) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  res.json(searchDirectory(user, req.query.q));
});

// user picker 解析已选 ID 时使用: 一次查一组 ID 对应的展示信息 (普通用户不含系统角色).
// 上限 64 个, 多余截断; 重复去空, 缺失自动跳过.
router.post('/users-by-id', auth, (req: express.Request, res: express.Response) => {
  const user = (req as any).user;
  if (!user) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  res.json(resolveDirectoryIds(user, (req.body as any)?.ids));
});

router.post('/change-password', auth, (req: express.Request, res: express.Response) => {
  const user = (req as any).user;
  // 外部登录的普通用户: 密码在外部系统, 这里改不了. 管理员 (本地鉴权) 照常.
  // Externally authenticated users keep their password on the external side; admins change locally as before.
  if (user?.auth_subject) {
    res.status(400).json({ error: '已启用外部登录：请在 Supabase 修改密码，Mobius 不保存您的外部密码', code: 'PASSWORD_MANAGED_EXTERNALLY' });
    return;
  }
  const { old_password, new_password } = (req.body || {}) as { old_password?: string; new_password?: string };
  if (!old_password || !new_password) {
    res.status(400).json({ error: '请填写完整' });
    return;
  }
  if (new_password.length < 6) {
    res.status(400).json({ error: '新密码至少 6 位' });
    return;
  }

  const dbUser = Users.findById(user.id);
  if (!dbUser || !bcrypt.compareSync(old_password, dbUser.password_hash)) {
    res.status(401).json({ error: '原密码错误' });
    return;
  }
  // 改密 → token_version+1, 该账号此前签发的所有 JWT (含终端/IDE/CLI) 立即失效.
  Users.updatePassword(user.id, bcrypt.hashSync(new_password, 10));
  // 给当前这次操作补发一枚新令牌, 免得用户改完自己的密码立刻被踢出登录.
  // user.id 现在是 uuid, 按 id 取回新 token_version.
  const fresh = Users.findById(user.id) as any;
  const token = fresh
    ? jwt.sign(
        { id: fresh.id, username: fresh.username, display_name: fresh.display_name, role: fresh.role, work_dir: fresh.work_dir, tv: Number(fresh.token_version ?? 0) },
        JWT_SECRET,
        { expiresIn: '7d' },
      )
    : null;
  res.json({ ok: true, token });
});

export = router;
